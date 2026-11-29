// One poll of the watcher: shaped commits -> Tasks -> CAO steps -> verdicts -> PRs. State is derived from Git, CAO and GitHub each time;
// the state file only holds what cannot be derived. Each Task is isolated: one failure never stops the others.
import { advanceStep, createCao, describeStep } from './cao.js';
import { envWithToken, envWithoutToken } from './config.js';
import { parentBranchDrift, renderDrift } from './drift.js';
import { dependencyConflictBlock, postBlockedRun, startBlockedRun } from './blocked-run.js';
import { applyRequests, holdOrRefresh, refreshTask } from './change.js';
import { advanceDecision } from './decisions.js';
import { createGit } from './git.js';
import { detectHandoffs } from './handoff.js';
import { createHerdr } from './herdr.js';
import { createInbox } from './inbox.js';
import { loadProtocol } from './protocol.js';
import { createPublisher, renderTemplate } from './publisher.js';
import { acquireLock, loadState, saveState } from './state.js';
import { cleanUpMerged, watchMerge } from './merge.js';
import { DECISION_PHASES, hasPassedReview } from './phase.js';
import { closeWaitingWorkspace, ensureTaskWorktree, mergeDependencies, openWaitingWorkspace, stackedPrBase, taskKey } from './stacker.js';
import { syncParentPr } from './parent-pr.js';
import { reportParentPrState, reportTaskState } from './status.js';
import { criteriaText, readTaskGraph } from './task-graph.js';
import { decide, parseVerdict, verdictInstructions } from './verdict.js';

const MAX_DIFF_CHARS = 200_000;

export function createContext(config, log = console.log) {
  const safeEnv = envWithoutToken();
  const git = createGit(config.repo, safeEnv, envWithToken(config));
  const state = loadState(config.stateDir);
  return {
    config,
    g: git,
    state,
    log,
    save: () => saveState(config.stateDir, state),
    herdr: createHerdr(config, safeEnv),
    cao: createCao(config),
    inbox: createInbox(config, safeEnv),
    publisher: createPublisher(config, git, envWithToken(config)),
  };
}

/** Hand off every new shaped commit. A spec shaped on the default branch, or with a malformed Task Graph, is rejected: nothing starts. */
function handOff(ctx) {
  for (const found of detectHandoffs(ctx.g, ctx.state, ctx.config)) {
    const graph = readTaskGraph(ctx.g.show(found.commit, found.path));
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
    ctx.state.handoffs[found.key] = { ...record, specRevision: ctx.g.revParse(`${found.commit}:${found.path}`) };
    ctx.save();
    ctx.log(`handed off ${found.path} at ${found.commit.slice(0, 8)}; Parent Branch ${found.parentBranch}`);
  }
}

