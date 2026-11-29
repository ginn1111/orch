// Ticket #6: a Task with several dependencies. Mocked seam only (one watcher poll per step, fake gh, plannotator, herdr and CAO);
// assertions on externally visible results: branches, commits, PRs, Inbox messages, Herdr state, CAO requests.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createWorld, implementer, reportResult, reviewer, specText } from '../testkit/world.js';

let w;
beforeEach(async () => {
  w = await createWorld();
});
afterEach(async () => {
  await w.close();
});

const PARENT = 'shape/auth-refresh';
const A = 'feat/auth-refresh/a';
const B = 'feat/auth-refresh/b';
const C = 'feat/auth-refresh/c';
const joined = (order = ['a', 'b']) =>
  specText({
    tasks: [
      { id: 'a', title: 'Refresh endpoint', acceptance: ['AC-1'] },
      { id: 'b', title: 'Token store', acceptance: ['AC-2'] },
      { id: 'c', title: 'Silent client refresh', dependsOn: order, acceptance: ['AC-3'] },
    ],
  });
const prFor = (head) => w.prs().find((pr) => pr.head === head);
const workspaceOf = (id) => w.workspaces().find((ws) => ws.label === `auth-refresh/${id}`);
const cWorktree = () => `${w.dirs.repo}/.worktrees/auth-refresh/c`;
const requestsFor = (id) => w.cao.requests.filter((r) => r.working_directory.endsWith(`/${id}`));
const parents = (rev) => w.git('rev-list', '--parents', '-n', '1', rev).split(' ').slice(1);
const files = (rev) => w.git('ls-tree', '-r', '--name-only', rev).split('\n');

/** An Implementer that writes `content` to `file`, so two Tasks can write the same file differently. */
const writer = (file, content) => (request) => {
  const dir = request.working_directory;
  mkdirSync(join(dir, dirname(file)), { recursive: true });
  writeFileSync(join(dir, file), content);
  execFileSync('git', ['-C', dir, 'add', '-A']);
  execFileSync('git', ['-C', dir, '-c', 'user.name=Impl', '-c', 'user.email=i@example.com', 'commit', '-q', '-m', 'Implement task']);
  return reportResult(request);
};
const reviewerStep = (id) => (request) => reviewer('pass')({ ...request, working_directory: `${w.dirs.repo}/.worktrees/auth-refresh/${id}` });

describe('a Task with several dependencies, once all have passed review', () => {
  beforeEach(() => {
    w.shape({ text: joined() });
    w.cao.queue(implementer('src/a.js'), reviewer('pass'), implementer('src/b.js'), reviewer('pass'), implementer('src/c.js'), reviewer('pass'));
  });

  it('branches from the first dependency reviewed head and merges the other reviewed head with --no-ff; the merge is its base', async () => {
    await w.poll();

    const [aHead, bHead] = [w.git('rev-parse', A), w.git('rev-parse', B)];
    const cHead = w.git('rev-parse', C);
    const merge = w.git('rev-parse', `${C}~1`);
    assert.deepEqual(parents(merge), [aHead, bHead]); // first dependency first, a real merge commit
    assert.equal(w.git('rev-parse', `${cHead}^`), merge); // the Task's own work is on top of the merge
    assert.ok(files(merge).includes('src/a.js') && files(merge).includes('src/b.js'));
    assert.ok(files(C).includes('src/c.js'));
    assert.equal(w.originRefs()[C], cHead);
    assert.ok(w.worktrees().includes(cWorktree()));
    assert.equal(workspaceOf('c').tokens.state, 'READY_TO_MERGE');
  });

  it('reviews only the Task own changes: the diff starts at the merge result', async () => {
    await w.poll();
    const merge = w.git('rev-parse', `${C}~1`);
    const review = requestsFor('c').find((r) => r.agent === 'ginflow-reviewer');
    assert.ok(review.fullPrompt.includes(`# Diff ${merge}...HEAD`));
    assert.match(review.fullPrompt, /diff --git a\/src\/c\.js/);
    assert.doesNotMatch(review.fullPrompt, /diff --git a\/src\/(a|b)\.js/);
  });

  it('opens its PR against the Parent Branch with Merge after: and the dependency PR URLs in the body', async () => {
    await w.poll();
    const pr = prFor(C);
    assert.equal(pr.base, PARENT);
    assert.deepEqual(pr.labels, ['ready_to_merge']);
    assert.match(pr.body, new RegExp(`Merge after: ${prFor(A).url}, ${prFor(B).url}`));
    assert.equal(prFor(A).base, PARENT);
    assert.equal(prFor(B).base, PARENT);
    assert.doesNotMatch(prFor(A).body, /Merge after/); // only the Task with several dependencies says so
  });

  it('runs nothing twice and opens no second PR on later polls', async () => {
    await w.poll();
    const requests = w.cao.requests.length;
    await w.poll();
    assert.equal(w.cao.requests.length, requests);
    assert.equal(w.prs().length, 3);
    assert.equal(w.git('rev-parse', `${C}~1`).length, 40);
  });
});

describe('dependency order', () => {
  it('uses the first dependency listed in depends_on as the first parent', async () => {
    w.shape({ text: joined(['b', 'a']) });
    w.cao.queue(implementer('src/a.js'), reviewer('pass'), implementer('src/b.js'), reviewer('pass'), implementer('src/c.js'), reviewer('pass'));
    await w.poll();
    assert.deepEqual(parents(w.git('rev-parse', `${C}~1`)), [w.git('rev-parse', B), w.git('rev-parse', A)]);
    assert.match(prFor(C).body, new RegExp(`Merge after: ${prFor(B).url}, ${prFor(A).url}`));
  });
});

