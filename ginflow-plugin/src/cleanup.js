// Cleanup shared by the merge watcher (a merged Task) and abandoning (a Task a human gave up): the worktree, the Herdr workspace, and a
// runner that remembers each finished step in `task.cleanup`, so a step that fails is retried on the next poll without repeating the others.
import { existsSync } from 'node:fs';

/** Remove the Task's worktree through Herdr, then through git when it is still there. Never forced unless `force`: uncommitted files stay. */
export function removeWorktree(ctx, task, { force = false } = {}) {
  if (task.workspaceId) {
    try {
      ctx.herdr.removeWorktree(task.workspaceId);
    } catch (error) {
      ctx.log(`herdr could not remove the worktree of ${task.branch}: ${error.message}; using git`);
    }
  }
  if (task.path && existsSync(task.path)) ctx.git.run('worktree', 'remove', ...(force ? ['--force'] : []), task.path);
}

/** Close the Task's Herdr workspace; one that is already gone (closed together with its worktree) counts as closed. */
export function closeWorkspace(ctx, task) {
  if (!task.workspaceId) return;
  try {
    ctx.herdr.closeWorkspace(task.workspaceId);
  } catch (error) {
    if (!/workspace_not_found/.test(error.message)) throw error;
  }
  task.workspaceId = null;
}

/** Run the steps (`[name, fn]`) not yet recorded in `task.cleanup`. Returns true once every step is done. */
export function cleanUp(ctx, task, steps, what) {
  task.cleanup ??= {};
  for (const [name, step] of steps) {
    if (task.cleanup[name]) continue;
    try {
      step();
      task.cleanup[name] = true;
      ctx.save();
    } catch (error) {
      ctx.log(`${task.slug}/${task.taskId}: ${what}, ${name}: ${error.message}; will retry on the next poll`);
    }
  }
  return steps.every(([name]) => task.cleanup[name]);
}
