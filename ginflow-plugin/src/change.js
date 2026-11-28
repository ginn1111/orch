// Changing published work.
//   Requests   the `block` and `rerun` keybinding actions only append a request (`requests.jsonl` in the state dir); the next poll applies it,
//              so an action never races the poll that owns the state file.
//   Block      a published Task: `ready_to_merge` off, a question in its Inbox thread. The Task stops being `published`, so every Task stacked on it
//              (directly or further down) is HELD: no worker runs, `ready_to_merge` is off, the state shows WAITING.
//   Refresh    once every dependency of a held Task is reviewed again, the dependencies' reviewed heads are merged into the Task's branch (a merge,
//              never a rebase, so the pushed branch only ever moves forward), that head becomes the Task's new base, and its Review Gate runs again.
//              A conflict makes the Task a Blocked Run (`dependency_conflict`).
//   Re-run     the Task restarts at implementation.
// `task.depHeads` (dependency task id -> reviewed head the Task is built on) tells a changed dependency from an unchanged one.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { startBlockedRun } from './blocked-run.js';
import { focusedTask } from './attach.js';
import { CHOICES } from './inbox.js';
import { mergeReviewedHeads, taskKey } from './stacker.js';
import { loadState } from './state.js';
import { readTaskGraph } from './task-graph.js';

// ---- requests from the keybinding actions -------------------------------------------------------------------------------------------------

const REQUESTS = 'requests.jsonl';
const CLAIMED = 'requests.processing.jsonl';

/** Phases the actions apply to. */
export const BLOCKABLE = new Set(['published']);
export const RERUNNABLE = new Set(['implement', 'review', 'published', 'refresh', 'blocking', 'blocked', 'reconciling', 'manual']);

/** Why `action` cannot be applied to `task` now, or null. */
export const requestProblem = (action, task) => {
  const key = taskKey(task.slug, task.taskId);
  if (action === 'block') return BLOCKABLE.has(task.phase) ? null : `${key} is ${task.phase}: only a published Task can be blocked`;
  if (action === 'rerun') {
    if (task.step) return `${key} has a ${task.step.role} step running: wait for it to finish, then re-run`; // a second worker would share its worktree
    return RERUNNABLE.has(task.phase) && task.base ? null : `${key} is ${task.phase}${task.base ? '' : ' with no base yet'}: it cannot be re-run`;
  }
  return `unknown action ${action}`;
};

/** The keybinding actions `block` and `rerun`: record a request for the next poll (safe while a poll runs: one appended line). Throws when the focused Task cannot take it. */
export function requestChange(config, action, env = process.env, args = []) {
  const task = focusedTask(loadState(config.stateDir), env, args);
  const problem = requestProblem(action, task);
  if (problem) throw new Error(problem);
  mkdirSync(config.stateDir, { recursive: true });
  appendFileSync(join(config.stateDir, REQUESTS), `${JSON.stringify({ action, task: taskKey(task.slug, task.taskId) })}\n`);
  return task;
}

