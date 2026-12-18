// Ticket #7: applying Human Decisions from the Inbox. Mocked seam only (one watcher poll at a time; fake gh, plannotator, herdr and CAO);
// the "Decision Maker" is `w.answer()`. Assertions are on externally visible results: branches, worktrees, Herdr, CAO requests, Inbox calls, PRs.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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

const BRANCH = 'feat/auth-refresh/api';
const SPEC = 'docs/shaped/auth-refresh.md';
const worktree = () => `${w.dirs.repo}/.worktrees/auth-refresh/api`;
const agents = () => w.cao.requests.map((r) => r.agent.replace('ginflow-', ''));
const state = () => w.workspaces().find((ws) => ws.label === 'auth-refresh/api')?.tokens.state;
const reads = () => w.inboxCalls().filter((c) => c.argv[2] === 'read_thread');
const noQuestionBlocked = () => w.cao.queue(implementer(), reviewer('escalate', { decision_boundaries: [] })); // the three standard choices

/** A Scribe that edits the spec on the Task branch (and optionally writes a Follow-up Spec) and commits, like the real one would. */
const scribe = ({ edit = (text) => `${text}\n## Decisions\n\n- Refresh tokens do not rotate.\n`, followup } = {}) => (request) => {
  const dir = request.working_directory;
  writeFileSync(join(dir, SPEC), edit(readFileSync(join(dir, SPEC), 'utf8')));
  for (const [path, text] of Object.entries(followup ?? {})) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  execFileSync('git', ['-C', dir, 'add', '-A']);
  execFileSync('git', ['-C', dir, '-c', 'user.name=Scribe', '-c', 'user.email=s@example.com', 'commit', '-q', '-m', 'Record decision']);
  return reportResult(request);
};
const followupText = (status = 'draft') => `---\nslug: auth-refresh-followup-1\nstatus: ${status}\nfollowup_count: 0\ntasks:\n  - id: rotate\n    title: Rotate refresh tokens\n    acceptance: [AC-1]\n---\n\n# Spec: rotation\n\n## Acceptance criteria\n\n- **AC-1**: Refresh tokens rotate.\n`;

/** A Task that ended as a Blocked Run with the three standard choices, answered with `choice` unless `choice` is null. */
async function blockedThenAnswered(choice, { sent = true } = {}) {
  w.shape();
  noQuestionBlocked();
  await w.poll();
  assert.equal(state(), 'NEED_DECISION');
  if (choice) w.answer('msg_1', [choice], { sent });
}