/** Show each rejection in Herdr until it has been shown: a notification, and a workspace whose status label carries the reason. */
function reportRejections(ctx) {
  for (const handoff of Object.values(ctx.state.handoffs)) {
    if (!handoff.rejected || handoff.reported) continue;
    const name = handoff.path.replace(/^.*\//, '').replace(/\.md$/, '');
    try {
      handoff.workspaceId ??= ctx.herdr.createWorkspace({ label: `${name} [REJECTED]` });
      ctx.herdr.reportState(handoff.workspaceId, 'REJECTED');
      ctx.herdr.rename(handoff.workspaceId, `${name} [REJECTED: ${handoff.rejected}]`);
      ctx.herdr.notify(`Spec ${name} rejected`, handoff.rejected);
      handoff.reported = true;
    } catch (error) {
      ctx.log(`could not show the rejection of ${handoff.path} in Herdr: ${error.message}; will retry on the next poll`);
    }
    ctx.save();
  }
}

/**
 * Start every Task that can start. A Task with no dependencies starts at the shaped commit; a Task with dependencies waits (WAITING) until
 * every one has passed review, then starts at the first dependency's reviewed head with the others' reviewed heads merged in (`--no-ff`).
 * A dependency that is a Blocked Run has not passed review. A merge conflict aborts the merge and makes the Task a Blocked Run.
 */
function startTasks(ctx) {
  for (const handoff of Object.values(ctx.state.handoffs)) {
    if (handoff.rejected) continue;
    const graph = readTaskGraph(ctx.g.show(handoff.commit, handoff.path));
    for (const task of graph.spec.tasks) {
      const key = taskKey(handoff.slug, task.id);
      const existing = ctx.state.tasks[key];
      if (existing && existing.phase !== 'waiting') continue;
      const dependencies = task.dependsOn.map((id) => ctx.state.tasks[taskKey(handoff.slug, id)]);
      const pending = task.dependsOn.filter((id, i) => !hasPassedReview(dependencies[i]));
      if (pending.length > 0) {
        if (!existing) {
          ctx.state.tasks[key] = { slug: handoff.slug, taskId: task.id, handoffKey: `${handoff.commit}:${handoff.path}`, phase: 'waiting', workspaceId: openWaitingWorkspace(ctx, { slug: handoff.slug, taskId: task.id }) };
          ctx.save();
          ctx.log(`${key} waits for ${pending.join(', ')} to pass review`);
        }
        continue;
      }
      const start = dependencies.length === 0 ? handoff.commit : dependencies[0].reviewedCommit;
      try {
        if (existing) closeWaitingWorkspace(ctx, existing);
        const { workspaceId, path, branch } = ensureTaskWorktree(ctx, { slug: handoff.slug, taskId: task.id, base: start, initialState: 'EXECUTING' });
        const record = { slug: handoff.slug, taskId: task.id, handoffKey: `${handoff.commit}:${handoff.path}`, base: start, branch, path, workspaceId, phase: 'implement', step: null, depHeads: Object.fromEntries(dependencies.map((d) => [d.taskId, d.reviewedCommit])) };
        if (dependencies.length > 1) {
          const merged = mergeDependencies(ctx, { path, branch, dependencies: dependencies.map((d) => ({ branch: d.branch, head: d.reviewedCommit })) });
          if (merged.conflict) {
            record.base = null; // the merge never produced a base
            record.refreshPending = true; // after the decision the Task still takes every dependency's reviewed head
            ctx.state.tasks[key] = record;
            ctx.log(`${key}: merging ${merged.conflict.branches.join(', ')} conflicts; Blocked Run`);
            startBlockedRun(ctx, record, dependencyConflictBlock(merged.conflict), { commit: start, specRevision: handoff.specRevision, title: task.title });
            continue;
          }
          record.base = merged.base;
        }
        ctx.state.tasks[key] = record;
        ctx.save();
        ctx.log(`started ${key} at ${record.base.slice(0, 8)}`);
      } catch (error) {
        ctx.log(`could not start ${key}: ${error.message}`);
      }
    }
  }
}

/**
 * The spec a Task is built and reviewed against: the spec file at the Scribe's commit once a Human Decision was recorded, else at the Task's
 * base (so a Task stacked on a dependency inherits that dependency's Scribe edits), else at the shaped commit. Protocol files always come
 * from the shaped commit.
 */
const specContext = (ctx, task) => {
  const handoff = ctx.state.handoffs[task.handoffKey];
  const specCommit = task.specCommit ?? task.base ?? handoff.commit;
  const text = ctx.g.show(specCommit, handoff.path) ?? ctx.g.show(handoff.commit, handoff.path);
  const spec = readTaskGraph(text).spec;
  const def = spec.tasks.find((t) => t.id === task.taskId);
  const specRevision = ctx.g.revParse(`${ctx.g.show(specCommit, handoff.path) === null ? handoff.commit : specCommit}:${handoff.path}`); // the spec file's blob: what a Review Verdict is tied to
  return { handoff, text, spec, specRevision, def, criteria: criteriaText(spec.body, def.acceptance), protocol: loadProtocol(ctx.g, handoff.commit) };
};

const list = (items) => items.map((c) => `- ${c}`).join('\n');

function implementerRequest(ctx, task) {
  const { text, def, criteria, protocol } = specContext(ctx, task);
  const { agent, provider } = protocol.workflow.roles.implementer;
  const defects = task.defects?.length ? `\n\n# Defects found by the Reviewer in review loop ${task.loop - 1} (fix them, and only them, on top of your earlier commits)\n\n${list(task.defects)}` : '';
  return {
    agent,
    provider,
    workingDirectory: task.path,
    timeoutSeconds: protocol.workflow.step_timeout_seconds,
    prompt: `${protocol.implementPrompt}\n\n# Your Task\n\nID: ${def.id}\nTitle: ${def.title}\n\nAcceptance criteria:\n${list(criteria)}${defects}\n\n# Shaped Spec\n\n${text}`,
  };
}

function reviewerRequest(ctx, task, commit) {
  const { handoff, specRevision, def, criteria, protocol } = specContext(ctx, task);
  const { agent, provider } = protocol.workflow.roles.reviewer;
  const range = `${task.base}...HEAD`;
  const drift = parentBranchDrift(ctx.g, { slug: task.slug, parentBranch: handoff.parentBranch, shapedCommit: handoff.commit });
  let diff = ctx.g.git('diff', `${task.base}...${commit}`);
  if (diff.length > MAX_DIFF_CHARS) diff = `${diff.slice(0, MAX_DIFF_CHARS)}\n... diff truncated; run \`git diff ${range}\` for the rest`;
  return {
    agent,
    provider,
    workingDirectory: task.path,
    timeoutSeconds: protocol.workflow.step_timeout_seconds,
    prompt: `${protocol.reviewPrompt}\n\n# Review loop\n\n${task.loop} of ${protocol.workflow.max_review_loops}\n\n# Task acceptance criteria (check only these)\n\nTask ${def.id}: ${def.title}\n${list(criteria)}\n\n# Diff ${range}\n\n\`\`\`diff\n${diff}\n\`\`\`\n\n# Parent Branch drift (commits made directly to ${handoff.parentBranch} since the shaped commit, not task PR merges; list them in "drift" and never fail the Task for them)\n\n${renderDrift(drift)}\n${verdictInstructions({ commit, specRevision })}`,
  };
}

/** The Scribe's CAO request: record the Human Decision in the spec on the Task branch (or defer it to a draft Follow-up Spec). */
function scribeRequest(ctx, task) {
  const { handoff, text, spec, def, protocol } = specContext(ctx, task);
  const role = protocol.workflow.roles.scribe;
  if (!role?.agent || !role?.provider) throw new Error('.ginflow/workflow.yaml: roles.scribe needs agent and provider');
  if (protocol.scribePrompt === null) throw new Error('.ginflow/prompts/scribe.md is missing at the shaped commit');
  const followupPath = `docs/shaped/${task.slug}-followup-${spec.followupCount + 1}.md`;
  const answers = task.decision.answers.map((a, i) => `## Question ${i + 1}: ${a.prompt}\n\nAnswer: ${a.answer || '(no answer text)'}`).join('\n\n');
  return {
    agent: role.agent,
    provider: role.provider,
    workingDirectory: task.path,
    timeoutSeconds: protocol.workflow.step_timeout_seconds,
    prompt: `${protocol.scribePrompt}\n\n# Your Task\n\nID: ${def.id}\nTitle: ${def.title}\n\n# Human Decision (Inbox thread ${task.inboxThreadId})\n\n${answers}${task.decision.findings?.length ? `\n\n# What the Blocked Run found\n\n${list(task.decision.findings)}` : ''}\n\n# Paths\n\nCurrent spec: ${handoff.path}\nFollow-up Spec, if the decision adds scope: ${followupPath}\n\n# Current spec\n\n${text}`,
  };
}

function publish(ctx, task, commit, verdict) {
  const { handoff, specRevision, def, criteria, protocol } = specContext(ctx, task);
  const dependsOn = def.dependsOn;
  if (task.prNumber) ctx.publisher.removeReadyLabel(task.prNumber); // ready_to_merge is cleared before a replacement head is published
  // One dependency: the PR targets that dependency's branch (or where its PR was merged), so it shows only this Task's changes.
  const prBase = dependsOn.length === 1 ? stackedPrBase(ctx, ctx.state.tasks[taskKey(task.slug, dependsOn[0])]) : handoff.parentBranch;
  ctx.publisher.pushForPR({ branch: task.branch, commit, parentBranch: prBase });
  let body = renderTemplate(protocol.prBodyTemplate, {
    title: def.title,
    task_id: def.id,
    slug: task.slug,
    acceptance: list(criteria),
    commit,
    spec_revision: specRevision,
    base: task.base,
    drift: renderDrift(verdict.drift ?? []),
  });
  // Several dependencies: the PR targets the Parent Branch, so the body says which PRs a human merges first.
  if (dependsOn.length > 1) body = `Merge after: ${dependsOn.map((id) => ctx.state.tasks[taskKey(task.slug, id)].prUrl).join(', ')}\n\n${body}`;
  task.prUrl = ctx.publisher.publishTaskPR({ branch: task.branch, base: prBase, title: `[${task.slug}/${def.id}] ${def.title}`, body });
  task.prNumber = Number(task.prUrl.match(/\/pull\/(\d+)/)?.[1]);
  task.reviewedCommit = commit;
  task.step = null; // kept until here: a publish that failed finds the Reviewer's result again instead of running a new Reviewer
  task.phase = 'published';
  ctx.save();
  ctx.log(`published ${taskKey(task.slug, task.taskId)} at ${commit.slice(0, 8)}: ${task.prUrl}`);
}

async function advanceTask(ctx, task) {
  const key = taskKey(task.slug, task.taskId);
  if (task.phase === 'published') watchMerge(ctx, task);
  if (task.phase === 'merged') return cleanUpMerged(ctx, task);
  if (holdOrRefresh(ctx, task)) return; // stacked on work that is being changed
  if (task.phase === 'refresh') refreshTask(ctx, task, { specContext });
  task.loop ??= 1; // the current review loop; the Implementer's first run and the first review are loop 1
  if (DECISION_PHASES.has(task.phase)) await advanceDecision(ctx, task, { scribeRequest, specContext }); // a Blocked Run answered by a Decision Maker, or being applied
  if (task.phase === 'implement') {
    const r = await advanceStep(ctx, task, 'implementer', () => implementerRequest(ctx, task));
    if (r.status === 'completed') {
      task.phase = 'review';
      task.step = null;
      ctx.save();
    } else ctx.log(`${key}: ${describeStep('implementer', r)}`);
  }
  if (task.phase === 'review') {
    const commit = ctx.g.revParse(task.branch);
    const r = await advanceStep(ctx, task, 'reviewer', () => reviewerRequest(ctx, task, commit));
    if (r.status !== 'completed') return void ctx.log(`${key}: ${describeStep('reviewer', r)}`);
    const { specRevision, def, protocol } = specContext(ctx, task);
    const verdict = parseVerdict(r.lastMessage);
    const maxLoops = protocol.workflow.max_review_loops;
    const decision = decide(verdict, { commit, specRevision, loop: task.loop, maxLoops });
    if (decision.action === 'publish') publish(ctx, task, commit, verdict);
    else if (decision.action === 'loop_back') {
      ctx.log(`${key}: review loop ${task.loop} found defects; back to the Implementer`);
      task.defects = decision.defects;
      task.step = null;
      task.loop += 1;
      task.phase = 'implement';
      ctx.save();
      return advanceTask(ctx, task); // bounded by max_review_loops
    } else {
      ctx.log(`${key}: ${decision.kind}; Blocked Run`);
      startBlockedRun(ctx, task, { ...decision, maxLoops }, { commit, specRevision, title: def.title });
    }
  }
  if (task.phase === 'blocking') postBlockedRun(ctx, task);
}

/** Run one poll. Returns false when another poll holds the lock. */
export async function poll(config, log = console.log) {
  const unlock = acquireLock(config.stateDir);
  if (!unlock) {
    log('another poll is running; skipping');
    return false;
  }
  try {
    const ctx = createContext(config, log);
    handOff(ctx);
    reportRejections(ctx);
    try {
      applyRequests(ctx, { specContext }); // keybinding actions `block` and `rerun`
    } catch (error) {
      log(`requests: ${error.message}; will retry on the next poll`);
    }
    // A Task that starts because its dependency just passed review is advanced in the same poll.
    const advanced = new Set();
    for (;;) {
      startTasks(ctx);
      const ready = Object.entries(ctx.state.tasks).filter(([key, task]) => !advanced.has(key) && task.phase !== 'waiting');
      if (ready.length === 0) break;
      for (const [key, task] of ready) {
        advanced.add(key);
        try {
          await advanceTask(ctx, task);
        } catch (error) {
          log(`${key}: ${error.message}; will retry on the next poll`);
        }
      }
    }
    for (const task of Object.values(ctx.state.tasks)) reportTaskState(ctx, task);
    for (const handoff of Object.values(ctx.state.handoffs)) {
      try {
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

