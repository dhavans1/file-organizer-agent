// Harness-level guardrail. Registered with Harness.start({ hooks }) so the Rust
// harness asks this callback before EVERY tool call and refuses the call when it
// returns "block". The model only receives the feedback text.
//
// Rules:
//  1. No-delete: any tool whose name suggests deleting/erasing a file is refused,
//     and so is any tool that is not one of the five registered file tools.
//  2. Snapshot first: no change to the folder is allowed until the structure
//     snapshot has been written to disk (so Revert is always possible).
//  3. Phase scope: each step of the job only gets the tools it needs, e.g. the
//     flatten step may only move files to the top level.
//  4. Memory and questions (SDK built-ins): memory can be searched any time,
//     but only folder-name preferences are saved, only in the organize step,
//     never with secrets or personal data, and nothing is ever forgotten by the
//     agent. Questions offer 2-3 options and are capped per run.
// The file tools and the fs tripwire (fs-guard.mjs) enforce no-delete again.

import { hook } from '@openworkerai/harness-sdk';
import { ALL_TOOLS, TOOL_NAMES } from './file-tools.mjs';
import { CONFIDENTIAL_FOLDER, redact } from './confidential.mjs';

// SDK built-in tools this app enables (names as the harness reports them).
export const BUILTIN = { search: 'memory_search', read: 'memory_read', remember: 'memory_remember',
  update: 'memory_update', forget: 'memory_forget', ask: 'ask_user' };
export const MAX_QUESTIONS = 5;
const MEMORY_READS = [BUILTIN.search, BUILTIN.read];

const DELETE_WORDS = /(delete|unlink|erase|remove_file|rm_file|trash|destroy|purge|wipe|shred|truncate|overwrite)/i;
const MUTATING = new Set([TOOL_NAMES.mkdir, TOOL_NAMES.rmdir, TOOL_NAMES.move]);

export const PHASE_TOOLS = {
  read: [TOOL_NAMES.list, TOOL_NAMES.read, ...MEMORY_READS],
  flatten: [TOOL_NAMES.list, TOOL_NAMES.move, ...MEMORY_READS],
  cleanup: [TOOL_NAMES.list, TOOL_NAMES.rmdir, ...MEMORY_READS],
  organize: [TOOL_NAMES.list, TOOL_NAMES.read, TOOL_NAMES.mkdir, TOOL_NAMES.move, ...MEMORY_READS,
    BUILTIN.remember, BUILTIN.update, BUILTIN.ask],
};

const normalize = name => String(name ?? '').replace('__', '.');
const depth = path => String(path ?? '').split('/').filter(p => p && p !== '.').length;

/** Pure policy check, exported for tests. Returns null to allow or a reason to block. */
export function checkToolCall(job, toolName, args = {}) {
  const tool = normalize(toolName);
  if (tool === BUILTIN.forget) return 'Saved preferences are not removed by the agent. If a preference is out of date, update it with memory_update.';
  if (DELETE_WORDS.test(tool)) return 'Deleting files is never allowed in this app. Move the file into a folder instead.';
  if (!ALL_TOOLS.includes(tool) && !Object.values(BUILTIN).includes(tool))
    return `Unknown tool "${tool}". Only the five file tools, memory search/save and ask_user are available.`;
  if (!job) return 'No organize job is running.';
  if (MUTATING.has(tool) && !job.snapshotSaved) return 'The folder structure snapshot has not been saved yet, so no changes are allowed.';
  const allowed = PHASE_TOOLS[job.phase] ?? [];
  if (!allowed.includes(tool)) return `"${tool}" is not available during the "${job.phase}" step. Allowed now: ${allowed.join(', ')}.`;
  if (job.phase === 'flatten' && tool === TOOL_NAMES.move && depth(args.to) !== 1)
    return 'During flattening, files may only be moved to the top level of the folder (a destination with no "/").';
  if (job.phase === 'organize' && tool === TOOL_NAMES.move && depth(args.to) < 2)
    return 'Every file must end up inside a sub-folder; the destination must look like "Category/file.ext".';
  if (job.phase === 'organize' && tool === TOOL_NAMES.move && job.confidentialPaths) {
    const from = String(args.from ?? '').replace(/^\.\//, '');
    const to = String(args.to ?? '');
    const intoConfidential = to.split('/')[0] === CONFIDENTIAL_FOLDER;
    if (job.confidentialPaths.has(from) && !(intoConfidential && depth(to) === 2))
      return `"${from}" is confidential. Move it to "${CONFIDENTIAL_FOLDER}/<file name>".`;
    if (!job.confidentialPaths.has(from) && intoConfidential)
      return `Only confidential files go in "${CONFIDENTIAL_FOLDER}". Put "${from}" in another folder.`;
  }
  if (tool === BUILTIN.remember || tool === BUILTIN.update) {
    const text = `${args.summary ?? ''}\n${args.content ?? ''}`;
    if (!/folder/i.test(text)) return 'Only folder-naming preferences may be saved to memory.';
    const { secrets, pii } = redact(text);
    if (secrets.length || pii.length) return 'Keep keys, passwords and personal information out of memory. Save only the folder-name preference.';
  }
  if (tool === BUILTIN.ask) {
    const options = Array.isArray(args.options) ? args.options : [];
    if (options.length < 2 || options.length > 3) return 'Offer the user 2 or 3 folder-name options.';
    if ((job.questionsAsked ?? 0) >= MAX_QUESTIONS) return `You have already asked ${MAX_QUESTIONS} questions in this run. Decide the remaining names yourself.`;
  }
  if (job.phase === 'organize' && tool === TOOL_NAMES.mkdir && depth(args.path) > 2)
    return 'Keep the structure shallow: at most two folder levels (e.g. "Documents/Invoices").';
  return null;
}

export function guardrailHooks(getJob, onBlocked = () => {}) {
  return [hook.beforeTool({
    name: 'file-organizer-no-delete',
    version: '1',
    timeoutMs: 5000,
    run(context) {
      const job = getJob(context.sessionId);
      const args = context.arguments && typeof context.arguments === 'object' ? context.arguments : {};
      const reason = checkToolCall(job, context.tool, args);
      if (!reason) return { action: 'allow' };
      onBlocked({ sessionId: context.sessionId, callId: context.callId, tool: context.tool, args, reason });
      return { action: 'block', code: 'file_organizer_policy', feedbackToModel: `Blocked by guardrail: ${reason}` };
    },
  })];
}
