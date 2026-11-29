// Inbox bridge: the only module that talks to the Plannotator Inbox, always through the operator's configured Inbox command
// (`ssh <host> plannotator`, or the local `plannotator`): `<command> inbox call <action> -` with the action's JSON on stdin.
// Exit 0 = ok (one JSON value on stdout), 1 = refused or Inbox off, 2 = bad usage (refused: retrying the same call cannot help),
// anything else (SSH's 255, a timeout, no such command) = unreachable.
// Callers treat every InboxError the same way: change no Task state for that call and retry on the next poll.
//
// `createInbox(config, env)` gives `{ call(action, payload), postBlockedRun(request) }`;
// `call` is the generic action (`read_thread`, `resolve_message`, ...) and returns the parsed JSON reply.
import { spawnSync } from 'node:child_process';

export class InboxError extends Error {}
export class InboxUnreachable extends InboxError {}
export class InboxRefused extends InboxError {}

const CALL_TIMEOUT_MS = 60_000;

/** The one spelling of every choice a Decision Maker can pick. A Human Decision (`task.decision.choice`) is one of these names. */
export const CHOICE = Object.freeze({ narrow: 'narrow', manual: 'manual', abandon: 'abandon', dropDependency: 'dropDependency', followUp: 'followUp' });

/** The labels of the choices, by name: those offered by a Blocked Run that has no Decision Boundary question (narrow, manual, abandon) and by an abandoned dependency (abandon, dropDependency, followUp). Answers are matched against these labels. */
export const CHOICES = Object.freeze({
  [CHOICE.narrow]: 'Narrow the spec',
  [CHOICE.manual]: 'Fix it manually',
  [CHOICE.abandon]: 'Abandon',
  [CHOICE.dropDependency]: 'Drop dependency',
  [CHOICE.followUp]: 'Follow-up',
});

/** The choices of a `dependency_abandoned` Blocked Run: abandon this Task too, remove the abandoned dependency, or defer its work to a Follow-up Spec. */
export const DEPENDENCY_ABANDONED_CHOICES = [CHOICES.abandon, CHOICES.dropDependency, CHOICES.followUp];

/**
 * A question's state as the Inbox words it, normalised to `open`, `picked_unsent` ("picked, not sent"), `sent`, `closed` or `other`.
 * The one place that decides what counts as an answer: only `sent` is one. The plugin and the integration check both use it.
 */
export function questionState(raw) {
  const text = String(raw).trim().toLowerCase();
  if (/picked/.test(text) && /not sent|unsent/.test(text)) return 'picked_unsent';
  if (text === 'picked') return 'picked_unsent';
  if (/^(sent|answered)/.test(text)) return 'sent';
  if (/^open/.test(text)) return 'open';
  if (/^(closed|replaced|skipped)/.test(text)) return 'closed';
  return 'other';
}

/**
 * Run an Inbox call `fn`: `{ value }`, or null when the Inbox is unreachable or refuses (logged as `who: message; retry`, nothing changed).
 * Anything that is not an InboxError is a bug and propagates.
 */
export function attemptInbox(log, who, retry, fn) {
  try {
    return { value: fn() };
  } catch (error) {
    if (!(error instanceof InboxError)) throw error;
    log(`${who}: ${error.message}; ${retry}`);
    return null;
  }
}

export const threadName = ({ slug, taskId }) => `ginflow/${slug}/${taskId}`;

/** Built from the spec revision, the task ID and the commit with the Blocked Run's attempt number, so a retried send reuses it and the Inbox posts once. */
export const idempotencyKey = ({ specRevision, taskId, idempotencyCommit }) => `${specRevision}/${taskId}/${idempotencyCommit}`;

/** Split a command line into words; single or double quotes group words. No other shell syntax is interpreted. */
export function splitCommand(text) {
  const words = [];
  let word = null;
  let quote = null;
  for (const c of text) {
    if (quote) {
      if (c === quote) quote = null;
      else word += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      word ??= '';
    } else if (/\s/.test(c)) {
      if (word !== null) words.push(word);
      word = null;
    } else word = (word ?? '') + c;
  }
  if (word !== null) words.push(word);
  return words;
}

const oneLine = (text) => String(text).replace(/\s*\n\s*/g, ' ').trim();
const fence = (text) => '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)));

