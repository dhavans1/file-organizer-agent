// Deterministic stand-in for an OpenAI-compatible Chat Completions model, used to
// test the harness wiring, tools, guardrails, checks and Revert without an API key.
// It decides what to do from the current step text and the real folder on disk.
// Usage: FAKE_ROOT=/path/to/folder node test/fake-model.mjs  (listens on :18999)
import { createServer } from 'node:http';
import { readdirSync, lstatSync, appendFileSync } from 'node:fs';
import { join, extname } from 'node:path';

const ROOT = process.env.FAKE_ROOT;
const PORT = Number(process.env.FAKE_PORT || 18999);
const SKIP = new Set(['.DS_Store', '.localized', 'Thumbs.db', 'desktop.ini']);
const PACKAGES = new Set(['.app', '.bundle', '.framework', '.pages', '.key', '.numbers', '.rtfd']);
const PARTIAL = new Set(['.crdownload', '.part', '.partial', '.download']);
let probedGuardrail = false;
let confidential = new Set();

function walk(rel = '') {
  const out = { files: [], dirs: [] };
  for (const name of readdirSync(join(ROOT, rel)).sort()) {
    if (SKIP.has(name) || (!rel && name.startsWith('.file-organizer-'))) continue;
    const p = rel ? `${rel}/${name}` : name;
    const st = lstatSync(join(ROOT, p));
    if (PARTIAL.has(extname(name))) continue;
    if (st.isDirectory() && !PACKAGES.has(extname(name))) { out.dirs.push(p); const sub = walk(p); out.files.push(...sub.files); out.dirs.push(...sub.dirs); }
    else out.files.push(p);
  }
  return out;
}
let imagesFolder = 'Images';
const CATEGORY = ext => ({ '.pdf': 'Documents', '.txt': 'Documents', '.md': 'Documents', '.docx': 'Documents', '.jpg': imagesFolder, '.png': imagesFolder,
  '.zip': 'Archives', '.dmg': 'Installers', '.app': 'Applications', '.csv': 'Spreadsheets', '.xlsx': 'Spreadsheets' }[ext] || 'Other');

function plan(stepText) {
  const { files, dirs } = walk();
  if (stepText.includes('Step 1 of 6')) return [['files__list_directory', { path: '.', recursive: true }]];
  if (stepText.includes('Step 3 of 6') || stepText.includes('still inside sub-folders')) {
    const calls = [];
    if (!probedGuardrail) {
      probedGuardrail = true;
      // Deliberately try forbidden actions to prove the guardrail blocks them.
      calls.push(['files__move_file', { from: files.find(f => f.includes('/')), to: 'Somewhere/else.txt' }]);
      calls.push(['files__remove_subdirectory', { path: dirs[0] }]);
    }
    const taken = new Set(files.filter(f => !f.includes('/')).map(f => f.toLowerCase()));
    for (const f of files.filter(f => f.includes('/'))) {
      let name = f.split('/').pop(); let n = 2;
      const dot = name.lastIndexOf('.');
      while (taken.has(name.toLowerCase())) name = dot > 0 ? `${f.split('/').pop().slice(0, dot)} (${n++})${f.split('/').pop().slice(dot)}` : `${f.split('/').pop()} (${n++})`;
      taken.add(name.toLowerCase());
      calls.push(['files__move_file', { from: f, to: name }]);
    }
    return calls;
  }
  if (stepText.includes('Step 4 of 6') || stepText.includes('sub-folder(s) still exist')) {
    return dirs.sort((a, b) => b.split('/').length - a.split('/').length).map(d => ['files__remove_subdirectory', { path: d }]);
  }
  if (stepText.includes('Step 6 of 6') || stepText.includes('still at the top level') || stepText.includes('confidential file(s) are not in')) {
    if (stepText.includes('Step 6 of 6')) {
      const m = /must each be moved into a folder named "Confidential".*?\): (.*?)\. No other file/.exec(stepText);
      confidential = new Set(m ? m[1].split(', ') : []);
    }
    const top = files.filter(f => !f.includes('/'));
    const dest = f => confidential.has(f) ? 'Confidential' : CATEGORY(extname(f).toLowerCase());
    const cats = [...new Set(top.map(dest))];
    const calls = cats.map(c => ['files__create_subdirectory', { path: c }]);
    // Reads to exercise the tool and its redaction, and one move left at top level to exercise the nudge.
    if (stepText.includes('Step 6 of 6')) for (const f of top.filter(f => /customer|config|keys/.test(f)).concat(top[0])) calls.push(['files__read_file', { path: f }]);
    if (stepText.includes('Step 6 of 6') && [...confidential][0]) calls.push(['files__move_file', { from: [...confidential][0], to: `Documents/${[...confidential][0]}` }]); // guardrail must block
    for (const f of top.slice(stepText.includes('Step 6 of 6') ? 1 : 0)) calls.push(['files__move_file', { from: f, to: `${dest(f)}/${f}` }]);
    return calls;
  }
  return [];
}

