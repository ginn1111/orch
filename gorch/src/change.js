// Changing published work from the keybinding actions `block` and `rerun`. An action only appends a request (`requests.jsonl` in the state
// dir); the next poll applies it, so an action never races the poll that owns the state file.
//   Block   a published Task: `ready_to_merge` off, a question in its Inbox thread. It stops being `published`, so every Task stacked on it
//           (directly or further down) is held until it is reviewed again (see `stacker.js`).
//   Re-run  the Task restarts at implementation.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { focusedTask } from './attach.js';
import { BLOCKED_KINDS } from './blocked-run.js';
import { CHOICES } from './inbox.js';
import { closeAgentTabs } from './cleanup.js';
import { loadState } from './state.js';
import { block, isBlockable, isRerunnable, rerun, taskKey } from './task-lifecycle.js';

const REQUESTS = 'requests.jsonl';
const CLAIMED = 'requests.processing.jsonl';

/** Why `action` cannot be applied to `task` now, or null. */
export const requestProblem = (action, task) => {
  const key = taskKey(task);
  if (action === 'block') return isBlockable(task) ? null : `${key} is ${task.phase}: only a published Task can be blocked`;
  if (action === 'rerun') {
    if (task.step) return `${key} has a ${task.step.role} step running: wait for it to finish, then re-run`; // a second step would share its worktree
    return isRerunnable(task) && task.base ? null : `${key} is ${task.phase}${task.base ? '' : ' with no base yet'}: it cannot be re-run`;
  }
  return `unknown action ${action}`;
};

/** The keybinding actions `block` and `rerun`: record a request for the next poll (safe while a poll runs: one appended line). Throws when the focused Task cannot take it. */
export function requestChange(config, action, env = process.env, args = []) {
  const task = focusedTask(loadState(config.stateDir), env, args);
  const problem = requestProblem(action, task);
  if (problem) throw new Error(problem);
  mkdirSync(config.stateDir, { recursive: true });
  appendFileSync(join(config.stateDir, REQUESTS), `${JSON.stringify({ action, task: taskKey(task) })}\n`);
  return task;
}

/** Block a published Task: a Blocked Run asking what should change in its published work. */
function blockPublished(ctx, task) {
  const { def } = ctx.specs.ofTask(task);
  block(
    ctx,
    task,
    {
      kind: BLOCKED_KINDS.changeRequested,
      findings: [`Published as ${task.prUrl} at ${task.reviewedCommit}.`],
      questions: [{ prompt: `What should change in the published work of Task ${task.taskId} (${def.title})? Describe it in your answer, or choose how to go on.`, choices: [CHOICES.narrow, CHOICES.manual, CHOICES.abandon] }],
      published: true,
    },
    task.reviewedCommit,
  );
}

/** Re-run: the old agent tabs close, so the new attempt never mixes with the old conversation. */
function rerunFresh(ctx, task) {
  closeAgentTabs(ctx, task);
  rerun(ctx, task);
}

const APPLY = { block: blockPublished, rerun: rerunFresh };
const readLines = (path) => readFileSync(path, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

/** Apply the requests made since the last poll. One that fails (GitHub unreachable) is put back and retried; one that no longer applies is dropped. */
export function applyRequests(ctx) {
  const queue = join(ctx.config.stateDir, REQUESTS);
  const claimed = join(ctx.config.stateDir, CLAIMED);
  if (!existsSync(claimed)) {
    if (!existsSync(queue)) return;
    renameSync(queue, claimed); // atomic: a request appended meanwhile starts a new file
  }
  for (const request of readLines(claimed)) {
    const task = ctx.state.tasks[request.task];
    const problem = task ? requestProblem(request.action, task) : `no Task ${request.task}`;
    if (problem) {
      ctx.log(`${request.action} request dropped: ${problem}`);
      continue;
    }
    try {
      APPLY[request.action](ctx, task);
    } catch (error) {
      ctx.log(`${request.task}: ${request.action}: ${error.message}; will retry on the next poll`);
      appendFileSync(queue, `${JSON.stringify(request)}\n`);
    }
  }
  unlinkSync(claimed);
}
