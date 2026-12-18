// Human Decisions: reads a Blocked Run's Inbox thread and applies the answer exactly once. The phase changes live in `task-lifecycle.js`.
//   blocked     read_thread each poll from the thread's last cursor; act only when every question of the Blocked Run message is answered AND sent
//               (open, picked-but-unsent, skipped or closed questions, and replies that answer nothing, trigger nothing).
//               Acting flips the phase in one saved step, so one answered message is applied at most once.
//   reconciling the Scribe runs as a tab in the Task Workspace (a CAO step in the Task's worktree, never a workspace of its own); its commit is checked, then the Task restarts at implementation.
//               Whether the answers narrow the work or add scope is the Scribe's call (`.ginflow/prompts/scribe.md`): the plugin
//               only enforces that the Scribe changes nothing outside `docs/shaped/`, that a Follow-up Spec stays a draft and that the
//               current spec stays a valid Task Graph. A commit that breaks this is reset; after three, the Task is a Blocked Run (`scribe_failed`).
//   manual      the human fixes the Task in its worktree (keybinding: `attach.js`); a new commit on the branch runs the Review Gate again.
//   abandoning  resolve the thread, remove the worktree, delete the unpublished branch; then `abandoned`. Each Task directly stacked on it becomes a
//               Blocked Run (`dependency_abandoned`, see `stacker.js`), answered with one of three choices:
//                 Abandon          this Task is abandoned too (its own dependents go through the same flow);
//                 Drop dependency  the abandoned Task leaves its dependencies; it is stacked on the rest, or on the Parent Branch;
//                 Follow-up        the Scribe drafts a Follow-up Spec (a Task that never started gets a worktree for it first), then the
//                                  Task is abandoned, its branch kept because it holds the draft.
// Every Inbox failure changes nothing and is retried on the next poll.
import { advanceStep, describeStep, removeStepFiles } from './cao.js';
import { BLOCKED_KINDS } from './blocked-run.js';
import { attemptInbox, CHOICE, CHOICES, DEPENDENCY_ABANDONED_CHOICES, questionState } from './inbox.js';
import { cleanUp, closeWorkspace, removeWorktree } from './cleanup.js';
import { abandoned, decisionTaken, dependencyDropped, followUpRecorded, manualFixed, scribeDropped, scribeRecorded, taskKey, workerAsked } from './task-lifecycle.js';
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

/** Look for a sent answer to the Task's Blocked Run; when there is one, the Task takes the Human Decision. */
function checkDecision(ctx, task) {
  const read = attemptInbox(ctx.log, taskKey(task), 'the thread will be read again on the next poll', () => readAnswers(ctx, task));
  const questions = read?.value;
  if (!questions) return;
  const picked = questions.flatMap((q) => q.answer.selected ?? []).map(normalizeChoice);
  const answers = questions.map((q) => ({ prompt: q.prompt ?? q.q ?? '', answer: answerText(q.answer) }));
  const pickedAmong = (names) => names.find((name) => picked.includes(normalizeChoice(CHOICES[name])));
  if (task.blocked.kind === BLOCKED_KINDS.dependencyAbandoned) {
    // Only the three choices count: an answer that picks none of them decides nothing.
    const chosen = pickedAmong([CHOICE.abandon, CHOICE.dropDependency, CHOICE.followUp]);
    if (!chosen) return void ctx.log(`${taskKey(task)}: the answer picks none of ${DEPENDENCY_ABANDONED_CHOICES.join(', ')}; waiting for one`);
    if (chosen === CHOICE.dropDependency) {
      if (!attemptInbox(ctx.log, taskKey(task), 'the decision will be applied on the next poll', () => ctx.inbox.resolveThread(task))) return;
      return void dependencyDropped(ctx, task, task.blocked.abandonedIds);
    }
    return void decisionTaken(ctx, task, { choice: chosen, answers });
  }
  // Any answer that picks neither Abandon nor Fix it manually is Narrow the spec (a Decision Boundary's own choices included).
  decisionTaken(ctx, task, { choice: pickedAmong([CHOICE.abandon, CHOICE.manual]) ?? CHOICE.narrow, answers });
}

