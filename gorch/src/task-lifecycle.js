// Task lifecycle: a Task's record in the state file, its phase, the state its Herdr workspace shows, and every change of phase.
// Callers say what happened (the review passed, the dependencies' heads conflict, a Human Decision was taken); this module decides which
// fields change, keeps the invariants below, and saves after each change. No other module writes a Task's phase.
//
//   waiting -> implement <-> review -> published -> merged
//   blocking -> blocked -> reconciling | manual | abandoning -> abandoned     a Blocked Run, then its Human Decision
//   refresh -> `resume` (implement | review)                                   merging the dependencies' reviewed heads, then going on
//
// Invariants:
//   - A published Task's PR loses `ready_to_merge` before anything about the Task is marked (blocked, held, re-run, republished): a GitHub
//     failure then changes nothing and the change is retried on the next poll.
//   - Every Blocked Run is a new Inbox message, even at a commit an earlier one was posted for: `blockSeq` grows with each and is part of its
//     idempotency key. A retried post of the same Blocked Run reuses its key, so the Inbox holds it once.
//   - A Task leaving a Human Decision, or re-run, starts a fresh review loop. One whose dependencies' heads still have to be merged
//     (`refreshPending`, after a dependency conflict) goes through `refresh` first, then resumes.
import { join } from 'node:path';
import { BLOCKED_KINDS, blockWithoutPatch, dependencyConflictBlock, humanCommitBlock, sendBlockedRun, workerQuestionBlock } from './blocked-run.js';
import { statusCommand } from './herdr.js';
import { attemptInbox, CHOICE, DEPENDENCY_ABANDONED_CHOICES } from './inbox.js';

// ---- identity ------------------------------------------------------------------------------------------------------------------------------
// A Task is named by `{ slug, taskId }`: a state record already is one, and `taskRef(handoff, def)` makes one from the Task Graph.

export const taskRef = (handoff, def) => ({ slug: handoff.slug, taskId: def.id });
export const taskKey = ({ slug, taskId }) => `${slug}/${taskId}`;
export const taskBranch = ({ slug, taskId }) => `feat/${slug}/${taskId}`;
export const taskWorktree = (config, { slug, taskId }) => join(config.repo, '.worktrees', slug, taskId);
export const handoffKeyOf = (handoff) => `${handoff.commit}:${handoff.path}`;

// ---- phases --------------------------------------------------------------------------------------------------------------------------------

/**
 * Every phase in one table: `state`, what its Herdr workspace shows (`merged` and `abandoned` show nothing new: their workspace is closed);
 * `deciding`, a Blocked Run or a Human Decision being applied; `stacked`, a hold or a refresh applies to it; `rerunnable`, the re-run
 * keybinding accepts it.
 */
const PHASES = {
  waiting: { state: 'WAITING' },
  implement: { state: 'EXECUTING', stacked: true, rerunnable: true },
  review: { state: 'REVIEWING', stacked: true, rerunnable: true },
  refresh: { state: 'REVIEWING', stacked: true, rerunnable: true }, // merging the dependencies' reviewed heads, then reviewed again
  blocking: { state: 'REVIEWING', rerunnable: true }, // a Blocked Run the Inbox has not taken yet: the state is unchanged until it has
  published: { state: 'READY_TO_MERGE', stacked: true, rerunnable: true },
  blocked: { state: 'NEED_DECISION', deciding: true, rerunnable: true },
  reconciling: { state: 'RECONCILING', deciding: true, rerunnable: true }, // a Human Decision is being applied: the Scribe runs,
  manual: { state: 'RECONCILING', deciding: true, rerunnable: true }, // the human fixes it by hand,
  abandoning: { state: 'RECONCILING', deciding: true }, // or it is being abandoned
  merged: {},
  abandoned: {},
};
const phaseOf = (task) => PHASES[task.phase] ?? {};

/** A Task held behind a dependency that is being changed shows WAITING, whatever phase it is in. */
export const stateOf = (task) => (task.held ? 'WAITING' : phaseOf(task).state);

