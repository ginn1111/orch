// State provider: a Task's state, shown as its Herdr workspace's status label.
// Ticket #2 knows four of the spec's states; #4 adds NEED_DECISION from the Inbox, #5 WAITING, #7 RECONCILING, #8 the Parent PR states.
export const PHASE_STATE = {
  implement: 'EXECUTING',
  review: 'REVIEWING',
  published: 'READY_TO_MERGE',
  held: 'NEED_DECISION',
  waiting: 'WAITING',
};

export const stateOf = (task) => PHASE_STATE[task.phase];

/** Push the Task's state to its workspace (token for sidebar rows, and the label, which shows everywhere). */
export function reportTaskState(ctx, task) {
  if (!task.workspaceId) return;
  const state = stateOf(task);
  if (!state || task.reportedState === state) return;
  try {
    ctx.herdr.reportState(task.workspaceId, state);
    ctx.herdr.rename(task.workspaceId, `${task.slug}/${task.taskId} [${state}]`);
    task.reportedState = state;
    ctx.save();
  } catch (error) {
    ctx.log(`could not report ${state} for ${task.slug}/${task.taskId}: ${error.message}`);
  }
}
