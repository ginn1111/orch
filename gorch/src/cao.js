// CAO launcher: one agent run (an Implementer, Reviewer or Scribe step) = one `POST /terminals/run-step`; later polls read `GET /handoff-results/{job_id}`.
// Never CAO's MCP `assign` or `use_worktree`. The plugin never sends environment variables to CAO.
import { randomUUID } from 'node:crypto';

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
     * Returns `{ status: 'completed', lastMessage } | { status: 'error', error } | { status: 'running' }`; throws if CAO is unreachable.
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
        if (res.ok) return { status: 'completed', lastMessage: json.last_message ?? '' };
        return { status: 'error', error: json.detail?.message ?? json.detail ?? `HTTP ${res.status}` };
      } catch (error) {
        if (abort.signal.aborted) return { status: 'running' };
        throw error;
      } finally {
        clearTimeout(timer);
      }
    },
    /** `{ status: 'running' | 'completed' | 'error' | 'unknown', lastMessage?, error? }` for a job id. */
    async result(jobId) {
      const res = await fetch(`${config.caoUrl}/handoff-results/${jobId}`);
      if (res.status === 404) return { status: 'unknown' };
      const json = await parse(res);
      if (!res.ok) throw new Error(`CAO handoff-results returned HTTP ${res.status}`);
      if (json.state === 'completed') return { status: 'completed', lastMessage: json.last_message ?? '' };
      if (json.state === 'error') return { status: 'error', error: json.error_message ?? 'step failed' };
      return { status: 'running' };
    },
  };
}

export const newJobId = () => randomUUID().replaceAll('-', '');

/** One log line for a step that has not completed: `implementer running`, `reviewer error: ...`. */
export const describeStep = (role, r) => `${role} ${r.status}${r.error ? `: ${r.error}` : ''}`;

/**
 * Advance one Task's current step for `role`. A step still running is never started twice. A failed step, or a job CAO no longer
 * knows (HTTP 404), is cleared and reported; a new step starts on the next poll, never in the same one.
 * `task.step` is persisted before the POST, so a crash mid-submit never double-starts.
 */
export async function advanceStep(ctx, task, role, buildRequest) {
  if (task.step?.role === role) {
    const r = await ctx.cao.result(task.step.jobId);
    if (r.status === 'running' || r.status === 'completed') return r;
    task.step = null;
    ctx.save();
    return r;
  }
  const jobId = newJobId();
  task.step = { role, jobId };
  ctx.save();
  let r;
  try {
    r = await ctx.cao.submit({ jobId, ...buildRequest() });
  } catch (error) {
    task.step = null; // nothing reached CAO
    ctx.save();
    throw error;
  }
  if (r.status === 'error') {
    task.step = null;
    ctx.save();
  }
  return r;
}
