// Ticket #8: the Parent PR. Mocked seam only (one watcher poll at a time; fake gh, plannotator, herdr and CAO); assertions on what is
// visible from outside: PRs, origin refs, Herdr workspaces, gh calls. A human merging a task PR on GitHub is `w.mergeOnGithub()`.
import assert from 'node:assert/strict';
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

const PARENT = 'shape/auth-refresh';
const API = 'feat/auth-refresh/api';
const CLIENT = 'feat/auth-refresh/client';
const stacked = () => specText({ tasks: [{ id: 'api', title: 'Token refresh endpoint', acceptance: ['AC-1', 'AC-2'] }, { id: 'client', title: 'Silent client refresh', dependsOn: ['api'], acceptance: ['AC-3'] }] });
const independent = () => specText({ tasks: [{ id: 'a', title: 'Task A', acceptance: ['AC-1', 'AC-2'] }, { id: 'b', title: 'Task B', acceptance: ['AC-3'] }] });
const prFor = (head) => w.prs().find((pr) => pr.head === head);
const createdParentPrs = () => w.ghCalls().filter((argv) => argv[0] === 'pr' && argv[1] === 'create' && argv.includes('--draft'));

describe('opening the Parent PR', () => {
  it('opens one draft Parent PR into main once the only Task has an open ready_to_merge PR, listing the task PR', async () => {
    w.shape();
    w.cao.queue(implementer(), reviewer('pass'));

    await w.poll();

    assert.equal(w.parentPrs().length, 1);
    const [parent] = w.parentPrs();
    assert.equal(parent.head, PARENT);
    assert.equal(parent.base, 'main');
    assert.equal(parent.draft, true);
    assert.equal(w.originRefs()[PARENT], w.git('rev-parse', PARENT)); // the Parent Branch is pushed
    assert.ok(parent.body.includes(prFor(API).url));
    assert.match(parent.body, /Token refresh endpoint/);
  });

  it('waits while any Task has no PR yet, then lists every task PR', async () => {
    w.shape({ text: independent() });
    w.cao.queue(implementer('src/a.js'), reviewer('pass'), implementer('src/b.js'), { state: 'running' });
    await w.poll();
    assert.equal(w.prs().length, 1);
    assert.deepEqual(w.parentPrs(), []);
    assert.equal(w.parentWorkspace(), undefined);

    const job = w.cao.requests.at(-1);
    w.cao.finish(job.job_id, reviewer('pass')(job));
    await w.poll();

    const [parent] = w.parentPrs();
    assert.equal(w.parentPrs().length, 1);
    for (const pr of w.prs()) assert.ok(parent.body.includes(pr.url));
    assert.equal(w.prs().length, 2);
  });

  it('does not open it while a Task is a Blocked Run', async () => {
    w.shape({ text: independent() });
    w.cao.queue(implementer('src/a.js'), reviewer('escalate', { decision_boundaries: [] }), implementer('src/b.js'), reviewer('pass'));

    await w.poll();
    await w.poll();

    assert.equal(w.prs().length, 1);
    assert.deepEqual(w.parentPrs(), []);
  });

  it('does not open it while a stacked Task is still waiting for its dependency', async () => {
    w.shape({ text: stacked() });
    w.cao.queue(implementer('src/refresh.js'), { state: 'running' });
    await w.poll();
    assert.deepEqual(w.parentPrs(), []);
  });

  it('opens it with the Tasks that were not abandoned, once an abandoned Task is out of the way', async () => {
    w.shape({ text: independent() });
    w.cao.queue(implementer('src/a.js'), reviewer('escalate', { decision_boundaries: [] }), implementer('src/b.js'), reviewer('pass'));
    await w.poll();
    assert.deepEqual(w.parentPrs(), []);

    w.answer('msg_1', [CHOICES.abandon]);
    await w.poll();

    const [parent] = w.parentPrs();
    assert.equal(w.parentPrs().length, 1);
    assert.equal(w.prs().length, 1);
    assert.ok(parent.body.includes(prFor('feat/auth-refresh/b').url));
    assert.doesNotMatch(parent.body, /Task A/);
  });

  it('never opens a second one however many polls follow', async () => {
    w.shape();
    w.cao.queue(implementer(), reviewer('pass'));
    await w.poll();
    await w.poll();
    await w.poll();
    assert.equal(createdParentPrs().length, 1);
    assert.equal(w.parentPrs().length, 1);
    assert.equal(w.parentPrs()[0].draft, true);
  });

  it('shows PARENT_PR_DRAFT in a Herdr workspace of its own, leaving the Task workspaces alone', async () => {
    w.shape();
    w.cao.queue(implementer(), reviewer('pass'));

    await w.poll();

    assert.equal(w.parentWorkspace().tokens.state, 'PARENT_PR_DRAFT');
    assert.equal(w.parentWorkspace().label, 'auth-refresh · Parent PR');
    assert.equal(w.parentWorkspace().tokens.pr, w.parentPrs()[0].url);
    const pane = w.statusPane('auth-refresh · Parent PR');
    assert.equal(pane.label, 'status');
    assert.match(pane.text, /PARENT_PR_DRAFT/);
    assert.match(pane.text, new RegExp(w.parentPrs()[0].url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(pane.text, /\[ \] auth-refresh\/api\s+READY_TO_MERGE\s+\S+/);
    assert.equal(w.workspaces().length, 1);
    assert.equal(w.workspaces()[0].tokens.state, 'READY_TO_MERGE');
  });
});

describe('marking the Parent PR ready', () => {
  const draftOpen = async () => {
    w.shape();
    w.cao.queue(implementer(), reviewer('pass'));
    await w.poll();
    assert.equal(w.parentPrs()[0].draft, true);
  };

  it('keeps it a draft while the Parent Branch lacks the reviewed head, then marks it ready once a human merged the task PR', async () => {
    await draftOpen();
    await w.poll();
    assert.equal(w.parentPrs()[0].draft, true);
    assert.equal(w.ghCalls().filter((argv) => argv[1] === 'ready').length, 0);

    w.mergeOnGithub(prFor(API).number);
    await w.poll();

    assert.equal(w.parentPrs()[0].draft, false);
    assert.equal(w.parentWorkspace().tokens.state, 'PARENT_PR_READY');
    assert.equal(w.parentWorkspace().label, 'auth-refresh · Parent PR');
    assert.match(w.statusPane('auth-refresh · Parent PR').text, /PARENT_PR_READY/);
    assert.match(w.statusPane('auth-refresh · Parent PR').text, /\[x\] auth-refresh\/api\s+MERGED/);
  });

  it('marks it ready once, however many polls follow, and opens no second Parent PR', async () => {
    await draftOpen();
    w.mergeOnGithub(prFor(API).number);
    await w.poll();
    await w.poll();
    await w.poll();

    assert.equal(w.ghCalls().filter((argv) => argv[0] === 'pr' && argv[1] === 'ready').length, 1);
    assert.equal(createdParentPrs().length, 1);
  });

  for (const method of ['squash', 'rebase']) {
    it(`marks it ready once a human ${method}-merged the task PR at its reviewed head`, async () => {
      await draftOpen();
      w.mergeOnGithub(prFor(API).number, { method });
      await w.poll();

      assert.equal(w.parentPrs()[0].draft, false);
      assert.equal(w.parentWorkspace().tokens.state, 'PARENT_PR_READY');
    });
  }

  it('is not fooled by a task PR marked merged whose work never reached the Parent Branch', async () => {
    await draftOpen();
    w.mergePr(prFor(API).number); // GitHub says merged, but origin's Parent Branch has not moved

    await w.poll();

    assert.equal(w.parentPrs()[0].draft, true);
    assert.equal(w.parentWorkspace().tokens.state, 'PARENT_PR_DRAFT');
  });

  describe('with a stacked Task', () => {
    const stackedDrafted = async () => {
      w.shape({ text: stacked() });
      w.cao.queue(implementer('src/refresh.js'), reviewer('pass'), implementer('src/client.js'), reviewer('pass'));
      await w.poll();
      assert.equal(w.parentPrs().length, 1);
      assert.equal(prFor(CLIENT).base, API);
    };

    it('stays a draft when the stacked PR was merged into its dependency branch only; ready once that branch reaches the Parent Branch', async () => {
      await stackedDrafted();
      w.mergeOnGithub(prFor(CLIENT).number); // into feat/auth-refresh/api, not the Parent Branch
      await w.poll();
      assert.equal(w.parentPrs()[0].draft, true);
      assert.ok(w.originRefs()[API] !== w.originRefs()[PARENT]);

      w.mergeOnGithub(prFor(API).number);
      await w.poll();

      assert.equal(w.parentPrs()[0].draft, false);
      assert.equal(w.parentWorkspace().tokens.state, 'PARENT_PR_READY');
    });

    it('stays a draft until every Task is in: the dependency alone merged does not make it ready', async () => {
      await stackedDrafted();
      w.mergeOnGithub(prFor(API).number);

      await w.poll();

      assert.equal(w.parentPrs()[0].draft, true);
      assert.equal(w.parentWorkspace().tokens.state, 'PARENT_PR_DRAFT');
    });

    it('is ready once the dependency merged into the Parent Branch and then the retargeted stacked PR did too', async () => {
      await stackedDrafted();
      w.mergeOnGithub(prFor(API).number);
      await w.poll(); // the stacked PR is retargeted to the Parent Branch
      assert.equal(prFor(CLIENT).base, PARENT);

      w.mergeOnGithub(prFor(CLIENT).number);
      await w.poll();

      assert.equal(w.parentPrs()[0].draft, false);
    });
  });
});

describe('what the plugin never does', () => {
  it('never merges or approves the Parent PR or any task PR, and never merges Git branches into the Parent Branch', async () => {
    w.shape({ text: stacked() });
    w.cao.queue(implementer('src/refresh.js'), reviewer('pass'), implementer('src/client.js'), reviewer('pass'));
    const before = w.git('rev-parse', PARENT);
    await w.poll();
    w.mergeOnGithub(prFor(CLIENT).number);
    await w.poll();
    w.mergeOnGithub(prFor(API).number);
    await w.poll();
    await w.poll();

    assert.equal(w.parentPrs()[0].draft, false);
    for (const argv of w.ghCalls()) {
      assert.ok(!['merge', 'review', 'approve'].includes(argv[1]), `forbidden gh call: ${argv.join(' ')}`);
      assert.ok(!argv.includes('--approve') && !argv.includes('--merge') && !argv.includes('--auto'), `forbidden gh flag: ${argv.join(' ')}`);
    }
    assert.equal(w.git('rev-parse', PARENT), before); // the operator's local Parent Branch was not touched
  });
});