/** Published or merged: the Task has a reviewed head. Whether it is held behind a dependency is not asked here. */
export const hasReviewedHead = (task) => task?.phase === 'published' || task?.phase === 'merged';

/** Passed review: published and not held (its head is about to be replaced), or merged by a human. */
export const hasPassedReview = (task) => hasReviewedHead(task) && !(task.phase === 'published' && task.held);

/** A Blocked Run waiting for its Human Decision, or a Human Decision being applied. */
export const isDeciding = (task) => phaseOf(task).deciding === true;

/** Phases a hold or a refresh applies to. A Blocked Run, or a Task applying a Human Decision, is left alone: it comes back into one of these. */
export const followsDependencies = (task) => phaseOf(task).stacked === true;

/** The keybinding actions: only a published Task can be blocked; a re-run needs a Task that has started and is not merged or abandoned. */
export const isBlockable = (task) => task.phase === 'published';
export const isRerunnable = (task) => phaseOf(task).rerunnable === true;

// ---- shared steps --------------------------------------------------------------------------------------------------------------------------

/** First of every change to a published Task: its PR stops saying `ready_to_merge`. Throws when GitHub fails, so nothing is marked. */
function withdrawReady(ctx, task) {
  if (task.phase === 'published' && task.prNumber) ctx.publisher.removeReadyLabel(task.prNumber);
}

/** Go on at `phase` with a fresh review loop, through `refresh` first while the dependencies' reviewed heads still have to be merged. */
function resumeAt(task, phase) {
  task.loop = 1;
  task.defects = [];
  task.step = null;
  delete task.decision;
  if (task.refreshPending) {
    task.phase = 'refresh';
    task.resume = phase;
  } else task.phase = phase;
}

function changed(ctx, task, message) {
  ctx.save();
  ctx.log(`${taskKey(task)}: ${message}`);
}

// ---- starting ------------------------------------------------------------------------------------------------------------------------------

/**
 * A Task whose dependencies have not all passed review (`pending` ids): recorded WAITING, in its own worktree workspace on its branch at the
 * shaped commit (`openedAt`), which it keeps once it starts. `openedAt` says it has never started.
 */
export function addWaiting(ctx, { handoff, def }, { workspaceId, path, branch }, openedAt, pending) {
  const task = { ...taskRef(handoff, def), handoffKey: handoffKeyOf(handoff), phase: 'waiting', workspaceId, path, branch, openedAt };
  ctx.state.tasks[taskKey(task)] = task;
  changed(ctx, task, `waits for ${pending.join(', ')} to pass review`);
}

/**
 * The Task has its branch and worktree and starts at implementation on `base`. `depHeads` (dependency id -> reviewed head) is what it is
 * built on. With `conflict` (its dependencies' reviewed heads conflict when merged, so there is no base) it is a Blocked Run at `commit`. With
 * `humanCommit` (the branch of its WAITING worktree moved, so it was not reset onto its first dependency) it is a Blocked Run at the branch head.
 */
export function begin(ctx, { handoff, def }, { base, branch, path, workspaceId, depHeads, conflict, humanCommit, commit }) {
  const previous = ctx.state.tasks[taskKey(taskRef(handoff, def))]; // a waiting record: what a Blocked Run and its decision left, and its workspace set-up, stay
  const task = { ...taskRef(handoff, def), handoffKey: handoffKeyOf(handoff), base: conflict || humanCommit ? null : base, branch, path, workspaceId, phase: 'implement', step: null, depHeads };
  for (const field of ['droppedDeps', 'blockSeq', 'statusPane', 'reportedTokens', 'tabs']) if (previous?.[field] !== undefined) task[field] = previous[field];
  ctx.state.tasks[taskKey(task)] = task;
  if (conflict) return blockOnConflict(ctx, task, conflict, commit);
  if (humanCommit) return blockOnHumanCommit(ctx, task);
  changed(ctx, task, `started at ${base.slice(0, 8)}`);
}

