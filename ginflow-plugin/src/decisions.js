// Human Decisions: reads a Blocked Run's Inbox thread and applies the answer exactly once.
//   blocked     read_thread each poll from the thread's last cursor; act only when every question of the Blocked Run message is answered AND sent
//               (open, picked-but-unsent, skipped or closed questions, and replies that answer nothing, trigger nothing).
//               Acting flips the phase in one saved step, so one answered message is applied at most once.
//   reconciling the Scribe runs as a CAO step on the Task branch; its commit is checked, then the Task restarts at implementation.
//               Whether the answers narrow the work or add scope is the Scribe's call (`.ginflow/prompts/scribe.md`): the plugin
//               only enforces that the Scribe changes nothing outside `docs/shaped/`, that a Follow-up Spec stays a draft and that the
//               current spec stays a valid Task Graph. A commit that breaks this is reset; after three, the Task is a Blocked Run (`scribe_failed`).
//   manual      the human fixes the Task in its worktree (keybinding: `attach.js`); a new commit on the branch runs the Review Gate again.
//   abandoning  resolve the thread, remove the worktree, delete the unpublished branch; then `abandoned`, which dependents never leave WAITING for.
// Every Inbox failure changes nothing and is retried on the next poll.
import { advanceStep, describeStep } from './cao.js';
import { blockWithoutPatch, nextBlockSeq, startBlockedRun } from './blocked-run.js';
import { CHOICES, InboxError, questionState } from './inbox.js';
import { cleanUp, closeWorkspace, removeWorktree } from './cleanup.js';
import { restartReviewLoop } from './phase.js';
import { taskKey } from './stacker.js';
import { reportTaskState } from './status.js';
import { readTaskGraph } from './task-graph.js';
import { parseFrontmatter } from './yaml.js';

/** A choice label as matched against the standard choices: case and surrounding space do not count. */
const normalizeChoice = (text) => String(text).trim().toLowerCase();
const answerText = (a) => [(a.selected ?? []).join('; '), a.other, a.text, a.note].filter(Boolean).join(' - ');

/**
 * The answered questions of the Task's Blocked Run message, or null while it must not be acted on. The thread is read from its last cursor
 * (`after`; the cursor `send_message` returned, then each read's), with the Blocked Run message itself always in full (`message_id`), so an
 * answer given to it later is still seen. The reply lists every question still waiting (`open_questions`: open, or picked but not sent);
 * the message's own questions come with the message (`thread.messages`), or, in the older reply shape, among `thread.questions`.
 * Only a `sent` answer counts: a skipped or closed question is not an answer.
 */
function readAnswers(ctx, task) {
  const id = task.blocked.messageId;
  const reply = ctx.inbox.call('read_thread', { thread_id: task.inboxThreadId, message_id: id, ...(task.blocked.cursor ? { after: task.blocked.cursor } : {}), format: 'full' });
  const { thread } = reply;
  if (reply.cursor && reply.cursor !== task.blocked.cursor) {
    task.blocked.cursor = reply.cursor;
    ctx.save();
  }
  if ((thread?.open_questions ?? []).some((q) => q.message_id === id)) return null;
  const message = (thread?.messages ?? []).find((m) => m.id === id);
  const questions = message?.questions ?? (thread?.questions ?? []).filter((q) => q.message_id === id);
  const sent = questions.filter((q) => questionState(q.state) === 'sent' && q.answer && !q.answer.skipped);
  return sent.length > 0 ? sent : null;
}

