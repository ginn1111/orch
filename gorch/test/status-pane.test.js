// Ticket #21: the status pane, the first tab of a Task Workspace. Mocked seam; the pane's text is what its command prints now.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createWorld, implementer, reviewer, specText } from '../testkit/world.js';

let w;
beforeEach(async () => {
  w = await createWorld();
});
afterEach(async () => {
  await w.close();
});

const pane = (id = 'api') => w.statusPane(`auth-refresh/${id}`);
const TWO = specText({ tasks: [{ id: 'api', title: 'Token refresh endpoint', acceptance: ['AC-1', 'AC-2'] }, { id: 'client', title: 'Silent client refresh', dependsOn: ['api'], acceptance: ['AC-3'] }] });
const defect = { id: 'D1', severity: 'major', description: 'No expiry check' };

describe('status pane', () => {
  it('is the first tab, created once with the workspace', async () => {
    w.shape();
    w.cao.queue({ state: 'running' });
    await w.poll();
    await w.poll();
    assert.equal(pane().label, 'status');
    const first = w.tabsOf('auth-refresh/api')[0];
    assert.equal(first.label, 'status');
    assert.equal(w.calls('herdr').filter((c) => c.argv[0] === 'pane' && c.argv[1] === 'run').length, 1);
  });

  it('shows an EXECUTING Task: state, branch, base, step, agent and elapsed time', async () => {
    const shaped = w.shape();
    w.cao.queue({ state: 'running' });
    await w.poll();
    const { text } = pane();
    assert.match(text, /State\s+EXECUTING/);
    assert.match(text, /Branch\s+feat\/auth-refresh\/api @ /);
    assert.match(text, new RegExp(`Base\\s+${shaped.slice(0, 8)}`));
    assert.match(text, /Step\s+implementer #1, running \d+s/);
    assert.match(text, /Agent\s+ginflow-implementer/);
    assert.match(text, /Loop\s+1 of \d+/);
    assert.match(text, /PR\s+-/);
  });

  it('shows the review loop, its open defects and the running Reviewer', async () => {
    w.shape();
    w.cao.queue(implementer(), reviewer('defects', { defects: [defect] }), implementer('src/more.js'), { state: 'running' });
    await w.poll();
    const { text } = pane();
    assert.match(text, /State\s+REVIEWING/);
    assert.match(text, /Step\s+reviewer #2/);
    assert.match(text, /Loop\s+2 of \d+/);
    assert.match(text, /Open defects \(1\):\n\s+- No expiry check/);
  });

  it('shows READY_TO_MERGE with the PR link', async () => {
    w.shape();
    w.cao.queue(implementer(), reviewer('pass'));
    await w.poll();
    const { text } = pane();
    assert.match(text, /State\s+READY_TO_MERGE/);
    assert.ok(text.includes(`PR       ${w.prs()[0].url}`), text);
  });

  it('shows a Blocked Run: its kind and question', async () => {
    w.shape();
    w.cao.queue(implementer(), reviewer('escalate', { decision_boundaries: [{ question: 'Which TTL applies?', choices: ['15m', '1h'] }] }));
    await w.poll();
    const { text } = pane();
    assert.match(text, /State\s+NEED_DECISION/);
    assert.match(text, /Blocked Run \(escalate\)/);
    assert.match(text, /Which TTL applies\?/);
  });

  it('shows a WAITING Task, and changes nothing in the state file or Git', async () => {
    w.shape({ text: TWO });
    w.cao.queue({ state: 'running' });
    await w.poll();
    const before = { state: w.stateFile(), refs: w.git('for-each-ref'), status: w.git('status', '--porcelain') };
    const { text } = pane('client');
    assert.match(text, /State\s+WAITING/);
    assert.match(text, /Step\s+-/);
    assert.deepEqual({ state: w.stateFile(), refs: w.git('for-each-ref'), status: w.git('status', '--porcelain') }, before);
  });

  it('a Task that has started keeps its pane when a Poll changes it', async () => {
    w.shape({ text: TWO });
    w.cao.queue(implementer(), reviewer('pass'));
    await w.poll();
    assert.match(pane('api').text, /State\s+READY_TO_MERGE/);
    assert.equal(pane('api').label, 'status');
  });
});
