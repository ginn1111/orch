// Stacker: creates a Task's branch and worktree at its base and opens it as a Herdr workspace.
// A Task with no dependencies starts at the shaped commit, one with a dependency at its reviewed head, one with several at the merge of their
// reviewed heads; a re-reviewed dependency's head is merged into the dependent's branch.
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { closeWorkspace } from './cleanup.js';
import { envWithoutToken } from './config.js';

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

/**
 * In the Task's worktree (on its branch at the first dependency's reviewed head), `git merge --no-ff` each other dependency's reviewed head.
 * `dependencies` is `[{ branch, head }]` in graph order. A head already contained in the branch is skipped, so a repeat after a crash is safe.
 * @returns {{ base: string } | { conflict: { branches: string[], files: string[] } }} the merge result, or the conflict after the merge was aborted
 */
export function mergeDependencies(ctx, { path, branch, dependencies }) {
  const git = (...args) => ctx.g.git('-C', path, ...args);
  if (ctx.g.try('-C', path, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD') !== null) git('merge', '--abort'); // a merge left half done by a crash
  const merged = [dependencies[0].branch];
  for (const dependency of dependencies.slice(1)) {
    if (ctx.g.try('-C', path, 'merge-base', '--is-ancestor', dependency.head, 'HEAD') === null) {
      try {
        git('merge', '--no-ff', '-m', `Merge ${dependency.branch} into ${branch}`, dependency.head);
      } catch (error) {
        const files = git('diff', '--name-only', '--diff-filter=U').split('\n').filter(Boolean);
        if (files.length === 0) throw error; // not a content conflict (identity, dirty worktree, ...): retried on the next poll
        git('merge', '--abort');
        return { conflict: { branches: [...merged, dependency.branch], files } };
      }
    }
    merged.push(dependency.branch);
  }
  return { base: git('rev-parse', 'HEAD') };
}

/** A Task has passed review once it is published, and stays reviewed after a human merges it. One held behind a dependency being changed  has not: its head is about to be replaced. */
export const hasPassedReview = (task) => (task?.phase === 'published' && !task.held) || task?.phase === 'merged';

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
  try {
    closeWorkspace(ctx, task);
  } catch (error) {
    ctx.log(`herdr could not close the waiting workspace of ${taskKey(task.slug, task.taskId)}: ${error.message}`);
  }
}

/**
 * The commit that holds every dependency's reviewed head and none of the Task's own work, built without touching any worktree:
 * the first head, with each other head merged in (`merge-tree`). A head already contained in it is skipped; one that contains it replaces it.
 * @returns {{ target: string } | { conflict: { branches: string[], files: string[] } }}
 */
function combineReviewedHeads(ctx, dependencies) {
  const contains = (ancestor, descendant) => ctx.g.try('merge-base', '--is-ancestor', ancestor, descendant) !== null;
  let target = dependencies[0].head;
  const included = [dependencies[0].branch];
  for (const dependency of dependencies.slice(1)) {
    if (!contains(dependency.head, target)) {
      if (contains(target, dependency.head)) target = dependency.head;
      else {
        const r = spawnSync('git', ['-C', ctx.g.repo, 'merge-tree', '--write-tree', '--name-only', target, dependency.head], { encoding: 'utf8', env: envWithoutToken() });
        if (r.status === 1) return { conflict: { branches: [...included, dependency.branch], files: r.stdout.split('\n\n')[0].split('\n').slice(1).filter(Boolean) } };
        if (r.status !== 0) throw new Error(`git merge-tree failed: ${(r.stderr || r.stdout).trim()}`);
        target = ctx.g.git('commit-tree', r.stdout.split('\n')[0], '-p', target, '-p', dependency.head, '-m', `Merge ${dependency.branch}`);
      }
    }
    included.push(dependency.branch);
  }
  return { target };
}

/**
 * A dependency was re-reviewed. In the Task's worktree, `git merge --no-ff` the commit holding every dependency's reviewed head into the Task
 * branch (never a rebase: the branch only moves forward, so it never needs a force-push). That commit is the Task's new base, so `{base}...HEAD` still
 * shows only the Task's own changes. A head already contained is not merged again, so a repeat after a crash is safe.
 * `dependencies` is `[{ branch, head }]` in graph order.
 * @returns {{ base: string } | { conflict: { branches: string[], files: string[] } }} the merge aborted on a conflict
 */
export function mergeReviewedHeads(ctx, { path, branch, dependencies }) {
  const git = (...args) => ctx.g.git('-C', path, ...args);
  if (ctx.g.try('-C', path, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD') !== null) git('merge', '--abort'); // a merge left half done by a crash
  const combined = combineReviewedHeads(ctx, dependencies);
  if (combined.conflict) {
    // A human who resolved the conflict by hand already merged every head into the branch: their merge is the base.
    const contains = (rev) => dependencies.every((d) => ctx.g.try('-C', path, 'merge-base', '--is-ancestor', d.head, rev) !== null);
    const own = contains('HEAD') ? (ctx.g.try('-C', path, 'rev-list', '--first-parent', '--reverse', `${dependencies[0].head}..HEAD`) ?? '').split('\n').filter(Boolean) : [];
    const base = own.find(contains);
    return base ? { base } : combined;
  }
  const { target } = combined;
  if (ctx.g.try('-C', path, 'merge-base', '--is-ancestor', target, 'HEAD') === null) {
    try {
      git('merge', '--no-ff', '-m', `Merge ${dependencies.map((d) => d.branch).join(', ')} into ${branch}`, target);
    } catch (error) {
      const files = git('diff', '--name-only', '--diff-filter=U').split('\n').filter(Boolean);
      if (files.length === 0) throw error; // not a content conflict (identity, dirty worktree, ...): retried on the next poll
      git('merge', '--abort');
      return { conflict: { branches: [branch, ...dependencies.map((d) => d.branch)], files } };
    }
  }
  return { base: target };
}