/** Why the Scribe's commit is not acceptable, or null. */
function scribeProblem(ctx, task) {
  const { headBefore } = task.decision;
  const handoff = ctx.state.handoffs[task.handoffKey];
  const head = ctx.git.revParse(task.branch);
  if (head === headBefore) return 'it made no commit';
  const outside = ctx.git.lines('diff', '--name-only', `${headBefore}..${head}`).filter((path) => !path.startsWith('docs/shaped/'));
  if (outside.length > 0) return `it changed files outside docs/shaped: ${outside.join(', ')}`;
  const changed = ctx.git
    .lines('diff', '--no-renames', '--name-status', `${headBefore}..${head}`, '--', 'docs/shaped')
    .map((line) => line.split('\t'))
    .map(([status, path]) => ({ status, path }));
  if (changed.length === 0) return 'it changed nothing under docs/shaped';
  if (task.decision.choice === CHOICE.followUp && !changed.some(({ status, path }) => status === 'A' && path !== handoff.path)) return 'it drafted no Follow-up Spec (a new file under docs/shaped)';
  for (const { status, path } of changed) {
    if (path === handoff.path) {
      const graph = status === 'D' ? { ok: false, reason: 'the spec was deleted' } : readTaskGraph(ctx.git.show(head, path));
      if (!graph.ok) return `the spec is no longer a valid Task Graph: ${graph.reason}`;
      if (graph.spec.slug !== task.slug || !graph.spec.tasks.some((t) => t.id === task.taskId)) return 'the spec lost its slug or this Task';
    } else if (parseFrontmatter(ctx.git.show(head, path) ?? '')?.data.status !== 'draft') {
      return `${path} is not a draft: a Follow-up Spec stays \`status: draft\` until a human marks it shaped on its own branch`;
    }
  }
  return null;
}

async function reconcile(ctx, task, scribeRequest) {
  // Wait for the operator to save local work before giving the Scribe a rollback point.
  if (!task.step) {
    if (!ctx.git.cleanTaskWorktree(task)) return void ctx.log(`${taskKey(task)}: Scribe waiting for a clean checkout of ${task.branch}; commit or stash local work`);
    task.decision.headBefore = ctx.git.revParse(task.branch);
  }
  const r = await advanceStep(ctx, task, 'scribe', () => scribeRequest(ctx, task), { tab: true });
  if (r.status !== 'completed') return void ctx.log(`${taskKey(task)}: ${describeStep('scribe', r)}`);
  if (!ctx.git.cleanTaskWorktree(task)) {
    const question = r.result.status === 'question' ? r.result.summary : 'The Scribe finished with an unexpected checkout.';
    return void workerAsked(ctx, task, 'scribe', `${question} Local work was preserved. Restore a clean checkout of ${task.branch} before retrying.`);
  }
  if (r.result.status === 'question') {
    ctx.git.run('-C', task.path, 'reset', '--keep', task.decision.headBefore);
    return void workerAsked(ctx, task, 'scribe', r.result.summary);
  }
  const problem = scribeProblem(ctx, task);
  if (!problem) return task.decision.choice === CHOICE.followUp ? followUpRecorded(ctx, task) : scribeRecorded(ctx, task);
  ctx.git.run('-C', task.path, 'reset', '--keep', task.decision.headBefore);
  scribeDropped(ctx, task, problem);
}

/** Fix manually: a new commit on the Task branch (made by the human in its worktree) runs the Review Gate again. */
function watchManualFix(ctx, task) {
  const { headBefore } = task.decision;
  const head = ctx.git.revParse(task.branch);
  if (head === headBefore) return;
  // A dependency conflict never had a base: the human's merge commit (the conflict resolved) is the base, or the first dependency's head when they made none.
  const base = task.base ?? ctx.git.lines('rev-list', '--first-parent', '--merges', '--reverse', `${headBefore}..${head}`)[0] ?? headBefore;
  manualFixed(ctx, task, { head, base });
}

const deleteBranch = (ctx, task) => {
  if (!task.branch) return;
  if (task.decision?.keepBranch) return ctx.log(`${taskKey(task)}: ${task.branch} holds the draft Follow-up Spec; the branch is left in place`);
  if (task.prUrl) return ctx.log(`${taskKey(task)}: ${task.branch} was published; the branch is left in place`);
  if (ctx.git.try('rev-parse', '--verify', '--quiet', `refs/heads/${task.branch}`) !== null) ctx.git.run('branch', '-D', task.branch);
};

const abandonSteps = (ctx, task) => [
  ['thread', () => ctx.inbox.resolveThread(task)],
  ['worktree', () => removeWorktree(ctx, task, { force: true })], // whatever was left in it goes too
  ['workspace', () => closeWorkspace(ctx, task)],
  ['branch', () => deleteBranch(ctx, task)],
  ['stepFiles', () => removeStepFiles(ctx, task)],
];

/** Advance a Task that is a Blocked Run or applying a Human Decision. `scribeRequest(ctx, task)` builds the Scribe's CAO request. */
export async function advanceDecision(ctx, task, scribeRequest) {
  if (task.phase === 'blocked') checkDecision(ctx, task);
  if (task.phase === 'reconciling') await reconcile(ctx, task, scribeRequest);
  else if (task.phase === 'manual') watchManualFix(ctx, task);
  if (task.phase === 'abandoning' && cleanUp(ctx, task, abandonSteps(ctx, task), 'abandon')) abandoned(ctx, task);
}