/** Look for a sent answer to the Task's Blocked Run; when there is one, record the decision and move the Task into its phase. */
function checkDecision(ctx, task) {
  const key = taskKey(task.slug, task.taskId);
  let questions;
  try {
    questions = readAnswers(ctx, task);
  } catch (error) {
    if (!(error instanceof InboxError)) throw error;
    ctx.log(`${key}: ${error.message}; the thread will be read again on the next poll`);
    return false;
  }
  if (!questions) return false;
  const picked = questions.flatMap((q) => q.answer.selected ?? []).map(normalizeChoice);
  const choice = picked.includes(normalizeChoice(CHOICES.abandon)) ? 'abandon' : picked.includes(normalizeChoice(CHOICES.manual)) ? 'manual' : 'reconcile';
  task.decision = {
    messageId: task.blocked.messageId,
    choice,
    findings: task.blocked.findings ?? [],
    answers: questions.map((q) => ({ prompt: q.prompt ?? q.q ?? '', answer: answerText(q.answer) })),
    headBefore: ctx.g.revParse(task.branch),
  };
  delete task.blocked;
  task.phase = { abandon: 'abandoning', manual: 'manual', reconcile: 'reconciling' }[choice];
  ctx.save();
  ctx.log(`${key}: Human Decision on ${task.decision.messageId}: ${choice}`);
  reportTaskState(ctx, task); // RECONCILING from the moment the decision is taken
  return true;
}

/** Why the Scribe's commit is not acceptable, or null. */
function scribeProblem(ctx, task) {
  const { headBefore } = task.decision;
  const handoff = ctx.state.handoffs[task.handoffKey];
  const head = ctx.g.revParse(task.branch);
  if (head === headBefore) return 'it made no commit';
  const outside = ctx.g.lines('diff', '--name-only', `${headBefore}..${head}`).filter((path) => !path.startsWith('docs/shaped/'));
  if (outside.length > 0) return `it changed files outside docs/shaped: ${outside.join(', ')}`;
  const changed = ctx.g
    .lines('diff', '--no-renames', '--name-status', `${headBefore}..${head}`, '--', 'docs/shaped')
    .map((line) => line.split('\t'))
    .map(([status, path]) => ({ status, path }));
  if (changed.length === 0) return 'it changed nothing under docs/shaped';
  for (const { status, path } of changed) {
    if (path === handoff.path) {
      const graph = status === 'D' ? { ok: false, reason: 'the spec was deleted' } : readTaskGraph(ctx.g.show(head, path));
      if (!graph.ok) return `the spec is no longer a valid Task Graph: ${graph.reason}`;
      if (graph.spec.slug !== task.slug || !graph.spec.tasks.some((t) => t.id === task.taskId)) return 'the spec lost its slug or this Task';
    } else if (parseFrontmatter(ctx.g.show(head, path) ?? '')?.data.status !== 'draft') {
      return `${path} is not a draft: a Follow-up Spec stays \`status: draft\` until a human marks it shaped on its own branch`;
    }
  }
  return null;
}

const MAX_SCRIBE_ATTEMPTS = 3;

async function reconcile(ctx, task, { scribeRequest, specContext }) {
  const key = taskKey(task.slug, task.taskId);
  const r = await advanceStep(ctx, task, 'scribe', () => scribeRequest(ctx, task));
  if (r.status !== 'completed') return void ctx.log(`${key}: ${describeStep('scribe', r)}`);
  task.step = null;
  const problem = scribeProblem(ctx, task);
  if (problem) {
    ctx.g.git('-C', task.path, 'reset', '--hard', task.decision.headBefore);
    task.decision.scribeAttempts = (task.decision.scribeAttempts ?? 0) + 1;
    if (task.decision.scribeAttempts < MAX_SCRIBE_ATTEMPTS) {
      ctx.save();
      return void ctx.log(`${key}: the Scribe's work was dropped (${problem}); it runs again on the next poll`);
    }
    // The Scribe cannot record the decision: back to a human, as a new Blocked Run at the same commit.
    const { specRevision, def } = specContext(ctx, task);
    const { findings } = task.decision;
    nextBlockSeq(task);
    delete task.decision;
    ctx.log(`${key}: the Scribe's work was dropped ${MAX_SCRIBE_ATTEMPTS} times (${problem}); Blocked Run`);
    return startBlockedRun(ctx, task, blockWithoutPatch('scribe_failed', [...findings, `The Scribe could not record the decision after ${MAX_SCRIBE_ATTEMPTS} tries: ${problem}`]), {
      commit: ctx.g.revParse(task.branch),
      specRevision,
      title: def.title,
    });
  }
  if (task.prNumber) {
    try {
      ctx.publisher.removeReadyLabel(task.prNumber); // the spec changed: ready_to_merge no longer describes the reviewed code (publishing clears it again)
    } catch (error) {
      ctx.log(`${key}: could not remove ready_to_merge: ${error.message}`);
    }
  }
  // The spec on the Task branch now holds the decision: the Task is built and reviewed against it, from a fresh review loop.
  task.specCommit = ctx.g.revParse(task.branch);
  task.base ??= task.decision.headBefore; // a dependency conflict never had a base (its refresh below makes one)
  restartReviewLoop(task);
  task.phase = 'implement';
  if (task.refreshPending) Object.assign(task, { phase: 'refresh', resume: 'implement' }); // the merge of the dependencies' reviewed heads still has to happen
  delete task.decision;
  ctx.save();
  ctx.log(`${key}: decision recorded in the spec at ${task.specCommit.slice(0, 8)}; restarting at implementation`);
}

