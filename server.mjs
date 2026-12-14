// Local web server: serves the UI and a small JSON + Server-Sent Events API.
// It listens on 127.0.0.1 only. The OpenWorker harness runs as its managed child.

import { installFsGuard } from './lib/fs-guard.mjs';
installFsGuard(); // first: from here on nothing in this process can delete files in an organized folder

import { createServer } from 'node:http';
import { readFile, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, extname, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Organizer, modelStatus, SNAPSHOT_DIR, APP_HOME } from './lib/organizer.mjs';
import { listSnapshots } from './lib/snapshot.mjs';
import { chooseFolder } from './lib/folder-picker.mjs';

const PORT = Number(process.env.PORT || 4317);
const HOST = '127.0.0.1';
const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), 'public');
const DEFAULT_DIR = (process.env.DEFAULT_DIRECTORY || join(homedir(), 'Downloads')).replace(/^~(?=$|[\\/])/, homedir());

const organizer = new Organizer();
await organizer.start();

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  if (!String(req.headers['content-type'] || '').startsWith('application/json')) throw Object.assign(new Error('Expected JSON'), { status: 415 });
  let body = '';
  for await (const chunk of req) { body += chunk; if (body.length > 64 * 1024) throw Object.assign(new Error('Too large'), { status: 413 }); }
  return body ? JSON.parse(body) : {};
}

function jobView(job) {
  return job && { id: job.id, kind: job.kind, root: job.root, status: job.status, snapshotFile: job.snapshotFile ?? null };
}

const server = createServer(async (req, res) => {
  try {
    // Only answer requests addressed to this local app (blocks DNS-rebinding and cross-site POSTs).
    if (!ALLOWED_HOSTS.has(req.headers.host)) return send(res, 403, { error: 'Forbidden host' });
    if (req.method !== 'GET' && req.headers.origin && !ALLOWED_HOSTS.has(new URL(req.headers.origin).host)) return send(res, 403, { error: 'Forbidden origin' });
    const url = new URL(req.url, `http://${req.headers.host}`);

    if (req.method === 'GET' && url.pathname === '/api/status') {
      return send(res, 200, { defaultDirectory: DEFAULT_DIR, defaultDirectoryExists: existsSync(DEFAULT_DIR), model: modelStatus(),
        snapshotDir: SNAPSHOT_DIR, appHome: APP_HOME, active: jobView(organizer.active) });
    }
    if (req.method === 'POST' && url.pathname === '/api/organize') {
      const { directory, approveChanges } = await readJson(req);
      const job = await organizer.organize(directory || DEFAULT_DIR, { approveChanges: approveChanges === true });
      return send(res, 202, jobView(job));
    }
    if (req.method === 'GET' && url.pathname === '/api/snapshots') {
      let root = url.searchParams.get('directory') || DEFAULT_DIR;
      root = await realpath(root.replace(/^~(?=$|[\\/])/, homedir())).catch(() => resolve(root));
      return send(res, 200, { snapshots: await listSnapshots(SNAPSHOT_DIR, root) });
    }
    if (req.method === 'POST' && url.pathname === '/api/revert') {
      const { snapshotFile } = await readJson(req);
      const known = await listSnapshots(SNAPSHOT_DIR);
      const match = known.find(s => s.file === snapshotFile); // only snapshots this app wrote
      if (!match) return send(res, 404, { error: 'Unknown snapshot' });
      const job = await organizer.revert(match.file);
      return send(res, 202, jobView(job));
    }
    if (req.method === 'POST' && url.pathname === '/api/choose-folder') {
      const { start } = await readJson(req);
      const from = typeof start === 'string' ? start.trim().replace(/^~(?=$|[\\/])/, homedir()) : '';
      return send(res, 200, await chooseFolder(from || DEFAULT_DIR));
    }
    const approve = url.pathname.match(/^\/api\/jobs\/([\w-]+)\/approve$/);
    if (req.method === 'POST' && approve) {
      const { approvalId, decision } = await readJson(req);
      return send(res, 200, { accepted: organizer.approve(approve[1], String(approvalId), String(decision)) });
    }
    const answer = url.pathname.match(/^\/api\/jobs\/([\w-]+)\/answer$/);
    if (req.method === 'POST' && answer) {
      const { questionId, answer: text } = await readJson(req);
      return send(res, 200, { accepted: organizer.answer(answer[1], String(questionId), text) });
    }
    const stop = url.pathname.match(/^\/api\/jobs\/([\w-]+)\/stop$/);
    if (req.method === 'POST' && stop) return send(res, 200, { stopped: await organizer.stop(stop[1]) });

    const events = url.pathname.match(/^\/api\/jobs\/([\w-]+)\/events$/);
    if (req.method === 'GET' && events) {
      const job = organizer.getJob(events[1]);
      if (!job) return send(res, 404, { error: 'Unknown job' });
      const after = Number(req.headers['last-event-id'] ?? url.searchParams.get('after') ?? -1);
      const finished = job.events.at(-1)?.type === 'closed';
      if (finished && after >= job.events.at(-1).seq) { res.writeHead(204); return res.end(); } // tells EventSource to stop
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      const write = event => {
        res.write(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`);
        if (event.type === 'closed') res.end();
      };
      for (const event of job.events) if (event.seq > after) write(event);
      if (finished) return;
      job.listeners.add(write);
      const ping = setInterval(() => res.write(': ping\n\n'), 15000);
      req.on('close', () => { clearInterval(ping); job.listeners.delete(write); });
      return;
    }

    if (req.method === 'GET') {
      const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      if (!/^[\w.-]+$/.test(file)) return send(res, 404, { error: 'Not found' });
      try {
        const body = await readFile(join(PUBLIC, file));
        res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream',
          'content-security-policy': "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'" });
        return res.end(body);
      } catch { return send(res, 404, { error: 'Not found' }); }
    }
    send(res, 404, { error: 'Not found' });
  } catch (error) {
    send(res, error.status ?? 400, { error: error.message });
  }
});

server.listen(PORT, HOST, () => {
  const status = modelStatus();
  console.log(`File Organizer Agent running at http://localhost:${PORT}`);
  console.log(`Model: ${status.provider} ${status.model}${status.keyConfigured ? '' : `  (set ${status.keyEnv} in .env)`}`);
  console.log(`Snapshots are saved in ${SNAPSHOT_DIR}`);
});

async function shutdown() {
  server.close();
  await organizer.shutdown().catch(() => {});
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
