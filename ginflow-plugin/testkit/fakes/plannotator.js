// Fake `plannotator` (the Inbox command): records `inbox call <action> -` with its stdin JSON.
// $FAKE_DIR/plannotator.json scripts it: { unreachable: true } exits 255 like a dropped SSH connection before anything landed,
// { dropAfterLanding: true } stores a send_message and then exits 255 (the connection dropped after the send landed),
// { refused: true } exits 1, { badUsage: true } exits 2, { responses: { <action>: <json> } } sets replies.
// Sent messages live in $FAKE_DIR/inbox.json, one per idempotency key: sending the same key again returns the first message, as the real Inbox does.
// Each `:::question` block of a sent message becomes a question { key, q, prompt, choices, state: 'open', answer: null }; a test plays the
// Decision Maker with `world.answer()` (state `picked` or `sent`). `read_thread` answers as the real one does: `{ thread: { messages,
// open_questions }, cursor }`. `after` (a cursor `cur_<message id>`) keeps only later messages; `message_id` adds that message in full;
// `open_questions` always covers the whole thread. `resolve_message` marks the thread of that message resolved; an unknown message id is refused (exit 1), as a thread id would be.
import { readFileSync } from 'node:fs';
import { argv, readJson, record, writeJson } from './lib.js';

const script = readJson('plannotator.json', {});
const stdin = argv.at(-1) === '-' ? readFileSync(0, 'utf8') : '';
const input = stdin ? JSON.parse(stdin) : undefined;
record('plannotator', { stdin: input });

const action = argv[2];
if (script.unreachable) process.exit(255);
if (script.refused) process.exit(1);
if (script.badUsage) process.exit(2);

const reply = (value) => process.stdout.write(JSON.stringify(value) + '\n');

/** The `:::question` blocks of a message body: the prompt is the first line, choices are `- [ ] label` lines. */
const parseQuestions = (body) =>
  [...body.matchAll(/^:::question\n([\s\S]*?)^:::$/gm)].map(([, block], i) => ({
    key: `q-${i + 1}`,
    q: i + 1,
    kind: 'question',
    prompt: block.split('\n')[0],
    choices: [...block.matchAll(/^- \[ \] (.*)$/gm)].map((m) => m[1]),
    state: 'open',
    answer: null,
  }));

if (action === 'send_message' && !script.responses?.send_message) {
  const inbox = readJson('inbox.json', { messages: [], threads: {} });
  let message = input.idempotency_key && inbox.messages.find((m) => m.idempotency_key === input.idempotency_key);
  const newThread = !message && !inbox.threads[input.thread];
  if (!message) {
    inbox.threads[input.thread] ??= `thr_${Object.keys(inbox.threads).length + 1}`;
    message = { id: `msg_${inbox.messages.length + 1}`, thread: input.thread, thread_id: inbox.threads[input.thread], subject: input.subject, body: input.body, idempotency_key: input.idempotency_key, attachments: input.attachments, questions: parseQuestions(input.body) };
    inbox.messages.push(message);
    writeJson('inbox.json', inbox);
  }
  if (script.dropAfterLanding) process.exit(255);
  reply({ message_id: message.id, thread_id: message.thread_id, new_thread: newThread, cursor: `cur_${message.id}`, url: `http://127.0.0.1:1/inbox/${message.thread_id}` });
} else if (action === 'read_thread' && !script.responses?.read_thread) {
  const inbox = readJson('inbox.json', { messages: [], threads: {} });
  const messages = inbox.messages.filter((m) => m.thread_id === input.thread_id);
  const waiting = messages.flatMap((m) => m.questions.filter((q) => ['open', 'picked'].includes(q.state)).map((q) => ({ message_id: m.id, ...q, answer: undefined })));
  // After a cursor: only later messages (none after an unknown cursor). The message named by `message_id` is always shown.
  const from = input.after ? (messages.findIndex((m) => `cur_${m.id}` === input.after) + 1 || messages.length) : 0;
  const shown = messages.filter((m, i) => i >= from || m.id === input.message_id);
  reply({ thread: { thread_id: input.thread_id, resolved_at: inbox.resolved?.includes(input.thread_id) ? 'now' : null, message_count: messages.length, open_questions: waiting, messages: shown.map(({ idempotency_key, ...m }) => ({ ...m, author: { kind: 'agent' } })) }, cursor: `cur_${messages.at(-1)?.id ?? 'msg_0'}` });
} else if (action === 'resolve_message' && !script.responses?.resolve_message) {
  const inbox = readJson('inbox.json', { messages: [], threads: {} });
  const message = inbox.messages.find((m) => m.id === input.message_id);
  if (!message) {
    process.stderr.write(`no message ${input.message_id}\n`);
    process.exit(1);
  }
  inbox.resolved = [...new Set([...(inbox.resolved ?? []), message.thread_id])];
  writeJson('inbox.json', inbox);
  reply({ ok: true });
} else reply(script.responses?.[action] ?? { ok: true });
