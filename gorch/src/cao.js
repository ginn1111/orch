// CAO launcher: one agent run (an Implementer, Reviewer or Scribe step) = one `POST /terminals/run-step`; later polls read `GET /handoff-results/{job_id}`.
// Never CAO's MCP `assign` or `use_worktree`. The plugin never sends environment variables to CAO.
// Outcomes come from files, never from CAO's `last_message` (CAO 2.5.5 cannot read omp 19.2's replies). Each step has a directory under the
// state directory keyed by job id, never inside the worktree (an Implementer's `git add -A` must not commit it):
//   prompt.md    the full prompt (up to 200 000 characters), written by the plugin; CAO is sent a short instruction whose first line is
//                `GINFLOW_STEP_DIR: <absolute path>`
//   result.json  `{ "status": "done" | "question" | "error", "summary": string }`, written by every role
//   verdict      the Review Verdict block, written by the Reviewer
// A completed step with no valid result.json (or a Reviewer step with no verdict file) is an error, like a step with `status: error`.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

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
    async submit({ jobId, agent, provider, prompt, workingDirectory, timeoutSeconds }) {
      const body = { job_id: jobId, agent, provider, prompt, working_directory: workingDirectory, ...(timeoutSeconds ? { timeout: timeoutSeconds } : {}) };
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

/** The short instruction CAO sends to the agent; its first line names the step directory. */
const instruction = (dir, files) => `GINFLOW_STEP_DIR: ${dir}

You run unattended: nobody answers questions typed here. Read your full instructions in ${join(dir, STEP_FILES.prompt)} and carry them out.
When you are done, write ${join(dir, STEP_FILES.result)} as {"status": "done" | "question" | "error", "summary": "..."}. Use "question" instead of guessing when you need a decision.${files.includes(STEP_FILES.verdict) ? `\nThe Review Verdict goes in ${join(dir, STEP_FILES.verdict)}.` : ''}
`;

/** The step's `result.json` as `{ status, summary }`, or `{ error }` when it is missing or malformed. */
function readResult(dir) {
  const path = join(dir, STEP_FILES.result);
  if (!existsSync(path)) return { error: 'the step finished without writing result.json' };
  try {
    const json = JSON.parse(readFileSync(path, 'utf8'));
    if (RESULT_STATUSES.includes(json?.status)) return { status: json.status, summary: String(json.summary ?? '') };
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
  const missing = requires.find((file) => !existsSync(join(dir, file)));
  if (missing) return { status: 'error', error: `the step finished without writing ${missing}` };
  return { status: 'completed', result, dir };
}

export const newJobId = () => randomUUID().replaceAll('-', '');

/** One log line for a step that has not completed: `implementer running`, `reviewer error: ...`. */
export const describeStep = (role, r) => `${role} ${r.status}${r.error ? `: ${r.error}` : ''}`;

/**
 * Advance one Task's current step for `role`. A step still running is never started twice. A failed step, one whose files say it failed
 * (see the header; `requires` lists the files besides result.json it must have written), or a job CAO no longer knows (HTTP 404), is
 * cleared and reported; a new step starts on the next poll, never in the same one. A completed step is `{ status: 'completed', result, dir }`.
 * `task.step` is persisted before the POST, so a crash mid-submit never double-starts.
 */
export async function advanceStep(ctx, task, role, buildRequest, { requires = [] } = {}) {
  const clear = () => {
    task.step = null;
    ctx.save();
  };
  const judge = (r) => {
    if (r.status !== 'completed') return r;
    const settled = settle(stepDir(ctx.config, task.step.jobId), requires);
    if (settled.status === 'error') clear();
    return settled;
  };
  if (task.step?.role === role) {
    const r = await ctx.cao.result(task.step.jobId);
    if (r.status === 'running') return r;
    if (r.status !== 'completed') clear();
    return judge(r);
  }
  const jobId = newJobId();
  const dir = stepDir(ctx.config, jobId);
  const { prompt, ...request } = buildRequest();
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, STEP_FILES.prompt), prompt);
  task.step = { role, jobId };
  ctx.save();
  let r;
  try {
    r = await ctx.cao.submit({ jobId, ...request, prompt: instruction(dir, requires) });
  } catch (error) {
    clear(); // nothing reached CAO
    throw error;
  }
  if (r.status === 'error') clear();
  return judge(r);
}
