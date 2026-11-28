// Keybinding action `attach`: open a terminal (a new Herdr tab) in a Task's worktree, so a Decision Maker can fix it by hand.
// The Task is the one whose Herdr workspace the action was invoked from (`HERDR_WORKSPACE_ID`), or the `slug/task_id` given as an argument.
// The plugin notices the human's commit on its next poll and runs the Review Gate again (see `decisions.js`).
import { envWithoutToken } from './config.js';
import { createHerdr } from './herdr.js';
import { loadState } from './state.js';

/** The Task an action was invoked for: `slug/task_id` from the arguments, else the one whose workspace is focused. Shared by `block` and `rerun` (#9). */
export function focusedTask(state, env, args) {
  const task = args[0] ? state.tasks[args[0]] : Object.values(state.tasks).find((t) => t.workspaceId && t.workspaceId === env.HERDR_WORKSPACE_ID);
  if (!task) throw new Error(args[0] ? `no Task ${args[0]}` : 'this workspace is not a Ginflow Task; pass slug/task_id');
  return task;
}

export function attachTerminal(config, env = process.env, args = []) {
  const task = focusedTask(loadState(config.stateDir), env, args);
  if (!task.workspaceId || !task.path) throw new Error(`Task ${task.slug}/${task.taskId} has no worktree workspace to attach to`);
  createHerdr(config, envWithoutToken(env)).openTerminal({ workspaceId: task.workspaceId, path: task.path, label: `${task.slug}/${task.taskId}` });
  return task;
}
