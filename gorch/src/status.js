// Status pane: one Task rendered as text from the state file and Git, for the first tab of its Task Workspace (`bin/status.js`).
// Strictly read-only: it loads the state file and asks Git questions, and never saves either. The tab runs it in a watch loop (`--watch`), so
// what a Poll changed in the state file shows within `REFRESH_SECONDS`, and the step's elapsed time keeps counting between Polls.
import { envWithoutToken } from './config.js';
import { createGit } from './git.js';
import { createSpecs } from './spec.js';
import { loadState } from './state.js';
import { REJECTION_REMEDY } from './handoff.js';
import { stateOf } from './task-lifecycle.js';

export const REFRESH_SECONDS = 5;

const short = (commit) => commit?.slice(0, 8) ?? '-';

export function formatElapsed(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s >= 3600 ? `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m` : s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`;
}

/** The text of the pane for `key` (`slug/task_id`). Missing pieces show `-`; a Task the state file does not know is said so. */
export function renderTask(config, key, now = Date.now(), env = process.env) {
  const state = loadState(config.stateDir);
  const task = state.tasks[key];
  if (!task) return `Task ${key} is not in the state file.\n`;
  const git = createGit(config.repo, envWithoutToken(env));
  const lines = [`Task ${key}`, ''];
  const add = (label, value) => lines.push(`${label.padEnd(8)} ${value}`);

  add('State', stateOf(task) ?? task.phase);
  let head = null;
  try {
    head = task.branch ? git.revParse(task.branch) : null;
  } catch {
    // the branch is gone
  }
  add('Branch', `${task.branch ?? '-'}${head ? ` @ ${short(head)}` : ''}`);
  add('Base', short(task.base ?? task.openedAt));
  add('PR', task.prUrl ?? '-');

  if (task.step) {
    const since = task.step.startedAt ? `, running ${formatElapsed(now - Date.parse(task.step.startedAt))}` : '';
    add('Step', `${task.step.role} #${task.step.attempt ?? 1}${since}`);
    const agent = task.step.agent;
    if (agent) add('Agent', agent);
  } else add('Step', '-');

  let maxLoops = '?';
  try {
    maxLoops = createSpecs(git, state, config.configDir).ofTask(task).protocol.workflow.max_review_loops;
  } catch {
    // the spec is gone from the Parent Branch
  }
  add('Loop', task.loop ? `${task.loop} of ${maxLoops}` : '-');
  const defects = task.defects ?? [];
  lines.push(defects.length ? `Open defects (${defects.length}):` : 'Open defects: none', ...defects.map((d) => `  - ${typeof d === 'string' ? d : (d.description ?? JSON.stringify(d))}`));

  const blocked = task.blocked ?? task.pendingBlock;
  if (blocked) {
    lines.push('', `Blocked Run (${blocked.kind})`);
    if (blocked.summary) lines.push(blocked.summary);
    for (const q of blocked.questions ?? []) lines.push(`  ? ${typeof q === 'string' ? q : q.prompt}`);
    for (const f of blocked.findings ?? []) lines.push(`  - ${f}`);
  }
  return `${lines.join('\n')}\n`;
}

/** The Parent PR pane for the handoff `key`: its state and link, then the checklist of the spec's Tasks (a merged Task is checked). */
export function renderParentPr(config, key) {
  const state = loadState(config.stateDir);
  const handoff = state.handoffs[key];
  if (!handoff) return `Handoff ${key} is not in the state file.\n`;
  const pr = handoff.parentPr;
  const lines = [`Parent PR ${handoff.slug}`, ''];
  lines.push(`State    ${!pr ? 'not opened yet' : pr.closed ? 'closed' : pr.ready ? 'PARENT_PR_READY' : 'PARENT_PR_DRAFT'}`);
  lines.push(`PR       ${pr?.url ?? '-'}`, `Branch   ${handoff.parentBranch}`, '', 'Tasks');
  const tasks = Object.entries(state.tasks).filter(([, task]) => task.handoffKey === key);
  for (const [taskKey, task] of tasks) {
    const status = task.phase === 'merged' ? 'MERGED' : task.phase === 'abandoned' ? 'ABANDONED' : (stateOf(task) ?? task.phase);
    lines.push(`  [${task.phase === 'merged' ? 'x' : ' '}] ${taskKey}  ${status}  ${task.prUrl ?? '-'}`);
  }
  if (tasks.length === 0) lines.push('  none started');
  return `${lines.join('\n')}\n`;
}

/** The pane of a rejected spec (handoff `key`): why it was rejected and what its author does. */
export function renderRejected(config, key) {
  const handoff = loadState(config.stateDir).handoffs[key];
  if (!handoff?.rejected) return `Handoff ${key} is not a rejected spec in the state file.\n`;
  return `Spec ${handoff.path} rejected\n\nReason   ${handoff.rejected}\n\n${REJECTION_REMEDY}\n`;
}
