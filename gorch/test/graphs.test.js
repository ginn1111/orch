// Ticket #3: a malformed Task Graph starts nothing, and Herdr shows why. One poll against the mocked seam, external results only.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createWorld, specText } from '../testkit/world.js';

let w;
beforeEach(async () => {
  w = await createWorld();
});
afterEach(async () => {
  await w.close();
});

const t = (id, acceptance, dependsOn) => ({ id, title: `Task ${id}`, acceptance, dependsOn });
const AC = ['AC-1', 'AC-2', 'AC-3'];

const malformed = {
  'an unknown dependency': [[t('a', ['AC-1', 'AC-2']), t('b', ['AC-3'], ['ghost'])], /unknown task "ghost"/],
  'a cycle': [[t('a', ['AC-1', 'AC-2'], ['b']), t('b', ['AC-3'], ['a'])], /cycle: a -> b -> a|cycle: b -> a -> b/],
  'a self dependency': [[t('a', AC, ['a'])], /cycle: a -> a/],
  'a criterion owned by no Task': [[t('a', ['AC-1', 'AC-2'])], /"AC-3" is owned by no task/],
  'a criterion owned by several Tasks': [[t('a', AC), t('b', ['AC-2'])], /"AC-2" is owned by several tasks \(a, b\)/],
  'a duplicate task ID': [[t('a', ['AC-1', 'AC-2']), t('a', ['AC-3'])], /duplicate task id "a"/],
  'a task ID with a slash': [[t('x/y', AC)], /"x\/y" is not valid as a branch name component/],
  'a task ID with a space': [[t('x y', AC)], /not valid as a branch name component/],
  'a task ID ending in .lock': [[t('a.lock', AC)], /"a.lock" is not valid/],
  'a task ID with two dots': [[t('a..b', AC)], /"a..b" is not valid/],
  'a task ID ending in a dot': [[t('a.', AC)], /"a\." is not valid/],
  'a task ID starting with a dash': [[t('-a', AC)], /"-a" is not valid/],
};

describe('malformed Task Graph', () => {
  for (const [name, [tasks, reason]] of Object.entries(malformed)) {
    it(`starts nothing for ${name}, and Herdr shows the reason`, async () => {
      w.shape({ text: specText({ tasks }) });
      const { code } = await w.poll();

      assert.equal(code, 0);
      assert.deepEqual(w.branches().filter((b) => b.startsWith('feat/')), []);
      assert.deepEqual(w.worktrees(), []);
      assert.equal(w.cao.requests.length, 0);
      assert.deepEqual(w.inboxCalls(), []);
      assert.deepEqual(w.prs(), []);
      assert.deepEqual(Object.keys(w.originRefs()).filter((b) => b.startsWith('feat/')), []);

      const [note] = w.notifications();
      assert.match(note.title, /auth-refresh/);
      assert.match(note.body, reason);
      const [workspace] = w.workspaces();
      assert.equal(workspace.tokens.state, 'REJECTED');
      assert.equal(workspace.label, 'auth-refresh · rejected');
      const pane = w.statusPane('auth-refresh · rejected');
      assert.equal(pane.label, 'status');
      assert.match(pane.text, reason);
      assert.match(pane.text, /status: draft.*status: shaped/);
    });
  }

  for (const [name, frontmatterSlug] of [['no slug', null], ['a non-string slug', 'slug: [a, b]\n']]) {
    it(`rejects a spec with ${name}: nothing starts, and Herdr shows why`, async () => {
      const text = specText({ tasks: [t('a', AC)] }).replace(/^slug: .*\n/m, frontmatterSlug ?? '');
      w.shape({ text });
      const { code } = await w.poll();

      assert.equal(code, 0);
      assert.deepEqual(w.branches().filter((b) => b.startsWith('feat/')), []);
      assert.equal(w.cao.requests.length, 0);
      assert.match(w.notifications()[0].body, /slug .* is not usable in a branch name/);
      assert.equal(w.workspaces()[0].tokens.state, 'REJECTED');
    });
  }

  it('says how to fix a rejected spec, and committing draft then shaped again hands it off', async () => {
    const bad = specText({ tasks: [t('a', ['AC-1', 'AC-2'])] });
    w.shape({ text: bad });
    await w.poll();
    assert.match(w.notifications()[0].body, /status: draft.*status: shaped/);

    w.commit('shape/auth-refresh', 'docs/shaped/auth-refresh.md', specText({ status: 'draft', tasks: [t('a', AC)] }), 'Back to draft');
    w.commit('shape/auth-refresh', 'docs/shaped/auth-refresh.md', specText({ tasks: [t('a', AC)] }), 'Shape again');
    w.cao.queue({ state: 'running' });
    await w.poll();
    assert.ok(w.branches().includes('feat/auth-refresh/a'));
  });

  it('reports every problem at once', async () => {
    w.shape({ text: specText({ tasks: [t('a', ['AC-1'], ['ghost'])] }) });
    await w.poll();
    const { body } = w.notifications()[0];
    assert.match(body, /unknown task "ghost"/);
    assert.match(body, /"AC-2" is owned by no task/);
  });

  it('shows the rejection once, not on every poll', async () => {
    w.shape({ text: specText({ tasks: [t('a', ['AC-1', 'AC-2'])] }) });
    await w.poll();
    await w.poll();
    assert.equal(w.notifications().length, 1);
    assert.equal(w.workspaces().length, 1);
  });

  it('retries showing the rejection when Herdr failed, still starting nothing', async () => {
    w.shape({ text: specText({ tasks: [t('a', ['AC-1', 'AC-2'])] }) });
    w.script('herdr-failures.json', ['workspace create', 'notification show']);
    await w.poll();
    assert.deepEqual(w.notifications(), []);
    w.script('herdr-failures.json', []);
    await w.poll();
    assert.equal(w.notifications().length, 1);
    assert.deepEqual(w.branches().filter((b) => b.startsWith('feat/')), []);
  });

  it('rejects a spec shaped on the default branch: nothing starts, and Herdr says to shape it on its own branch', async () => {
    w.commit('main', 'docs/shaped/auth-refresh.md', specText({ tasks: [t('a', AC)] }), 'Shape on main');
    await w.poll();

    assert.deepEqual(w.branches().filter((b) => b.startsWith('feat/')), []);
    assert.equal(w.cao.requests.length, 0);
    assert.deepEqual(w.parentPrs(), []);
    assert.match(w.notifications()[0].body, /shaped on main; shape it on a dedicated branch/);
  });

  it('still rejects a spec shaped on the default branch when another branch was cut from main after it', async () => {
    w.commit('main', 'docs/shaped/auth-refresh.md', specText({ tasks: [t('a', AC)] }), 'Shape on main');
    w.git('branch', 'unrelated-feature', 'main');
    await w.poll();

    assert.deepEqual(w.branches().filter((b) => b.startsWith('feat/')), []);
    assert.equal(w.cao.requests.length, 0);
    assert.match(w.notifications()[0].body, /shaped on main/);
  });

  it('accepts a valid diamond graph with dependencies', async () => {
    const tasks = [t('a', ['AC-1']), t('b', ['AC-2'], ['a']), t('c', ['AC-3'], ['a', 'b'])];
    w.shape({ text: specText({ tasks }) });
    w.cao.queue({ state: 'running' });
    await w.poll();
    assert.deepEqual(w.notifications(), []);
    assert.ok(w.branches().includes('feat/auth-refresh/a'));
  });
});
