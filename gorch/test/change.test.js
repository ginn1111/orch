// Ticket #9: changing published work. Mocked seam only (one watcher poll at a time; fake gh, plannotator, herdr and CAO; the keybinding
// actions run as real processes, as Herdr runs them); assertions on externally visible results: PR labels, Inbox messages, branches and
// commits, Herdr labels, CAO requests.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { CHOICES } from '../src/inbox.js';
import { createWorld, implementer, reportResult, reviewer, specText } from '../testkit/world.js';

let w;
beforeEach(async () => {
  w = await createWorld();
});
afterEach(async () => {
  await w.close();
});

const API = 'feat/auth-refresh/api';
const CLIENT = 'feat/auth-refresh/client';
const SPEC = 'docs/shaped/auth-refresh.md';
const stacked = () => specText({ tasks: [{ id: 'api', title: 'Token refresh endpoint', acceptance: ['AC-1', 'AC-2'] }, { id: 'client', title: 'Silent client refresh', dependsOn: ['api'], acceptance: ['AC-3'] }] });
const prFor = (head) => w.prs().find((pr) => pr.head === head);
const workspace = (id) => w.workspaces().find((ws) => ws.label === `auth-refresh/${id}`);
const workspaceId = (id) => Object.entries(JSON.parse(readFileSync(`${w.dirs.fake}/herdr.json`, 'utf8')).workspaces).find(([, ws]) => ws.label === `auth-refresh/${id}`)[0];
const requestsFor = (id) => w.cao.requests.filter((r) => r.working_directory.endsWith(`/${id}`));
const parents = (rev) => w.git('rev-list', '--parents', '-n', '1', rev).split(' ').slice(1);
const block = (id = 'api') => w.action('block', { HERDR_WORKSPACE_ID: workspaceId(id) });
const rerun = (id = 'api') => w.action('rerun', { HERDR_WORKSPACE_ID: workspaceId(id) });
const apiMessages = () => w.inboxMessages().filter((m) => m.thread === 'ginflow/auth-refresh/api');

/** A worker that commits `content` to `file` in the Task's worktree. */
const writer = (file, content) => (request) => {
  const dir = request.working_directory;
  mkdirSync(join(dir, dirname(file)), { recursive: true });
  writeFileSync(join(dir, file), content);
  execFileSync('git', ['-C', dir, 'add', '-A']);
  execFileSync('git', ['-C', dir, '-c', 'user.name=Impl', '-c', 'user.email=i@example.com', 'commit', '-q', '-m', 'Implement task']);
  return reportResult(request);
};
/** A Scribe that records the decision in the spec on the Task branch. */
const scribe = () => (request) => {
  const dir = request.working_directory;
  writeFileSync(join(dir, SPEC), `${readFileSync(join(dir, SPEC), 'utf8')}\n## Decisions\n\n- Refresh tokens do not rotate.\n`);
  execFileSync('git', ['-C', dir, 'add', '-A']);
  execFileSync('git', ['-C', dir, '-c', 'user.name=Scribe', '-c', 'user.email=s@example.com', 'commit', '-q', '-m', 'Record decision']);
  return reportResult(request);
};

/** `api` and `client` (stacked on it) both published; `files` are what their Implementers write. */
async function publishedStack({ api = writer('src/api.js', 'v1\n'), client = writer('src/client.js', 'c1\n') } = {}) {
  w.shape({ text: stacked() });
  w.cao.queue(api, reviewer('pass'), client, reviewer('pass'));
  await w.poll();
  assert.equal(w.prs().length, 2);
  assert.deepEqual(prFor(API).labels, ['ready_to_merge']);
  assert.deepEqual(prFor(CLIENT).labels, ['ready_to_merge']);
}

