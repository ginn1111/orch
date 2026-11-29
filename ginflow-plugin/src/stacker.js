// Stacker: a Task stacked on its dependencies' reviewed work. It starts each Task that can start (its branch and worktree, opened as a Herdr
// workspace), keeps a started Task on its dependencies' latest reviewed heads, and picks the branch its PR targets.
//
//   Start     a Task with no dependencies starts at the shaped commit; one with dependencies waits (WAITING) until every one has passed review,
//             then its branch takes every dependency's reviewed head: the first head, with the others merged in (`--no-ff`, in graph order).
//   Follow    a Task stacked on work that is not reviewed (blocked, being fixed, re-reviewed, abandoned, or itself held) is held; once every
//             dependency is reviewed again, their reviewed heads are merged into its branch (a merge, never a rebase: the pushed branch only
//             moves forward), that commit becomes its base, and its Review Gate runs again.
//   Conflict  reviewed heads that conflict when merged make the Task a Blocked Run (`dependency_conflict`); no worktree is left mid-merge.
//
// Taking the reviewed heads is one operation for both: build the commit holding every head without touching a worktree (`merge-tree`), then
// bring the branch to it: a fast-forward when the branch has no work of its own yet, else a `--no-ff` merge. That commit is the Task's base,
// so `{base}...HEAD` shows only the Task's own changes. Every step is safe to repeat after a crash.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { closeWorkspace } from './cleanup.js';
import {
  addWaiting,
  begin,
  blockOnConflict,
  blockOnAbandoned,
  followsDependencies,
  hasPassedReview,
  hasReviewedHead,
  hold,
  refreshed,
  release,
  startRefresh,
  taskBranch,
  taskKey,
  taskWorktree,
  workspaceLabel,
} from './task-lifecycle.js';

// ---- dependencies --------------------------------------------------------------------------------------------------------------------------

/** The ids `def` depends on, in graph order, without the ones a Decision Maker dropped (`task.droppedDeps`, after `dependency_abandoned`). */
const dependencyIds = (ctx, slug, def) => {
  const dropped = ctx.state.tasks[taskKey(slug, def.id)]?.droppedDeps ?? [];
  return def.dependsOn.filter((id) => !dropped.includes(id));
};

/** The state records of the Tasks `def` depends on, in graph order (undefined for one not started yet). */
const dependencyRecords = (ctx, slug, def) => dependencyIds(ctx, slug, def).map((id) => ctx.state.tasks[taskKey(slug, id)]);

const defOf = (ctx, task) => ctx.specs.shaped(ctx.state.handoffs[task.handoffKey]).tasks.find((t) => t.id === task.taskId);

/** Dependency id -> its reviewed head, as of now. */
const reviewedHeads = (dependencies) => Object.fromEntries(dependencies.map((d) => [d.taskId, d.reviewedCommit]));

/** A dependency, or one further down the stack, is not reviewed: blocked, being fixed, being reviewed again, abandoned, or itself held. */
const isHeld = (ctx, task) => dependencyRecords(ctx, task.slug, defOf(ctx, task)).some((d) => !d || !hasReviewedHead(d) || (d.phase === 'published' && isHeld(ctx, d)));

// ---- worktrees and workspaces --------------------------------------------------------------------------------------------------------------

/** Keep `.worktrees/` out of the main checkout's status, without touching tracked files. */
function ignoreWorktreesDir(g) {
  const exclude = join(g.git('rev-parse', '--git-path', 'info/exclude').replace(/^(?!\/)/, `${g.repo}/`));
  const current = existsSync(exclude) ? readFileSync(exclude, 'utf8') : '';
  if (!current.split('\n').includes('/.worktrees/')) appendFileSync(exclude, `${current.endsWith('\n') || current === '' ? '' : '\n'}/.worktrees/\n`);
}

/**
 * Ensure the Task's worktree on `feat/{slug}/{task_id}` exists at `base` and is open in Herdr. Safe to repeat after a crash.
 * Fallback when the Herdr CLI refuses (not running, or no worktree support): a plain `git worktree`, no workspace.
 */
