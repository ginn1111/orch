// One poll of the watcher: shaped commits -> Tasks -> CAO steps -> verdicts -> PRs. State is derived from Git, CAO and GitHub each time;
// the state file only holds what cannot be derived. Each Task is isolated: one failure never stops the others.
// This module only sequences a poll: a Task's phases are `task-lifecycle.js`, its place on its dependencies `stacker.js`.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { advanceStep, createCao, describeStep, STEP_FILES } from './cao.js';
import { envWithToken, envWithoutToken } from './config.js';
import { withInstallationToken } from './github-app.js';
import { dependencyConflictBlock } from './blocked-run.js';
import { parentBranchDrift, renderDrift } from './drift.js';
import { applyRequests } from './change.js';
import { advanceDecision } from './decisions.js';
import { createGit } from './git.js';
import { detectHandoffs } from './handoff.js';
import { createHerdr } from './herdr.js';
import { createInbox } from './inbox.js';
import { cleanUpMerged, watchMerge } from './merge.js';
import { reportParentPrState, syncParentPr } from './parent-pr.js';
import { implementerRequest, list, reviewerRequest, scribeRequest } from './prompts.js';
import { createPublisher, renderTemplate } from './publisher.js';
import { createSpecs } from './spec.js';
import { blockDependents, followDependencies, pullRequestTarget, startTasks, takePublishedBranch } from './stacker.js';
import { acquireLock, loadState, saveState } from './state.js';
import { block, implemented, isDeciding, loopBack, postBlock, publish, reportTaskState, taskKey, workerAsked } from './task-lifecycle.js';
import { readTaskGraph } from './task-graph.js';
import { decide, parseVerdict } from './verdict.js';

export function createContext(config, log = console.log) {
  const safeEnv = envWithoutToken();
  const ghEnv = envWithToken(config); // shared by `git` and the publisher; `refreshToken` swaps its token in place
  const git = createGit(config.repo, safeEnv, ghEnv);
  const state = loadState(config.stateDir);
  return {
    config,
    /** A GitHub App's installation token lasts an hour and a Poll can outlast it: call before GitHub work that follows a long wait. Cheap when the cached token is fresh. */
    async refreshToken() {
      if (config.githubApp) ghEnv.GH_TOKEN = (await withInstallationToken(config)).githubToken;
    },
    git,
    state,
    log,
    save: () => saveState(config.stateDir, state),
    specs: createSpecs(git, state),
    herdr: createHerdr(config, safeEnv),
    cao: createCao(config),
    inbox: createInbox(config, safeEnv),
    publisher: createPublisher(config, git, ghEnv),
  };
}

/** Hand off every new shaped commit. A spec shaped on the default branch, or with a malformed Task Graph, is rejected: nothing starts. */
function handOff(ctx) {
  for (const found of detectHandoffs(ctx.git, ctx.state, ctx.config)) {
    const graph = readTaskGraph(ctx.git.show(found.commit, found.path));
    const record = { slug: found.slug, parentBranch: found.parentBranch, commit: found.commit, path: found.path };
    const rejected =
      found.parentBranch === ctx.config.defaultBranch
        ? `it was shaped on ${found.parentBranch}; shape it on a dedicated branch, which becomes its Parent Branch`
        : graph.ok
          ? null
          : graph.reason;
    if (rejected) {
      ctx.log(`rejected ${found.path} at ${found.commit.slice(0, 8)}: ${rejected}`);
      ctx.state.handoffs[found.key] = { ...record, rejected };
      ctx.save();
      continue;
    }
    ctx.state.handoffs[found.key] = { ...record, specRevision: ctx.git.revParse(`${found.commit}:${found.path}`) };
    ctx.save();
    ctx.log(`handed off ${found.path} at ${found.commit.slice(0, 8)}; Parent Branch ${found.parentBranch}`);
  }
}

/** What a rejected spec's author does: a shaped commit hands off once, so the fix is a new shaping, `draft` then `shaped` again. */
const REJECTION_REMEDY = 'Fix the spec, commit it with `status: draft`, then commit `status: shaped` again to hand it off anew.';

