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
  delete task.tabs; // the workspace took its tabs with it
}

// Agent tabs. `task.tabs` is `{ [role]: { tabId, terminalId? } }`: the latest tab per role, by Herdr tab id (CAO records a step's terminal only when
// the step completes, so an errored or timed-out step's tab is known by tab id alone). `terminalId` is CAO's terminal for it, kept only when CAO
// reported one. A tab that cannot be closed is logged and forgotten: it costs a stray tab and never fails the Poll or changes a Task's work.

/** Close one agent tab; one Herdr no longer has (the operator closed it) counts as closed. */
function closeTab(ctx, task, role, { tabId }) {
  try {
    ctx.herdr.closeTab(tabId);
  } catch (error) {
    if (!/tab_not_found/.test(error.message)) ctx.log(`${task.slug}/${task.taskId}: herdr could not close the ${role} tab ${tabId}: ${error.message}`);
  }
}

/** Close the role's previous tab, before the role's next step starts. */
export function closeRoleTab(ctx, task, role) {
  const tab = task.tabs?.[role];
  if (!tab) return;
  closeTab(ctx, task, role, tab);
  delete task.tabs[role];
}

/** Close every agent tab of the Task (a re-run starts fresh ones). */
export function closeAgentTabs(ctx, task) {
  for (const [role, tab] of Object.entries(task.tabs ?? {})) closeTab(ctx, task, role, tab);
  delete task.tabs;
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
