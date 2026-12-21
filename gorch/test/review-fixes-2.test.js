// Code-review findings on the Task Workspace work, round 2. Mocked seam only; assertions on external results.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { CHOICES } from '../src/inbox.js';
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
    assert.equal(w.calls('herdr').filter((c) => c.argv.includes('state=REJECTED')).length, 1);
  });
});

describe('a WAITING record persisted before Task Workspaces had a worktree', () => {
  /** What the older version wrote: a WAITING Task with a workspace only, and no worktree, branch or `openedAt`. */
  const makeLegacy = () => {
    w.git('worktree', 'remove', '--force', CLIENT_DIR());
    w.git('branch', '-D', 'feat/auth-refresh/client');
    const file = `${w.dirs.state}/ginflow-state.json`;
    const state = JSON.parse(readFileSync(file, 'utf8'));
    for (const field of ['path', 'branch', 'openedAt']) delete state.tasks['auth-refresh/client'][field];
    writeFileSync(file, JSON.stringify(state));
  };

  it('gets its worktree when its dependency passes, and starts stacked on the dependency', async () => {
    await waitingClientWhoseDependencyPassed();
    makeLegacy();
    assert.equal(existsSync(CLIENT_DIR()), false);
    w.cao.queue(implementer('src/client.js'), reviewer('pass'));
    await w.poll();

    assert.equal(w.git('rev-parse', 'feat/auth-refresh/client~1'), w.git('rev-parse', 'feat/auth-refresh/api'));
    const client = w.stateFile().tasks['auth-refresh/client'];
    assert.equal(client.path, CLIENT_DIR());
    assert.equal(client.phase, 'published');
  });

  it('is given a worktree at the shaped commit while it still waits', async () => {
    w.shape({ text: stacked() });
    w.cao.queue(implementer('src/refresh.js'), { state: 'running' });
    await w.poll();
    const shaped = w.git('rev-parse', 'shape/auth-refresh');
    makeLegacy();
    await w.poll();

    const client = w.stateFile().tasks['auth-refresh/client'];
    assert.equal(client.phase, 'waiting');
    assert.equal(client.openedAt, shaped);
    assert.equal(client.branch, 'feat/auth-refresh/client');
    assert.equal(w.git('rev-parse', client.branch), shaped);
    assert.equal(existsSync(client.path), true);
  });
});

describe('an uncommitted edit in a WAITING worktree', () => {
  it('is never reset away: the Task is a Blocked Run at start', async () => {
    await waitingClientWhoseDependencyPassed();
    writeFileSync(`${CLIENT_DIR()}/README.md`, '# edited by a human, not committed\n');
    await w.poll();
    await w.poll();

    assert.equal(readFileSync(`${CLIENT_DIR()}/README.md`, 'utf8'), '# edited by a human, not committed\n');
    const [message] = w.inboxMessages().filter((m) => m.thread === 'ginflow/auth-refresh/client');
    assert.match(message.body ?? JSON.stringify(message), /human commit exists in the WAITING worktree/);
    w.answer('msg_1', [CHOICES.narrow]);
    await w.poll();
    assert.equal(w.stateFile().tasks['auth-refresh/client'].phase, 'reconciling');
    assert.equal(readFileSync(`${CLIENT_DIR()}/README.md`, 'utf8'), '# edited by a human, not committed\n');
    assert.equal(w.cao.requests.filter((r) => r.working_directory.endsWith('/client')).length, 0);
  });
});

describe('step files', () => {
  const stepDirs = () => (existsSync(`${w.dirs.state}/steps`) ? readdirSync(`${w.dirs.state}/steps`) : []);

  it('stay while the Task lives, and go when its PR is merged', async () => {
    w.shape();
    w.cao.queue(implementer(), reviewer('pass'));
    await w.poll();
    assert.equal(stepDirs().length, 2);
    w.mergeOnGithub(1);
    await w.poll();
    assert.equal(w.stateFile().tasks['auth-refresh/api'].phase, 'merged');
    assert.deepEqual(stepDirs(), []);
  });

  it('go when the Task is abandoned', async () => {
    w.shape();
    w.cao.queue(implementer(), reviewer('escalate', { decision_boundaries: [] }));
    await w.poll();
    assert.equal(stepDirs().length, 2);
    w.answer('msg_1', [CHOICES.abandon]);
    await w.poll();
    assert.equal(w.stateFile().tasks['auth-refresh/api'].phase, 'abandoned');
    assert.deepEqual(stepDirs(), []);
  });
});

describe('the status pane loop', () => {
  it('prints a transient error in the pane and keeps running', async () => {
    w.shape();
    w.cao.queue({ state: 'running' });
    await w.poll();
    writeFileSync(`${w.dirs.state}/ginflow-state.json`, '{ half written'); // a read mid-write
    const env = { ...process.env, HERDR_PLUGIN_STATE_DIR: w.dirs.state, GINFLOW_REPO: w.dirs.repo, GORCH_CONFIG_DIR: w.dirs.config };
    const child = spawn('node', [new URL('../bin/status.js', import.meta.url).pathname, 'auth-refresh/api', '--watch'], { env });
    let out = '';
    let exited = null;
    child.stdout.on('data', (d) => (out += d));
    child.on('close', (code) => (exited = code));
    await new Promise((resolve) => setTimeout(resolve, 1500));
    child.kill();
    assert.equal(exited, null, `the pane stopped: ${out}`);
    assert.match(out, /JSON|Unexpected|position/);
  });
});

it('leaves a different branch checked out in the WAITING worktree untouched', async () => {
  await waitingClientWhoseDependencyPassed();
  w.git('-C', CLIENT_DIR(), 'switch', '-c', 'human');
  w.git('-C', CLIENT_DIR(), 'commit', '--allow-empty', '-m', 'human work');
  const head = w.git('rev-parse', 'human');
  await w.poll();
  assert.equal(w.git('rev-parse', 'human'), head);
  assert.equal(w.stateFile().tasks['auth-refresh/client'].phase, 'blocked');
});

it('preserves an untracked file that the dependency would overwrite', async () => {
  await waitingClientWhoseDependencyPassed();
  mkdirSync(`${CLIENT_DIR()}/src`, { recursive: true });
  const path = `${CLIENT_DIR()}/src/refresh.js`;
  writeFileSync(path, 'human work');
  await w.poll();
  assert.equal(readFileSync(path, 'utf8'), 'human work');
  assert.equal(w.stateFile().tasks['auth-refresh/client'].phase, 'blocked');
});
