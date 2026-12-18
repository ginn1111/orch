// Blocked Run: work that must stop is held in the Plannotator Inbox and never reaches GitHub (no push, no PR created or updated).
// This module says what a Blocked Run asks and sends it; `task-lifecycle.js` records it (`block`, phase `blocking`) and, once the Inbox has
// taken it (`postBlock`), makes the Task `blocked`. So an unreachable Inbox changes nothing and a retry never re-runs the review.
// Kinds (`BLOCKED_KINDS`): escalate, loops_exhausted, dependency_conflict, scribe_failed (`patch: false`), dependency_abandoned, change_requested
// (a blocked published Task), human_commit_waiting (a commit in a WAITING worktree), worker_question (a Decision Boundary raised by a worker that ended its step with `status: question`; its summary is the question). The patch `{base}...HEAD` goes with every kind but scribe_failed, unless the Task has no base yet (a dependency
// merge that conflicted before the Task started).

import { CHOICES } from './inbox.js';

/** The one spelling of every Blocked Run kind (`task.blocked.kind`). */
export const BLOCKED_KINDS = Object.freeze({
  escalate: 'escalate',
  loopsExhausted: 'loops_exhausted',
  dependencyConflict: 'dependency_conflict',
  scribeFailed: 'scribe_failed',
  dependencyAbandoned: 'dependency_abandoned',
  changeRequested: 'change_requested',
  workerQuestion: 'worker_question',
  humanCommitWaiting: 'human_commit_waiting',
});

const SUMMARY = {
  [BLOCKED_KINDS.escalate]: (task, title) => `Task ${task.taskId} (${title}) hit a Decision Boundary of the Shaped Spec during review.`,
  [BLOCKED_KINDS.loopsExhausted]: (task, title, maxLoops) => `Task ${task.taskId} (${title}) still has defects after ${maxLoops} review loops.`,
  [BLOCKED_KINDS.dependencyConflict]: (task, title) => `Task ${task.taskId} (${title}) could not take its dependencies' reviewed work: it conflicts when merged.`,
  [BLOCKED_KINDS.scribeFailed]: (task, title) => `The Scribe could not record the Human Decision for Task ${task.taskId} (${title}).`,
  [BLOCKED_KINDS.humanCommitWaiting]: (task, title) => `Task ${task.taskId} (${title}) could not start: a human commit or uncommitted edit exists in its WAITING worktree, and starting would have reset it away.`,
  [BLOCKED_KINDS.dependencyAbandoned]: (task, title) => `Task ${task.taskId} (${title}) depends on a Task that was abandoned.`,
  [BLOCKED_KINDS.changeRequested]: (task, title) => `A change was requested to the published work of Task ${task.taskId} (${title}).`,
  [BLOCKED_KINDS.workerQuestion]: (task, title) => `A worker asked a question instead of guessing on Task ${task.taskId} (${title}).`,
};

/** A Blocked Run with no patch and no Decision Boundary questions (the three standard choices are asked). */
export const blockWithoutPatch = (kind, findings) => ({ kind, findings, questions: [], patch: false });

/** The Blocked Run for a worker's `status: question`: its summary is the one question, with the standard three choices (an answer in words narrows the spec). */
export const workerQuestionBlock = (role, question) => ({
  kind: BLOCKED_KINDS.workerQuestion,
  findings: [`Asked by the ${role} step.`],
  questions: [{ prompt: question, choices: [CHOICES.narrow, CHOICES.manual, CHOICES.abandon] }],
});

/** The Blocked Run for heads that conflict when merged (dependency heads, or origin's copy of a published branch). Its patch is the Task's own, when it has a base. */
export const dependencyConflictBlock = ({ branches, files }) => ({
  kind: BLOCKED_KINDS.dependencyConflict,
  findings: [`Conflicting branches: ${branches.join(', ')}`, `Conflicting files: ${files.join(', ')}`],
  questions: [],
});

/** The Blocked Run for a commit or an uncommitted edit a human made in a WAITING Task's worktree: the Task did not start, so nothing was reset or discarded. */
export const humanCommitBlock = () => ({
  kind: BLOCKED_KINDS.humanCommitWaiting,
  findings: ['A human commit exists in the WAITING worktree, or its checkout changed or has local files to preserve; it was not reset onto the first dependency\'s reviewed head.'],
  questions: [],
});

/**
 * Send the Task's pending Blocked Run (`task.pendingBlock`) to its Inbox thread, with the patch from its base unless the Task has no base or
 * the Blocked Run says `patch: false`. The patch is capped by `cappedDiff`; a cut patch ends with a line saying so and how to read the rest.
 * Returns `{ reply, summary }` (`reply` as the Inbox's `postBlockedRun`); throws an `InboxError` when the Inbox is unreachable or refuses.
 */
export function sendBlockedRun(ctx, task) {
  const block = task.pendingBlock;
  const patch = block.patch === false || !task.base ? '' : ctx.git.cappedDiff(`${task.base}...${block.commit}`, `git diff ${task.base}...HEAD\` in \`${task.path}`);
  const summary = (SUMMARY[block.kind] ?? SUMMARY[BLOCKED_KINDS.escalate])(task, block.title, block.maxLoops);
  const reply = ctx.inbox.postBlockedRun({
    slug: task.slug,
    taskId: task.taskId,
    specRevision: block.specRevision,
    idempotencyCommit: `${block.commit}#${block.attempt}`,
    published: block.published,
    title: block.title,
    summary,
    findings: block.findings,
    questions: block.questions,
    patch,
  });
  return { reply, summary };
}
