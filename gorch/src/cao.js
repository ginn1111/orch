// CAO launcher: one agent run (an Implementer, Reviewer or Scribe step) = one `POST /terminals/run-step`; later polls read `GET /handoff-results/{job_id}`.
// Never CAO's MCP `assign` or `use_worktree`. The plugin never sends environment variables to CAO.
// Outcomes come from files, never from CAO's `last_message` (CAO 2.5.5 cannot read omp 19.2's replies). Each step has a directory under the
// state directory keyed by job id, never inside the worktree (an Implementer's `git add -A` must not commit it):
//   prompt.md    the full prompt (up to 200 000 characters), written by the plugin; CAO is sent a short instruction whose first line is
//                `GINFLOW_STEP_DIR: <absolute path>`
//   result.json  `{ "status": "done" | "question" | "error", "summary": string }`, written by every role
//   verdict      the Review Verdict block, written by the Reviewer
// The step directories stay until the Task merges or is abandoned (`removeStepFiles`), so a step's files can be read after the fact.
// A completed step with no valid result.json (or a Reviewer step with no verdict file) is an error, like a step with `status: error`.
import { isCaoTabName, settledTabName } from './tab-names.js';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { closeRoleTab } from './cleanup.js';
import { taskKey } from './task-lifecycle.js';

const parse = async (res) => {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return {};
  }
};

export function createCao(config) {
  return {
    /**
     * Submit a step. A real step runs for minutes and the POST stays open until it ends, so the request is
     * abandoned after `submitGraceMs`; the step is then followed through `result(jobId)`.
     * Returns `{ status: 'completed' } | { status: 'error', error } | { status: 'running' }`; throws if CAO is unreachable.
     */
    async submit({ jobId, agent, provider, prompt, workingDirectory, timeoutSeconds, sessionName }) {
      // With a session name CAO opens the agent as a tab in that Herdr workspace and `teardown: false` keeps it; without one it opens (and tears down) its own.
      const body = {
        job_id: jobId,
        agent,
        provider,
        prompt,
        working_directory: workingDirectory,
        ...(timeoutSeconds ? { timeout: timeoutSeconds } : {}),
        ...(sessionName ? { session_name: sessionName, teardown: false } : { teardown: true }),
      };
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), config.submitGraceMs);
      try {
        const res = await fetch(`${config.caoUrl}/terminals/run-step`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: abort.signal,
        });
        const json = await parse(res);
        if (res.ok) return { status: 'completed' };
        return { status: 'error', error: json.detail?.message ?? json.detail ?? `HTTP ${res.status}` };
      } catch (error) {
        if (abort.signal.aborted) return { status: 'running' };
        throw error;
      } finally {
        clearTimeout(timer);
      }
    },
    /** `{ status: 'running' | 'completed' | 'error' | 'unknown', error? }` for a job id. */
    async result(jobId) {
      const res = await fetch(`${config.caoUrl}/handoff-results/${jobId}`);
      if (res.status === 404) return { status: 'unknown' };
      const json = await parse(res);
      if (!res.ok) throw new Error(`CAO handoff-results returned HTTP ${res.status}`);
      if (json.state === 'completed') return { status: 'completed' };
      if (json.state === 'error') return { status: 'error', error: json.error_message ?? 'step failed' };
      return { status: 'running' };
    },
  };
}

export const STEP_FILES = { prompt: 'prompt.md', result: 'result.json', verdict: 'verdict' };
const RESULT_STATUSES = ['done', 'question', 'error'];

export const stepDir = (config, jobId) => resolve(config.stateDir, 'steps', jobId);

/** Delete every step directory of the Task (`task.stepJobs`, recorded as each step starts): its Task merged or was abandoned, so nobody reads them again. */
export function removeStepFiles(ctx, task) {
  for (const jobId of task.stepJobs ?? []) rmSync(stepDir(ctx.config, jobId), { recursive: true, force: true });
  delete task.stepJobs;
}

