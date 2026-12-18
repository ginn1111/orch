// Ticket #5: a Task stacked on one dependency, and what a human merge leaves behind. Mocked seam only; assertions on external results.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, it } from 'node:test';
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
const PARENT = 'shape/auth-refresh';
const stacked = () =>
  specText({
    tasks: [
      { id: 'api', title: 'Token refresh endpoint', acceptance: ['AC-1', 'AC-2'] },
      { id: 'client', title: 'Silent client refresh', dependsOn: ['api'], acceptance: ['AC-3'] },
    ],
  });
const workspaceOf = (id) => w.workspaces().find((ws) => ws.label === `auth-refresh/${id}`);
const prFor = (head) => w.prs().find((pr) => pr.head === head);
const scribe = (request) => {
  const dir = request.working_directory;
  writeFileSync(`${dir}/docs/shaped/auth-refresh.md`, `${readFileSync(`${dir}/docs/shaped/auth-refresh.md`, 'utf8')}\n## Decisions\n\n- Narrowed.\n`);
  execFileSync('git', ['-C', dir, 'add', '-A']);
  execFileSync('git', ['-C', dir, '-c', 'user.name=S', '-c', 'user.email=s@example.com', 'commit', '-q', '-m', 'Record decision']);
  return reportResult(request);
};

describe('a Task with one dependency waits', () => {
  it('shows WAITING in a worktree workspace at the shaped commit and runs no worker while the dependency is still in review', async () => {
    w.shape({ text: stacked() });
    w.cao.queue(implementer(), { state: 'running' });

    await w.poll();
    await w.poll();

    assert.deepEqual(w.branches().filter((b) => b.startsWith('feat/')), [API, CLIENT]);
    assert.equal(w.git('rev-parse', CLIENT), w.git('rev-parse', PARENT)); // a WAITING Task sits at the shaped commit
    assert.ok(w.worktrees().includes(`${w.dirs.repo}/.worktrees/auth-refresh/client`));
    assert.ok(w.cao.requests.every((r) => r.working_directory.endsWith('/api')));
    const waiting = workspaceOf('client');
    assert.equal(waiting.tokens.state, 'WAITING');
    assert.equal(waiting.label, 'auth-refresh/client');
  });

  it('keeps waiting while the dependency is a Blocked Run, across polls', async () => {
    w.shape({ text: stacked() });
    w.cao.queue(implementer(), reviewer('escalate', { decision_boundaries: ['which token store?'] }));

    await w.poll();
    await w.poll();
    await w.poll();

    assert.equal(w.prs().length, 0);
    assert.equal(w.originRefs()[API], undefined);
    assert.equal(w.git('rev-parse', CLIENT), w.git('rev-parse', PARENT));
    assert.equal(workspaceOf('client').tokens.state, 'WAITING');
    assert.equal(w.cao.requests.filter((r) => r.working_directory.endsWith('/client')).length, 0);
  });
});

