// Fake CAO HTTP server (requests are recorded with `fullPrompt`, the content of prompt.md in the step directory): POST /terminals/run-step and GET /handoff-results/{job_id}.
// Outcomes are queued per POST: { state: 'completed', last_message } | { state: 'error', error_message } | { state: 'running' },
// or a function (request body) => outcome, so a test can play the agent (commit in the worktree, echo the commit in a verdict).
// With a `session_name` the step opens a tab `{agent}-{4 hex}` in fake Herdr's workspace of that label (422 when none or several carry it), as CAO's Herdr backend does.
// A `running` step keeps its POST open like a real long step; `finish()` settles it.
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

export async function startFakeCao(fakeDir) {
  const herdrFile = join(fakeDir, 'herdr.json'); // shared with the fake `herdr` executable
  const requests = []; // run-step bodies, in order
  const gets = []; // job ids read through GET /handoff-results
  const jobs = new Map();
  const held = new Map(); // job_id -> pending POST response
  const queue = [];
  const defaultOutcome = { state: 'completed', last_message: 'done' };

  const send = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  const server = createServer((req, res) =>
    handle(req, res).catch((error) => {
      // A scripted agent that throws must fail its step visibly, not leave the POST open until the client gives up.
      if (!res.headersSent) send(res, 500, { detail: { message: `fake CAO: ${error.stack ?? error}`, kind: 'error' } });
      else res.destroy();
    }),
  );

  async function handle(req, res) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url, 'http://localhost');

    if (req.method === 'POST' && url.pathname === '/terminals/run-step') {
      const body = JSON.parse(raw);
      for (const field of ['provider', 'agent', 'prompt', 'working_directory']) {
        if (typeof body[field] !== 'string') return send(res, 422, { detail: `${field} is required` });
      }
      if (!/^[0-9a-f]{32}$/.test(body.job_id ?? '')) return send(res, 422, { detail: 'job_id must be 32 lowercase hex' });
      // The prompt is a short instruction pointing at the step directory; `fullPrompt` is what the agent reads from prompt.md there.
      const dir = body.prompt.split('\n', 1)[0].match(/^GINFLOW_STEP_DIR: (\/.+)$/)?.[1];
      if (!dir) return send(res, 422, { detail: 'the prompt must start with GINFLOW_STEP_DIR: <absolute path>' });
      body.fullPrompt = readFileSync(join(dir, 'prompt.md'), 'utf8');
      requests.push(body);
      if (body.session_name) {
        const state = (() => {
          try {
            return JSON.parse(readFileSync(herdrFile, 'utf8'));
          } catch {
            return { workspaces: {}, nextTab: 1 };
          }
        })();
        const ids = Object.keys(state.workspaces).filter((id) => state.workspaces[id].label === body.session_name);
        if (ids.length !== 1) return send(res, 422, { detail: `session '${body.session_name}' matches ${ids.length} Herdr workspaces` });
        state.tabs = [...(state.tabs ?? []), { tab_id: `${ids[0]}:t${state.nextTab++}`, workspace_id: ids[0], label: `${body.agent}-${randomBytes(2).toString('hex')}` }];
        writeFileSync(herdrFile, JSON.stringify(state, null, 2));
      }
      const next = queue.shift() ?? defaultOutcome;
      const outcome = typeof next === 'function' ? await next(body) : next;
      jobs.set(body.job_id, outcome);
      if (outcome.state === 'running') {
        res.writeHead(200, { 'content-type': 'application/json', 'x-fake-held': '1' }); // see hold-hook.js
        res.flushHeaders();
        return void held.set(body.job_id, res);
      }
      if (outcome.state === 'error') {
        return send(res, 502, { detail: { message: outcome.error_message ?? 'agent crashed', kind: 'error', terminal_id: 't1' } });
      }
      return send(res, 200, { terminal_id: 't1', last_message: outcome.last_message, status: 'completed', torn_down: true });
    }

    const match = url.pathname.match(/^\/handoff-results\/([^/]+)$/);
    if (req.method === 'GET' && match) {
      gets.push(match[1]);
      const job = jobs.get(match[1]);
      if (!job) return send(res, 404, { detail: `Handoff result not found for job_id '${match[1]}'` });
      return send(res, 200, { job_id: match[1], ...job });
    }
    send(res, 404, { detail: 'not found' });
  }

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    gets,
    /** Queue outcomes for the next run-step POSTs. */
    queue: (...outcomes) => queue.push(...outcomes),
    /** Settle a running job, as CAO does when the agent run ends. */
    finish(jobId, outcome) {
      jobs.set(jobId, outcome);
      held.get(jobId)?.end();
      held.delete(jobId);
    },
    /** Forget a job, as a restarted or purged CAO does. */
    forget: (jobId) => jobs.delete(jobId),
    async close() {
      for (const res of held.values()) res.destroy();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