/** The short instruction CAO sends to the agent; its first line names the step directory. */
const instruction = (dir, files) => `GINFLOW_STEP_DIR: ${dir}

You run unattended: nobody answers questions typed here. Read your full instructions in ${join(dir, STEP_FILES.prompt)} and carry them out.
When you are done, write ${join(dir, STEP_FILES.result)} as {"status": "done" | "question" | "error", "summary": "..."}. Use "question" instead of guessing when you need a decision.${files.includes(STEP_FILES.verdict) ? `\nThe Review Verdict goes in ${join(dir, STEP_FILES.verdict)}.` : ''}
`;

/** The step's `result.json` as `{ status, summary }`, or `{ error }` when it is missing or malformed. */
export function readResult(dir) {
  const path = join(dir, STEP_FILES.result);
  if (!existsSync(path)) return { error: 'the step finished without writing result.json' };
  try {
    const json = JSON.parse(readFileSync(path, 'utf8'));
    if (RESULT_STATUSES.includes(json?.status) && typeof json.summary === 'string') return { status: json.status, summary: json.summary };
  } catch {
    // fall through
  }
  return { error: 'result.json is not {"status": "done" | "question" | "error", "summary": string}' };
}

/** A completed CAO step judged by its files: `{ status: 'completed', result, dir }` or `{ status: 'error', error }`. */
function settle(dir, requires) {
  const result = readResult(dir);
  if (result.error) return { status: 'error', error: result.error };
  if (result.status === 'error') return { status: 'error', error: `the worker reported an error: ${result.summary}` };
  if (result.status === 'question') return { status: 'completed', result, dir }; // a question needs no verdict: the caller blocks the Run on it
  const missing = requires.find((file) => !existsSync(join(dir, file)));
  if (missing) return { status: 'error', error: `the step finished without writing ${missing}` };
  return { status: 'completed', result, dir };
}

export const newJobId = () => randomUUID().replaceAll('-', '');

/** One log line for a step that has not completed: `implementer running`, `reviewer error: ...`. */
export const describeStep = (role, r) => `${role} ${r.status}${r.error ? `: ${r.error}` : ''}`;

/**
 * The Task Workspace label to send as CAO's `session_name`, or null. CAO finds the workspace by exact label, so exactly one workspace in the
 * Herdr session may carry the Task's label and it must be the Task's own: an agent never lands in another repo's or a kept sandbox's worktree.
 * Any other outcome (no workspace, Herdr refusing) sends the step without a session name, so the work goes on and CAO tears its workspace down.
 */
function sessionFor(ctx, task) {
  if (!task.workspaceId) return null;
  const label = taskKey(task);
  try {
    const found = ctx.herdr.findWorkspaces(label);
    if (found.length === 1 && found[0] === task.workspaceId) return label;
    ctx.log(`${label}: ${found.length} Herdr workspaces carry the Task's label, or not the Task's own; the step runs without a Task Workspace tab`);
  } catch (error) {
    ctx.log(`${label}: herdr could not list workspaces: ${error.message}; the step runs without a Task Workspace tab`);
  }
  return null;
}

/** Tab ids of a Task Workspace; null when Herdr refuses (the step then has no tracked tab). */
function tabIds(ctx, task) {
  try {
    return ctx.herdr.listTabs(task.workspaceId).map((tab) => tab.tab_id);
  } catch (error) {
    ctx.log(`${taskKey(task)}: herdr could not list tabs: ${error.message}`);
    return null;
  }
}

/** The step's tab: the Task Workspace's new tab whose label matches the agent profile and suffix (CAO names it `{agent}-{4 hex}`). */
function findStepTab(ctx, task, agent, before) {
  try {
    return ctx.herdr.listTabs(task.workspaceId).find((tab) => !before.includes(tab.tab_id) && isCaoTabName(tab.label, agent))?.tab_id;
  } catch (error) {
    ctx.log(`${taskKey(task)}: herdr could not list tabs: ${error.message}`);
  }
}

/**
 * Note the running step's tab once Herdr shows it. The step record keeps the workspace's tab ids from before the submit (`tabsBefore`) and the
 * agent profile, so a Poll that missed the tab (a crash after the POST, a tab CAO opens after the submit grace) finds it on a later Poll.
 */