describe('reading the thread', () => {
  it('reads the thread from the cursor the send returned, with the Blocked Run message in full, and does nothing while the question is open', async () => {
    await blockedThenAnswered(null);
    await w.poll();

    assert.equal(reads().length, 1);
    assert.deepEqual(reads()[0].stdin, { thread_id: 'thr_1', message_id: 'msg_1', after: 'cur_msg_1', format: 'full' });
    assert.equal(state(), 'NEED_DECISION');
    assert.equal(w.cao.requests.length, 2);
  });

  it('still sees an answer given after the cursor moved past the Blocked Run message', async () => {
    await blockedThenAnswered(null);
    w.script('plannotator.json', { responses: { read_thread: { thread: { messages: [], open_questions: [] }, cursor: 'cur_later' } } });
    await w.poll();
    w.script('plannotator.json', {});
    w.answer('msg_1', [CHOICES.abandon]);
    await w.poll();

    assert.equal(reads().at(-1).stdin.after, 'cur_later');
    assert.ok(!w.branches().includes(BRANCH), 'the answer to the Blocked Run message was applied');
  });

  it('treats exit 2 (bad usage) as refused, not as an unreachable Inbox, and changes nothing', async () => {
    await blockedThenAnswered(CHOICES.abandon);
    w.script('plannotator.json', { badUsage: true });
    const { output } = await w.poll();

    assert.match(output, /bad usage/);
    assert.doesNotMatch(output, /unreachable/);
    assert.equal(state(), 'NEED_DECISION');
    assert.ok(w.branches().includes(BRANCH));
  });

  it('triggers nothing for an answer that is picked but not sent', async () => {
    await blockedThenAnswered(CHOICES.abandon, { sent: false });
    await w.poll();

    assert.equal(state(), 'NEED_DECISION');
    assert.ok(w.branches().includes(BRANCH));
    assert.deepEqual(w.worktrees(), [worktree()]);
    assert.deepEqual(w.resolvedThreads(), []);
    assert.equal(w.cao.requests.length, 2);
  });

  it('treats a reply that answers no question as discussion', async () => {
    await blockedThenAnswered(CHOICES.narrow, { sent: false }); // the Decision Maker only wrote back
    await w.poll();
    await w.poll();
    assert.equal(w.cao.requests.length, 2);
    assert.equal(state(), 'NEED_DECISION');
  });

  it('waits until every question of the Blocked Run message is answered and sent', async () => {
    w.shape();
    w.cao.queue(implementer(), reviewer('escalate', { decision_boundaries: ['Which TTL applies?', 'Should tokens rotate?'] }));
    await w.poll();

    w.answer('msg_1', [{ text: 'One hour' }]); // the second question is still open
    await w.poll();
    assert.equal(state(), 'NEED_DECISION');
    assert.equal(w.cao.requests.length, 2);

    w.cao.queue(scribe(), implementer('src/ttl.js'), reviewer('pass'));
    w.answer('msg_1', [{ text: 'One hour' }, { text: 'No rotation' }]);
    await w.poll();
    assert.deepEqual(agents(), ['implementer', 'reviewer', 'scribe', 'implementer', 'reviewer']);
    const scribePrompt = w.cao.requests.find((r) => r.agent === 'ginflow-scribe').fullPrompt;
    assert.match(scribePrompt, /Which TTL applies\?[\s\S]*Answer: One hour/);
    assert.match(scribePrompt, /Should tokens rotate\?[\s\S]*Answer: No rotation/);
  });

  it('does not act on a skipped question', async () => {
    await blockedThenAnswered(null);
    w.answer('msg_1', [{ skipped: true }]);
    await w.poll();
    assert.equal(state(), 'NEED_DECISION');
    assert.equal(w.cao.requests.length, 2);
  });

  it('leaves the Task unchanged while the Inbox is unreachable, and acts on the next poll', async () => {
    await blockedThenAnswered(CHOICES.abandon);
    w.script('plannotator.json', { unreachable: true });
    await w.poll();
    assert.equal(state(), 'NEED_DECISION');
    assert.ok(w.branches().includes(BRANCH));

    w.script('plannotator.json', {});
    await w.poll();
    assert.ok(!w.branches().includes(BRANCH));
  });
});

