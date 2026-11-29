// Ticket #14: Tasks that depend on an abandoned Task. Mocked seam only (fake gh, plannotator, herdr and CAO); the Decision Maker is `w.answer()`.
// Assertions are on what is visible from outside: Inbox messages, Herdr workspaces, branches, worktrees, PRs, CAO requests.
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

const PARENT = 'shape/auth-refresh';
const SPEC = 'docs/shaped/auth-refresh.md';
const FOLLOWUP = 'docs/shaped/auth-refresh-followup-1.md';
const branch = (id) => `feat/auth-refresh/${id}`;
const task = (id, dependsOn, acceptance = []) => ({ id, title: `Task ${id}`, ...(dependsOn ? { dependsOn } : {}), acceptance });
const spec = (...tasks) => specText({ tasks });
const state = (id) => w.workspaces().find((ws) => ws.label === `auth-refresh/${id}`)?.tokens.state;
const asked = (id) => w.inboxMessages().filter((m) => m.thread === `ginflow/auth-refresh/${id}`);
const escalate = () => reviewer('escalate', { decision_boundaries: [] }); // the Blocked Run with the standard choices

/** The abandoned dependency (`independent`: the agent runs of Tasks that do not depend on A): A escalates, and its Decision Maker answers abandon. Leaves a Blocked Run for each direct dependent. */
async function abandonA(text, ...independent) {
  w.shape({ text });
  w.cao.queue(implementer('src/a.js'), escalate(), ...independent); // an independent Task runs after A in the same poll
  await w.poll();
  assert.equal(state('a'), 'NEED_DECISION');
  w.answer('msg_1', [CHOICES.abandon]);
  await w.poll();
}

const scribe = (request) => {
  const dir = request.working_directory;
  writeFileSync(join(dir, SPEC), `${readFileSync(join(dir, SPEC), 'utf8')}\n## Deferred\n\n- Task b moves to auth-refresh-followup-1.\n`);
  mkdirSync(dirname(join(dir, FOLLOWUP)), { recursive: true });
  writeFileSync(join(dir, FOLLOWUP), `---\nslug: auth-refresh-followup-1\nstatus: draft\nfollowup_count: 0\ntasks:\n  - id: rotate\n    title: Rotate refresh tokens\n    acceptance: [AC-1]\n---\n\n# Spec: rotation\n\n## Acceptance criteria\n\n- **AC-1**: Refresh tokens rotate.\n`);
  execFileSync('git', ['-C', dir, 'add', '-A']);
  execFileSync('git', ['-C', dir, '-c', 'user.name=Scribe', '-c', 'user.email=s@example.com', 'commit', '-q', '-m', 'Record decision']);
  return reportResult(request);
};

describe('abandoning a Task', () => {
  const fan = () => spec(task('a', null, ['AC-1']), task('b', ['a'], ['AC-2']), task('c', ['a'], ['AC-3']), task('d', ['b']));

  it('posts one dependency_abandoned Blocked Run per direct dependent; transitive dependents keep waiting', async () => {
    await abandonA(fan());

    assert.equal(asked('b').length, 1);
    assert.equal(asked('c').length, 1);
    assert.equal(asked('d').length, 0);
    assert.equal(state('b'), 'NEED_DECISION');
    assert.equal(state('c'), 'NEED_DECISION');
    assert.equal(state('d'), 'WAITING');
    const [message] = asked('b');
    assert.match(message.body, /depends on a Task that was abandoned/);
    assert.match(message.body, /Abandoned dependency: a/);
    for (const choice of [CHOICES.abandon, CHOICES.dropDependency, CHOICES.followUp]) assert.match(message.body, new RegExp(`- \\[ \\] ${choice}`));
    assert.deepEqual(w.prs(), []);
  });

  it('posts nothing again on later polls', async () => {
    await abandonA(fan());
    const before = w.inboxMessages().length;
    await w.poll();
    await w.poll();

    assert.equal(w.inboxMessages().length, before);
    assert.equal(asked('b').length, 1);
    assert.equal(asked('d').length, 0);
  });
});