function trackStepTab(ctx, task) {
  const { role, tabsBefore, agent } = task.step;
  if (task.step.tabId || !tabsBefore) return;
  const tabId = findStepTab(ctx, task, agent, tabsBefore);
  if (!tabId) return;
  task.step.tabId = tabId;
  task.tabs = { ...task.tabs, [role]: { tabId } };
  ctx.save();
}

/** A settled step's tab is named after role and attempt (`reviewer #2`); until then it keeps CAO's name, which CAO resolves the running pane by. */
function renameSettledTab(ctx, task) {
  const { role, attempt, tabId } = task.step;
  if (!tabId) return;
  try {
    ctx.herdr.renameTab(tabId, settledTabName(role, attempt));
  } catch (error) {
    ctx.log(`${taskKey(task)}: herdr could not rename the ${role} tab: ${error.message}`);
  }
}

/**
 * CAO judges a step done when the agent's terminal looks idle, which can come before the agent writes result.json: omp keeps its input
 * prompt on screen while it works. A step whose tab is kept (`teardown: false`) is still running there, so its result.json is waited for,
 * up to the step's timeout. A torn-down step's agent is gone and nothing waits.
 */
function awaitingResult(ctx, task) {
  const { tabId, startedAt, timeoutSeconds, jobId } = task.step;
  if (!tabId || !timeoutSeconds || existsSync(join(stepDir(ctx.config, jobId), STEP_FILES.result))) return false;
  return Date.now() < Date.parse(startedAt) + timeoutSeconds * 1000;
}

/**
 * Advance one Task's current step for `role`. A step still running is never started twice. A failed step, one whose files say it failed
 * (see the header; `requires` lists the files besides result.json it must have written), or a job CAO no longer knows (HTTP 404), is
 * cleared and reported; a new step starts on the next poll, never in the same one. A completed step is `{ status: 'completed', result, dir }`.
 * `task.step` (`{ role, jobId, attempt, agent, startedAt, tabId?, tabsBefore? }`; the status pane shows the last two) is persisted before the POST, so a crash mid-submit never double-starts.
 * `tab: true` runs the step as a tab in the Task's workspace (see `sessionFor`).
 */
export async function advanceStep(ctx, task, role, buildRequest, { requires = [], tab = false } = {}) {
  const clear = () => {
    task.step = null;
    ctx.save();
  };
  const judge = (r) => {
    if (r.status === 'running') return r;
    if (r.status === 'completed' && awaitingResult(ctx, task)) return { status: 'running' };
    renameSettledTab(ctx, task);
    if (r.status !== 'completed') return clear(), r;
    const settled = settle(stepDir(ctx.config, task.step.jobId), requires);
    if (settled.status === 'error') clear();
    return settled;
  };
  if (task.step?.role === role) {
    trackStepTab(ctx, task);
    return judge(await ctx.cao.result(task.step.jobId));
  }
  const jobId = newJobId();
  const dir = stepDir(ctx.config, jobId);
  const { prompt, ...request } = buildRequest();
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, STEP_FILES.prompt), prompt);
  closeRoleTab(ctx, task, role);
  const sessionName = tab ? sessionFor(ctx, task) : null;
  const before = sessionName ? tabIds(ctx, task) : null;
  task.attempts = { ...task.attempts, [role]: (task.attempts?.[role] ?? 0) + 1 };
  task.stepJobs = [...(task.stepJobs ?? []), jobId];
  task.step = { role, jobId, attempt: task.attempts[role], agent: request.agent, startedAt: new Date().toISOString(), timeoutSeconds: request.timeoutSeconds, ...(before ? { tabsBefore: before } : {}) };
  ctx.save();
  let r;
  try {
    r = await ctx.cao.submit({ jobId, ...request, prompt: instruction(dir, requires), sessionName });
  } catch (error) {
    clear(); // nothing reached CAO
    throw error;
  }
  trackStepTab(ctx, task);
  return judge(r);
}
