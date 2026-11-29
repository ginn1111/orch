// Parent PR: opens one draft PR from the Parent Branch into the default branch once every remaining Task (not abandoned) has passed review
// (an open `ready_to_merge` PR, or one a human already merged), then marks it ready for review once origin's Parent Branch contains every
// remaining Task's latest reviewed head. Containment is asked of Git, not inferred from PR states: a stacked Task's PR merged into its
// dependency's branch only counts once that branch itself reached the Parent Branch. A task PR squash- or rebase-merged at its reviewed head
// counts through the commit GitHub's merge made (`task.mergeCommit`). The plugin never merges or approves anything; a human does.
// Its state shows in a Herdr workspace of its own per spec: `{slug} [PARENT_PR_DRAFT]`, then `[PARENT_PR_READY]`.
import { hasPassedReview, taskKey, taskRef } from './task-lifecycle.js';

const parentPrBody = ({ handoff, spec, entries, defaultBranch }) =>
  `## ${spec.slug}: Parent PR

Spec: \`${handoff.path}\`. Parent Branch \`${handoff.parentBranch}\` into \`${defaultBranch}\`.

### Task PRs

${entries.map(({ def, task }) => `- \`${def.id}\` ${def.title}: ${task.prUrl}`).join('\n')}

Opened as a draft by the Ginflow orchestrator once every remaining Task had a reviewed PR. It is marked ready for review once \`${handoff.parentBranch}\` contains every remaining Task's latest reviewed head. A human reviews and merges it; after merging, set the spec's \`status\` to \`completed\`.`;

/** The recorded state of a Parent PR found on GitHub (`{ number, url, isDraft, state }`): ready once open and not a draft, closed once not open. */
const parentPrFrom = ({ number, url, state, isDraft }) => ({ number, url, ready: state === 'OPEN' && !isDraft, closed: state !== 'OPEN' });

/** Open and advance this spec's Parent PR. Safe to repeat every poll. */
export function syncParentPr(ctx, handoff) {
  if (handoff.rejected || handoff.parentPr?.ready || handoff.parentPr?.closed) return;
  const spec = ctx.specs.shaped(handoff);
  const entries = spec.tasks.map((def) => ({ def, task: ctx.state.tasks[taskKey(taskRef(handoff, def))] })).filter(({ task }) => task?.phase !== 'abandoned');
  if (entries.length === 0 || !entries.every(({ task }) => hasPassedReview(task))) return;

  const { defaultBranch } = ctx.config;
  const originRef = ctx.publisher.syncParentBranch(handoff.parentBranch);

  if (!handoff.parentPr) {
    // GitHub is asked first, so a poll that crashed after creating the PR never creates a second one (any state: a closed one stays closed).
    const existing = ctx.publisher.findParentPR({ head: handoff.parentBranch, base: defaultBranch });
    if (existing) handoff.parentPr = parentPrFrom(existing);
    else {
      const pr = ctx.publisher.openParentPR({
        head: handoff.parentBranch,
        base: defaultBranch,
        title: `[${spec.slug}] ${spec.body.match(/^#\s+(?:Spec:\s*)?(.*?)\s*$/m)?.[1] ?? 'Parent PR'}`,
        body: parentPrBody({ handoff, spec, entries, defaultBranch }),
      });
      handoff.parentPr = { number: pr.number, url: pr.url, ready: false };
      ctx.log(`${handoff.slug}: opened draft Parent PR ${pr.url}`);
    }
    ctx.save();
    if (handoff.parentPr.ready || handoff.parentPr.closed) return;
  }

  const contains = (rev) => ctx.git.isAncestor(rev, originRef);
  const contained = entries.every(({ task }) => task.reviewedCommit && (contains(task.reviewedCommit) || (task.mergeCommit && task.mergedHead === task.reviewedCommit && contains(task.mergeCommit))));
  if (!contained) return;
  ctx.publisher.markParentPRReady(handoff.parentPr.number);
  handoff.parentPr.ready = true;
  ctx.save();
  ctx.log(`${handoff.slug}: ${handoff.parentBranch} contains every remaining Task's reviewed head; Parent PR ready for review`);
}

/** The spec's Parent PR state, once the Parent PR exists. */
const parentPrStateOf = (handoff) => (handoff.parentPr?.number && !handoff.parentPr.closed ? (handoff.parentPr.ready ? 'PARENT_PR_READY' : 'PARENT_PR_DRAFT') : undefined);

/** Show the spec's Parent PR state in its own Herdr workspace (no worktree). Once per change of state; a Herdr failure is retried next poll. */
export function reportParentPrState(ctx, handoff) {
  const state = parentPrStateOf(handoff);
  if (!state || handoff.parentPr.reportedState === state) return;
  try {
    handoff.parentPr.workspaceId ??= ctx.herdr.createWorkspace({ label: `${handoff.slug} [${state}]` });
    ctx.herdr.reportTokens(handoff.parentPr.workspaceId, { state });
    ctx.herdr.renameWorkspace(handoff.parentPr.workspaceId, `${handoff.slug} [${state}]`);
    handoff.parentPr.reportedState = state;
    ctx.save();
  } catch (error) {
    ctx.log(`could not report ${state} for ${handoff.slug}: ${error.message}`);
  }
}