/** Fix manually: a new commit on the Task branch (made by the human in its worktree) runs the Review Gate again. */
function watchManualFix(ctx, task) {
  const { headBefore } = task.decision;
  const head = ctx.g.revParse(task.branch);
  if (head === headBefore) return;
  // A dependency conflict never had a base: the human's merge commit (the conflict resolved) is the base, or the first dependency's head when they made none.
  task.base ??= ctx.g.lines('rev-list', '--first-parent', '--merges', '--reverse', `${headBefore}..${head}`)[0] ?? headBefore;
  restartReviewLoop(task);
  task.step = null;
  task.phase = 'review';
  if (task.refreshPending) Object.assign(task, { phase: 'refresh', resume: 'review' }); // the human resolved the conflict: the Task takes the heads (already merged) as its base, then is reviewed
  delete task.decision;
  ctx.save();
  ctx.log(`${taskKey(task.slug, task.taskId)}: manual fix committed at ${head.slice(0, 8)}; Review Gate runs again`);
}

const deleteBranch = (ctx, task) => {
  if (task.prUrl) return ctx.log(`${taskKey(task.slug, task.taskId)}: ${task.branch} was published; the branch is left in place`);
  if (ctx.g.try('rev-parse', '--verify', '--quiet', `refs/heads/${task.branch}`) !== null) ctx.g.git('branch', '-D', task.branch);
};

const abandonSteps = (ctx, task) => [
  ['thread', () => task.inboxThreadId && ctx.inbox.call('resolve_message', { message_id: task.inboxThreadId })],
  ['worktree', () => removeWorktree(ctx, task, { force: true })], // whatever was left in it goes too
  ['workspace', () => closeWorkspace(ctx, task)],
  ['branch', () => deleteBranch(ctx, task)],
];

/** Abandon: each step is remembered in `task.cleanup`, so a failed one is retried on the next poll without repeating the others. */
function abandon(ctx, task) {
  if (!cleanUp(ctx, task, abandonSteps(ctx, task), 'abandon')) return;
  task.phase = 'abandoned';
  delete task.decision;
  ctx.save();
  ctx.log(`${taskKey(task.slug, task.taskId)}: abandoned`);
}

/** Advance a Task that is a Blocked Run or applying a Human Decision. `scribeRequest(ctx, task)` builds the Scribe's CAO request; `specContext` reads the spec for a Scribe that gave up. */
export async function advanceDecision(ctx, task, { scribeRequest, specContext }) {
  if (task.phase === 'blocked' && !checkDecision(ctx, task)) return;
  if (task.phase === 'reconciling') await reconcile(ctx, task, { scribeRequest, specContext });
  else if (task.phase === 'manual') watchManualFix(ctx, task);
  else if (task.phase === 'abandoning') abandon(ctx, task);
}
