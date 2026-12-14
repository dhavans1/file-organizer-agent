// Follows a job's event stream and answers every approval card through the API,
// like a person clicking the buttons. DENY=first denies the first card;
// DENY=confidential denies the first confidential-file card; otherwise all are allowed.
// Usage: node test/approve-all.mjs <port> <jobId> <out.jsonl>
import { appendFileSync } from 'node:fs';
const [port, jobId, out] = process.argv.slice(2);
const base = `http://127.0.0.1:${port}`;
const res = await fetch(`${base}/api/jobs/${jobId}/events`);
const decoder = new TextDecoder();
let buffer = '', first = true, deniedOne = false;
for await (const chunk of res.body) {
  buffer += decoder.decode(chunk, { stream: true });
  let i;
  while ((i = buffer.indexOf('\n\n')) >= 0) {
    const block = buffer.slice(0, i); buffer = buffer.slice(i + 2);
    const line = block.split('\n').find(l => l.startsWith('data: '));
    if (!line) continue;
    const event = JSON.parse(line.slice(6));
    appendFileSync(out, JSON.stringify(event) + '\n');
    if (event.type === 'approval') {
      const deny = (process.env.DENY === 'first' && first) || (process.env.DENY === 'confidential' && event.confidential && !deniedOne);
      if (deny && event.confidential) deniedOne = true;
      const decision = deny ? 'deny' : 'once';
      first = false;
      await fetch(`${base}/api/jobs/${jobId}/approve`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ approvalId: event.approvalId, decision }) });
    }
    if (event.type === 'question') {
      // Pick the second option ("Photos"), as a person choosing a folder name would.
      await fetch(`${base}/api/jobs/${jobId}/answer`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ questionId: event.questionId, answer: event.options[1] ?? event.options[0] }) });
    }
    if (event.type === 'closed') process.exit(0);
  }
}