describe('clarify or narrow: the Scribe records it in the spec and the Task restarts at implementation', () => {
  beforeEach(async () => {
    await blockedThenAnswered(CHOICES.narrow);
  });

  it('runs the Scribe in the Task worktree with the answers, commits the spec on the Task branch, then implements and reviews again', async () => {
    w.cao.queue(scribe(), implementer('src/narrowed.js'), reviewer('pass'));
    await w.poll();

    assert.deepEqual(agents(), ['implementer', 'reviewer', 'scribe', 'implementer', 'reviewer']);
    const request = w.cao.requests[2];
    assert.equal(request.working_directory, worktree());
    assert.equal(request.provider, 'omp');
    assert.match(request.fullPrompt, /You are the Scribe/);
    assert.match(request.fullPrompt, /Narrow the spec/);
    assert.match(request.fullPrompt, /docs\/shaped\/auth-refresh-followup-1\.md/);
    assert.match(w.git('show', `${BRANCH}:${SPEC}`), /Refresh tokens do not rotate/);
    assert.doesNotMatch(w.git('show', 'shape/auth-refresh:' + SPEC), /do not rotate/); // the Parent Branch is untouched until the PR merges
    assert.deepEqual(w.git('log', '--format=%s', '-3', BRANCH).split('\n'), ['Implement task', 'Record decision', 'Implement task']);
  });

  it('judges and publishes the Task against the updated spec revision, and the PR carries the spec edit', async () => {
    w.cao.queue(scribe(), implementer('src/narrowed.js'), reviewer('pass'));
    await w.poll();

    const revision = w.git('rev-parse', `${BRANCH}:${SPEC}`);
    assert.notEqual(revision, w.git('rev-parse', `shape/auth-refresh:${SPEC}`));
    assert.match(w.cao.requests.at(-1).fullPrompt, new RegExp(`"spec_revision": "${revision}"`));
    assert.match(w.cao.requests[3].fullPrompt, /do not rotate|Refresh tokens do not rotate/); // the Implementer is given the updated spec
    const [pr] = w.prs();
    assert.equal(pr.head, BRANCH);
    assert.match(pr.body, new RegExp(`Spec revision: \`${revision}\``));
    assert.equal(w.originRefs()[BRANCH], w.git('rev-parse', BRANCH));
  });

  it('shows RECONCILING while the Scribe is running, and applies the decision exactly once', async () => {
    w.cao.queue({ state: 'running' });
    await w.poll();
    assert.equal(state(), 'RECONCILING');
    assert.equal(agents().filter((a) => a === 'scribe').length, 1);

    await w.poll(); // still running: not started twice, not applied twice
    assert.equal(agents().filter((a) => a === 'scribe').length, 1);
    assert.equal(state(), 'RECONCILING');

    const job = w.cao.requests.at(-1).job_id;
    w.cao.finish(job, scribe()({ ...w.cao.requests.at(-1), working_directory: worktree() }));
    w.cao.queue(implementer('src/narrowed.js'), reviewer('pass'));
    await w.poll();
    await w.poll();
    assert.equal(agents().filter((a) => a === 'scribe').length, 1);
    assert.equal(w.prs().length, 1);
    assert.equal(w.workspaces()[0].tokens.state, 'READY_TO_MERGE');
  });

  it('runs the Scribe as a tab in the Task\'s own workspace under CAO\'s name, renamed `scribe #1` once it settles', async () => {
    const tabs = () => w.tabsOf('auth-refresh/api').filter((t) => t.label.startsWith('scribe') || t.label.startsWith('ginflow-scribe'));
    w.cao.queue({ state: 'running' });
    await w.poll();
    const request = w.cao.requests.at(-1);
    assert.equal(request.session_name, 'auth-refresh/api');
    assert.equal(request.teardown, false);
    assert.equal(w.workspaces().length, 1);
    assert.match(request.prompt, /^GINFLOW_STEP_DIR: \//);
    assert.match(tabs()[0].label, /^ginflow-scribe-[0-9a-f]{4}$/);

    w.cao.finish(request.job_id, scribe()({ ...request, working_directory: worktree() }));
    w.cao.queue(implementer('src/narrowed.js'), reviewer('pass'));
    await w.poll();
    assert.deepEqual(tabs().map((t) => t.label), ['scribe #1']); // kept after it settled
    assert.equal(w.workspaces().length, 1);
  });

  it('closes the previous Scribe tab before the next Scribe step, and every tab when the Task merges', async () => {
    w.cao.queue({ state: 'error', error_message: 'scribe crashed' });
    await w.poll();
    w.cao.queue(scribe(), implementer('src/narrowed.js'), reviewer('pass'));
    await w.poll();
    assert.deepEqual(w.stepTabs().map((t) => t.label).filter((l) => /scribe/.test(l)), ['scribe #2']);
    w.mergeOnGithub(w.prs()[0].number);
    await w.poll();
    assert.deepEqual(w.stepTabs(), []);
  });

  it('retries a failed Scribe step on a later poll, with the decision still pending', async () => {
    w.cao.queue({ state: 'error', error_message: 'scribe crashed' });
    await w.poll();
    assert.equal(state(), 'RECONCILING');
    assert.deepEqual(w.prs(), []);

    w.cao.queue(scribe(), implementer('src/narrowed.js'), reviewer('pass'));
    await w.poll();
    assert.equal(agents().filter((a) => a === 'scribe').length, 2);
    assert.equal(w.prs().length, 1);
  });

  it('drops a Scribe commit that breaks the Task Graph and runs the Scribe again', async () => {
    w.cao.queue(scribe({ edit: (text) => text.replace('slug: auth-refresh', 'slug: other') }));
    await w.poll();
    assert.equal(state(), 'RECONCILING');
    assert.doesNotMatch(w.git('show', `${BRANCH}:${SPEC}`), /slug: other/);
    assert.equal(w.prs().length, 0);

    w.cao.queue(scribe(), implementer('src/narrowed.js'), reviewer('pass'));
    await w.poll();
    assert.equal(w.prs().length, 1);
  });

  it('drops a Scribe commit that touches code', async () => {
    w.cao.queue((request) => {
      writeFileSync(join(request.working_directory, 'src/refresh.js'), 'sneaky\n');
      return scribe()(request);
    });
    await w.poll();
    assert.equal(state(), 'RECONCILING');
    assert.doesNotMatch(readFileSync(`${worktree()}/src/refresh.js`, 'utf8'), /sneaky/);
  });
});

describe('add scope: deferred in the current spec, written up as a draft Follow-up Spec', () => {
  const FOLLOWUP = 'docs/shaped/auth-refresh-followup-1.md';
  const deferring = (status = 'draft') =>
    scribe({ edit: (text) => `${text}\n## Deferred\n\n- Token rotation moves to auth-refresh-followup-1.\n`, followup: { [FOLLOWUP]: followupText(status) } });

  beforeEach(async () => {
    await blockedThenAnswered(CHOICES.narrow);
  });

  it('commits the deferral and a draft Follow-up Spec on the Task branch, and restarts the Task at implementation', async () => {
    w.cao.queue(deferring(), implementer('src/no-rotation.js'), reviewer('pass'));
    await w.poll();

    assert.deepEqual(agents(), ['implementer', 'reviewer', 'scribe', 'implementer', 'reviewer']);
    assert.match(w.git('show', `${BRANCH}:${SPEC}`), /Token rotation moves to auth-refresh-followup-1/);
    assert.match(w.git('show', `${BRANCH}:${FOLLOWUP}`), /^status: draft$/m);
    assert.equal(w.prs().length, 1);
  });

  it('never starts the Follow-up Spec: no Tasks, branches or PRs for it', async () => {
    w.cao.queue(deferring(), implementer('src/no-rotation.js'), reviewer('pass'));
    await w.poll();
    await w.poll();

    assert.deepEqual(w.branches().filter((b) => b.startsWith('feat/')), [BRANCH]);
    assert.deepEqual(w.prs().map((pr) => pr.head), [BRANCH]);
    assert.ok(w.cao.requests.every((r) => r.working_directory === worktree()));
  });

  it('drops a Follow-up Spec the Scribe marked shaped, so only a human hands work off', async () => {
    w.cao.queue(deferring('shaped'));
    await w.poll();
    assert.equal(state(), 'RECONCILING');
    assert.equal(w.git('ls-tree', '--name-only', BRANCH, FOLLOWUP), '');
    assert.equal(w.prs().length, 0);
  });
});

describe('fix it manually', () => {
  beforeEach(async () => {
    await blockedThenAnswered(CHOICES.manual);
  });
  /** The Decision Maker attached to the worktree and commits a fix there. */
  const humanCommits = (file = 'src/fix.js') => {
    mkdirSync(`${worktree()}/src`, { recursive: true });
    writeFileSync(`${worktree()}/${file}`, 'export const fix = 1;\n');
    execFileSync('git', ['-C', worktree(), 'add', '-A']);
    execFileSync('git', ['-C', worktree(), '-c', 'user.name=Human', '-c', 'user.email=h@example.com', 'commit', '-q', '-m', 'Manual fix']);
  };

  it('runs no worker and waits, showing RECONCILING, until the human commits in the worktree', async () => {
    await w.poll();
    await w.poll();
    assert.equal(state(), 'RECONCILING');
    assert.equal(w.cao.requests.length, 2);
    assert.deepEqual(w.prs(), []);
  });

  it('runs the Review Gate again on the human commit, and publishes on pass', async () => {
    await w.poll();
    const worktreeHead = execFileSync('git', ['-C', worktree(), 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    assert.equal(worktreeHead, w.git('rev-parse', BRANCH));
    humanCommits();
    w.cao.queue(reviewer('pass'));

    await w.poll();

    assert.deepEqual(agents(), ['implementer', 'reviewer', 'reviewer']); // no Implementer: the human did the work
    const review = w.cao.requests.at(-1);
    assert.equal(review.working_directory, worktree());
    assert.match(review.fullPrompt, /diff --git a\/src\/fix\.js/);
    assert.equal(w.prs().length, 1);
    assert.equal(w.prs()[0].head, BRANCH);
    assert.equal(w.workspaces()[0].tokens.state, 'READY_TO_MERGE');
  });

  it('runs the Review Gate once however many polls follow', async () => {
    await w.poll();
    humanCommits();
    w.cao.queue(reviewer('pass'));
    await w.poll();
    await w.poll();
    assert.equal(agents().filter((a) => a === 'reviewer').length, 2);
    assert.equal(w.prs().length, 1);
  });

  it('a keybinding action attaches a terminal in the Task worktree', async () => {
    const [workspace] = w.workspaces();
    const id = Object.keys(JSON.parse(readFileSync(`${w.dirs.fake}/herdr.json`, 'utf8')).workspaces)[0];
    const { code, output } = await w.action('attach', { HERDR_WORKSPACE_ID: id });
    assert.equal(code, 0, output);
    assert.deepEqual(w.tabs().map(({ workspace_id, cwd }) => ({ workspace_id, cwd })), [{ workspace_id: id, cwd: worktree() }]);
    assert.ok(workspace);
  });

  it('the attach action refuses a workspace that is not a Ginflow Task', async () => {
    const { code } = await w.action('attach', { HERDR_WORKSPACE_ID: 'w99' });
    assert.notEqual(code, 0);
    assert.deepEqual(w.tabs(), []);
  });
});

describe('abandon', () => {
  const stacked = () => specText({ tasks: [{ id: 'api', title: 'Token refresh endpoint', acceptance: ['AC-1', 'AC-2'] }, { id: 'client', title: 'Silent client refresh', dependsOn: ['api'], acceptance: ['AC-3'] }] });

  it('resolves the thread, removes the worktree, closes the workspace and deletes the unpublished branch', async () => {
    await blockedThenAnswered(CHOICES.abandon);
    await w.poll();

    assert.deepEqual(w.resolvedThreads(), ['thr_1']);
    assert.deepEqual(w.worktrees(), []);
    assert.ok(!existsSync(worktree()));
    assert.ok(!w.branches().includes(BRANCH));
    assert.deepEqual(w.workspaces(), []);
    assert.equal(w.originRefs()[BRANCH], undefined);
    assert.deepEqual(w.prs(), []);
  });

  it('closes the agent tabs with the workspace', async () => {
    await blockedThenAnswered(CHOICES.abandon);
    assert.ok(w.stepTabs().length > 0);
    await w.poll();
    assert.deepEqual(w.stepTabs(), []);
  });

  it('acts once: later polls read nothing and resolve nothing again', async () => {
    await blockedThenAnswered(CHOICES.abandon);
    await w.poll();
    await w.poll();
    await w.poll();

    assert.equal(w.inboxCalls().filter((c) => c.argv[2] === 'resolve_message').length, 1);
    assert.equal(reads().length, 1);
    assert.equal(w.cao.requests.length, 2);
  });

  it('removes the worktree even when it holds uncommitted work', async () => {
    await blockedThenAnswered(CHOICES.abandon);
    writeFileSync(`${worktree()}/scratch.txt`, 'half done\n');
    await w.poll();
    assert.deepEqual(w.worktrees(), []);
    assert.ok(!w.branches().includes(BRANCH));
  });

  it('does nothing while the Inbox is unreachable, then abandons on a later poll', async () => {
    await blockedThenAnswered(CHOICES.abandon);
    w.script('plannotator.json', { unreachable: true });
    await w.poll(); // cannot even read the thread
    assert.ok(w.branches().includes(BRANCH));
    w.script('plannotator.json', {});
    await w.poll();
    assert.deepEqual(w.resolvedThreads(), ['thr_1']);
  });

  it('dependent Tasks never start, while independent work goes on', async () => {
    w.shape({ text: stacked() });
    w.cao.queue(implementer(), reviewer('escalate', { decision_boundaries: [] }));
    await w.poll();
    assert.equal(w.workspaces().find((ws) => ws.label === 'auth-refresh/client').tokens.state, 'WAITING');
    w.answer('msg_1', [CHOICES.abandon]);

    await w.poll();
    await w.poll();

    assert.equal(w.git('rev-parse', 'feat/auth-refresh/client'), w.git('rev-parse', 'shape/auth-refresh')); // never started: still at the shaped commit
    assert.equal(w.cao.requests.filter((r) => r.working_directory.endsWith('/client')).length, 0);
    assert.deepEqual(w.prs(), []);
  });
});

describe('a worker that asks instead of guessing', () => {
  const asks = (summary = 'Should tokens rotate?') => ({ status: 'question', summary });
  const posts = () => w.inboxCalls().filter((c) => c.argv[2] === 'send_message');
  const head = () => execFileSync('git', ['-C', w.dirs.repo, 'rev-parse', BRANCH], { encoding: 'utf8' }).trim();

  it('an Implementer question is a Blocked Run with its summary as the question, posted once, with no review', async () => {
    w.shape();
    w.cao.queue(implementer('src/refresh.js', asks()));
    await w.poll();
    await w.poll();

    assert.deepEqual(agents(), ['implementer']);
    assert.equal(state(), 'NEED_DECISION');
    assert.equal(posts().length, 1);
    assert.match(posts()[0].stdin.body, /Should tokens rotate\?/);
    assert.match(posts()[0].stdin.body, /worker/i);
  });

  it('a Reviewer question blocks instead of acting on its verdict', async () => {
    w.shape();
    w.cao.queue(implementer(), reviewer('pass', {}, asks('Is the TTL in scope?')));
    await w.poll();
    await w.poll();

    assert.deepEqual(agents(), ['implementer', 'reviewer']);
    assert.equal(state(), 'NEED_DECISION');
    assert.equal(posts().length, 1);
    assert.match(posts()[0].stdin.body, /Is the TTL in scope\?/);
  });

  it('a Reviewer question with no verdict is a Blocked Run, not an error to retry', async () => {
    w.shape();
    w.cao.queue(implementer(), (request) => reportResult(request, asks('Is the TTL in scope?')));
    await w.poll();
    await w.poll();

    assert.deepEqual(agents(), ['implementer', 'reviewer']);
    assert.equal(state(), 'NEED_DECISION');
    assert.equal(posts().length, 1);
    assert.match(posts()[0].stdin.body, /Is the TTL in scope\?/);
  });

  it('answering resumes the Task through the Scribe like any Blocked Run', async () => {
    w.shape();
    w.cao.queue(implementer('src/refresh.js', asks()));
    await w.poll();
    w.answer('msg_1', [CHOICES.narrow]);
    w.cao.queue(scribe(), implementer('src/ttl.js'), reviewer('pass'));
    await w.poll();

    assert.deepEqual(agents(), ['implementer', 'scribe', 'implementer', 'reviewer']);
  });

  it('preserves edits made during a Scribe step and forwards its question', async () => {
    await blockedThenAnswered(CHOICES.narrow);
    const file = join(worktree(), 'README.md');
    w.cao.queue((request) => {
      writeFileSync(file, 'local changes');
      return reportResult(request, asks('Which section?'));
    });
    await w.poll();
    assert.equal(readFileSync(file, 'utf8'), 'local changes');
    assert.equal(state(), 'NEED_DECISION');
    assert.match(posts()[1].stdin.body, /Which section\?/);
  });

  it('a Scribe question is a Blocked Run, its commit dropped', async () => {
    await blockedThenAnswered(CHOICES.narrow);
    const before = head();
    w.cao.queue((request) => {
      scribe()(request);
      return reportResult(request, asks('Which spec section?'));
    });
    await w.poll();

    assert.equal(head(), before);
    assert.equal(state(), 'NEED_DECISION');
    assert.equal(posts().length, 2);
    assert.match(posts()[1].stdin.body, /Which spec section\?/);
  });
});