// ---- the review loop -----------------------------------------------------------------------------------------------------------------------

export function implemented(ctx, task) {
  task.phase = 'review';
  task.step = null;
  ctx.save();
}

/** The Reviewer found `defects`: back to the Implementer, in the next review loop. */
export function loopBack(ctx, task, defects) {
  task.defects = defects;
  task.step = null;
  task.loop += 1;
  task.phase = 'implement';
  changed(ctx, task, `review loop ${task.loop - 1} found defects; back to the Implementer`);
}

/**
 * Publish the reviewed `commit`. A PR that is already open loses `ready_to_merge` first (its head is being replaced); then `open()` pushes
 * the commit and opens or updates the PR, returning `{ url, number }`. The Reviewer's step is kept until here, so a publish that failed finds
 * its result again instead of running a new Reviewer.
 */
export function publish(ctx, task, commit, open) {
  if (task.prNumber) ctx.publisher.removeReadyLabel(task.prNumber);
  const pr = open();
  task.prUrl = pr.url;
  task.prNumber = pr.number;
  task.reviewedCommit = commit;
  task.step = null;
  task.phase = 'published';
  ctx.save();
  ctx.log(`published ${taskKey(task)} at ${commit.slice(0, 8)}: ${pr.url}`);
}

/** A human merged the Task's PR (`pr` as the publisher's `prInfo`): the branch it landed in, the commit GitHub made, and the head merged. */
export function merged(ctx, task, pr) {
  task.phase = 'merged';
  task.mergedInto = pr.baseRefName;
  task.mergeCommit = pr.mergeCommit?.oid ?? null;
  task.mergedHead = pr.headRefOid ?? null;
  task.cleanup = {};
  changed(ctx, task, `PR merged into ${pr.baseRefName}`);
}

// ---- Blocked Runs --------------------------------------------------------------------------------------------------------------------------

/**
 * Make the Task a Blocked Run at `commit`: `blocked` is `{ kind, findings, questions, maxLoops?, patch?, published? }` (see `decide` and
 * `blocked-run.js`), judged against the Task's spec. It is recorded (phase `blocking`, state unchanged) and posted by `postBlock`, retried
 * each poll until the Inbox has it. A published Task's PR loses `ready_to_merge` first.
 */
export function block(ctx, task, blocked, commit) {
  withdrawReady(ctx, task);
  const { specRevision, def } = ctx.specs.ofTask(task);
  recordBlock(ctx, task, blocked, { commit, specRevision, title: def.title });
}

/** Record a Blocked Run judged at `{ commit, specRevision, title }`, under a new idempotency key (`attempt`). `block` without the spec lookup. */
export function recordBlock(ctx, task, { kind, findings, questions = [], maxLoops, patch, published, abandonedIds }, { commit, specRevision, title }) {
  task.blockSeq = (task.blockSeq ?? 0) + 1;
  task.pendingBlock = { kind, findings, questions, commit, attempt: task.blockSeq, specRevision, title, maxLoops, patch, published, abandonedIds };
  task.phase = 'blocking';
  task.step = null;
  changed(ctx, task, `${kind}; Blocked Run`);
}

/**
 * A worker ended its `role` step with `status: question`: the Task stops on a Decision Boundary, its `summary` the question (a Blocked Run,
 * kind `worker_question`). The step's work is not taken: the Task makes no progress from it. A Scribe's question drops the Human Decision
 * being applied, so the answer is a new one.
 */
export function workerAsked(ctx, task, role, question) {
  ctx.log(`${taskKey(task)}: the ${role} asked a question`);
  delete task.decision;
  block(ctx, task, workerQuestionBlock(role, question || `The ${role} needs a decision and gave no question.`), ctx.git.revParse(task.branch));
}

