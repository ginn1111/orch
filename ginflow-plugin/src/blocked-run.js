// Blocked Run: work that must stop is held in the Plannotator Inbox and never reaches GitHub (no push, no PR created or updated).
// Two steps, so an unreachable Inbox changes nothing and a retry never re-runs the review:
//   `startBlockedRun` records what to say (phase `blocking`, state label unchanged);
//   `postBlockedRun` sends it on each poll until the Inbox takes it (phase `blocked`, NEED_DECISION, Herdr notification).
// Kinds: escalate, loops_exhausted, dependency_conflict (`patch: false`), scribe_failed (`patch: false`), change_requested (a blocked published Task).
import { InboxError } from './inbox.js';
import { taskKey } from './stacker.js';

export const MAX_PATCH_CHARS = 200_000;

const SUMMARY = {
  escalate: (task, def) => `Task ${task.taskId} (${def.title}) hit a Decision Boundary of the Shaped Spec during review.`,
  loops_exhausted: (task, def, maxLoops) => `Task ${task.taskId} (${def.title}) still has defects after ${maxLoops} review loops.`,
  dependency_conflict: (task, def) => `Task ${task.taskId} (${def.title}) could not take its dependencies' reviewed work: it conflicts when merged.`,
  scribe_failed: (task, def) => `The Scribe could not record the Human Decision for Task ${task.taskId} (${def.title}).`,
  change_requested: (task, def) => `A change was requested to the published work of Task ${task.taskId} (${def.title}).`,
};

/**
 * Record a Blocked Run for `task` at `commit`. `block` is `{ kind, findings, questions }` (see `decide`);
 * `patch: false` means no patch (a dependency merge that never produced a base).
 */
export function startBlockedRun(ctx, task, { kind, findings, questions, commit, specRevision, title, maxLoops, patch, published }) {
  // `task.blockSeq` (set when a Task is blocked, re-run, or refreshed again) keeps a later Blocked Run at the same commit from reusing an answered message's idempotency key.
  task.pendingBlock = { kind, findings, questions, commit, keyCommit: task.blockSeq ? `${commit}#${task.blockSeq}` : commit, specRevision, title, maxLoops, patch, published };
  task.phase = 'blocking';
  task.step = null;
  ctx.save();
}

/** Post the pending Blocked Run. Returns true once the Inbox has it; false (nothing changed) when the Inbox is unreachable or refuses. */
export function postBlockedRun(ctx, task) {
  const key = taskKey(task.slug, task.taskId);
  const block = task.pendingBlock;
  let patch = '';
  if (block.patch !== false) {
    patch = ctx.g.git('diff', `${task.base}...${block.commit}`);
    if (patch.length > MAX_PATCH_CHARS) patch = `${patch.slice(0, MAX_PATCH_CHARS)}\n... patch truncated; run \`git diff ${task.base}...HEAD\` in ${task.path} for the rest`;
  }
  const summary = (SUMMARY[block.kind] ?? SUMMARY.escalate)(task, { title: block.title }, block.maxLoops);
  let reply;
  try {
    reply = ctx.inbox.postBlockedRun({
      slug: task.slug,
      taskId: task.taskId,
      specRevision: block.specRevision,
      commit: block.keyCommit,
      published: block.published,
      title: block.title,
      summary,
      findings: block.findings,
      questions: block.questions,
      patch,
    });
  } catch (error) {
    if (!(error instanceof InboxError)) throw error;
    ctx.log(`${key}: ${error.message}; the Blocked Run will be posted again on the next poll`);
    return false;
  }
  task.inboxThreadId = reply.threadId;
  task.blocked = { kind: block.kind, commit: block.commit, messageId: reply.messageId, findings: block.findings };
  delete task.pendingBlock;
  task.phase = 'blocked';
  ctx.save();
  ctx.log(`${key}: Blocked Run (${task.blocked.kind}) posted to the Inbox thread ${reply.threadId}`);
  try {
    ctx.herdr.notify(`${key} needs a decision`, summary);
  } catch (error) {
    ctx.log(`could not raise a Herdr notification: ${error.message}`);
  }
  return true;
}