let n = 0;
createServer(async (req, res) => {
  let body = ''; for await (const c of req) body += c;
  const j = JSON.parse(body || '{}');
  const msgs = j.messages || [];
  // Record every tool result the "model" received, so tests can prove redaction.
  if (process.env.FAKE_RECEIVED) for (const m of msgs) if (m.role === 'tool') appendFileSync(process.env.FAKE_RECEIVED, (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)) + '\n');
  if (process.env.FAKE_TOOLS && j.tools) appendFileSync(process.env.FAKE_TOOLS, JSON.stringify(j.tools.map(t => ({ name: t.function?.name, params: t.function?.parameters }))) + '\n');
  let lastUser = -1; msgs.forEach((m, i) => { if (m.role === 'user') lastUser = i; });
  const userText = typeof msgs[lastUser]?.content === 'string' ? msgs[lastUser].content : JSON.stringify(msgs[lastUser]?.content ?? '');
  const actedAlready = msgs.slice(lastUser + 1).some(m => m.role === 'assistant' && m.tool_calls?.length);
  const id = `c${++n}`;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = o => res.write('data: ' + JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: j.model, ...o }) + '\n\n');
  // Step 6 starts with the memory/ask flow, one call per round trip, like a real model would.
  let calls;
  const after = msgs.slice(lastUser + 1);
  const called = name => after.some(m => m.role === 'assistant' && m.tool_calls?.some(c => c.function?.name === name));
  const resultOf = name => {
    const call = after.flatMap(m => m.role === 'assistant' ? (m.tool_calls ?? []) : []).find(c => c.function?.name === name);
    const msg = call && after.find(m => m.role === 'tool' && m.tool_call_id === call.id);
    return msg ? (typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content)) : '';
  };
  if (userText.includes('Step 6 of 6') && !called('files__create_subdirectory')) {
    if (!called('memory_search')) calls = [['memory_search', { query: 'folder-name preference' }]];
    else {
      const saved = /use the folder name \\?"(\w+)\\?"/.exec(resultOf('memory_search'));
      if (saved) { imagesFolder = saved[1]; calls = plan(userText); }
      else if (!called('ask_user')) calls = [['ask_user', { question: 'What should I call the folder for photos and images?', options: ['Images', 'Photos', 'Pictures'] }]];
      else if (!called('memory_remember')) {
        const answer = /Images|Photos|Pictures|[A-Z][\w ]+/.exec(resultOf('ask_user'))?.[0] ?? 'Images';
        imagesFolder = answer;
        calls = [['memory_remember', { summary: 'folder-name preference: images', content: `For photos and images use the folder name "${answer}" (other options were "Images", "Photos", "Pictures").` }]];
      } else calls = plan(userText);
    }
  } else calls = actedAlready ? [] : plan(userText);
  if (calls.length) {
    send({ choices: [{ index: 0, delta: { role: 'assistant', tool_calls: calls.map(([name, args], index) => ({ index, id: `call_${n}_${index}`, type: 'function', function: { name, arguments: JSON.stringify(args) } })) }, finish_reason: null }] });
    send({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
  } else {
    send({ choices: [{ index: 0, delta: { role: 'assistant', content: `Done with this step (fake model, request ${n}).` }, finish_reason: null }] });
    send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
  }
  send({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } });
  res.end('data: [DONE]\n\n');
}).listen(PORT, '127.0.0.1', () => console.error(`fake model on :${PORT}`));