/** The dependencies' reviewed heads conflict when merged: a Blocked Run, after which the Task still takes every one of them. */
export function blockOnConflict(ctx, task, conflict, commit) {
  task.refreshPending = true;
  delete task.resume;
  ctx.log(`${taskKey(task)}: merging ${conflict.branches.join(', ')} conflicts`);
  block(ctx, task, dependencyConflictBlock(conflict), commit);
}

/** A commit was made in the WAITING worktree: a Blocked Run, after which the Task still takes every dependency's reviewed head (a merge, never a reset). */
export function blockOnHumanCommit(ctx, task) {
  task.refreshPending = true;
  ctx.log(`${taskKey(task)}: its WAITING worktree has a human commit`);
  block(ctx, task, humanCommitBlock(), ctx.git.revParse(task.branch));
}

/**
 * A Task directly stacked on abandoned Tasks (`abandonedIds`): a Blocked Run, kind `dependency_abandoned`, asking whether to abandon it
 * too, drop the dependency, or defer its work to a Follow-up Spec. A hold no longer applies once it is a Blocked Run.
 */
export function blockOnAbandoned(ctx, task, abandonedIds) {
  const { handoff, def } = ctx.specs.ofTask(task);
  const published = task.phase === 'published';
  delete task.held;
  const prompt = `Task ${task.taskId} (${def.title}) depends on abandoned Task ${abandonedIds.join(', ')}. How should it go on?`;
  const findings = abandonedIds.map((id) => `Abandoned dependency: ${id}`);
  ctx.log(`${taskKey(task)}: depends on abandoned ${abandonedIds.join(', ')}`);
  block(ctx, task, { kind: BLOCKED_KINDS.dependencyAbandoned, findings, questions: [{ prompt, choices: DEPENDENCY_ABANDONED_CHOICES }], abandonedIds, published }, task.branch ? ctx.git.revParse(task.branch) : handoff.commit);
}

/** Post the pending Blocked Run. True once the Inbox has it (NEED_DECISION, a Herdr notification); an unreachable or refusing Inbox changes nothing. */
export function postBlock(ctx, task) {
  const sent = attemptInbox(ctx.log, taskKey(task), 'the Blocked Run will be posted again on the next poll', () => sendBlockedRun(ctx, task));
  if (!sent) return false;
  const { reply, summary } = sent.value;
  const pending = task.pendingBlock;
  task.inboxThreadId = reply.threadId;
  task.inboxMessageId = reply.messageId;
  task.blocked = { kind: pending.kind, commit: pending.commit, messageId: reply.messageId, cursor: reply.cursor, summary, questions: pending.questions, findings: pending.findings, abandonedIds: pending.abandonedIds };
  delete task.pendingBlock;
  task.phase = 'blocked';
  changed(ctx, task, `Blocked Run (${task.blocked.kind}) posted to the Inbox thread ${reply.threadId}`);
  try {
    ctx.herdr.notify(`${taskKey(task)} needs a decision`, summary);
  } catch (error) {
    ctx.log(`could not raise a Herdr notification: ${error.message}`);
  }
  return true;
}

// ---- Human Decisions -----------------------------------------------------------------------------------------------------------------------

const DECISION_PHASE = { [CHOICE.abandon]: 'abandoning', [CHOICE.manual]: 'manual', [CHOICE.narrow]: 'reconciling', [CHOICE.followUp]: 'reconciling' };

/** A Decision Maker answered the Blocked Run: `choice` (a `CHOICE` name: `narrow`, `manual`, `abandon` or `followUp`; any other throws) and the `answers` as `[{ prompt, answer }]`. Shown RECONCILING at once. */
export function decisionTaken(ctx, task, { choice, answers }) {
  if (!Object.hasOwn(DECISION_PHASE, choice)) throw new Error(`unknown Human Decision choice "${choice}"`);
  task.decision = { messageId: task.blocked.messageId, choice, findings: task.blocked.findings ?? [], answers, headBefore: task.branch ? ctx.git.revParse(task.branch) : null };
  delete task.blocked;
  task.phase = DECISION_PHASE[choice];
  changed(ctx, task, `Human Decision on ${task.decision.messageId}: ${choice}`);
  reportTaskState(ctx, task);
}

