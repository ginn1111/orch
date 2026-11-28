// One poll of the watcher: shaped commits -> Tasks -> CAO steps -> verdicts -> PRs. State is derived from Git, CAO and GitHub each time;
// the state file only holds what cannot be derived. Each Task is isolated: one failure never stops the others.
import { advanceStep, createCao } from './cao.js';
import { envWithToken, envWithoutToken } from './config.js';
import { parentBranchDrift, renderDrift } from './drift.js';
import { postBlockedRun, startBlockedRun } from './blocked-run.js';
import { createGit } from './git.js';
import { detectHandoffs } from './handoff.js';
import { createHerdr } from './herdr.js';
import { createInbox } from './inbox.js';
import { loadProtocol } from './protocol.js';
import { createPublisher, renderTemplate } from './publisher.js';
import { acquireLock, loadState, saveState } from './state.js';
import { ensureTaskWorktree, taskKey } from './stacker.js';
import { reportTaskState, stateOf } from './status.js';
import { criteriaText, readTaskGraph } from './task-graph.js';
import { decide, parseVerdict, verdictInstructions } from './verdict.js';

const MAX_DIFF_CHARS = 200_000;

export function createContext(config, log = console.log) {
  const safeEnv = envWithoutToken();
  const g = createGit(config.repo, safeEnv, envWithToken(config));
  const state = loadState(config.stateDir);
  return {
    config,
    g,
    state,
    log,
    save: () => saveState(config.stateDir, state),
    herdr: createHerdr(config, safeEnv),
    cao: createCao(config),
    inbox: createInbox(config, safeEnv),
    publisher: createPublisher(config, g, envWithToken(config)),
  };
}

/** Hand off every new shaped commit and start its Tasks that have no dependencies. */
function handOff(ctx) {
  for (const found of detectHandoffs(ctx.g, ctx.state)) {
    const text = ctx.g.show(found.commit, found.path);
    const graph = readTaskGraph(text);
    const record = { slug: found.slug, parentBranch: found.parentBranch, commit: found.commit, path: found.path };
    if (!graph.ok) {
      ctx.log(`rejected ${found.path} at ${found.commit.slice(0, 8)}: ${graph.reason}`);
      ctx.state.handoffs[found.key] = { ...record, rejected: graph.reason };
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

function startTasks(ctx) {
  for (const handoff of Object.values(ctx.state.handoffs)) {
    if (handoff.rejected) continue;
    const graph = readTaskGraph(ctx.g.show(handoff.commit, handoff.path));
    for (const task of graph.spec.tasks) {
      const key = taskKey(handoff.slug, task.id);
      if (ctx.state.tasks[key] || task.dependsOn.length > 0) continue; // dependent Tasks are started by the Stacker in later tickets
      try {
        const { workspaceId, path, branch } = ensureTaskWorktree(ctx, { slug: handoff.slug, taskId: task.id, base: handoff.commit, initialState: 'EXECUTING' });
        ctx.state.tasks[key] = { slug: handoff.slug, taskId: task.id, handoffKey: `${handoff.commit}:${handoff.path}`, base: handoff.commit, branch, path, workspaceId, phase: 'implement', step: null };
        ctx.save();
        ctx.log(`started ${key} at ${handoff.commit.slice(0, 8)}`);
      } catch (error) {
        ctx.log(`could not start ${key}: ${error.message}`);
      }
    }
  }
}

const specContext = (ctx, task) => {
  const handoff = ctx.state.handoffs[task.handoffKey];
  const text = ctx.g.show(handoff.commit, handoff.path);
  const spec = readTaskGraph(text).spec;
  const def = spec.tasks.find((t) => t.id === task.taskId);
  return { handoff, text, def, criteria: criteriaText(spec.body, def.acceptance), protocol: loadProtocol(ctx.g, handoff.commit) };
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
  const { handoff, def, criteria, protocol } = specContext(ctx, task);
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
    prompt: `${protocol.reviewPrompt}\n\n# Review loop\n\n${task.loop} of ${protocol.workflow.max_review_loops}\n\n# Task acceptance criteria (check only these)\n\nTask ${def.id}: ${def.title}\n${list(criteria)}\n\n# Diff ${range}\n\n\`\`\`diff\n${diff}\n\`\`\`\n\n# Parent Branch drift (commits made directly to ${handoff.parentBranch} since the shaped commit, not task PR merges; list them in "drift" and never fail the Task for them)\n\n${renderDrift(drift)}\n${verdictInstructions({ commit, specRevision: handoff.specRevision })}`,
  };
}

function publish(ctx, task, commit, verdict) {
  const { handoff, def, criteria, protocol } = specContext(ctx, task);
  ctx.publisher.pushForPR({ branch: task.branch, parentBranch: handoff.parentBranch });
  const body = renderTemplate(protocol.prBodyTemplate, {
    title: def.title,
    task_id: def.id,
    slug: task.slug,
    acceptance: list(criteria),
    commit,
    spec_revision: handoff.specRevision,
    base: task.base,
    drift: renderDrift(verdict.drift ?? []),
  });
  task.prUrl = ctx.publisher.publishTaskPR({ branch: task.branch, base: handoff.parentBranch, title: `[${task.slug}/${def.id}] ${def.title}`, body });
  task.reviewedCommit = commit;
  task.phase = 'published';
  ctx.save();
  ctx.log(`published ${taskKey(task.slug, task.taskId)} at ${commit.slice(0, 8)}: ${task.prUrl}`);
}

async function advanceTask(ctx, task) {
  const key = taskKey(task.slug, task.taskId);
  task.loop ??= 1; // the current review loop; the Implementer's first run and the first review are loop 1
  if (task.phase === 'implement') {
    const r = await advanceStep(ctx, task, 'implementer', () => implementerRequest(ctx, task));
    if (r.status === 'completed') {
      task.phase = 'review';
      task.step = null;
      ctx.save();
    } else ctx.log(`${key}: implementer ${r.status}${r.error ? `: ${r.error}` : ''}`);
  }
  if (task.phase === 'review') {
    const commit = ctx.g.revParse(task.branch);
    const r = await advanceStep(ctx, task, 'reviewer', () => reviewerRequest(ctx, task, commit));
    if (r.status !== 'completed') return void ctx.log(`${key}: reviewer ${r.status}${r.error ? `: ${r.error}` : ''}`);
    task.step = null;
    const { handoff, def, protocol } = specContext(ctx, task);
    const verdict = parseVerdict(r.lastMessage);
    const maxLoops = protocol.workflow.max_review_loops;
    const decision = decide(verdict, { commit, specRevision: handoff.specRevision, loop: task.loop, maxLoops });
    if (decision.action === 'publish') publish(ctx, task, commit, verdict);
    else if (decision.action === 'loop_back') {
      ctx.log(`${key}: review loop ${task.loop} found defects; back to the Implementer`);
      task.defects = decision.defects;
      task.loop += 1;
      task.phase = 'implement';
      ctx.save();
      return advanceTask(ctx, task); // bounded by max_review_loops
    } else {
      ctx.log(`${key}: ${decision.kind}; Blocked Run`);
      startBlockedRun(ctx, task, { ...decision, commit, specRevision: handoff.specRevision, title: def.title, maxLoops });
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
    startTasks(ctx);
    for (const task of Object.values(ctx.state.tasks)) {
      try {
        await advanceTask(ctx, task);
      } catch (error) {
        log(`${taskKey(task.slug, task.taskId)}: ${error.message}; will retry on the next poll`);
      }
      reportTaskState(ctx, task);
    }
    return true;
  } finally {
    unlock();
  }
}

export { stateOf };
