// Task phases: which phase means what, in one place. A Task record's `phase` is one of
//   waiting -> implement <-> review -> published -> merged
//   blocking -> blocked -> reconciling | manual | abandoning -> abandoned      (a Blocked Run, then its Human Decision)
//   refresh                                                                    (merging re-reviewed dependency heads)

/** Published or merged: the Task has a reviewed head. Whether it is held behind a dependency is not asked here. */
export const hasReviewedHead = (task) => task?.phase === 'published' || task?.phase === 'merged';

/** A Task has passed review once it is published, and stays reviewed after a human merges it. One held behind a dependency being changed has not: its head is about to be replaced. */
export const hasPassedReview = (task) => hasReviewedHead(task) && !(task.phase === 'published' && task.held);

/** A Blocked Run answered by a Decision Maker, or a Human Decision being applied. */
export const DECISION_PHASES = new Set(['blocked', 'reconciling', 'manual', 'abandoning']);

/** Phases a hold or refresh applies to. A Blocked Run, or a Task applying a Human Decision, is left alone: it comes back into one of these. */
export const GATED_PHASES = new Set(['implement', 'review', 'published', 'refresh']);

/** Phases the keybinding actions apply to. */
export const BLOCKABLE_PHASES = new Set(['published']);
export const RERUNNABLE_PHASES = new Set(['implement', 'review', 'published', 'refresh', 'blocking', 'blocked', 'reconciling', 'manual']);

/** Start the review loop over: the next review is loop 1, with no defects carried over. */
export function restartReviewLoop(task) {
  task.loop = 1;
  task.defects = [];
}