/** Show each rejection in Herdr until it has been shown: a notification, and a workspace whose status label carries the reason. */
function reportRejections(ctx) {
  for (const handoff of Object.values(ctx.state.handoffs)) {
    if (!handoff.rejected || handoff.reported) continue;
    const name = handoff.path.replace(/^.*\//, '').replace(/\.md$/, '');
    try {
      handoff.workspaceId ??= ctx.herdr.createWorkspace({ label: `${name} [REJECTED]` });
      ctx.herdr.reportTokens(handoff.workspaceId, { state: 'REJECTED' });
      ctx.herdr.renameWorkspace(handoff.workspaceId, `${name} [REJECTED: ${handoff.rejected}]`);
      ctx.herdr.notify(`Spec ${name} rejected`, `${handoff.rejected}. ${REJECTION_REMEDY}`);
      handoff.reported = true;
    } catch (error) {
      ctx.log(`could not show the rejection of ${handoff.path} in Herdr: ${error.message}; will retry on the next poll`);
    }
    ctx.save();
  }
}

/** Publish the reviewed `commit`: push it, then open or update the Task's PR, targeted by the stacker, with the protocol's PR body. */
function publishReviewed(ctx, task, commit, verdict) {
  const { handoff, specRevision, def, criteria, protocol } = ctx.specs.ofTask(task);
  const target = pullRequestTarget(ctx, handoff, def);
  publish(ctx, task, commit, () => {
    ctx.publisher.pushForPR({ branch: task.branch, commit, stackBase: target.base });
    const body = renderTemplate(protocol.prBodyTemplate, {
      title: def.title,
      task_id: def.id,
      slug: task.slug,
      acceptance: list(criteria),
      commit,
      spec_revision: specRevision,
      base: task.base,
      drift: renderDrift(parentBranchDrift(ctx.git, { slug: task.slug, parentBranch: handoff.parentBranch, shapedCommit: handoff.commit })),
    });
    const mergeAfter = target.mergeAfter.length > 0 ? `Merge after: ${target.mergeAfter.join(', ')}\n\n` : '';
    return ctx.publisher.publishTaskPR({ branch: task.branch, base: target.base, title: `[${task.slug}/${def.id}] ${def.title}`, body: `${mergeAfter}${body}` });
  });
}

/**
 * The Reviewer's step for the Task's head: publish it, loop back to the Implementer, or a Blocked Run. A published Task first takes what
 * humans merged into its branch on GitHub; a conflict there is a Blocked Run.
 */
async function review(ctx, task) {
  await ctx.refreshToken();
  if (task.step?.role !== 'reviewer') {
    const taken = takePublishedBranch(ctx, task);
    if (taken) return void block(ctx, task, dependencyConflictBlock(taken.conflict), ctx.git.revParse(task.branch));
  }
  const commit = ctx.git.revParse(task.branch);
  const r = await advanceStep(ctx, task, 'reviewer', () => reviewerRequest(ctx, task, commit), { requires: [STEP_FILES.verdict], tab: true });
  if (r.status !== 'completed') return void ctx.log(`${taskKey(task)}: ${describeStep('reviewer', r)}`);
  if (r.result.status === 'question') return void workerAsked(ctx, task, 'reviewer', r.result.summary);
  await ctx.refreshToken(); // the Reviewer may have run for a long time; publishing pushes next
  const { specRevision, protocol } = ctx.specs.ofTask(task);
  const verdict = parseVerdict(readFileSync(join(r.dir, STEP_FILES.verdict), 'utf8'));
  const maxLoops = protocol.workflow.max_review_loops;
  const decision = decide(verdict, { commit, specRevision, loop: task.loop, maxLoops });
  if (decision.action === 'publish') publishReviewed(ctx, task, commit, verdict);
  else if (decision.action === 'loop_back') loopBack(ctx, task, decision.defects);
  else block(ctx, task, { ...decision, maxLoops }, commit);
}

async function advanceTask(ctx, task) {
  await ctx.refreshToken();
  if (task.phase === 'published') watchMerge(ctx, task);
  if (task.phase === 'merged') return cleanUpMerged(ctx, task);
  if (followDependencies(ctx, task)) return; // held: stacked on work that is being changed
  task.loop ??= 1; // the current review loop; the Implementer's first run and the first review are loop 1
  if (isDeciding(task)) await advanceDecision(ctx, task, scribeRequest);
  for (;;) {
    if (task.phase === 'implement') {
      const r = await advanceStep(ctx, task, 'implementer', () => implementerRequest(ctx, task), { tab: true });
      if (r.status !== 'completed') return void ctx.log(`${taskKey(task)}: ${describeStep('implementer', r)}`);
      if (r.result.status === 'question') workerAsked(ctx, task, 'implementer', r.result.summary);
      else implemented(ctx, task);
    }
    if (task.phase !== 'review') break;
    await review(ctx, task);
    if (task.phase !== 'implement') break; // looped back: implement again in this poll, bounded by max_review_loops
  }
  if (task.phase === 'blocking') postBlock(ctx, task);
}

/** Run one poll. Returns false when another poll holds the lock. */
export async function poll(config, log = console.log) {
  const unlock = acquireLock(config.stateDir);
  if (!unlock) {
    log('another poll is running; skipping');
    return false;
  }
  try {
    const ctx = createContext(await withInstallationToken(config), log);
    handOff(ctx);
    reportRejections(ctx);
    try {
      applyRequests(ctx); // keybinding actions `block` and `rerun`
    } catch (error) {
      log(`requests: ${error.message}; will retry on the next poll`);
    }
    // A Task that starts because its dependency just passed review is advanced in the same poll.
    const advanced = new Set();
    for (;;) {
      startTasks(ctx);
      blockDependents(ctx);
      const ready = Object.entries(ctx.state.tasks).filter(([key, task]) => !advanced.has(key) && task.phase !== 'waiting');
      if (ready.length === 0) break;
      for (const [key, task] of ready) {
        advanced.add(key);
        try {
          await advanceTask(ctx, task);
          if (task.phase === 'waiting') advanced.delete(key); // dropped a dependency: it may start in this poll
        } catch (error) {
          log(`${key}: ${error.message}; will retry on the next poll`);
        }
      }
    }
    for (const task of Object.values(ctx.state.tasks)) reportTaskState(ctx, task);
    for (const handoff of Object.values(ctx.state.handoffs)) {
      try {
        await ctx.refreshToken();
        syncParentPr(ctx, handoff);
      } catch (error) {
        log(`${handoff.slug}: Parent PR: ${error.message}; will retry on the next poll`);
      }
      reportParentPrState(ctx, handoff);
    }
    return true;
  } finally {
    unlock();
  }
}
