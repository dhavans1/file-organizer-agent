// Confidential-file rules for the read_file tool. Everything here runs in the
// app (Node) BEFORE a tool result is returned, so withheld or redacted text
// never reaches the model. The harness adds a second redaction pass on the
// read_file result (see CONTENT_GUARDRAILS in organizer.mjs).
//
// Rule 1: a ".env" file, or a file name that contains "api" or "secret",
//         is never read at all.
// Rule 2: API keys and similar secrets in the content are redacted.
// Rule 3: personal / sensitive information (PII) in the content is redacted.
// Any file that matches a rule is "confidential" and is moved to the
// Confidential folder when organizing.

import { open, lstat } from 'node:fs/promises';
import { extname, basename } from 'node:path';

export const CONFIDENTIAL_FOLDER = 'Confidential';
const SCAN_BYTES = 1024 * 1024; // content rules look at the first 1 MB of text-like files

/** Rule 1: decided from the file name alone. Returns a reason, or null. */
export function nameRule(path) {
  const name = basename(path);
  const lower = name.toLowerCase();
  if (extname(lower) === '.env' || lower === '.env' || lower.startsWith('.env.'))
    return 'it is a .env file';
  // Whole words only, so "Capital.pdf" or "rapid.txt" do not match but
  // "my_api_notes.txt", "apiKeys.json", "APIKEY.txt" and "secrets.yml" do.
  const words = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (words.some(w => /^apis?$|^apikeys?$|^secrets?$|^secret/.test(w)))
    return 'its name contains "api" or "secret"';
  return null;
}

// Rule 2: secrets. Each entry: [label, regex]; the matched value is replaced.
const SECRET_RULES = [
  // KEY=value / "api_key": "value" / apiKey: value  (keeps the key name, hides the value)
  ['API key', /\b([A-Za-z0-9_.-]*(?:api[_-]?key|apikey|secret|token|password|passwd|access[_-]?key|private[_-]?key)[A-Za-z0-9_.-]*["']?\s*[:=]\s*["']?)([^\s"',;]{4,})/gi, 2],
  ['API key', /\b(sk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,})/g, 1],
  ['API key', /\b(AKIA[0-9A-Z]{16})\b/g, 1],
  ['API key', /\b(gh[pousr]_[A-Za-z0-9]{30,})\b/g, 1],
  ['API key', /\b(xox[abprs]-[A-Za-z0-9-]{10,})\b/g, 1],
  ['API key', /\b(AIza[0-9A-Za-z_-]{30,})\b/g, 1],
  ['private key', /(-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----)/g, 1],
];

// Rule 3: PII. Labelled fields keep the label and hide the value.
const LABEL = (words) => new RegExp(`\\b((?:${words})\\s*[:=#-]\\s*)([^\\n\\r]{1,80})`, 'gi');
const PII_RULES = [
  ['SSN', /\b(\d{3}-\d{2}-\d{4})\b/g, 1],
  ['SSN', LABEL('ssn|social security(?: number| no\\.?)?'), 2],
  ['account number', LABEL('account(?: number| no\\.?| #)?|acct(?: no\\.?| #)?|iban|routing(?: number)?|sort code'), 2],
  ['card number', /\b((?:\d[ -]?){13,19})\b/g, 1],
  ['name', LABEL('(?:full |first |last |middle |patient |customer |employee )?name'), 2],
  ['age', LABEL('age'), 2],
  ['date of birth', LABEL('date of birth|dob|birth ?date|born'), 2],
  ['address', LABEL('(?:home |street |mailing )?address'), 2],
  ['passport / licence', LABEL("passport(?: number| no\\.?)?|driver'?s? licen[cs]e(?: number| no\\.?)?|tax id|tin|national id"), 2],
  ['email', /\b([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g, 1],
  ['phone', /((?:\+\d{1,3}[ .-]?)?\(?\d{3}\)?[ .-]\d{3}[ .-]\d{4})\b/g, 1],
];

function apply(text, rules) {
  const found = new Set();
  let out = text;
  for (const [label, regex, group] of rules) {
    out = out.replace(regex, (...m) => {
      const value = m[group];
      if (!value || /^\[REDACTED/.test(value)) return m[0];
      if (label === 'card number' && value.replace(/\D/g, '').length < 13) return m[0];
      found.add(label);
      return m[0].replace(value, `[REDACTED ${label.toUpperCase()}]`);
    });
  }
  return { text: out, found: [...found] };
}

/** Rules 2 and 3 on a piece of text. */
export function redact(text) {
  const secrets = apply(text, SECRET_RULES);
  const pii = apply(secrets.text, PII_RULES);
  return { text: pii.text, secrets: secrets.found, pii: pii.found };
}

/** Full classification used by the app before organizing (no model involved). */
export async function classify(absPath, relPath, isTextLike) {
  const byName = nameRule(relPath);
  if (byName) return { confidential: true, reasons: [`not read because ${byName}`] };
  const stat = await lstat(absPath);
  if (!stat.isFile()) return { confidential: false, reasons: [] };
  const handle = await open(absPath, 'r');
  let buffer;
  try { buffer = Buffer.alloc(Math.min(SCAN_BYTES, stat.size)); await handle.read(buffer, 0, buffer.length, 0); }
  finally { await handle.close(); }
  if (!isTextLike(extname(absPath).toLowerCase(), buffer.subarray(0, 4096))) return { confidential: false, reasons: [] };
  const { secrets, pii } = redact(buffer.toString('utf8'));
  const reasons = [];
  if (secrets.length) reasons.push(`contains ${secrets.join(', ')}`);
  if (pii.length) reasons.push(`contains personal information (${pii.join(', ')})`);
  return { confidential: reasons.length > 0, reasons };
}
