// Status pane: one Task rendered as text from the state file and Git, for the first tab of its Task Workspace (`bin/status.js`).
// Strictly read-only: it loads the state file and asks Git questions, and never saves either. The tab runs it in a watch loop (`--watch`), so
// what a Poll changed in the state file shows within `REFRESH_SECONDS`, and the step's elapsed time keeps counting between Polls.
import { envWithoutToken } from './config.js';
import { createGit } from './git.js';
import { createSpecs } from './spec.js';
import { loadState } from './state.js';
import { stateOf, taskKey } from './task-lifecycle.js';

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
    maxLoops = createSpecs(git, state).ofTask(task).protocol.workflow.max_review_loops;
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