const MAX_SCRIBE_ATTEMPTS = 3;

/** The Scribe's commit was dropped for `problem` (the caller reset it): it runs again, until the last try, after which a human decides. */
export function scribeDropped(ctx, task, problem) {
  task.step = null;
  task.decision.scribeAttempts = (task.decision.scribeAttempts ?? 0) + 1;
  if (task.decision.scribeAttempts < MAX_SCRIBE_ATTEMPTS) return changed(ctx, task, `the Scribe's work was dropped (${problem}); it runs again on the next poll`);
  const { findings } = task.decision;
  delete task.decision;
  ctx.log(`${taskKey(task)}: the Scribe's work was dropped ${MAX_SCRIBE_ATTEMPTS} times (${problem})`);
  block(ctx, task, blockWithoutPatch(BLOCKED_KINDS.scribeFailed, [...findings, `The Scribe could not record the decision after ${MAX_SCRIBE_ATTEMPTS} tries: ${problem}`]), ctx.git.revParse(task.branch));
}

/**
 * The Scribe recorded the Human Decision in the spec on the Task branch: the Task is built and reviewed against it, from implementation.
 * `ready_to_merge` no longer describes the reviewed code; a failure to remove it is only logged (publishing clears it again).
 */
export function scribeRecorded(ctx, task) {
  if (task.prNumber) {
    try {
      ctx.publisher.removeReadyLabel(task.prNumber);
    } catch (error) {
      ctx.log(`${taskKey(task)}: could not remove ready_to_merge: ${error.message}`);
    }
  }
  task.specCommit = ctx.git.revParse(task.branch);
  task.base ??= task.decision.headBefore; // a dependency conflict never had a base (its refresh makes one)
  resumeAt(task, 'implement');
  changed(ctx, task, `decision recorded in the spec at ${task.specCommit.slice(0, 8)}; restarting at implementation`);
}

/** The human committed a fix at `head`: its Review Gate runs again. `base` is the Task's base when it had none (a dependency conflict). */
export function manualFixed(ctx, task, { head, base }) {
  task.base ??= base;
  resumeAt(task, 'review');
  changed(ctx, task, `manual fix committed at ${head.slice(0, 8)}; Review Gate runs again`);
}

/**
 * The Decision Maker dropped the abandoned dependencies `ids` of the Task. One that never started waits again, and starts stacked on its
 * remaining dependencies, or on the Parent Branch with none. A started one merges its remaining dependencies' reviewed heads (what it already
 * built stays in its branch: a pushed branch only moves forward) and is reviewed again, which retargets its PR.
 */
export function dependencyDropped(ctx, task, ids) {
  task.droppedDeps = [...(task.droppedDeps ?? []), ...ids];
  delete task.blocked;
  delete task.held;
  if (task.openedAt || !task.path) { // never started (a record from before WAITING Tasks had a worktree has no path)
    task.phase = 'waiting';
    return changed(ctx, task, `dropped dependency ${ids.join(', ')}; waits to be stacked on its remaining dependencies`);
  }
  for (const id of ids) delete task.depHeads?.[id];
  task.refreshPending = Object.keys(task.depHeads ?? {}).length > 0;
  resumeAt(task, task.reviewedCommit ? 'review' : 'implement');
  changed(ctx, task, `dropped dependency ${ids.join(', ')}; restacking`);
}

/** The Scribe drafted the Follow-up Spec on the Task branch: the Task is abandoned, and its branch stays, as it holds the draft. */
export function followUpRecorded(ctx, task) {
  task.step = null;
  task.decision.keepBranch = true;
  task.phase = 'abandoning';
  changed(ctx, task, 'Follow-up Spec drafted; abandoning the Task');
}

