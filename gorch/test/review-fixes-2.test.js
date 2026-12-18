// Code-review findings on the Task Workspace work, round 2. Mocked seam only; assertions on external results.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createWorld, implementer, reviewer, specText } from '../testkit/world.js';

let w;
beforeEach(async () => {
  w = await createWorld();
});
afterEach(async () => {
  await w.close();
});

const stacked = () =>
  specText({
    tasks: [
      { id: 'api', title: 'Token refresh endpoint', acceptance: ['AC-1', 'AC-2'] },
      { id: 'client', title: 'Silent client refresh', dependsOn: ['api'], acceptance: ['AC-3'] },
    ],
  });
const paneRuns = (task) => w.calls("herdr").filter((c) => c.argv[0] === "pane" && c.argv[1] === "run" && c.argv.join(" ").includes(task)).length;
const CLIENT_DIR = () => `${w.dirs.repo}/.worktrees/auth-refresh/client`;

/** `api` is in review, `client` waits; then the review passes. The next poll starts `client`. */
async function waitingClientWhoseDependencyPassed() {
  w.shape({ text: stacked() });
  w.cao.queue(implementer('src/refresh.js'), { state: 'running' });
  await w.poll();
  const job = w.cao.requests[1].job_id;
  w.cao.finish(job, reviewer('pass')({ ...w.cao.requests[1], working_directory: `${w.dirs.repo}/.worktrees/auth-refresh/api` }));
}

describe('a WAITING Task that starts keeps its workspace set-up', () => {
  it('does not open the status pane or report its tokens again', async () => {
    await waitingClientWhoseDependencyPassed();
    assert.equal(paneRuns('auth-refresh/client'), 1);
    w.cao.queue(implementer('src/client.js'), reviewer('pass'));
    await w.poll();
    await w.poll();
    assert.equal(paneRuns('auth-refresh/client'), 1);
    assert.equal(w.stateFile().tasks['auth-refresh/client'].statusPane, true);
  });
});

describe('a rejected spec whose notification failed', () => {
  it('opens its status pane once across the retries', async () => {
    w.shape({ text: specText({ tasks: [{ id: 'x y', title: 'Bad id', acceptance: ['AC-1', 'AC-2'] }] }) });
    w.script('herdr-failures.json', ['notification show']);
    await w.poll();
    await w.poll();
    w.script('herdr-failures.json', []);
    await w.poll();
    assert.equal(w.notifications().length, 1);
    assert.equal(paneRuns('--rejected'), 1);
  });
});
