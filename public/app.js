// Browser UI. Everything from the server is rendered with textContent, never as HTML.
const $ = id => document.getElementById(id);
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };

const ORGANIZE_STEPS = [
  ['read', '1. Read the folder'],
  ['snapshot', '2. Save structure snapshot'],
  ['flatten', '3. Flatten files to the top level'],
  ['cleanup', '4. Remove empty sub-folders'],
  ['confidential', '5. Find confidential files'],
  ['organize', '6. Analyze and organize'],
];
const REVERT_STEPS = [['revert', 'Restore original structure']];

const state = { job: null, source: null, toolCount: 0, calls: new Map(), agentNode: null, revertArmed: false, latestSnapshot: null, status: null };

async function api(path, body) {
  const res = await fetch(path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function notice(text, kind = 'error') {
  const n = $('notice');
  n.hidden = !text; n.textContent = text || ''; n.className = `notice ${kind === 'info' ? 'info' : ''}`;
}

function renderSteps(steps) {
  const list = $('steps'); list.replaceChildren();
  for (const [id, title] of steps) {
    const li = el('li'); li.dataset.step = id;
    li.append(el('span', 'dot'), el('span', null, title));
    list.append(li);
  }
}
function setStep(id, status) {
  const li = document.querySelector(`#steps li[data-step="${id}"]`);
  if (!li) return;
  li.className = status;
  li.querySelector('.dot').textContent = status === 'done' ? '✓' : status === 'failed' ? '!' : '';
}

function feed(node) {
  const f = $('feed');
  f.querySelector('.empty')?.remove();
  const stick = f.scrollTop + f.clientHeight >= f.scrollHeight - 40;
  f.append(node);
  if (stick) f.scrollTop = f.scrollHeight;
  return node;
}

function shortArgs(tool, args) {
  if (!args || typeof args !== 'object') return args ? String(args) : '';
  if (args.from && args.to) return `${args.from}  →  ${args.to}`;
  if (args.path != null) return args.path + (args.recursive ? '  (recursive)' : '');
  if (args.folder) return args.folder;
  return JSON.stringify(args);
}

function shortResult(tool, result) {
  if (result == null) return 'done';
  if (typeof result === 'string') return result.length > 300 ? result.slice(0, 300) + '…' : result;
  if (result.entries) return `${result.entries.length} entr${result.entries.length === 1 ? 'y' : 'ies'} found`;
  if (result.moved) return `moved to ${result.moved.to}`;
  if ('alreadyExisted' in result) return result.alreadyExisted ? 'folder already existed' : 'folder created';
  if (result.removed) return 'empty folder removed' + (result.archivedMetadata?.length ? ` (system file ${result.archivedMetadata.join(', ')} archived, not deleted)` : '');
  if (result.file && result.items != null) return `saved ${result.items} items / ${result.folders} folders to ${result.file}`;
  if (result.kind) return [result.kind, result.contentHint, result.pdfTitle && `title “${result.pdfTitle}”`, `${result.sizeBytes} bytes`, result.textPreview && 'text preview read'].filter(Boolean).join(' · ');
  return JSON.stringify(result).slice(0, 300);
}

function toolNode(event) {
  const node = el('div', 'ev tool');
  node.append(el('span', 'tag', 'tool'), el('span', 'tool-name', event.tool), document.createTextNode('  '), el('span', 'args', shortArgs(event.tool, event.args)));
  return node;
}

function handle(event) {
  switch (event.type) {
    case 'job':
      renderSteps(event.kind === 'revert' ? REVERT_STEPS : ORGANIZE_STEPS);
      break;
    case 'phase':
      if (event.status === 'running') { feed(el('div', 'ev phase', event.title)); state.agentNode = null; }
      setStep(event.phase, event.status);
      break;
    case 'step':
      feed(el('div', `ev ${event.level === 'warn' ? 'warn' : ''}`, event.text));
      break;
    case 'thinking':
      break;
    case 'tool_call': {
      state.toolCount++;
      $('counter').textContent = `${state.toolCount} tool call${state.toolCount === 1 ? '' : 's'}`;
      const node = feed(toolNode(event));
      state.calls.set(event.callId, { node, tool: event.tool });
      if (event.done) node.classList.add('ok');
      state.agentNode = null;
      break;
    }
    case 'tool_result': {
      const call = state.calls.get(event.callId);
      const node = call?.node ?? feed(toolNode({ tool: 'tool', args: null }));
      node.classList.add(event.ok ? 'ok' : 'err');
      node.append(el('span', `result ${event.ok ? '' : 'err'}`, event.ok ? shortResult(call?.tool, event.result) : `Error: ${event.error}`));
      break;
    }
    case 'guardrail': {
      const node = feed(el('div', 'ev guard'));
      node.append(el('span', 'tag', 'guardrail blocked'), el('span', 'tool-name', event.tool), document.createTextNode('  '),
        el('span', 'args', shortArgs(event.tool, event.args)), el('span', 'result err', event.reason));
      break;
    }
    case 'approval': {
      const node = feed(el('div', 'ev approval'));
      node.dataset.approval = event.approvalId;
      if (event.confidential) node.classList.add('confidential');
      node.append(el('span', 'tag', event.confidential ? 'confidential file: approve move' : 'approval needed'), el('span', 'tool-name', event.tool), document.createTextNode('  '),
        el('span', 'args', shortArgs(event.tool, event.args)));
      if (event.reasons?.length) node.append(el('div', 'muted small', `Why it is confidential: ${event.reasons.join('; ')}`));
      const buttons = el('div', 'approval-buttons');
      // Confidential moves are approved one by one: no "Allow all".
      const choices = event.confidential
        ? [['Allow move to Confidential', 'once', 'primary'], ['Deny (leave it where it is)', 'deny', 'ghost']]
        : [['Allow', 'once', 'primary'], ['Allow all ' + event.tool + ' this run', 'session', 'secondary'], ['Deny', 'deny', 'ghost']];
      for (const [label, decision, cls] of choices) {
        const b = el('button', cls, label);
        b.addEventListener('click', () => {
          buttons.querySelectorAll('button').forEach(x => { x.disabled = true; });
          api(`/api/jobs/${state.job.id}/approve`, { approvalId: event.approvalId, decision }).catch(error => notice(error.message));
        });
        buttons.append(b);
      }
      node.append(buttons);
      break;
    }
    case 'question': {
      const node = feed(el('div', 'ev approval question'));
      node.dataset.question = event.questionId;
      node.append(el('span', 'tag', 'your choice'), el('span', null, event.question));
      const buttons = el('div', 'approval-buttons');
      const answer = text => {
        buttons.querySelectorAll('button').forEach(x => { x.disabled = true; });
        api(`/api/jobs/${state.job.id}/answer`, { questionId: event.questionId, answer: text }).catch(error => notice(error.message));
      };
      event.options.forEach((option, i) => {
        const b = el('button', i === 0 ? 'primary' : 'secondary', option);
        b.addEventListener('click', () => answer(option));
        buttons.append(b);
      });
      node.append(buttons, el('div', 'muted small', 'Your choice is remembered for future runs.'));
      break;
    }
    case 'question_answered': {
      const node = document.querySelector(`[data-question="${CSS.escape(event.questionId)}"]`);
      if (node) { node.querySelector('.approval-buttons')?.remove(); node.append(el('span', 'result', `you chose “${event.answer}”`)); }
      break;
    }
    case 'approval_resolved': {
      const node = document.querySelector(`[data-approval="${CSS.escape(event.approvalId)}"]`);
      if (node) {
        node.querySelector('.approval-buttons')?.remove();
        node.append(el('span', `result ${event.decision === 'deny' ? 'err' : ''}`,
          event.decision === 'deny' ? 'denied' : event.decision === 'session' ? 'allowed for the rest of this run (except confidential files)' : 'allowed once'));
      }
      break;
    }
    case 'agent_text_reset': state.agentNode = null; break;
    case 'agent_text':
      if (!state.agentNode) { state.agentNode = feed(el('div', 'ev agent')); }
      state.agentNode.textContent = event.text;
      break;
    case 'check':
      feed(el('div', `ev check ${event.ok ? 'ok' : 'bad'}`, (event.ok ? '✓ ' : '⚠ ') + event.text));
      break;
    case 'snapshot':
      showSnapshot(event.file);
      break;
    case 'done': {
      feed(el('div', 'ev done', event.summary));
      const box = $('summary'); box.hidden = false; box.replaceChildren(el('strong', null, event.summary));
      if (event.folders && Object.keys(event.folders).length) {
        const ul = el('ul');
        for (const [name, count] of Object.entries(event.folders).sort((a, b) => b[1] - a[1])) ul.append(el('li', null, `${name} (${count})`));
        box.append(ul);
      }
      if (event.skipped?.length) box.append(el('p', 'muted small', `Left in place (downloads still in progress): ${event.skipped.join(', ')}`));
      if (event.leftAtTop?.length) box.append(el('p', 'muted small', `Still at the top level: ${event.leftAtTop.join(', ')}`));
      break;
    }
    case 'error':
      feed(el('div', 'ev error', event.text));
      if (event.snapshotFile) feed(el('div', 'ev', 'A snapshot was saved before any change, so you can use Revert to restore the original structure.'));
      break;
    case 'closed':
      finishJob();
      break;
  }
}

function showSnapshot(file) {
  const info = $('snapshotInfo');
  info.hidden = false;
  info.replaceChildren(document.createTextNode('Snapshot of the original structure: '), el('code', null, file));
}

function setRunning(running) {
  $('organize').disabled = running;
  $('directory').disabled = running;
  $('browse').disabled = running;
  $('approveChanges').disabled = running;
  $('stop').hidden = !running;
  $('revert').disabled = running || !state.latestSnapshot;
}

function finishJob() {
  state.source?.close();
  state.source = null;
  state.job = null;
  setRunning(false);
  refreshSnapshots();
}

function follow(job) {
  state.job = job;
  state.toolCount = 0;
  state.calls.clear();
  state.agentNode = null;
  $('feed').replaceChildren();
  $('summary').hidden = true;
  $('counter').textContent = '';
  setRunning(true);
  const source = new EventSource(`/api/jobs/${job.id}/events`);
  state.source = source;
  source.onmessage = message => handle(JSON.parse(message.data));
}

async function refreshSnapshots() {
  try {
    const { snapshots } = await api(`/api/snapshots?directory=${encodeURIComponent($('directory').value)}`);
    state.latestSnapshot = snapshots.find(s => !s.reverted) ?? null;
  } catch { state.latestSnapshot = null; }
  disarmRevert();
  $('revert').disabled = !!state.job || !state.latestSnapshot;
  $('revert').title = state.latestSnapshot
    ? `Restore the structure saved on ${new Date(state.latestSnapshot.createdAt).toLocaleString()}`
    : 'Available after a run has saved a snapshot';
  if (state.latestSnapshot && !state.job) showSnapshot(state.latestSnapshot.file);
}

function disarmRevert() { state.revertArmed = false; $('revert').classList.remove('armed'); $('revert').textContent = 'Revert'; }

$('organize').addEventListener('click', async () => {
  notice('');
  try { follow(await api('/api/organize', { directory: $('directory').value, approveChanges: $('approveChanges').checked })); }
  catch (error) { notice(error.message); setRunning(false); }
});

$('browse').addEventListener('click', async () => {
  notice('');
  $('browse').disabled = true;
  try {
    const { path, cancelled } = await api('/api/choose-folder', { start: $('directory').value });
    if (path) { $('directory').value = path; await refreshSnapshots(); }
    else if (!cancelled) notice('No folder was chosen.', 'info');
  } catch (error) { notice(error.message); }
  finally { $('browse').disabled = !!state.job; }
});

$('stop').addEventListener('click', async () => {
  if (state.job) await api(`/api/jobs/${state.job.id}/stop`, {}).catch(() => {});
});

$('revert').addEventListener('click', async () => {
  if (!state.latestSnapshot) return;
  if (!state.revertArmed) {
    state.revertArmed = true;
    $('revert').classList.add('armed');
    $('revert').textContent = 'Click again to revert';
    setTimeout(disarmRevert, 5000);
    return;
  }
  disarmRevert();
  notice('');
  try { follow(await api('/api/revert', { snapshotFile: state.latestSnapshot.file })); }
  catch (error) { notice(error.message); }
});

$('directory').addEventListener('change', refreshSnapshots);

(async function init() {
  const status = await api('/api/status');
  $('directory').value = status.defaultDirectory;
  const badge = $('model');
  badge.textContent = `${status.model.provider} · ${status.model.model}`;
  if (!status.model.keyConfigured) { badge.classList.add('bad'); notice(`No API key found. Add ${status.model.keyEnv} to the .env file and restart.`); }
  if (!status.defaultDirectoryExists) notice(`Default folder ${status.defaultDirectory} was not found; enter a folder path.`, 'info');
  renderSteps(ORGANIZE_STEPS);
  if (status.active && status.active.status === 'running') follow(status.active);
  else await refreshSnapshots();
})();