describe('resolution: abandon', () => {
  it('abandons the dependent too; its own dependents then become Blocked Runs', async () => {
    await abandonA(spec(task('a', null, ['AC-1']), task('b', ['a'], ['AC-2']), task('c', ['b'], ['AC-3'])));
    assert.equal(asked('c').length, 0);

    w.answer(asked('b')[0].id, [CHOICES.abandon]);
    await w.poll();

    assert.deepEqual(w.resolvedThreads().length, 2); // a's and b's threads
    assert.equal(state('b'), undefined); // its workspace is closed
    assert.equal(asked('c').length, 1);
    assert.equal(state('c'), 'NEED_DECISION');
    assert.ok(!w.branches().includes(branch('b')));
  });
});

describe('resolution: drop dependency', () => {
  it('stacks the dependent on the Parent Branch when it has no other dependency', async () => {
    await abandonA(spec(task('a', null, ['AC-1']), task('b', ['a'], ['AC-2', 'AC-3'])));
    w.cao.queue(implementer('src/b.js'), reviewer('pass'));

    w.answer(asked('b')[0].id, [CHOICES.dropDependency]);
    await w.poll();

    assert.ok(w.resolvedThreads().includes('thr_2'));
    assert.equal(state('b'), 'READY_TO_MERGE');
    const pr = w.prs().find((p) => p.head === branch('b'));
    assert.equal(pr.base, PARENT);
    assert.equal(w.git('merge-base', branch('b'), PARENT), w.git('rev-parse', PARENT)); // started at the shaped commit
  });

  it('stacks the dependent on its remaining dependencies', async () => {
    await abandonA(spec(task('a', null, ['AC-1']), task('x', null, ['AC-2']), task('b', ['a', 'x'], ['AC-3'])), implementer('src/x.js'), reviewer('pass'));
    assert.equal(state('x'), 'READY_TO_MERGE');
    assert.equal(state('b'), 'NEED_DECISION');

    w.cao.queue(implementer('src/b.js'), reviewer('pass'));
    w.answer(asked('b')[0].id, [CHOICES.dropDependency]);
    await w.poll();

    assert.equal(state('b'), 'READY_TO_MERGE');
    assert.equal(w.prs().find((p) => p.head === branch('b')).base, branch('x'));
    assert.equal(w.git('show', `${branch('b')}:src/x.js`), readFileSync(join(w.dirs.repo, '.worktrees/auth-refresh/x/src/x.js'), 'utf8').trimEnd());
  });
});

describe('resolution: follow-up', () => {
  it('has the Scribe draft a Follow-up Spec for a Task that never started, then abandons it', async () => {
    await abandonA(spec(task('a', null, ['AC-1']), task('b', ['a'], ['AC-2', 'AC-3'])));
    w.cao.queue(scribe);
    const createdBefore = w.calls('herdr').filter((c) => c.argv[0] === 'workspace' && c.argv[1] === 'create').length;

    w.answer(asked('b')[0].id, [CHOICES.followUp]);
    await w.poll();

    assert.equal(w.cao.requests.at(-1).agent, 'ginflow-scribe');
    assert.equal(w.cao.requests.at(-1).session_name, 'auth-refresh/b'); // the Task's own WAITING workspace: no workspace is created for the Scribe
    assert.equal(w.calls('herdr').filter((c) => c.argv[0] === 'workspace' && c.argv[1] === 'create').length, createdBefore);
    assert.match(w.cao.requests.at(-1).fullPrompt, /Follow-up decision/);
    assert.match(w.git('show', `${branch('b')}:${FOLLOWUP}`), /status: draft/); // the draft stays on b's branch
    assert.match(w.git('show', `${branch('b')}:${SPEC}`), /Deferred/);
    assert.deepEqual(w.worktrees(), []);
    assert.equal(state('b'), undefined);
    assert.ok(w.resolvedThreads().includes('thr_2'));
    assert.deepEqual(w.prs(), []);
  });
});

describe('the Parent PR', () => {
  it('opens once the dependent resolved by abandon or follow-up no longer counts', async () => {
    await abandonA(spec(task('a', null, ['AC-1']), task('b', ['a'], ['AC-2']), task('c', null, ['AC-3'])), implementer('src/c.js'), reviewer('pass'));
    assert.deepEqual(w.parentPrs(), []); // b still waits for a decision

    w.cao.queue(scribe);
    w.answer(asked('b')[0].id, [CHOICES.followUp]);
    await w.poll();

    assert.equal(w.parentPrs().length, 1);
    assert.ok(w.parentPrs()[0].body.includes(w.prs().find((p) => p.head === branch('c')).url));
    assert.doesNotMatch(w.parentPrs()[0].body, /Task b/);
  });
});
