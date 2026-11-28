// State provider: a Task's state, shown as its Herdr workspace's status label.
// Ticket #2 knows four of the spec's states; #4 adds NEED_DECISION from the Inbox, #5 WAITING, #7 RECONCILING, #8 the Parent PR states.
export const PHASE_STATE = {
  implement: 'EXECUTING',
  review: 'REVIEWING',
  published: 'READY_TO_MERGE',
  waiting: 'WAITING',
  refresh: 'REVIEWING', // #9: merging a re-reviewed dependency head, then reviewed again
  blocking: 'REVIEWING', // a Blocked Run the Inbox has not taken yet: the state is unchanged until it has
  blocked: 'NEED_DECISION',
  // #7: a Human Decision is being applied (Scribe running, waiting for the human's manual fix, or abandoning).
  reconciling: 'RECONCILING',
  manual: 'RECONCILING',
  abandoning: 'RECONCILING',
};

/** A Task held behind a dependency that is being changed (#9) is WAITING, whatever phase it was in. */
export const stateOf = (task) => (task.held ? 'WAITING' : PHASE_STATE[task.phase]);

/** The spec's Parent PR state, once the Parent PR exists. */
export const parentPrStateOf = (handoff) => (handoff.parentPr?.number && !handoff.parentPr.closed ? (handoff.parentPr.ready ? 'PARENT_PR_READY' : 'PARENT_PR_DRAFT') : undefined);

/** Show the spec's Parent PR state in its own Herdr workspace (no worktree), `{slug} [PARENT_PR_DRAFT]`, then `[PARENT_PR_READY]`. */
export function reportParentPrState(ctx, handoff) {
  const state = parentPrStateOf(handoff);
  if (!state || handoff.parentPr.reportedState === state) return;
  try {
    handoff.parentPr.workspaceId ??= ctx.herdr.createWorkspace({ label: `${handoff.slug} [${state}]` });
    ctx.herdr.reportState(handoff.parentPr.workspaceId, state);
    ctx.herdr.rename(handoff.parentPr.workspaceId, `${handoff.slug} [${state}]`);
    handoff.parentPr.reportedState = state;
    ctx.save();
  } catch (error) {
    ctx.log(`could not report ${state} for ${handoff.slug}: ${error.message}`);
  }
}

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