function ensureTaskWorktree(ctx, { slug, taskId, base }) {
  const { g, herdr, log, config } = ctx;
  const branch = taskBranch(slug, taskId);
  const path = taskWorktree(config, slug, taskId);
  const label = workspaceLabel(slug, taskId, 'EXECUTING');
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

/** A Herdr workspace without a worktree for a Task that cannot start yet, so its WAITING state is visible; null when Herdr refuses. */
function openWaitingWorkspace(ctx, { slug, taskId }) {
  try {
    return ctx.herdr.createWorkspace({ label: workspaceLabel(slug, taskId, 'WAITING') });
  } catch (error) {
    ctx.log(`herdr could not open a waiting workspace for ${taskKey(slug, taskId)}: ${error.message}`);
    return null;
  }
}

/** Close the waiting workspace once the Task gets its worktree workspace. */
function closeWaitingWorkspace(ctx, task) {
  try {
    closeWorkspace(ctx, task);
  } catch (error) {
    ctx.log(`herdr could not close the waiting workspace of ${taskKey(task.slug, task.taskId)}: ${error.message}`);
  }
}

// ---- taking the reviewed heads -------------------------------------------------------------------------------------------------------------

/**
 * The commit that holds every dependency's reviewed head and none of the Task's own work, built without touching any worktree: the first
 * head, with each other head merged in. A head already contained in it is skipped; one that contains it replaces it.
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
        const merged = ctx.g.mergeTree(target, dependency.head);
        if (merged.conflicts) return { conflict: { branches: [...included, dependency.branch], files: merged.conflicts } };
        target = ctx.g.commitTree(merged.tree, [target, dependency.head], `Merge ${dependency.branch}`);
      }
    }
    included.push(dependency.branch);
  }
  return { target };
}

/**
 * Bring the Task's branch (checked out in its worktree at `path`) to contain every dependency's reviewed head (`[{ branch, head }]`, graph
 * order). A branch with no work of its own yet fast-forwards to the combined commit; one with work merges it (`--no-ff`). A human who already
 * resolved a conflict by merging every head into the branch has made the base. A failure that is not a content conflict throws: retried.
 * @returns {{ base: string } | { conflict: { branches: string[], files: string[] } }} the base, or the conflict (the worktree is left clean)
 */
function takeReviewedHeads(ctx, { path, branch, dependencies }) {
  const git = (...args) => ctx.g.git('-C', path, ...args);
  const has = (ancestor, rev) => ctx.g.try('-C', path, 'merge-base', '--is-ancestor', ancestor, rev) !== null;
  if (ctx.g.try('-C', path, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD') !== null) git('merge', '--abort'); // left half done by a crash
  const combined = combineReviewedHeads(ctx, dependencies);
  if (combined.conflict) {
    const hasAll = (rev) => dependencies.every((d) => has(d.head, rev));
    const own = hasAll('HEAD') ? (ctx.g.try('-C', path, 'rev-list', '--first-parent', '--reverse', `${dependencies[0].head}..HEAD`) ?? '').split('\n').filter(Boolean) : [];
    const base = own.find(hasAll);
    return base ? { base } : combined;
  }
  const { target } = combined;
  if (has(target, 'HEAD')) return { base: target };
  if (has('HEAD', target)) {
    git('merge', '--ff-only', target);
    return { base: target };
  }
  try {
    git('merge', '--no-ff', '-m', `Merge ${dependencies.map((d) => d.branch).join(', ')} into ${branch}`, target);
  } catch (error) {
    const files = git('diff', '--name-only', '--diff-filter=U').split('\n').filter(Boolean);
    if (files.length === 0) throw error;
    git('merge', '--abort');
    return { conflict: { branches: [branch, ...dependencies.map((d) => d.branch)], files } };
  }
  return { base: target };
}

const headsOf = (dependencies) => dependencies.map((d) => ({ branch: d.branch, head: d.reviewedCommit }));

// ---- the stacker's interface ---------------------------------------------------------------------------------------------------------------

/** Start every Task that can start, and record WAITING the ones that cannot yet. One Task's failure is logged; the others go on. */
export function startTasks(ctx) {
  for (const handoff of Object.values(ctx.state.handoffs)) {
    if (handoff.rejected) continue;
    for (const def of ctx.specs.shaped(handoff).tasks) {
      const key = taskKey(handoff.slug, def.id);
      const existing = ctx.state.tasks[key];
      if (existing && existing.phase !== 'waiting') continue;
      const dependencies = dependencyRecords(ctx, handoff.slug, def);
      const pending = dependencyIds(ctx, handoff.slug, def).filter((id, i) => !hasPassedReview(dependencies[i]));
      if (pending.length > 0) {
        if (!existing) addWaiting(ctx, { handoff, def, workspaceId: openWaitingWorkspace(ctx, { slug: handoff.slug, taskId: def.id }) }, pending);
        continue;
      }
      const start = dependencies.length === 0 ? handoff.commit : dependencies[0].reviewedCommit;
      try {
        if (existing) closeWaitingWorkspace(ctx, existing);
        const { workspaceId, path, branch } = ensureTaskWorktree(ctx, { slug: handoff.slug, taskId: def.id, base: start });
        const taken = dependencies.length > 1 ? takeReviewedHeads(ctx, { path, branch, dependencies: headsOf(dependencies) }) : { base: start };
        begin(ctx, { handoff, def }, { base: taken.base, branch, path, workspaceId, depHeads: reviewedHeads(dependencies), conflict: taken.conflict, commit: start });
      } catch (error) {
        ctx.log(`could not start ${key}: ${error.message}`);
      }
    }
  }
}

/** The ids of the Task's dependencies (dropped ones excluded) that are abandoned. */
export const abandonedDependencies = (ctx, task) => dependencyIds(ctx, task.slug, defOf(ctx, task)).filter((id) => ctx.state.tasks[taskKey(task.slug, id)]?.phase === 'abandoned');

/**
 * Every Task directly stacked on an abandoned Task (waiting, or started and following its dependencies) becomes a Blocked Run
 * (`dependency_abandoned`). Dependents further down keep waiting: their own dependency is not abandoned. A Task already a Blocked Run is
 * not posted again, so a repeated poll posts nothing new. One Task's failure is logged; the others go on.
 */
export function blockDependents(ctx) {
  for (const task of Object.values(ctx.state.tasks)) {
    if (task.phase !== 'waiting' && !followsDependencies(task)) continue;
    try {
      const abandonedIds = abandonedDependencies(ctx, task);
      if (abandonedIds.length > 0) blockOnAbandoned(ctx, task, abandonedIds);
    } catch (error) {
      ctx.log(`could not block ${taskKey(task.slug, task.taskId)} on its abandoned dependency: ${error.message}; will retry on the next poll`);
    }
  }
}

/**
 * A Task being abandoned by a Follow-up decision has no worktree yet when it never started: give it one on the Parent Branch's shaped
 * commit, where the Scribe drafts the Follow-up Spec. Returns what the Task record takes.
 */
export function openFollowUpWorktree(ctx, task) {
  const handoff = ctx.state.handoffs[task.handoffKey];
  closeWaitingWorkspace(ctx, task);
  return ensureTaskWorktree(ctx, { slug: task.slug, taskId: task.taskId, base: handoff.commit });
}

/**
 * Keep a started Task on its dependencies' latest reviewed work. Returns true while it is held (it must not advance in this poll). Released,
 * or built on heads that were replaced, it takes the dependencies' reviewed heads (phase `refresh`), then resumes; a conflict is a Blocked Run.
 */
export function followDependencies(ctx, task) {
  if (!followsDependencies(task) || !task.depHeads || Object.keys(task.depHeads).length === 0) return false;
  if (isHeld(ctx, task)) {
    hold(ctx, task);
    return true;
  }
  const dependencies = dependencyRecords(ctx, task.slug, defOf(ctx, task));
  const heads = reviewedHeads(dependencies);
  if (task.phase === 'refresh') release(task);
  else if (task.held || Object.entries(heads).some(([id, head]) => task.depHeads[id] !== head)) startRefresh(ctx, task);
  if (task.phase !== 'refresh') return false;
  const taken = takeReviewedHeads(ctx, { path: task.path, branch: task.branch, dependencies: headsOf(dependencies) });
  if (taken.conflict) blockOnConflict(ctx, task, taken.conflict, ctx.g.revParse(task.branch));
  else refreshed(ctx, task, { base: taken.base, depHeads: heads });
  return false;
}

/**
 * Before a published Task is reviewed again, merge what humans added to its branch on GitHub (a stacked PR merged into it) into its
 * worktree, so the reviewed head is a fast-forward of origin's branch and its push never needs a force. A merge, never a rebase.
 * @returns {{ conflict: { branches: string[], files: string[] } } | null} the conflict (the worktree is left clean), or null
 */
export function takePublishedBranch(ctx, task) {
  if (!task.prUrl) return null;
  const remote = `refs/remotes/origin/${task.branch}`;
  ctx.g.fetch(`+refs/heads/${task.branch}:${remote}`);
  const has = (ancestor, rev) => ctx.g.try('-C', task.path, 'merge-base', '--is-ancestor', ancestor, rev) !== null;
  if (has(remote, 'HEAD')) return null;
  const git = (...args) => ctx.g.git('-C', task.path, ...args);
  try {
    git('merge', '--no-ff', '-m', `Merge origin/${task.branch} into ${task.branch}`, remote);
  } catch (error) {
    const files = git('diff', '--name-only', '--diff-filter=U').split('\n').filter(Boolean);
    if (files.length === 0) throw error;
    git('merge', '--abort');
    return { conflict: { branches: [task.branch, `origin/${task.branch}`], files } };
  }
  ctx.log(`${taskKey(task.slug, task.taskId)}: merged origin/${task.branch} before review`);
  return null;
}

/** The branch a merged Task's PR landed in, followed through earlier merges of Tasks that were themselves stacked. */
function liveBranch(ctx, branch) {
  const merged = Object.values(ctx.state.tasks).find((t) => t.phase === 'merged' && t.branch === branch);
  return merged ? liveBranch(ctx, merged.mergedInto) : branch;
}

/**
 * Where the Task's PR goes. One dependency: that dependency's branch (or where its PR was merged), so the PR shows only this Task's changes.
 * Otherwise the Parent Branch; with several dependencies `mergeAfter` lists their PR URLs, which a human merges first.
 * @returns {{ base: string, mergeAfter: string[] }}
 */
export function pullRequestTarget(ctx, handoff, def) {
  const dependencies = dependencyRecords(ctx, handoff.slug, def);
  if (dependencies.length === 1) {
    const [dependency] = dependencies;
    return { base: dependency.phase === 'merged' ? liveBranch(ctx, dependency.mergedInto) : dependency.branch, mergeAfter: [] };
  }
  return { base: handoff.parentBranch, mergeAfter: dependencies.length > 1 ? dependencies.map((d) => d.prUrl) : [] };
}
