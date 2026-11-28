// Ticket #10: Parent Branch drift is reported to the Reviewer and the task PR body, and never blocks.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createWorld, implementer, reviewer } from '../testkit/world.js';

let w;
beforeEach(async () => {
  w = await createWorld();
});
afterEach(async () => {
  await w.close();
});


describe('Parent Branch drift', () => {
  it('passes direct Parent Branch commits to the Reviewer, copies the verdict drift into the PR body, and still publishes', async () => {
    w.shape();
    w.commit('shape/auth-refresh', 'hotfix.md', 'x\n', 'Hotfix straight on the parent');
    let seen;
    w.cao.queue(implementer(), (req) => {
      seen = req.prompt;
      return reviewer('pass', { drift: ['Hotfix straight on the parent'] })(req);
    });

    await w.poll();

    assert.match(seen, /Parent Branch drift/);
    assert.match(seen, /Hotfix straight on the parent/);
    const [pr] = w.prs();
    assert.ok(pr, 'a pass with drift still publishes');
    assert.ok(pr.labels.includes('ready_to_merge'));
    assert.match(pr.body, /Hotfix straight on the parent/);
  });

  it('does not list task PR merges as drift', async () => {
    w.shape();
    w.git('checkout', '-q', '-b', 'feat/auth-refresh/other', 'shape/auth-refresh');
    w.commit('feat/auth-refresh/other', 'other.js', 'y\n', 'Other task work');
    w.git('checkout', '-q', 'shape/auth-refresh');
    w.git('merge', '--no-ff', '-q', '-m', 'Merge pull request #7 from feat/auth-refresh/other', 'feat/auth-refresh/other');
    w.git('branch', '-q', '-D', 'feat/auth-refresh/other'); // GitHub deletes merged task branches
    w.commit('shape/auth-refresh', 'real.md', 'z\n', 'Direct commit');
    let seen;
    w.cao.queue(implementer(), (req) => {
      seen = req.prompt;
      return reviewer('pass')(req);
    });

    await w.poll();

    assert.match(seen, /Direct commit/);
    assert.doesNotMatch(seen, /Other task work|Merge pull request #7/);
    assert.match(w.prs()[0].body, /None/);
  });

  it('reports no drift when the Parent Branch has not moved', async () => {
    w.shape();
    w.cao.queue(implementer(), reviewer('pass'));
    await w.poll();
    assert.match(w.prs()[0].body, /Parent Branch drift[\s\S]*None/);
  });
});
