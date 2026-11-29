// Merge watcher: notices a human merged a task PR, keeps the stack valid, and leaves nothing behind.
// Retargets PRs stacked on the merged branch to that PR's own base, removes the worktree, closes the Herdr workspace and resolves the Inbox thread.
// Each cleanup step is remembered in `task.cleanup`, so a step that fails (Herdr or the Inbox unreachable) is retried on the next poll without repeating the others.
import { cleanUp, closeWorkspace, removeWorktree } from './cleanup.js';

const steps = (ctx, task) => [
  ['retargeted', () => ctx.publisher.retargetPRs({ from: task.branch, to: task.mergedInto })],
  ['worktree', () => removeWorktree(ctx, task)],
  ['workspace', () => closeWorkspace(ctx, task)],
  ['thread', () => task.inboxThreadId && ctx.inbox.call('resolve_message', { message_id: task.inboxThreadId })],
];

/** Run the cleanup steps still pending for a merged Task. */
export const cleanUpMerged = (ctx, task) => void cleanUp(ctx, task, steps(ctx, task), 'cleanup after merge');

/**
 * For a published Task: has a human merged its PR? If so the Task becomes `merged` and records the branch the PR merged into, the commit
 * GitHub's merge made (`mergeCommit`: a merge, squash or the last rebased commit) and the head that was merged (`mergedHead`).
 */
export function watchMerge(ctx, task) {
  if (!task.prNumber) return;
  const pr = ctx.publisher.prInfo(task.prNumber);
  if (pr.state !== 'MERGED') return;
  task.phase = 'merged';
  task.mergedInto = pr.baseRefName;
  task.mergeCommit = pr.mergeCommit?.oid ?? null;
  task.mergedHead = pr.headRefOid ?? null;
  task.cleanup = {};
  ctx.save();
  ctx.log(`${task.slug}/${task.taskId}: PR merged into ${pr.baseRefName}`);
}
