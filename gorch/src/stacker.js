// Stacker: a Task stacked on its dependencies' reviewed work. It starts each Task that can start (its branch and worktree, opened as a Herdr
// workspace), keeps a started Task on its dependencies' latest reviewed heads, and picks the branch its PR targets.
//
//   Start     a Task with no dependencies starts at the shaped commit; one with dependencies waits (WAITING, in its own worktree workspace at
//             the shaped commit) until every one has passed review, then its worktree is reset to the first head (unless a human committed or edited there: a
//             Blocked Run, `human_commit_waiting`), and its branch takes every dependency's reviewed head: the first head,
//             with the others merged in (`--no-ff`, in graph order).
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
  taskRef,
  taskWorktree,
} from './task-lifecycle.js';

// ---- dependencies --------------------------------------------------------------------------------------------------------------------------

/** The ids `def` depends on, in graph order, without the ones a Decision Maker dropped (`task.droppedDeps`, after `dependency_abandoned`). */
const dependencyIds = (ctx, slug, def) => {
  const dropped = ctx.state.tasks[taskKey({ slug, taskId: def.id })]?.droppedDeps ?? [];
  return def.dependsOn.filter((id) => !dropped.includes(id));
};

/** The state records of the Tasks `def` depends on, in graph order (undefined for one not started yet). */
const dependencyRecords = (ctx, slug, def) => dependencyIds(ctx, slug, def).map((taskId) => ctx.state.tasks[taskKey({ slug, taskId })]);

const defOf = (ctx, task) => ctx.specs.shaped(ctx.state.handoffs[task.handoffKey]).tasks.find((t) => t.id === task.taskId);

/** Dependency id -> its reviewed head, as of now. */
const reviewedHeads = (dependencies) => Object.fromEntries(dependencies.map((d) => [d.taskId, d.reviewedCommit]));

/** A dependency, or one further down the stack, is not reviewed: blocked, being fixed, being reviewed again, abandoned, or itself held. */
const isHeld = (ctx, task) => dependencyRecords(ctx, task.slug, defOf(ctx, task)).some((d) => !d || !hasReviewedHead(d) || (d.phase === 'published' && isHeld(ctx, d)));

// ---- worktrees and workspaces --------------------------------------------------------------------------------------------------------------

/** Keep `.worktrees/` out of the main checkout's status, without touching tracked files. */
function ignoreWorktreesDir(git) {
  const exclude = join(git.run('rev-parse', '--git-path', 'info/exclude').replace(/^(?!\/)/, `${git.repo}/`));
  const current = existsSync(exclude) ? readFileSync(exclude, 'utf8') : '';
  if (!current.split('\n').includes('/.worktrees/')) appendFileSync(exclude, `${current.endsWith('\n') || current === '' ? '' : '\n'}/.worktrees/\n`);
}

/**
 * Ensure the Task's worktree on `feat/{slug}/{task_id}` exists at `base` and is open in Herdr. Safe to repeat after a crash.
 * Fallback when the Herdr CLI refuses (not running, or no worktree support): a plain `git worktree`, no workspace.
 */
function ensureTaskWorktree(ctx, ref, base) {
  const { git, herdr, log, config } = ctx;
  const branch = taskBranch(ref);
  const path = taskWorktree(config, ref);
  const label = taskKey(ref);
  ignoreWorktreesDir(git);
  try {
    const workspaceId = existsSync(path) ? herdr.openWorktree({ path, label }) : herdr.createWorktree({ branch, base, path, label });
    return { workspaceId, path, branch };
  } catch (error) {
    log(`herdr could not provide a worktree workspace for ${branch}: ${error.message}; falling back to a plain git worktree`);
    if (!existsSync(path)) {
      const exists = git.try('rev-parse', '--verify', '--quiet', `refs/heads/${branch}`) !== null;
      git.run('worktree', 'add', ...(exists ? [path, branch] : ['-b', branch, path, base]));
    }
    return { workspaceId: null, path, branch };
  }
}