function questionBlock({ prompt, choices = [] }, { slug, taskId, published }) {
  return [
    ':::question',
    oneLine(prompt),
    '',
    `Stopped: Task ${taskId} cannot go on until this is answered`,
    published
      ? `Stakes: Task ${taskId} of spec ${slug} is held, and so is every Task stacked on it; its task PR stays open without \`ready_to_merge\`.`
      : `Stakes: Task ${taskId} of spec ${slug} stays a Blocked Run; nothing is pushed or opened on GitHub meanwhile.`,
    ...(choices.length ? ['', ...choices.map((c) => `- [ ] ${oneLine(c)}`)] : []),
    ':::',
  ].join('\n');
}

/**
 * The Inbox message for a Blocked Run: a summary, the findings (defects or conflicting branches), one question per open
 * Decision Boundary (or the standard three-choice question when there is none), then the patch as a fenced `diff` block.
 * `questions` is `[{ prompt, choices? }]`; `patch` is omitted from the body when empty (a dependency merge that never produced a base).
 */
export function renderBlockedRun({ slug, taskId, title, summary, findings = [], questions = [], patch = '', published = false }) {
  const asked = questions.length
    ? questions
    : [{ prompt: `How should Task ${taskId} (${title}) go on?`, choices: [CHOICES.narrow, CHOICES.manual, CHOICES.abandon] }];
  const parts = [`${summary}\n\n${published ? 'The task pull request stays open; `ready_to_merge` was removed.' : 'Nothing was pushed and no pull request was opened.'}`];
  if (findings.length) parts.push(findings.map((f) => `- ${oneLine(f)}`).join('\n'));
  parts.push(...asked.map((q) => questionBlock(q, { slug, taskId, published })));
  if (patch.trim()) {
    const f = fence(patch);
    parts.push(`Patch:\n\n${f}diff\n${patch.replace(/\n$/, '')}\n${f}`);
  }
  return { subject: `${slug}/${taskId}: ${title} needs a decision`, body: parts.join('\n\n') };
}

export function createInbox(config, env) {
  const command = splitCommand(config.inboxCommand);
  const inbox = {
    /** Run one Inbox action; returns its parsed JSON reply, throws InboxUnreachable or InboxRefused. */
    call(action, payload) {
      const [cmd, ...head] = command;
      const r = spawnSync(cmd, [...head, 'inbox', 'call', action, '-'], { input: JSON.stringify(payload), env, encoding: 'utf8', timeout: CALL_TIMEOUT_MS });
      if (r.error) throw new InboxUnreachable(`Inbox command ${cmd}: ${r.error.message}`);
      if (r.status === 1) throw new InboxRefused(`Inbox refused ${action}: ${(r.stderr || r.stdout).trim()}`);
      if (r.status === 2) throw new InboxRefused(`Inbox rejected ${action} as bad usage: ${(r.stderr || r.stdout).trim()}`);
      if (r.status !== 0) throw new InboxUnreachable(`Inbox unreachable (${cmd} exited ${r.status ?? r.signal}) during ${action}`);
      try {
        return JSON.parse(r.stdout);
      } catch {
        throw new InboxRefused(`Inbox ${action} replied with something that is not JSON`);
      }
    },
    /**
     * Post one Blocked Run to its Task's thread `ginflow/{slug}/{task_id}`. Safe to repeat: the idempotency key is
     * (spec revision, task ID, commit with attempt), so a send that landed before its connection dropped is not posted twice.
     * @returns {{ threadId: string, messageId: string, cursor: string | null }} `cursor` marks the thread as of this message (read it back with `after`)
     */
    postBlockedRun({ slug, taskId, specRevision, idempotencyCommit, ...message }) {
      const { subject, body } = renderBlockedRun({ slug, taskId, ...message });
      const reply = inbox.call('send_message', { thread: threadName({ slug, taskId }), subject, body, idempotency_key: idempotencyKey({ specRevision, taskId, idempotencyCommit }) });
      if (!reply?.message_id || !reply?.thread_id) throw new InboxRefused('Inbox send_message did not return a message and thread id');
      return { threadId: reply.thread_id, messageId: reply.message_id, cursor: reply.cursor ?? null };
    },
    /**
     * Resolve a Task's Inbox thread. Plannotator resolves by message, so this names the latest Blocked Run message (`task.inboxMessageId`),
     * never the thread id. A Task that never had a Blocked Run has nothing to resolve.
     */
    resolveThread(task) {
      if (task.inboxMessageId) inbox.call('resolve_message', { message_id: task.inboxMessageId });
    },
  };
  return inbox;
}