describe('blocking a published Task from Herdr', () => {
  beforeEach(publishedStack);

  it('removes ready_to_merge and asks in the Task Inbox thread; nothing runs on the next poll', async () => {
    const { code, output } = await block();
    assert.equal(code, 0, output);
    const before = w.cao.requests.length;
    await w.poll();

    assert.deepEqual(prFor(API).labels, []);
    const [message] = apiMessages();
    assert.match(message.subject, /api: Token refresh endpoint needs a decision/);
    assert.match(message.body, /change was requested to the published work of Task api/);
    assert.match(message.body, /```diff/); // the patch travels in the body
    assert.equal(message.questions.length, 1);
    assert.equal(workspace('api').tokens.state, 'NEED_DECISION');
    assert.equal(w.cao.requests.length, before);
    assert.equal(w.notifications().length, 1);
  });

  it('holds every Task stacked on it: its ready_to_merge is removed, it shows WAITING, nothing runs for it', async () => {
    await block();
    await w.poll();

    assert.deepEqual(prFor(CLIENT).labels, []);
    assert.equal(workspace('client').tokens.state, 'WAITING');
    await w.poll();
    assert.equal(requestsFor('client').length, 2); // only its first Implementer and Reviewer
  });

  it('posts the question once however many polls follow, and an unreachable Inbox is retried', async () => {
    await block();
    w.script('plannotator.json', { unreachable: true });
    await w.poll();
    assert.equal(apiMessages().length, 0);
    assert.deepEqual(prFor(API).labels, []);
    w.script('plannotator.json', {});
    await w.poll();
    await w.poll();
    assert.equal(apiMessages().length, 1);
  });

  it('can block a Task by slug/task_id', async () => {
    const { code } = await w.action('block', {}, ['auth-refresh/api']);
    assert.equal(code, 0);
    await w.poll();
    assert.deepEqual(prFor(API).labels, []);
  });

  it('never merges or approves anything', async () => {
    await block();
    await w.poll();
    assert.equal(w.ghCalls().filter((argv) => argv[0] === 'pr' && ['merge', 'review'].includes(argv[1])).length, 0);
  });
});

describe('blocking a Task that is not published', () => {
  it('refuses a Task that is not published, and changes nothing', async () => {
    w.shape({ text: stacked() });
    w.cao.queue(writer('src/api.js', 'v1\n'), { state: 'running' });
    await w.poll();
    const { code } = await block();
    assert.notEqual(code, 0);
    await w.poll();
    assert.deepEqual(w.inboxMessages(), []);
  });
});

describe('the fix passes review and the PR is updated', () => {
  beforeEach(async () => {
    await publishedStack();
    await block();
    await w.poll();
    w.answer('msg_1', [CHOICES.narrow]);
  });

  it('keeps ready_to_merge off while the fix is being made and reviewed, and on the dependents too', async () => {
    w.cao.queue({ state: 'running' }); // the Scribe is still working
    await w.poll();
    assert.deepEqual(prFor(API).labels, []);
    assert.deepEqual(prFor(CLIENT).labels, []);
    assert.equal(workspace('api').tokens.state, 'RECONCILING');
    assert.equal(workspace('client').tokens.state, 'WAITING');
  });

  it('merges the new reviewed head into the dependent branch, never rebasing, and the dependent is reviewed again on it', async () => {
    const oldApi = w.git('rev-parse', API);
    const oldClient = w.git('rev-parse', CLIENT);
    w.cao.queue(scribe(), writer('src/api.js', 'v2\n'), reviewer('pass'), reviewer('pass'));
    await w.poll();

    const newApi = w.git('rev-parse', API);
    assert.notEqual(newApi, oldApi);
    const clientHead = w.git('rev-parse', CLIENT);
    assert.deepEqual(parents(clientHead), [oldClient, newApi]); // a merge of the new head onto the old branch
    assert.equal(w.git('merge-base', '--is-ancestor', oldClient, CLIENT) || 'ok', 'ok'); // history only grew
    assert.equal(w.git('show', `${CLIENT}:src/api.js`), 'v2');
    assert.equal(w.git('show', `${CLIENT}:src/client.js`), 'c1');
    assert.equal(w.originRefs()[CLIENT], clientHead); // pushed as a fast-forward
    assert.equal(w.originRefs()[API], newApi);
    // The Reviewer judged the dependent against the new base: only its own changes.
    const review = requestsFor('client').filter((r) => r.agent === 'ginflow-reviewer').at(-1);
    assert.ok(review.fullPrompt.includes(`# Diff ${newApi}...HEAD`));
    assert.match(review.fullPrompt, /src\/client\.js/);
    assert.doesNotMatch(review.fullPrompt, /diff --git a\/src\/api\.js/);
    assert.equal(requestsFor('client').filter((r) => r.agent === 'ginflow-reviewer').length, 2);
    assert.equal(requestsFor('client').filter((r) => r.agent === 'ginflow-implementer').length, 1); // no new implementation
  });

  it('puts ready_to_merge back on both PRs once each has passed its review again', async () => {
    w.cao.queue(scribe(), writer('src/api.js', 'v2\n'), reviewer('pass'), reviewer('pass'));
    await w.poll();

    assert.deepEqual(prFor(API).labels, ['ready_to_merge']);
    assert.deepEqual(prFor(CLIENT).labels, ['ready_to_merge']);
    assert.match(prFor(API).body, new RegExp(w.git('rev-parse', API)));
    assert.equal(workspace('api').tokens.state, 'READY_TO_MERGE');
    assert.equal(workspace('client').tokens.state, 'READY_TO_MERGE');
    assert.equal(w.prs().length, 2);
  });

  it('holds the dependent until the fix is reviewed, then refreshes it on a later poll', async () => {
    w.cao.queue(scribe(), writer('src/api.js', 'v2\n'), { state: 'running' }); // the Reviewer of the fix is still working
    await w.poll();
    assert.deepEqual(prFor(CLIENT).labels, []);
    assert.equal(workspace('client').tokens.state, 'WAITING');
    const oldClient = w.git('rev-parse', CLIENT);
    assert.equal(w.git('rev-parse', CLIENT), oldClient);

    w.cao.finish(w.cao.requests.at(-1).job_id, reviewer('pass')({ ...w.cao.requests.at(-1), working_directory: `${w.dirs.repo}/.worktrees/auth-refresh/api` }));
    w.cao.queue(reviewer('pass'));
    await w.poll();
    await w.poll();
    assert.deepEqual(parents(CLIENT)[0], oldClient);
    assert.deepEqual(prFor(CLIENT).labels, ['ready_to_merge']);
    assert.equal(requestsFor('client').filter((r) => r.agent === 'ginflow-reviewer').length, 2); // reviewed once more, not on every poll
  });

  it('a merge conflict makes the dependent Task a Blocked Run: nothing is pushed for it, and it is posted to its thread', async () => {
    // The dependent changed the file the fix changes.
    await w.close();
    w = await createWorld();
    await publishedStack({ api: writer('src/shared.js', 'a\nb\nc\n'), client: writer('src/shared.js', 'a\nclient\nc\n') });
    await block();
    await w.poll();
    w.answer('msg_1', [CHOICES.narrow]);
    const oldClientOrigin = w.originRefs()[CLIENT];
    const oldClient = w.git('rev-parse', CLIENT);
    w.cao.queue(scribe(), writer('src/shared.js', 'a\nfix\nc\n'), reviewer('pass'));
    await w.poll();

    assert.equal(w.git('rev-parse', CLIENT), oldClient); // the merge was aborted
    assert.equal(w.git('status', '--porcelain', '--untracked-files=no').length, 0);
    assert.equal(w.originRefs()[CLIENT], oldClientOrigin);
    assert.equal(workspace('client').tokens.state, 'NEED_DECISION');
    const [message] = w.inboxMessages().filter((m) => m.thread === 'ginflow/auth-refresh/client');
    assert.match(message.body, /Conflicting files: src\/shared\.js/);
    assert.match(message.body, /```diff[\s\S]*client/); // the Task has a base: its patch {base}...HEAD goes with the conflict
    assert.deepEqual(prFor(CLIENT).labels, []);
    assert.equal(requestsFor('client').length, 2); // no worker ran
  });
});

describe('the Decision Maker fixes the blocked published Task by hand', () => {
  it('the human commit is reviewed, the PR is updated with a replacement head, and the dependent takes it by merge', async () => {
    await publishedStack();
    await block();
    await w.poll();
    w.answer('msg_1', [CHOICES.manual]);
    await w.poll();
    assert.deepEqual(prFor(API).labels, []);
    const wt = `${w.dirs.repo}/.worktrees/auth-refresh/api`;
    writeFileSync(`${wt}/src/api.js`, 'v3\n');
    execFileSync('git', ['-C', wt, 'add', '-A']);
    execFileSync('git', ['-C', wt, '-c', 'user.name=Human', '-c', 'user.email=h@example.com', 'commit', '-q', '-m', 'Manual fix']);
    const oldClient = w.git('rev-parse', CLIENT);
    w.cao.queue(reviewer('pass'), reviewer('pass'));
    await w.poll();

    assert.equal(w.originRefs()[API], w.git('rev-parse', API));
    assert.deepEqual(prFor(API).labels, ['ready_to_merge']);
    assert.deepEqual(parents(CLIENT)[0], oldClient);
    assert.equal(w.git('show', `${CLIENT}:src/api.js`), 'v3');
    assert.deepEqual(prFor(CLIENT).labels, ['ready_to_merge']);
    assert.equal(w.prs().length, 2);
  });

  it('takes a stacked PR a human merged into its branch on GitHub before review, so the fix pushes without a force', async () => {
    await publishedStack();
    w.mergeOnGithub(prFor(CLIENT).number); // client lands in api's branch on origin; the local api branch does not have it
    await w.poll();
    await block();
    await w.poll();
    w.answer('msg_1', [CHOICES.manual]);
    await w.poll();
    const wt = `${w.dirs.repo}/.worktrees/auth-refresh/api`;
    writeFileSync(`${wt}/src/api.js`, 'v3\n');
    execFileSync('git', ['-C', wt, 'add', '-A']);
    execFileSync('git', ['-C', wt, '-c', 'user.name=Human', '-c', 'user.email=h@example.com', 'commit', '-q', '-m', 'Manual fix']);
    w.cao.queue(reviewer('pass'));
    await w.poll();

    assert.equal(w.originRefs()[API], w.git('rev-parse', API)); // pushed: a fast-forward of origin's api
    assert.equal(w.git('show', `${API}:src/client.js`), 'c1'); // the merged stacked work is kept
    assert.equal(w.git('show', `${API}:src/api.js`), 'v3');
    assert.deepEqual(prFor(API).labels, ['ready_to_merge']);
  });

  it('abandoning a blocked published Task makes its dependent a Blocked Run', async () => {
    await publishedStack();
    await block();
    await w.poll();
    w.answer('msg_1', [CHOICES.abandon]);
    await w.poll();
    await w.poll();
    assert.deepEqual(prFor(CLIENT).labels, []);
    assert.equal(workspace('client').tokens.state, 'NEED_DECISION');
    const { body } = w.inboxMessages().at(-1);
    assert.match(body, /depends on a Task that was abandoned/);
    assert.match(body, /```diff[\s\S]*src\/client\.js/); // the started dependent has a base: its patch {base}...HEAD goes with it
    assert.doesNotMatch(body, /src\/api\.js/);
  });
});

describe('re-running a Task from Herdr', () => {
  it('restarts a published Task at implementation, with ready_to_merge removed first', async () => {
    await publishedStack();
    const { code, output } = await rerun();
    assert.equal(code, 0, output);
    w.cao.queue({ state: 'running' });
    await w.poll();

    assert.deepEqual(prFor(API).labels, []);
    assert.equal(requestsFor('api').at(-1).agent, 'ginflow-implementer');
    assert.equal(workspace('api').tokens.state, 'EXECUTING');
    assert.equal(workspace('client').tokens.state, 'WAITING'); // stacked on work being redone
  });

  it('closes the old agent tabs and starts fresh ones', async () => {
    await publishedStack();
    const old = w.stepTabs().map((t) => t.tab_id);
    assert.equal(old.length, 4); // implementer and reviewer, for each of the two Tasks
    await rerun();
    w.cao.queue({ state: 'running' });
    await w.poll();
    const now = w.stepTabs().filter((t) => t.workspace_id === workspaceId('api'));
    assert.equal(now.length, 1);
    assert.match(now[0].label, /^ginflow-implementer-/);
    assert.ok(!old.includes(now[0].tab_id));
    assert.equal(w.stepTabs().filter((t) => t.workspace_id === workspaceId('client')).length, 2); // the other Task's tabs stay
  });

  it('runs the replacement head through review, publishes it, and refreshes the dependent', async () => {
    await publishedStack();
    await rerun();
    w.cao.queue(writer('src/api2.js', 'x\n'), reviewer('pass'), reviewer('pass'));
    await w.poll();

    assert.deepEqual(prFor(API).labels, ['ready_to_merge']);
    assert.equal(w.git('show', `${CLIENT}:src/api2.js`), 'x');
    assert.deepEqual(prFor(CLIENT).labels, ['ready_to_merge']);
  });

  it('re-runs a Task that is mid-review once its worker step has finished, never starting a second copy', async () => {
    w.shape({ text: stacked() });
    w.cao.queue(writer('src/api.js', 'v1\n'), { state: 'running' });
    await w.poll();
    assert.notEqual((await rerun()).code, 0); // a worker is still running in the worktree
    const review = w.cao.requests.at(-1);
    w.cao.finish(review.job_id, reviewer('defects', { defects: ['x'] })(review));
    w.cao.queue(writer('src/api.js', 'v2\n'), reviewer('pass'));
    await w.poll();
    assert.equal(requestsFor('api').map((r) => r.agent.replace('ginflow-', '')).join(), 'implementer,reviewer,implementer,reviewer');
  });

  it('refuses a Task that is waiting', async () => {
    w.shape({ text: stacked() });
    w.cao.queue(writer('src/api.js', 'v1\n'), { state: 'running' });
    await w.poll();
    const { code } = await rerun('client');
    assert.notEqual(code, 0);
  });
});

describe('ready_to_merge is cleared whenever the spec changes', () => {
  it('clears it as soon as the Scribe is about to change the spec of a published Task, and puts it back only with the new reviewed head', async () => {
    await publishedStack();
    await block();
    await w.poll();
    w.answer('msg_1', [CHOICES.narrow]);
    w.cao.queue(scribe(), { state: 'running' }); // the Scribe commits, then the Implementer is still working
    await w.poll();
    assert.deepEqual(prFor(API).labels, []);
    assert.match(w.git('show', `${API}:${SPEC}`), /Refresh tokens do not rotate/);
  });
});