/**
 * A Task recorded before WAITING Tasks had a worktree (no `path`, no `openedAt`) and never started: open its worktree workspace at the shaped
 * commit now and fill those fields, so it starts, resets, and is decided on like any other WAITING Task. Its old bare workspace is closed.
 */
function migrateLegacyWaiting(ctx, task, handoff) {
  const { workspaceId, path, branch } = ensureTaskWorktree(ctx, task, handoff.commit);
  const old = task.workspaceId;
  Object.assign(task, { workspaceId, path, branch, openedAt: handoff.commit });
  delete task.reportedTokens; // the new workspace shows nothing yet
  delete task.statusPane;
  if (old && old !== workspaceId) {
    try {
      ctx.herdr.closeWorkspace(old);
    } catch (error) {
      ctx.log(`${taskKey(task)}: herdr could not close the old waiting workspace: ${error.message}`);
    }
  }
  ctx.save();
  ctx.log(`${taskKey(task)}: opened a worktree for a WAITING Task recorded without one`);
}

// ---- taking the reviewed heads -------------------------------------------------------------------------------------------------------------

/**
 * The commit that holds every dependency's reviewed head and none of the Task's own work, built without touching any worktree: the first
 * head, with each other head merged in. A head already contained in it is skipped; one that contains it replaces it.
 * @returns {{ target: string } | { conflict: { branches: string[], files: string[] } }}
 */
