// Stacker: creates a Task's branch and worktree at its base and opens it as a Herdr workspace.
// Ticket #2 handles a Task with no dependencies (base = shaped commit). #5 adds one dependency (base = its reviewed head), #6 several, and the re-reviewed merge (#9).
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const taskKey = (slug, taskId) => `${slug}/${taskId}`;
export const taskBranch = (slug, taskId) => `feat/${slug}/${taskId}`;
export const taskWorktree = (config, slug, taskId) => join(config.repo, '.worktrees', slug, taskId);
export const workspaceLabel = (slug, taskId, state) => `${slug}/${taskId} [${state}]`;

/** Keep `.worktrees/` out of the main checkout's status, without touching tracked files. */
function ignoreWorktreesDir(g) {
  const exclude = join(g.git('rev-parse', '--git-path', 'info/exclude').replace(/^(?!\/)/, `${g.repo}/`));
  const current = existsSync(exclude) ? readFileSync(exclude, 'utf8') : '';
  if (!current.split('\n').includes('/.worktrees/')) appendFileSync(exclude, `${current.endsWith('\n') || current === '' ? '' : '\n'}/.worktrees/\n`);
}

/**
 * Ensure the Task's worktree on `feat/{slug}/{task_id}` exists at `base` and is open in Herdr. Safe to repeat after a crash.
 * Fallback when the Herdr CLI refuses (not running, or no worktree support): a plain `git worktree`, no workspace.
 * @returns {{ workspaceId: string | null, path: string, branch: string }}
 */
export function ensureTaskWorktree(ctx, { slug, taskId, base, initialState }) {
  const { g, herdr, log, config } = ctx;
  const branch = taskBranch(slug, taskId);
  const path = taskWorktree(config, slug, taskId);
  const label = workspaceLabel(slug, taskId, initialState);
  ignoreWorktreesDir(g);
  try {
    const workspaceId = existsSync(path) ? herdr.openWorktree({ path, label }) : herdr.createWorktree({ branch, base, path, label });
    return { workspaceId, path, branch };
  } catch (error) {
    log(`herdr could not provide a worktree workspace for ${branch}: ${error.message}; falling back to a plain git worktree`);
    if (!existsSync(path)) {
      const exists = g.try('rev-parse', '--verify', '--quiet', `refs/heads/${branch}`) !== null;
      g.git('worktree', 'add', ...(exists ? [path, branch] : ['-b', branch, path, base]));
    }
    return { workspaceId: null, path, branch };
  }
}

/** A Task has passed review once it is published, and stays reviewed after a human merges it. */
export const hasPassedReview = (task) => task?.phase === 'published' || task?.phase === 'merged';

/** The branch a merged Task's PR landed in, followed through earlier merges of Tasks that were themselves stacked. */
function liveBranch(ctx, branch) {
  const merged = Object.values(ctx.state.tasks).find((t) => t.phase === 'merged' && t.branch === branch);
  return merged ? liveBranch(ctx, merged.mergedInto) : branch;
}

/** The branch a stacked Task's PR targets: its dependency's branch, or where that branch's PR was merged if a human already merged it. */
export const stackedPrBase = (ctx, dependency) => (dependency.phase === 'merged' ? liveBranch(ctx, dependency.mergedInto) : dependency.branch);

/** Open a Herdr workspace without a worktree for a Task that cannot start yet, so its WAITING state is visible. */
export function openWaitingWorkspace(ctx, { slug, taskId }) {
  try {
    return ctx.herdr.createWorkspace({ label: workspaceLabel(slug, taskId, 'WAITING') });
  } catch (error) {
    ctx.log(`herdr could not open a waiting workspace for ${taskKey(slug, taskId)}: ${error.message}`);
    return null;
  }
}

/** Close the waiting workspace once the Task gets its worktree workspace. */
export function closeWaitingWorkspace(ctx, task) {
  if (!task.workspaceId) return;
  try {
    ctx.herdr.closeWorkspace(task.workspaceId);
    task.workspaceId = null;
  } catch (error) {
    ctx.log(`herdr could not close the waiting workspace of ${taskKey(task.slug, task.taskId)}: ${error.message}`);
  }
}
