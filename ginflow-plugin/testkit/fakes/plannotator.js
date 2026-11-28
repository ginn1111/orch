// Fake `plannotator` (the Inbox command): records `inbox call <action> -` with its stdin JSON.
// $FAKE_DIR/plannotator.json scripts it: { unreachable: true } exits 255 like a dropped SSH connection before anything landed,
// { dropAfterLanding: true } stores a send_message and then exits 255 (the connection dropped after the send landed),
// { refused: true } exits 1, { responses: { <action>: <json> } } sets replies.
// Sent messages live in $FAKE_DIR/inbox.json, one per idempotency key: sending the same key again returns the first message, as the real Inbox does.
import { readFileSync } from 'node:fs';
import { argv, readJson, record, writeJson } from './lib.js';

const script = readJson('plannotator.json', {});
const stdin = argv.at(-1) === '-' ? readFileSync(0, 'utf8') : '';
const input = stdin ? JSON.parse(stdin) : undefined;
record('plannotator', { stdin: input });

const action = argv[2];
if (script.unreachable) process.exit(255);
if (script.refused) process.exit(1);

const reply = (value) => process.stdout.write(JSON.stringify(value) + '\n');

if (action === 'send_message' && !script.responses?.send_message) {
  const inbox = readJson('inbox.json', { messages: [], threads: {} });
  let message = input.idempotency_key && inbox.messages.find((m) => m.idempotency_key === input.idempotency_key);
  const newThread = !message && !inbox.threads[input.thread];
  if (!message) {
    inbox.threads[input.thread] ??= `thr_${Object.keys(inbox.threads).length + 1}`;
    message = { id: `msg_${inbox.messages.length + 1}`, thread: input.thread, thread_id: inbox.threads[input.thread], subject: input.subject, body: input.body, idempotency_key: input.idempotency_key, attachments: input.attachments };
    inbox.messages.push(message);
    writeJson('inbox.json', inbox);
  }
  if (script.dropAfterLanding) process.exit(255);
  reply({ message_id: message.id, thread_id: message.thread_id, new_thread: newThread, cursor: `cur_${message.id}`, url: `http://127.0.0.1:1/inbox/${message.thread_id}` });
} else reply(script.responses?.[action] ?? { ok: true });