function combineReviewedHeads(ctx, dependencies) {
  const contains = (ancestor, descendant) => ctx.git.isAncestor(ancestor, descendant);
  let target = dependencies[0].head;
  const included = [dependencies[0].branch];
  for (const dependency of dependencies.slice(1)) {
    if (!contains(dependency.head, target)) {
      if (contains(target, dependency.head)) target = dependency.head;
      else {
        const merged = ctx.git.mergeTree(target, dependency.head);
        if (merged.conflicts) return { conflict: { branches: [...included, dependency.branch], files: merged.conflicts } };
        target = ctx.git.commitTree(merged.tree, [target, dependency.head], `Merge ${dependency.branch}`);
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
  const inWorktree = (...args) => ctx.git.run('-C', path, ...args);
  const has = (ancestor, rev) => ctx.git.isAncestor(ancestor, rev, { cwd: path });
  if (ctx.git.try('-C', path, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD') !== null) inWorktree('merge', '--abort'); // left half done by a crash
  const combined = combineReviewedHeads(ctx, dependencies);
  if (combined.conflict) {
    const hasAll = (rev) => dependencies.every((d) => has(d.head, rev));
    const own = hasAll('HEAD') ? (ctx.git.try('-C', path, 'rev-list', '--first-parent', '--reverse', `${dependencies[0].head}..HEAD`) ?? '').split('\n').filter(Boolean) : [];
    const base = own.find(hasAll);
    return base ? { base } : combined;
  }
  const { target } = combined;
  if (has(target, 'HEAD')) return { base: target };
  if (has('HEAD', target)) {
    inWorktree('merge', '--ff-only', target);
    return { base: target };
  }
  try {
    inWorktree('merge', '--no-ff', '-m', `Merge ${dependencies.map((d) => d.branch).join(', ')} into ${branch}`, target);
  } catch (error) {
    const files = inWorktree('diff', '--name-only', '--diff-filter=U').split('\n').filter(Boolean);
    if (files.length === 0) throw error;
    inWorktree('merge', '--abort');
    return { conflict: { branches: [branch, ...dependencies.map((d) => d.branch)], files } };
  }
  return { base: target };
}

/**
 * Move a WAITING Task's worktree from the shaped commit it was opened at to `start`, its first dependency's reviewed head (`git reset --hard`).
 * Only while the branch is still where it was opened (or already at `start`: a crash after the reset) and no tracked file has uncommitted
 * edits: what a human did there is never discarded. Returns false then, and the worktree is left as it is.
 */
function resetToFirstHead(ctx, waiting, start) {
  const head = ctx.git.revParse(waiting.branch);
  if (head === start) return true;
  if (head !== waiting.openedAt) return false;
  if (ctx.git.run('-C', waiting.path, 'status', '--porcelain', '--untracked-files=no') !== '') return false; // untracked files survive a reset
  ctx.git.run('-C', waiting.path, 'reset', '--hard', start);
  return true;
}

const headsOf = (dependencies) => dependencies.map((d) => ({ branch: d.branch, head: d.reviewedCommit }));

// ---- the stacker's interface ---------------------------------------------------------------------------------------------------------------

/** Start every Task that can start, and record WAITING the ones that cannot yet. One Task's failure is logged; the others go on. */
export function startTasks(ctx) {
  for (const handoff of Object.values(ctx.state.handoffs)) {
    if (handoff.rejected) continue;
    for (const def of ctx.specs.shaped(handoff).tasks) {
      const ref = taskRef(handoff, def);
      const key = taskKey(ref);
      const existing = ctx.state.tasks[key];
      if (existing && !existing.path && !existing.openedAt) {
        try {
          migrateLegacyWaiting(ctx, existing, handoff);
        } catch (error) {
          ctx.log(`could not open a worktree for ${key}: ${error.message}`);
          continue;
        }
      }
      if (existing && existing.phase !== 'waiting') continue;
      const dependencies = dependencyRecords(ctx, handoff.slug, def);
      const pending = dependencyIds(ctx, handoff.slug, def).filter((id, i) => !hasPassedReview(dependencies[i]));
      const start = dependencies.length === 0 ? handoff.commit : dependencies[0].reviewedCommit;
      try {
        if (pending.length > 0) {
          if (!existing) addWaiting(ctx, { handoff, def }, ensureTaskWorktree(ctx, ref, handoff.commit), handoff.commit, pending);
          continue;
        }
        const { workspaceId, path, branch } = existing ?? ensureTaskWorktree(ctx, ref, start);
        const depHeads = reviewedHeads(dependencies);
        if (existing && !resetToFirstHead(ctx, existing, start)) {
          begin(ctx, { handoff, def }, { base: existing.openedAt, branch, path, workspaceId, depHeads, humanCommit: true });
          continue;
        }
        const taken = dependencies.length > 1 ? takeReviewedHeads(ctx, { path, branch, dependencies: headsOf(dependencies) }) : { base: start };
        begin(ctx, { handoff, def }, { base: taken.base, branch, path, workspaceId, depHeads, conflict: taken.conflict, commit: start });
      } catch (error) {
        ctx.log(`could not ${pending.length > 0 ? 'open a workspace for' : 'start'} ${key}: ${error.message}`);
      }
    }
  }
}

/** The ids of the Task's dependencies (dropped ones excluded) that are abandoned. */
export const abandonedDependencies = (ctx, task) => dependencyIds(ctx, task.slug, defOf(ctx, task)).filter((id) => ctx.state.tasks[taskKey({ slug: task.slug, taskId: id })]?.phase === 'abandoned');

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
      ctx.log(`could not block ${taskKey(task)} on its abandoned dependency: ${error.message}; will retry on the next poll`);
    }
  }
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
  if (taken.conflict) blockOnConflict(ctx, task, taken.conflict, ctx.git.revParse(task.branch));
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
  ctx.git.fetch(`+refs/heads/${task.branch}:${remote}`);
  if (ctx.git.isAncestor(remote, 'HEAD', { cwd: task.path })) return null;
  const inWorktree = (...args) => ctx.git.run('-C', task.path, ...args);
  try {
    inWorktree('merge', '--no-ff', '-m', `Merge origin/${task.branch} into ${task.branch}`, remote);
  } catch (error) {
    const files = inWorktree('diff', '--name-only', '--diff-filter=U').split('\n').filter(Boolean);
    if (files.length === 0) throw error;
    inWorktree('merge', '--abort');
    return { conflict: { branches: [task.branch, `origin/${task.branch}`], files } };
  }
  ctx.log(`${taskKey(task)}: merged origin/${task.branch} before review`);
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
