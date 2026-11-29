// Blocked Run: work that must stop is held in the Plannotator Inbox and never reaches GitHub (no push, no PR created or updated).
// This module says what a Blocked Run asks and sends it; `task-lifecycle.js` records it (`block`, phase `blocking`) and, once the Inbox has
// taken it (`postBlock`), makes the Task `blocked`. So an unreachable Inbox changes nothing and a retry never re-runs the review.
// Kinds: escalate, loops_exhausted, dependency_conflict (`patch: false`), scribe_failed (`patch: false`), dependency_abandoned (`patch: false`), change_requested (a blocked published Task).

export const MAX_PATCH_CHARS = 200_000;

const SUMMARY = {
  escalate: (task, title) => `Task ${task.taskId} (${title}) hit a Decision Boundary of the Shaped Spec during review.`,
  loops_exhausted: (task, title, maxLoops) => `Task ${task.taskId} (${title}) still has defects after ${maxLoops} review loops.`,
  dependency_conflict: (task, title) => `Task ${task.taskId} (${title}) could not take its dependencies' reviewed work: it conflicts when merged.`,
  scribe_failed: (task, title) => `The Scribe could not record the Human Decision for Task ${task.taskId} (${title}).`,
  dependency_abandoned: (task, title) => `Task ${task.taskId} (${title}) depends on a Task that was abandoned.`,
  change_requested: (task, title) => `A change was requested to the published work of Task ${task.taskId} (${title}).`,
};

/** A Blocked Run with no patch and no Decision Boundary questions (the three standard choices are asked). */
export const blockWithoutPatch = (kind, findings) => ({ kind, findings, questions: [], patch: false });

/** The Blocked Run for dependency heads that conflict when merged: the merge never produced a base, so there is no patch. */
export const dependencyConflictBlock = ({ branches, files }) => blockWithoutPatch('dependency_conflict', [`Conflicting branches: ${branches.join(', ')}`, `Conflicting files: ${files.join(', ')}`]);

/**
 * Send the Task's pending Blocked Run (`task.pendingBlock`) to its Inbox thread, with the patch from its base unless it has none.
 * Returns `{ reply, summary }` (`reply` as the Inbox's `postBlockedRun`); throws an `InboxError` when the Inbox is unreachable or refuses.
 */
export function sendBlockedRun(ctx, task) {
  const block = task.pendingBlock;
  let patch = '';
  if (block.patch !== false) {
    patch = ctx.g.git('diff', `${task.base}...${block.commit}`);
    if (patch.length > MAX_PATCH_CHARS) patch = `${patch.slice(0, MAX_PATCH_CHARS)}\n... patch truncated; run \`git diff ${task.base}...HEAD\` in ${task.path} for the rest`;
  }
  const summary = (SUMMARY[block.kind] ?? SUMMARY.escalate)(task, block.title, block.maxLoops);
  const reply = ctx.inbox.postBlockedRun({
    slug: task.slug,
    taskId: task.taskId,
    specRevision: block.specRevision,
    commit: block.keyCommit,
    published: block.published,
    title: block.title,
    summary,
    findings: block.findings,
    questions: block.questions,
    patch,
  });
  return { reply, summary };
}
