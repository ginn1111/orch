// Parent PR: opens one draft PR from the Parent Branch into the default branch once every remaining Task (not abandoned) has passed review
// (an open `ready_to_merge` PR, or one a human already merged), then marks it ready for review once origin's Parent Branch contains every
// remaining Task's latest reviewed head. Containment is asked of Git, not inferred from PR states: a stacked Task's PR merged into its
// dependency's branch only counts once that branch itself reached the Parent Branch. A task PR squash- or rebase-merged at its reviewed head
// counts through the commit GitHub's merge made (`task.mergeCommit`). The plugin never merges or approves anything; a human does.
import { hasPassedReview } from './phase.js';
import { taskKey } from './stacker.js';
import { readTaskGraph } from './task-graph.js';

const parentPrBody = ({ handoff, spec, entries, base }) =>
  `## ${spec.slug}: Parent PR

Spec: \`${handoff.path}\`. Parent Branch \`${handoff.parentBranch}\` into \`${base}\`.

### Task PRs

${entries.map(({ def, task }) => `- \`${def.id}\` ${def.title}: ${task.prUrl}`).join('\n')}

Opened as a draft by the Ginflow orchestrator once every remaining Task had a reviewed PR. It is marked ready for review once \`${handoff.parentBranch}\` contains every remaining Task's latest reviewed head. A human reviews and merges it; after merging, set the spec's \`status\` to \`completed\`.`;

/** Open and advance this spec's Parent PR. Safe to repeat every poll. */
export function syncParentPr(ctx, handoff) {
  if (handoff.rejected || handoff.parentPr?.ready || handoff.parentPr?.closed) return;
  const { spec } = readTaskGraph(ctx.g.show(handoff.commit, handoff.path));
  const entries = spec.tasks.map((def) => ({ def, task: ctx.state.tasks[taskKey(handoff.slug, def.id)] })).filter(({ task }) => task?.phase !== 'abandoned');
  if (entries.length === 0 || !entries.every(({ task }) => hasPassedReview(task))) return;

  const base = ctx.config.defaultBranch;
  const originRef = ctx.publisher.syncParentBranch(handoff.parentBranch);

  if (!handoff.parentPr) {
    // GitHub is asked first, so a poll that crashed after creating the PR never creates a second one (any state: a closed one stays closed).
    const existing = ctx.publisher.findParentPR({ head: handoff.parentBranch, base });
    if (existing) handoff.parentPr = { number: existing.number, url: existing.url, ready: existing.state === 'OPEN' && !existing.isDraft, closed: existing.state !== 'OPEN' };
    else {
      const url = ctx.publisher.openParentPR({
        head: handoff.parentBranch,
        base,
        title: `[${spec.slug}] ${spec.body.match(/^#\s+(?:Spec:\s*)?(.*?)\s*$/m)?.[1] ?? 'Parent PR'}`,
        body: parentPrBody({ handoff, spec, entries, base }),
      });
      handoff.parentPr = { number: Number(url.match(/\/pull\/(\d+)/)?.[1]), url, ready: false };
      ctx.log(`${handoff.slug}: opened draft Parent PR ${url}`);
    }
    ctx.save();
    if (handoff.parentPr.ready || handoff.parentPr.closed) return;
  }

  const contains = (rev) => ctx.g.try('merge-base', '--is-ancestor', rev, originRef) !== null;
  const contained = entries.every(({ task }) => task.reviewedCommit && (contains(task.reviewedCommit) || (task.mergeCommit && task.mergedHead === task.reviewedCommit && contains(task.mergeCommit))));
  if (!contained) return;
  ctx.publisher.markParentPRReady(handoff.parentPr.number);
  handoff.parentPr.ready = true;
  ctx.save();
  ctx.log(`${handoff.slug}: ${handoff.parentBranch} contains every remaining Task's reviewed head; Parent PR ready for review`);
}
