// Merge watcher: notices a human merged a task PR, keeps the stack valid, and leaves nothing behind.
// Retargets PRs stacked on the merged branch to that PR's own base, removes the worktree, closes the Herdr workspace and resolves the Inbox thread.
// Each cleanup step is remembered in `task.cleanup`, so a step that fails (Herdr or the Inbox unreachable) is retried on the next poll without repeating the others.
import { existsSync } from 'node:fs';
import { envWithoutToken } from './config.js';
import { run } from './git.js';

/** The Inbox's `resolve_message` accepts any message id of the thread, or its thread id. The Inbox bridge records the id on `task.inboxThreadId`. */
function resolveThread(ctx, threadId) {
  const [cmd, ...args] = ctx.config.inboxCommand.trim().split(/\s+/);
  run(cmd, [...args, 'inbox', 'call', 'resolve_message', '-'], { cwd: ctx.config.repo, env: envWithoutToken(), input: JSON.stringify({ message_id: threadId }) });
}

function removeWorktree(ctx, task) {
  if (task.workspaceId) {
    try {
      ctx.herdr.removeWorktree(task.workspaceId);
    } catch (error) {
      ctx.log(`herdr could not remove the worktree of ${task.branch}: ${error.message}; using git`);
    }
  }
  if (task.path && existsSync(task.path)) ctx.g.git('worktree', 'remove', task.path); // never forced: uncommitted files in it stay and are logged
}

function closeWorkspace(ctx, task) {
  if (!task.workspaceId) return;
  try {
    ctx.herdr.closeWorkspace(task.workspaceId);
  } catch (error) {
    if (!/workspace_not_found/.test(error.message)) throw error; // already gone, for example closed together with its worktree
  }
  task.workspaceId = null;
}

const steps = (ctx, task) => [
  ['retargeted', () => ctx.publisher.retargetPRs({ from: task.branch, to: task.mergedInto })],
  ['worktree', () => removeWorktree(ctx, task)],
  ['workspace', () => closeWorkspace(ctx, task)],
  ['thread', () => task.inboxThreadId && resolveThread(ctx, task.inboxThreadId)],
];

/** Run the cleanup steps still pending for a merged Task. */
export function cleanUpMerged(ctx, task) {
  task.cleanup ??= {};
  for (const [name, step] of steps(ctx, task)) {
    if (task.cleanup[name]) continue;
    try {
      step();
      task.cleanup[name] = true;
      ctx.save();
    } catch (error) {
      ctx.log(`${task.slug}/${task.taskId}: cleanup after merge, ${name}: ${error.message}; will retry on the next poll`);
    }
  }
}

/** For a published Task: has a human merged its PR? If so the Task becomes `merged` and records the branch the PR merged into. */
export function watchMerge(ctx, task) {
  if (!task.prNumber) return;
  const pr = ctx.publisher.prInfo(task.prNumber);
  if (pr.state !== 'MERGED') return;
  task.phase = 'merged';
  task.mergedInto = pr.baseRefName;
  task.cleanup = {};
  ctx.save();
  ctx.log(`${task.slug}/${task.taskId}: PR merged into ${pr.baseRefName}`);
}