describe('a Task with one dependency, once the dependency passes review', () => {
  beforeEach(() => {
    w.shape({ text: stacked() });
    w.cao.queue(implementer('src/refresh.js'), reviewer('pass'), implementer('src/client.js'), reviewer('pass'));
  });

  it('branches from the dependency reviewed head, which becomes its base, in the same poll', async () => {
    await w.poll();

    const apiHead = w.originRefs()[API];
    assert.equal(apiHead, w.git('rev-parse', API));
    assert.equal(w.git('merge-base', CLIENT, API), apiHead); // branched from the reviewed head
    assert.equal(w.git('rev-parse', `${CLIENT}~1`), apiHead); // and only its own commit on top
    assert.deepEqual(w.worktrees().sort(), [`${w.dirs.repo}/.worktrees/auth-refresh/api`, `${w.dirs.repo}/.worktrees/auth-refresh/client`]);
    assert.equal(workspaceOf('client').tokens.state, 'READY_TO_MERGE');
    assert.equal(w.workspaces().length, 2); // the WAITING workspace is the one the Task runs in
  });

  it('reviews the Task against the dependency head, not the Parent Branch', async () => {
    await w.poll();
    const apiHead = w.git('rev-parse', API);
    const review = w.cao.requests.filter((r) => r.agent === 'ginflow-reviewer' && r.working_directory.endsWith('/client'))[0];
    assert.ok(review.fullPrompt.includes(`# Diff ${apiHead}...HEAD`));
    assert.match(review.fullPrompt, /export const refresh = \(\) => \{\};[\s\S]*src\/client\.js|src\/client\.js/);
    assert.doesNotMatch(review.fullPrompt, /diff --git a\/src\/refresh\.js/); // the dependency's own changes are not in the Task's review
    assert.match(review.fullPrompt, /AC-3\*\*/);
    assert.doesNotMatch(review.fullPrompt, /AC-1\*\*/);
  });

  it('opens its task PR against the dependency branch, and the dependency PR against the Parent Branch', async () => {
    await w.poll();
    assert.equal(w.prs().length, 2);
    assert.equal(prFor(API).base, PARENT);
    assert.equal(prFor(CLIENT).base, API);
    assert.deepEqual(prFor(CLIENT).labels, ['ready_to_merge']);
    assert.equal(w.originRefs()[CLIENT], w.git('rev-parse', CLIENT));
  });

  it('gives the dependent Implementer only its own criteria', async () => {
    await w.poll();
    const { fullPrompt: prompt } = w.cao.requests.find((r) => r.agent === 'ginflow-implementer' && r.working_directory.endsWith('/client'));
    assert.match(prompt, /ID: client/);
    assert.match(prompt, /AC-3\*\*: The client refreshes silently/);
    assert.doesNotMatch(prompt, /Acceptance criteria:[\s\S]*AC-1[\s\S]*# Shaped Spec/);
  });

  it('runs nothing twice on later polls', async () => {
    await w.poll();
    assert.equal(w.cao.requests.length, 4);
    await w.poll();
    assert.equal(w.cao.requests.length, 4); // nothing runs twice
    assert.equal(w.prs().length, 2);
  });
});

describe('a Task that keeps one workspace from waiting to start', () => {
  it('starts in the workspace it waited in', async () => {
    w.shape({ text: stacked() });
    w.cao.queue(implementer('src/refresh.js'), { state: 'running' });
    await w.poll();
    const waiting = JSON.parse(readFileSync(`${w.dirs.fake}/herdr.json`, 'utf8')).workspaces;
    const idOf = () => Object.entries(JSON.parse(readFileSync(`${w.dirs.fake}/herdr.json`, 'utf8')).workspaces).find(([, ws]) => ws.label === 'auth-refresh/client')?.[0];
    const before = idOf();
    assert.ok(before && waiting[before]);
    const job = w.cao.requests[1].job_id;
    w.cao.finish(job, reviewer('pass')({ ...w.cao.requests[1], working_directory: `${w.dirs.repo}/.worktrees/auth-refresh/api` }));
    w.cao.queue(implementer('src/client.js'), reviewer('pass'));
    await w.poll();
    assert.equal(idOf(), before);
    assert.equal(w.git('rev-parse', `${CLIENT}~1`), w.git('rev-parse', API));
  });

  it('a commit made in the WAITING worktree makes the Task a Blocked Run at start, and is not reset away', async () => {
    w.shape({ text: stacked() });
    w.cao.queue(implementer('src/refresh.js'), { state: 'running' });
    await w.poll();
    const dir = `${w.dirs.repo}/.worktrees/auth-refresh/client`;
    writeFileSync(`${dir}/human.txt`, 'mine\n');
    execFileSync('git', ['-C', dir, 'add', '-A']);
    execFileSync('git', ['-C', dir, '-c', 'user.name=H', '-c', 'user.email=h@example.com', 'commit', '-q', '-m', 'Human work']);
    const human = w.git('rev-parse', CLIENT);
    const job = w.cao.requests[1].job_id;
    w.cao.finish(job, reviewer('pass')({ ...w.cao.requests[1], working_directory: `${w.dirs.repo}/.worktrees/auth-refresh/api` }));
    await w.poll();
    await w.poll();

    assert.equal(w.git('rev-parse', CLIENT), human);
    assert.ok(existsSync(`${dir}/human.txt`));
    const [message] = w.inboxMessages().filter((m) => m.thread === 'ginflow/auth-refresh/client');
    assert.match(message.body ?? JSON.stringify(message), /human commit exists in the WAITING worktree/);
    assert.equal(w.cao.requests.filter((r) => r.working_directory.endsWith('/client')).length, 0);
  });
});

describe('a Task that starts only on a later poll', () => {
  it('waits through polls while the dependency step runs, then starts from its reviewed head', async () => {
    w.shape({ text: stacked() });
    w.cao.queue(implementer('src/refresh.js'), { state: 'running' });
    await w.poll();
    assert.equal(workspaceOf('client').tokens.state, 'WAITING');
    const reviewJob = w.cao.requests[1].job_id;

    w.cao.finish(reviewJob, reviewer('pass')({ ...w.cao.requests[1], working_directory: `${w.dirs.repo}/.worktrees/auth-refresh/api` }));
    w.cao.queue(implementer('src/client.js'), reviewer('pass'));
    await w.poll();

    assert.equal(w.git('rev-parse', `${CLIENT}~1`), w.git('rev-parse', API));
    assert.equal(prFor(CLIENT).base, API);
  });
});

describe('when a human merges a task PR', () => {
  const published = async () => {
    w.shape({ text: stacked() });
    w.cao.queue(implementer('src/refresh.js'), reviewer('pass'), implementer('src/client.js'), reviewer('pass'));
    await w.poll();
    assert.equal(w.prs().length, 2);
  };
  // The api Task was once a Blocked Run (so it has an Inbox thread), then narrowed and published.
  const publishedAfterBlock = async () => {
    w.shape({ text: stacked() });
    w.cao.queue(implementer('src/refresh.js'), reviewer('escalate', { decision_boundaries: [] }));
    await w.poll();
    w.answer('msg_1', ['Narrow the spec']);
    w.cao.queue(scribe, implementer('src/refresh2.js'), reviewer('pass'), implementer('src/client.js'), reviewer('pass'));
    await w.poll();
    assert.equal(w.prs().length, 2);
  };
  const seedThread = publishedAfterBlock;

  it('retargets PRs based on the merged branch to that PR own base', async () => {
    await published();
    assert.equal(prFor(CLIENT).base, API);
    w.mergePr(prFor(API).number);

    await w.poll();

    assert.equal(prFor(CLIENT).base, PARENT);
  });

  it('removes the merged Task worktree and closes its Herdr workspace, leaving the dependent Task alone', async () => {
    await published();
    w.mergePr(prFor(API).number);

    await w.poll();

    assert.deepEqual(w.worktrees(), [`${w.dirs.repo}/.worktrees/auth-refresh/client`]);
    assert.ok(!existsSync(`${w.dirs.repo}/.worktrees/auth-refresh/api`));
    assert.deepEqual(w.workspaces().map((ws) => ws.label.split(' ')[0]), ['auth-refresh/client']);
    assert.equal(workspaceOf('client').tokens.state, 'READY_TO_MERGE');
  });

  it('resolves the merged Task Inbox thread, once', async () => {
    await seedThread();
    w.mergePr(prFor(API).number);

    await w.poll();
    await w.poll();

    const resolves = w.inboxCalls().filter((c) => c.argv[2] === 'resolve_message');
    assert.equal(resolves.length, 1);
    assert.deepEqual(resolves[0].stdin, { message_id: 'msg_1' }); // Plannotator resolves by message: the Blocked Run message, never the thread id
  });

  it('does not touch the Inbox for a Task that never blocked', async () => {
    await published();
    w.mergePr(prFor(API).number);
    await w.poll();
    assert.deepEqual(w.inboxCalls(), []);
  });

  it('retries a cleanup step that failed, without repeating the ones that worked', async () => {
    await seedThread();
    w.mergePr(prFor(API).number);
    w.script('plannotator.json', { unreachable: true });

    await w.poll();
    assert.deepEqual(w.worktrees(), [`${w.dirs.repo}/.worktrees/auth-refresh/client`]); // the rest of the cleanup still happened
    assert.equal(prFor(CLIENT).base, PARENT);

    w.script('plannotator.json', {});
    await w.poll();
    await w.poll();

    assert.equal(w.inboxCalls().filter((c) => c.argv[2] === 'resolve_message').length, 2); // one failed, one landed, none after
    assert.equal(w.ghCalls().filter(([a, b, , , c]) => a === 'pr' && b === 'edit' && c === '--base').length, 0);
    assert.equal(w.calls('herdr').filter((c) => c.argv[0] === 'worktree' && c.argv[1] === 'remove').length, 1);
  });

  it('removes the worktree even when Herdr cannot', async () => {
    await published();
    w.script('herdr-failures.json', ['worktree remove', 'workspace close']);
    w.mergePr(prFor(API).number);

    await w.poll();

    assert.deepEqual(w.worktrees(), [`${w.dirs.repo}/.worktrees/auth-refresh/client`]);
  });

  it('never merges or approves, and never re-runs the merged Task', async () => {
    await published();
    const before = w.cao.requests.length;
    w.mergePr(prFor(API).number);
    await w.poll();
    await w.poll();
    assert.equal(w.cao.requests.length, before);
    for (const argv of w.ghCalls()) assert.ok(!['merge', 'review'].includes(argv[1]), `forbidden gh call: ${argv.join(' ')}`);
  });

  it('a dependent PR published after its dependency merged targets the branch the dependency merged into', async () => {
    w.shape({ text: stacked() });
    w.cao.queue(implementer('src/refresh.js'), reviewer('pass'), implementer('src/client.js'), { state: 'running' });
    await w.poll();
    w.mergePr(prFor(API).number);
    const jobId = w.cao.requests.at(-1).job_id;
    w.cao.finish(jobId, reviewer('pass')({ ...w.cao.requests.at(-1), working_directory: `${w.dirs.repo}/.worktrees/auth-refresh/client` }));

    await w.poll();

    assert.equal(prFor(CLIENT).base, PARENT);
  });
});
