// Ticket #4: the review loop and Blocked Runs held in the Plannotator Inbox. One or more polls of the watcher as a real
// process against the mocked seam (fake gh, plannotator, herdr and CAO); only externally visible results are asserted.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createWorld, implementer, reportResult, reviewer } from '../testkit/world.js';

let w;
beforeEach(async () => {
  attempts = 0;
  w = await createWorld();
});
afterEach(async () => {
  await w.close();
});

const agents = () => w.cao.requests.map((r) => r.agent.replace('ginflow-', ''));
const noVerdict = (request) => reportResult(request); // result.json but no verdict file
const notifications = () => w.calls('herdr').filter((c) => c.argv[0] === 'notification');
const nothingOnGitHub = () => {
  assert.deepEqual(w.prs(), []);
  assert.equal(w.originRefs()['feat/auth-refresh/api'], undefined);
  assert.deepEqual(w.ghCalls().filter(([a, b]) => a === 'pr' && ['create', 'edit'].includes(b)), []);
};
// The Implementer commits a different file each run, so every loop produces a new commit.
let attempts = 0;
const nthImplementer = () => (request) => implementer(`src/attempt-${++attempts}.js`)(request);

describe('review loop', () => {
  it('sends defects back to the Implementer, who is told the defects, then reviews again and publishes on pass', async () => {
    w.shape();
    w.cao.queue(implementer(), reviewer('defects', { defects: ['missing 401 path'] }), nthImplementer(), reviewer('pass'));
    await w.poll();

    assert.deepEqual(agents(), ['implementer', 'reviewer', 'implementer', 'reviewer']);
    assert.match(w.cao.requests[2].fullPrompt, /missing 401 path/);
    assert.doesNotMatch(w.cao.requests[0].fullPrompt, /missing 401 path/);
    assert.match(w.cao.requests[1].fullPrompt, /# Review loop\n\n1 of 3/);
    assert.match(w.cao.requests[3].fullPrompt, /# Review loop\n\n2 of 3/);
    assert.equal(w.prs().length, 1);
    assert.deepEqual(w.inboxCalls(), []);
  });

  it('counts a missing verdict file as a failed step, retried on the next poll without using a review loop', async () => {
    w.shape();
    w.cao.queue(implementer(), noVerdict, reviewer('pass'));
    await w.poll();
    assert.deepEqual(agents(), ['implementer', 'reviewer']);
    assert.deepEqual(w.prs(), []);
    await w.poll();
    assert.deepEqual(agents(), ['implementer', 'reviewer', 'reviewer']);
    assert.match(w.cao.requests[2].fullPrompt, /# Review loop\n\n1 of 3/);
    assert.equal(w.prs().length, 1);
  });

  it('waits for result.json when CAO reports the step done before the agent in its kept tab writes it', async () => {
    w.shape();
    let lateStep;
    w.cao.queue(implementer(), (request) => ((lateStep = request), reviewer('pass', {}, { skipResult: true })(request)));
    await w.poll();
    assert.deepEqual(agents(), ['implementer', 'reviewer']);
    await w.poll();
    assert.deepEqual(agents(), ['implementer', 'reviewer'], 'no second Reviewer while the first may still write result.json');
    assert.deepEqual(w.prs(), []);
    reportResult(lateStep);
    await w.poll();
    assert.deepEqual(agents(), ['implementer', 'reviewer']);
    assert.equal(w.prs().length, 1);
  });

  it('treats a missing result.json as a failed step once the step timeout has passed, even with a verdict file', async () => {
    w.commit('main', '.ginflow/workflow.yaml', readFileSync(join(w.dirs.repo, '.ginflow/workflow.yaml'), 'utf8').replace(/step_timeout_seconds: \d+/, 'step_timeout_seconds: 1'));
    w.shape();
    w.cao.queue(implementer(), reviewer('pass', {}, { skipResult: true }), reviewer('pass'));
    await w.poll();
    assert.deepEqual(w.prs(), []);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await w.poll();
    assert.deepEqual(agents(), ['implementer', 'reviewer']);
    await w.poll();
    assert.deepEqual(agents(), ['implementer', 'reviewer', 'reviewer']);
    assert.equal(w.prs().length, 1);
  });

  it('treats status: error in result.json as a failed step', async () => {
    w.shape();
    w.cao.queue(implementer('src/refresh.js', { status: 'error', summary: 'tests will not run' }), implementer('src/retry.js'), reviewer('pass'));
    await w.poll();
    assert.deepEqual(agents(), ['implementer']);
    await w.poll();
    assert.equal(w.prs().length, 1);
  });

  it('counts a verdict that judged another commit as defects', async () => {
    w.shape();
    w.cao.queue(implementer(), reviewer('pass', { commit: 'f'.repeat(40) }), nthImplementer(), reviewer('pass'));
    await w.poll();
    assert.deepEqual(agents(), ['implementer', 'reviewer', 'implementer', 'reviewer']);
    assert.equal(w.prs().length, 1);
  });

  it('yields loops_exhausted after max_review_loops reviews with defects, as a Blocked Run with nothing on GitHub', async () => {
    w.shape();
    const defects = (...d) => reviewer('defects', { defects: d });
    w.cao.queue(implementer(), defects('first'), nthImplementer(), defects('second'), nthImplementer(), defects('still no 401 path'));
    await w.poll();

    assert.deepEqual(agents(), ['implementer', 'reviewer', 'implementer', 'reviewer', 'implementer', 'reviewer']);
    nothingOnGitHub();
    const [message] = w.inboxMessages();
    assert.match(message.body, /after 3 review loops/);
    assert.match(message.body, /still no 401 path/);
    assert.equal(w.workspaces()[0].tokens.state, 'NEED_DECISION');

    await w.poll();
    assert.equal(w.cao.requests.length, 6); // a Blocked Run is not run again
  });
});

describe('CAO steps that fail', () => {
  it('retries a failed Reviewer step on a later poll with a new job id, never twice at once', async () => {
    w.shape();
    w.cao.queue(implementer(), { state: 'error', error_message: 'reviewer timed out' }, reviewer('pass'));
    await w.poll();
    assert.deepEqual(agents(), ['implementer', 'reviewer']);
    assert.equal(w.prs().length, 0);

    await w.poll();
    assert.deepEqual(agents(), ['implementer', 'reviewer', 'reviewer']);
    assert.notEqual(w.cao.requests[1].job_id, w.cao.requests[2].job_id);
    assert.equal(w.prs().length, 1);
  });

  it('starts a step CAO no longer knows on the next poll, never one that is still running', async () => {
    w.shape();
    w.cao.queue({ state: 'running' }, implementer(), reviewer('pass'));
    await w.poll();
    await w.poll();
    assert.equal(w.cao.requests.length, 1); // still running: no duplicate

    w.cao.forget(w.cao.requests[0].job_id); // CAO restarted and lost the job
    await w.poll();
    assert.equal(w.cao.requests.length, 1); // the 404 poll starts nothing

    await w.poll();
    assert.deepEqual(agents(), ['implementer', 'implementer', 'reviewer']);
    assert.notEqual(w.cao.requests[0].job_id, w.cao.requests[1].job_id);
    assert.equal(w.prs().length, 1);
  });
});

describe('Blocked Run on escalate', () => {
  const escalated = (boundaries = [{ question: 'Should refresh tokens rotate?', choices: ['Rotate', 'Keep'] }, 'Which TTL applies?']) => {
    w.shape();
    w.cao.queue(implementer(), reviewer('escalate', { decision_boundaries: boundaries }));
  };

  it('pushes nothing and opens no PR; the Task stays off GitHub', async () => {
    escalated();
    await w.poll();
    nothingOnGitHub();
  });

  it('sends one Inbox message to thread ginflow/{slug}/{task_id} with one question per open Decision Boundary', async () => {
    escalated();
    await w.poll();

    const sends = w.inboxCalls().filter((c) => c.argv[2] === 'send_message');
    assert.equal(sends.length, 1);
    assert.deepEqual(sends[0].argv.slice(0, 4), ['inbox', 'call', 'send_message', '-']);
    assert.equal(sends[0].stdin.thread, 'ginflow/auth-refresh/api');
    const { body } = sends[0].stdin;
    assert.equal(body.match(/^:::question$/gm).length, 2);
    assert.match(body, /Should refresh tokens rotate\?/);
    assert.match(body, /- \[ \] Rotate/);
    assert.match(body, /- \[ \] Keep/);
    assert.match(body, /Which TTL applies\?/);
    assert.doesNotMatch(body, /Narrow the spec/);
  });

  it('puts the patch {base}...HEAD in the message body as a fenced diff block, never as an attachment', async () => {
    escalated();
    await w.poll();
    const [send] = w.inboxCalls().filter((c) => c.argv[2] === 'send_message');
    assert.match(send.stdin.body, /```diff\n[\s\S]*diff --git a\/src\/refresh\.js b\/src\/refresh\.js[\s\S]*export const refresh/);
    assert.equal(send.stdin.attachments, undefined);
  });

  it('uses an idempotency key built from the spec revision, the task ID and the commit', async () => {
    escalated();
    await w.poll();
    const [send] = w.inboxCalls().filter((c) => c.argv[2] === 'send_message');
    const specRevision = w.git('rev-parse', 'shape/auth-refresh:docs/shaped/auth-refresh.md');
    const commit = w.git('rev-parse', 'feat/auth-refresh/api');
    assert.ok(send.stdin.idempotency_key.includes(specRevision));
    assert.ok(send.stdin.idempotency_key.includes('api'));
    assert.ok(send.stdin.idempotency_key.includes(commit));
  });

  it('sets the status label NEED_DECISION and raises a Herdr notification', async () => {
    escalated();
    await w.poll();
    const [workspace] = w.workspaces();
    assert.equal(workspace.tokens.state, 'NEED_DECISION');
    assert.equal(workspace.label, 'auth-refresh/api');
    assert.equal(notifications().length, 1);
    assert.match(notifications()[0].argv.join(' '), /auth-refresh\/api/);
  });

  it('offers narrow the spec, fix it manually and abandon when no Decision Boundary is listed', async () => {
    escalated([]);
    await w.poll();
    const [message] = w.inboxMessages();
    assert.equal(message.body.match(/^:::question$/gm).length, 1);
    for (const choice of ['Narrow the spec', 'Fix it manually', 'Abandon']) assert.match(message.body, new RegExp(`- \\[ \\] ${choice}`));
  });

  it('posts exactly once however many polls follow', async () => {
    escalated();
    await w.poll();
    await w.poll();
    await w.poll();
    assert.equal(w.inboxCalls().filter((c) => c.argv[2] === 'send_message').length, 1);
    assert.equal(w.inboxMessages().length, 1);
    assert.equal(notifications().length, 1);
    assert.equal(w.cao.requests.length, 2);
  });
});

describe('unreachable Inbox', () => {
  it('changes no Task state and posts nothing, then retries on the next poll without re-reviewing', async () => {
    w.shape();
    w.cao.queue(implementer(), reviewer('escalate', { decision_boundaries: ['Which TTL applies?'] }));
    w.script('plannotator.json', { unreachable: true });
    await w.poll();

    assert.equal(w.inboxMessages().length, 0);
    assert.equal(w.workspaces()[0].tokens.state, 'REVIEWING');
    assert.equal(notifications().length, 0);
    nothingOnGitHub();

    w.script('plannotator.json', {});
    await w.poll();
    assert.equal(w.inboxMessages().length, 1);
    assert.equal(w.workspaces()[0].tokens.state, 'NEED_DECISION');
    assert.equal(notifications().length, 1);
    assert.equal(w.cao.requests.length, 2);
  });

  it('never posts twice when a send landed but its connection dropped: the retry reuses the idempotency key', async () => {
    w.shape();
    w.cao.queue(implementer(), reviewer('escalate', { decision_boundaries: ['Which TTL applies?'] }));
    w.script('plannotator.json', { dropAfterLanding: true });
    await w.poll();
    assert.equal(w.workspaces()[0].tokens.state, 'REVIEWING'); // the plugin could not tell it landed

    w.script('plannotator.json', {});
    await w.poll();
    const sends = w.inboxCalls().filter((c) => c.argv[2] === 'send_message');
    assert.equal(sends.length, 2);
    assert.equal(sends[0].stdin.idempotency_key, sends[1].stdin.idempotency_key);
    assert.equal(w.inboxMessages().length, 1);
    assert.equal(w.workspaces()[0].tokens.state, 'NEED_DECISION');
  });

  it('uses the configured Inbox command, with its own arguments, before `inbox call`', async () => {
    w.shape();
    w.cao.queue(implementer(), reviewer('escalate'));
    await w.poll({ extraEnv: { GINFLOW_INBOX_COMMAND: `${w.dirs.bin}/plannotator --profile "ops team"` } });
    const [send] = w.inboxCalls();
    assert.deepEqual(send.argv.slice(0, 5), ['--profile', 'ops team', 'inbox', 'call', 'send_message']);
  });
});