const readLines = (path) => readFileSync(path, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

/** Apply the requests made since the last poll. One that fails (GitHub unreachable) is put back and retried; one that no longer applies is dropped. */
export function applyRequests(ctx, { specContext }) {
  const queue = join(ctx.config.stateDir, REQUESTS);
  const claimed = join(ctx.config.stateDir, CLAIMED);
  if (!existsSync(claimed)) {
    if (!existsSync(queue)) return;
    renameSync(queue, claimed); // atomic: a request appended meanwhile starts a new file
  }
  for (const request of readLines(claimed)) {
    const task = ctx.state.tasks[request.task];
    const problem = task ? requestProblem(request.action, task) : `no Task ${request.task}`;
    if (problem) {
      ctx.log(`${request.action} request dropped: ${problem}`);
      continue;
    }
    try {
      (request.action === 'block' ? blockPublished : rerunTask)(ctx, task, { specContext });
    } catch (error) {
      ctx.log(`${request.task}: ${request.action}: ${error.message}; will retry on the next poll`);
      appendFileSync(queue, `${JSON.stringify(request)}\n`);
    }
  }
  unlinkSync(claimed);
}

/** Block a published Task: `ready_to_merge` off, then a question in its Inbox thread (posted by the poll, retried until the Inbox has it). */
export function blockPublished(ctx, task, { specContext }) {
  const { specRevision, def } = specContext(ctx, task);
  ctx.publisher.removeReadyLabel(task.prNumber);
  task.blockSeq = (task.blockSeq ?? 0) + 1; // a second block of the same head is a new question, never the first one's answer
  startBlockedRun(ctx, task, {
    kind: 'change_requested',
    findings: [`Published as ${task.prUrl} at ${task.reviewedCommit}.`],
    questions: [{ prompt: `What should change in the published work of Task ${task.taskId} (${def.title})? Describe it in your answer, or choose how to go on.`, choices: [CHOICES.narrow, CHOICES.manual, CHOICES.abandon] }],
    commit: task.reviewedCommit,
    specRevision,
    title: def.title,
    published: true,
  });
  ctx.log(`${taskKey(task.slug, task.taskId)}: change requested; ready_to_merge removed, Tasks stacked on it are held`);
}

/** Restart a Task at implementation. A published Task loses `ready_to_merge` first: its head is about to be replaced. */
export function rerunTask(ctx, task) {
  if (task.phase === 'published' && task.prNumber) ctx.publisher.removeReadyLabel(task.prNumber);
  for (const field of ['blocked', 'pendingBlock', 'decision', 'resume', 'held', 'refreshPending']) delete task[field];
  task.blockSeq = (task.blockSeq ?? 0) + 1; // a later Blocked Run at the same commit is a new message, never the old one
  task.loop = 1;
  task.defects = [];
  task.step = null;
  task.phase = 'implement';
  ctx.save();
  ctx.log(`${taskKey(task.slug, task.taskId)}: re-run requested; restarting at implementation`);
}

// ---- holding and refreshing dependents ----------------------------------------------------------------------------------------------------

/** Phases a hold or refresh applies to. A Blocked Run, or a Task applying a Human Decision, is left alone: it comes back into one of these. */
const GATED = new Set(['implement', 'review', 'published', 'refresh']);
const reviewed = (task) => task?.phase === 'published' || task?.phase === 'merged';

/** The state records of the Tasks this Task depends on, in graph order. */
function dependenciesOf(ctx, task) {
  const handoff = ctx.state.handoffs[task.handoffKey];
  const def = readTaskGraph(ctx.g.show(handoff.commit, handoff.path)).spec.tasks.find((t) => t.id === task.taskId);
  return def.dependsOn.map((id) => ctx.state.tasks[taskKey(task.slug, id)]);
}

/** Dependency task id -> its reviewed head, as of now. */
export const currentDepHeads = (ctx, task, dependencies = dependenciesOf(ctx, task)) => Object.fromEntries(dependencies.map((d) => [d.taskId, d.reviewedCommit]));

/** A dependency, or one further down the stack, is not reviewed: blocked, being fixed, being reviewed again, abandoned, or itself held. */
const isHeld = (ctx, task) => dependenciesOf(ctx, task).some((d) => !d || !reviewed(d) || (d.phase === 'published' && isHeld(ctx, d)));

/**
 * Hold or release one Task; true while it must not advance in this poll. Released (every dependency reviewed again) it turns into a refresh,
 * unless it never was held and its dependencies' reviewed heads are the ones it is built on.
 */
export function holdOrRefresh(ctx, task) {
  if (!GATED.has(task.phase) || !task.depHeads || Object.keys(task.depHeads).length === 0) return false;
  const key = taskKey(task.slug, task.taskId);
  if (isHeld(ctx, task)) {
    if (!task.held) {
      if (task.phase === 'published' && task.prNumber) ctx.publisher.removeReadyLabel(task.prNumber); // before anything is marked: a failure is retried
      task.held = true;
      ctx.save();
      ctx.log(`${key}: held, a Task it is stacked on is not reviewed`);
    }
    return true;
  }
  if (task.phase === 'refresh') {
    delete task.held;
    return false;
  }
  const heads = currentDepHeads(ctx, task);
  if (!task.held && Object.entries(heads).every(([id, head]) => task.depHeads[id] === head)) return false;
  task.resume = task.phase === 'implement' ? 'implement' : 'review';
  if (task.phase === 'published') {
    task.loop = 1;
    task.defects = [];
  }
  task.phase = 'refresh';
  if (task.resume === 'review') task.step = null; // a Reviewer step for the old base is not followed
  delete task.held;
  ctx.save();
  ctx.log(`${key}: dependencies reviewed again; merging their reviewed heads`);
  return false;
}

/** Merge the dependencies' reviewed heads into the Task's branch, make the merge target its base, and resume. A conflict is a Blocked Run. */
export function refreshTask(ctx, task, { specContext }) {
  const key = taskKey(task.slug, task.taskId);
  const dependencies = dependenciesOf(ctx, task);
  const merged = mergeReviewedHeads(ctx, { path: task.path, branch: task.branch, dependencies: dependencies.map((d) => ({ branch: d.branch, head: d.reviewedCommit })) });
  if (merged.conflict) {
    const { specRevision, def } = specContext(ctx, task);
    const commit = ctx.g.revParse(task.branch);
    task.blockSeq = (task.blockSeq ?? 0) + 1;
    task.refreshPending = true; // after the decision the Task takes the dependencies' heads again (see decisions.js)
    delete task.resume;
    ctx.log(`${key}: merging ${merged.conflict.branches.join(', ')} conflicts; Blocked Run`);
    return startBlockedRun(ctx, task, {
      kind: 'dependency_conflict',
      findings: [`Conflicting branches: ${merged.conflict.branches.join(', ')}`, `Conflicting files: ${merged.conflict.files.join(', ')}`],
      questions: [],
      commit,
      specRevision,
      title: def.title,
      patch: false,
    });
  }
  task.base = merged.base;
  delete task.refreshPending;
  task.depHeads = currentDepHeads(ctx, task, dependencies);
  task.phase = task.resume;
  delete task.resume;
  ctx.save();
  ctx.log(`${key}: base is now ${task.base.slice(0, 8)}; back to ${task.phase}`);
}