/** Abandoned for good (a Task stacked on it becomes a Blocked Run, kind `dependency_abandoned`, and never leaves it by itself). */
export function abandoned(ctx, task) {
  task.phase = 'abandoned';
  delete task.decision;
  changed(ctx, task, 'abandoned');
}

// ---- changing published work ---------------------------------------------------------------------------------------------------------------

/** Restart at implementation, whatever the Task was doing: its Blocked Run, decision, hold and pending refresh are dropped. */
export function rerun(ctx, task) {
  withdrawReady(ctx, task);
  for (const field of ['blocked', 'pendingBlock', 'decision', 'resume', 'held', 'refreshPending']) delete task[field];
  resumeAt(task, 'implement');
  changed(ctx, task, 're-run requested; restarting at implementation');
}

/** A Task it is stacked on is not reviewed: no agent step runs for it, and it shows WAITING. */
export function hold(ctx, task) {
  if (task.held) return;
  withdrawReady(ctx, task);
  task.held = true;
  changed(ctx, task, 'held, a Task it is stacked on is not reviewed');
}

/** Already refreshing: a hold is over. Saved with the refresh's outcome. */
export function release(task) {
  delete task.held;
}

/** Its dependencies were reviewed again: merge their reviewed heads (`refresh`), then resume. A published Task is reviewed again from loop 1. */
export function startRefresh(ctx, task) {
  task.resume = task.phase === 'implement' ? 'implement' : 'review';
  if (task.phase === 'published') {
    task.loop = 1;
    task.defects = [];
  }
  task.phase = 'refresh';
  if (task.resume === 'review') task.step = null; // a Reviewer step for the old base is not followed
  delete task.held;
  changed(ctx, task, "dependencies reviewed again; merging their reviewed heads");
}

/** The dependencies' reviewed heads (`depHeads`) are in the branch; `base` is where the Task's own work starts. Back to `resume`. */
export function refreshed(ctx, task, { base, depHeads }) {
  task.base = base;
  task.depHeads = depHeads;
  delete task.refreshPending;
  task.phase = task.resume;
  delete task.resume;
  changed(ctx, task, `base is now ${base.slice(0, 8)}; back to ${task.phase}`);
}

// ---- display -------------------------------------------------------------------------------------------------------------------------------

/** The tokens a Task Workspace shows: `$state`, `$step` (the running role), `$loop` (n of max) and `$pr`; `-` for what the Task has not got. */
function taskTokens(ctx, task, state) {
  let maxLoops = '?';
  try {
    maxLoops = ctx.specs.ofTask(task).protocol.workflow.max_review_loops;
  } catch {
    // the spec is gone from the Parent Branch: show the loop without its limit
  }
  return { state, step: task.step?.role ?? '-', loop: task.loop ? `${task.loop}/${maxLoops}` : '-', pr: task.prUrl ?? '-' };
}

/** The Task Workspace's first tab shows the status pane, set up once (`statusPane`); a Herdr failure is retried next poll. */
function openStatusPane(ctx, task) {
  if (task.statusPane) return;
  try {
    ctx.herdr.openStatusPane(task.workspaceId, statusCommand(ctx.config, taskKey(task)));
    task.statusPane = true;
    ctx.save();
  } catch (error) {
    ctx.log(`could not open the status pane of ${taskKey(task)}: ${error.message}`);
  }
}

/** Push the Task's tokens to its workspace, once per change; the label never changes. A Herdr failure is retried next poll. */
export function reportTaskState(ctx, task) {
  if (!task.workspaceId) return;
  const state = stateOf(task);
  if (!state) return;
  openStatusPane(ctx, task);
  const tokens = taskTokens(ctx, task, state);
  const reported = JSON.stringify(tokens);
  if (task.reportedTokens === reported) return;
  try {
    ctx.herdr.reportTokens(task.workspaceId, tokens);
    task.reportedTokens = reported;
    ctx.save();
  } catch (error) {
    ctx.log(`could not report ${state} for ${taskKey(task)}: ${error.message}`);
  }
}