describe('a Task with several dependencies waits', () => {
  it('shows WAITING and starts nothing while any dependency is still in review, then starts once the last passes', async () => {
    w.shape({ text: joined() });
    w.cao.queue(implementer('src/a.js'), reviewer('pass'), implementer('src/b.js'), { state: 'running' });
    await w.poll();

    assert.equal(workspaceOf('c').tokens.state, 'WAITING');
    assert.equal(w.git('rev-parse', C), w.git('rev-parse', PARENT)); // WAITING: at the shaped commit
    assert.equal(requestsFor('c').length, 0);
    assert.equal(prFor(C), undefined);

    const review = w.cao.requests.at(-1);
    w.cao.finish(review.job_id, reviewerStep('b')(review));
    w.cao.queue(implementer('src/c.js'), reviewer('pass'));
    await w.poll();

    assert.deepEqual(parents(w.git('rev-parse', `${C}~1`)), [w.git('rev-parse', A), w.git('rev-parse', B)]);
    assert.equal(w.workspaces().length, 3); // the WAITING workspace is the one the Task runs in
    assert.equal(prFor(C).base, PARENT);
  });

  it('keeps waiting while one dependency is a Blocked Run', async () => {
    w.shape({ text: joined() });
    w.cao.queue(implementer('src/a.js'), reviewer('pass'), implementer('src/b.js'), reviewer('escalate', { decision_boundaries: ['which token store?'] }));
    await w.poll();
    await w.poll();

    assert.equal(workspaceOf('c').tokens.state, 'WAITING');
    assert.equal(w.git('rev-parse', C), w.git('rev-parse', PARENT)); // WAITING: at the shaped commit
    assert.equal(requestsFor('c').length, 0);
  });
});

describe('a conflict between the dependencies', () => {
  beforeEach(() => {
    w.shape({ text: joined() });
    w.cao.queue(writer('src/token.js', 'export const store = "memory";\n'), reviewer('pass'), writer('src/token.js', 'export const store = "disk";\n'), reviewer('pass'));
  });
  const blockedC = () => w.inboxMessages().find((m) => m.thread === 'ginflow/auth-refresh/c');

  it('makes the Task a Blocked Run whose Inbox message lists the conflicting branches, with no patch', async () => {
    await w.poll();

    const message = blockedC();
    assert.ok(message, 'one Inbox message for the Task');
    assert.ok(message.body.includes(A) && message.body.includes(B));
    assert.match(message.body, /src\/token\.js/);
    assert.doesNotMatch(message.body, /^`{3,}diff/m);
    assert.doesNotMatch(message.body, /Patch:/);
    for (const choice of ['Narrow the spec', 'Fix it manually', 'Abandon']) assert.match(message.body, new RegExp(`- \\[ \\] ${choice}`));
    assert.equal(workspaceOf('c').tokens.state, 'NEED_DECISION');
    assert.equal(w.notifications().filter((n) => JSON.stringify(n).includes('auth-refresh/c')).length, 1);
  });

  it('pushes nothing and opens no PR for the Task, and runs no worker in it', async () => {
    await w.poll();

    assert.equal(w.originRefs()[C], undefined);
    assert.equal(prFor(C), undefined);
    assert.deepEqual(w.prs().map((pr) => pr.head).sort(), [A, B]);
    assert.equal(requestsFor('c').length, 0);
  });

  it('aborts the merge: the Task worktree holds the first dependency head and no merge in progress', async () => {
    await w.poll();

    assert.ok(existsSync(cWorktree()));
    assert.equal(w.git('rev-parse', C), w.git('rev-parse', A));
    assert.equal(execFileSync('git', ['-C', cWorktree(), 'status', '--porcelain'], { encoding: 'utf8' }), '');
    assert.equal(existsSync(join(w.git('-C', cWorktree(), 'rev-parse', '--absolute-git-dir'), 'MERGE_HEAD')), false);
  });

  it('posts once however many polls follow, and never re-runs a worker', async () => {
    await w.poll();
    const requests = w.cao.requests.length;
    await w.poll();
    await w.poll();

    assert.equal(w.inboxCalls().filter((c) => c.argv[2] === 'send_message' && c.stdin.thread === 'ginflow/auth-refresh/c').length, 1);
    assert.equal(w.cao.requests.length, requests);
    assert.equal(w.notifications().filter((n) => JSON.stringify(n).includes('auth-refresh/c')).length, 1);
    assert.equal(workspaceOf('c').tokens.state, 'NEED_DECISION');
  });

  it('posts on a later poll when the Inbox was unreachable, leaving the state unchanged meanwhile', async () => {
    w.script('plannotator.json', { unreachable: true });
    await w.poll();
    assert.equal(blockedC(), undefined);
    assert.notEqual(workspaceOf('c').tokens.state, 'NEED_DECISION');
    assert.equal(w.originRefs()[C], undefined);

    w.script('plannotator.json', {});
    await w.poll();
    assert.ok(blockedC());
    assert.equal(workspaceOf('c').tokens.state, 'NEED_DECISION');
  });
});
