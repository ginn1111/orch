// Ticket #2 tracer bullet. Every test is one or more polls of the watcher as a real process against the mocked seam,
// asserting only what is visible from outside.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createWorld, implementer, reportResult, stepDirOf, reviewer, specText, TOKEN } from '../testkit/world.js';

let w;
beforeEach(async () => {
  w = await createWorld();
});
afterEach(async () => {
  await w.close();
});

const shapedAndPassing = () => {
  const shaped = w.shape();
  w.cao.queue(implementer(), reviewer('pass'));
  return shaped;
};

describe('handoff', () => {
  it('starts the Task on feat/{slug}/{task_id} at the shaped commit, opened as a Herdr workspace', async () => {
    const shaped = w.shape();
    w.git('checkout', '-q', 'shape/auth-refresh');
    w.commit('shape/auth-refresh', 'notes.md', 'parent drifted\n'); // the Parent Branch moves on after the handoff
    w.cao.queue({ state: 'running' });

    const { code } = await w.poll();

    assert.equal(code, 0);
    assert.ok(w.branches().includes('feat/auth-refresh/api'));
    assert.equal(w.git('rev-parse', 'feat/auth-refresh/api'), shaped);
    assert.deepEqual(w.worktrees(), [`${w.dirs.repo}/.worktrees/auth-refresh/api`]);
    const [workspace] = w.workspaces();
    assert.equal(workspace.path, `${w.dirs.repo}/.worktrees/auth-refresh/api`);
    assert.equal(workspace.tokens.state, 'EXECUTING');
    assert.equal(workspace.label, 'auth-refresh/api');
  });

  it('keeps the workspace label for the whole life and reports state, step, loop and PR as tokens once per change', async () => {
    w.shape();
    w.cao.queue(implementer(), reviewer('pass'));
    const reports = () => w.calls('herdr').filter((c) => c.argv[0] === 'workspace' && c.argv[1] === 'report-metadata' && c.argv[2] === 'w1'); // the Task Workspace; the Parent PR has its own
    const tokens = (n = -1) => Object.fromEntries(reports().at(n).argv.filter((_, i, all) => all[i - 1] === '--token').map((t) => t.split(/=(.*)/s).slice(0, 2)));

    await w.poll();
    assert.ok(reports().length >= 1);
    assert.equal(tokens().state, 'READY_TO_MERGE');
    assert.equal(tokens().loop, '1/3');
    assert.match(tokens().pr, /^https?:\/\//);
    const reported = reports().length;
    await w.poll();
    assert.equal(reports().length, reported); // nothing changed: nothing reported
    assert.equal(w.workspaces()[0].label, 'auth-refresh/api');
    assert.equal(w.calls('herdr').filter((c) => c.argv[1] === 'rename' && c.argv[2] === 'w1').length, 0);
  });

  it('ignores a spec in draft', async () => {
    w.shape({ text: specText({ status: 'draft' }) });
    await w.poll();
    assert.deepEqual(w.branches().filter((b) => b.startsWith('feat/')), []);
    assert.equal(w.cao.requests.length, 0);
    assert.deepEqual(w.workspaces(), []);
  });

  it('hands off exactly once: branches that contain the shaped commit never start a second run', async () => {
    shapedAndPassing();
    await w.poll(); // implement, review, publish
    assert.equal(w.cao.requests.length, 2);
    assert.equal(w.prs().length, 1);

    w.git('branch', 'containing-the-shaped-commit', 'shape/auth-refresh'); // another branch that merely contains it
    w.git('checkout', '-q', 'main');
    w.git('merge', '-q', '--no-ff', '-m', 'merge shaping branch', 'shape/auth-refresh'); // merged elsewhere
    await w.poll();
    await w.poll();

    assert.equal(w.cao.requests.length, 2);
    assert.equal(w.prs().length, 1);
    assert.equal(w.branches().filter((b) => b.startsWith('feat/')).length, 1);
    assert.equal(w.workspaces().length, 1);
  });

  it('never starts a second run even when the plugin state file is lost', async () => {
    shapedAndPassing();
    await w.poll();
    const { rmSync } = await import('node:fs');
    rmSync(w.dirs.state, { recursive: true, force: true });
    await w.poll();
    assert.equal(w.cao.requests.length, 2);
    assert.equal(w.prs().length, 1);
  });
});

describe('CAO steps', () => {
  it('runs the Implementer then a fresh Reviewer, each as one run-step with the role profile, the worktree and a job id', async () => {
    shapedAndPassing();
    await w.poll();

    const [impl, review] = w.cao.requests;
    assert.equal(w.cao.requests.length, 2);
    assert.equal(impl.agent, 'ginflow-implementer');
    assert.equal(review.agent, 'ginflow-reviewer');
    for (const r of [impl, review]) {
      assert.equal(r.working_directory, `${w.dirs.repo}/.worktrees/auth-refresh/api`);
      assert.match(r.job_id, /^[0-9a-f]{32}$/);
      assert.ok(r.provider);
    }
    assert.notEqual(impl.job_id, review.job_id);
  });

  it('gives the Implementer the spec plus the Task ID, title and acceptance criteria', async () => {
    shapedAndPassing();
    await w.poll();
    const { fullPrompt: prompt } = w.cao.requests[0];
    assert.match(prompt, /Build only the acceptance criteria/); // implement prompt
    assert.match(prompt, /ID: api/);
    assert.match(prompt, /Title: Token refresh endpoint/);
    assert.match(prompt, /AC-1\*\*: A refresh request with a valid token returns a new token/);
    assert.match(prompt, /AC-2\*\*: An expired token is rejected with 401/);
    assert.match(prompt, /AC-3\*\*: The client refreshes silently/);
    assert.match(prompt, /# Spec: token refresh/); // the spec itself
  });

  it('gives the Reviewer {base}...HEAD, the criteria and the review prompt', async () => {
    const shaped = shapedAndPassing();
    await w.poll();
    const { fullPrompt: prompt } = w.cao.requests[1];
    assert.match(prompt, /You are a fresh Reviewer/);
    assert.ok(prompt.includes(`# Diff ${shaped}...HEAD`));
    assert.match(prompt, /export const refresh/); // the diff itself
    assert.match(prompt, /AC-1\*\*: A refresh request/);
    assert.match(prompt, /AC-3\*\*/);
    assert.match(prompt, /GINFLOW_VERDICT/); // the block format
  });

  it('never starts a step that is still running, and reads its result by job id on later polls', async () => {
    w.shape();
    w.cao.queue({ state: 'running' });
    await w.poll();
    await w.poll();
    await w.poll();

    assert.equal(w.cao.requests.length, 1);
    const jobId = w.cao.requests[0].job_id;
    assert.deepEqual(w.cao.gets, [jobId, jobId]);

    w.cao.finish(jobId, reportResult(w.cao.requests[0]));
    w.cao.queue(reviewer('pass'));
    await w.poll();
    assert.equal(w.cao.requests.length, 2);
    assert.equal(w.cao.requests[1].agent, 'ginflow-reviewer');
  });

  it('retries a failed step on a later poll with a new job id', async () => {
    w.shape();
    w.cao.queue({ state: 'error', error_message: 'worker crashed' }, implementer(), reviewer('pass'));
    await w.poll();
    assert.equal(w.cao.requests.length, 1);
    assert.equal(w.prs().length, 0);

    await w.poll();
    const implementerRuns = w.cao.requests.filter((r) => r.agent === 'ginflow-implementer');
    assert.equal(implementerRuns.length, 2);
    assert.notEqual(implementerRuns[0].job_id, implementerRuns[1].job_id);
    assert.equal(w.prs().length, 1);
  });

  it('never uses CAO worktrees or environment variables', async () => {
    shapedAndPassing();
    await w.poll();
    for (const r of w.cao.requests) {
      assert.equal(r.use_worktree, undefined);
      assert.equal(r.env_vars, undefined);
      assert.doesNotMatch(JSON.stringify(r), new RegExp(TOKEN));
    }
  });
});

describe('publishing', () => {
  it('on a pass Review Verdict pushes the Task branch and opens a task PR into the Parent Branch labelled ready_to_merge', async () => {
    const shaped = shapedAndPassing();
    await w.poll();

    const origin = w.originRefs();
    assert.equal(origin['feat/auth-refresh/api'], w.git('rev-parse', 'feat/auth-refresh/api'));
    assert.equal(origin['shape/auth-refresh'], shaped); // the Parent Branch exists on origin so the PR has a base

    const [pr] = w.prs();
    assert.equal(w.prs().length, 1);
    assert.equal(pr.head, 'feat/auth-refresh/api');
    assert.equal(pr.base, 'shape/auth-refresh');
    assert.deepEqual(pr.labels, ['ready_to_merge']);
    assert.equal(pr.draft, false);
    assert.match(pr.title, /Token refresh endpoint/);
    // body from .ginflow/templates/pr_body.md
    assert.match(pr.body, /Task `api` of spec `auth-refresh`/);
    assert.match(pr.body, /AC-1\*\*: A refresh request/);
    assert.match(pr.body, new RegExp(`Reviewed commit: \`${w.git('rev-parse', 'feat/auth-refresh/api')}\``));
    assert.doesNotMatch(pr.body, /\{\{/);
    assert.equal(w.workspaces()[0].tokens.state, 'READY_TO_MERGE');
  });

  it('does not publish for a verdict other than pass', async () => {
    w.shape();
    w.cao.queue(implementer(), reviewer('defects', { defects: ['missing 401 path'] }));
    await w.poll();
    assert.deepEqual(w.prs(), []);
    assert.equal(w.originRefs()['feat/auth-refresh/api'], undefined);
  });

  it('does not publish a reply with no parseable verdict', async () => {
    w.shape();
    w.cao.queue(implementer(), (request) => reportResult(request)); // a verdict only in the reply, none in the verdict file
    await w.poll();
    assert.deepEqual(w.prs(), []);
    assert.equal(w.originRefs()['feat/auth-refresh/api'], undefined);
  });

  it('does not publish a pass that judged another commit', async () => {
    w.shape();
    w.cao.queue(implementer(), reviewer('pass', { commit: 'f'.repeat(40) }));
    await w.poll();
    assert.deepEqual(w.prs(), []);
    assert.equal(w.originRefs()['feat/auth-refresh/api'], undefined);
  });

  it('does not publish a pass that judged another spec revision', async () => {
    w.shape();
    w.cao.queue(implementer(), reviewer('pass', { spec_revision: 'a'.repeat(40) }));
    await w.poll();
    assert.deepEqual(w.prs(), []);
  });

  it('publishes once: later polls neither reopen nor re-run the Task', async () => {
    shapedAndPassing();
    await w.poll();
    await w.poll();
    assert.equal(w.prs().length, 1);
    assert.equal(w.cao.requests.length, 2);
    assert.equal(w.ghCalls().filter(([a, b, , head]) => a === 'pr' && b === 'create' && head === 'feat/auth-refresh/api').length, 1); // the task PR; the Parent PR is #8's
  });
});

describe('credentials and merging', () => {
  it('never makes a gh merge or approve call, and the token reaches only gh', async () => {
    shapedAndPassing();
    await w.poll();
    await w.poll();

    for (const argv of w.ghCalls()) {
      assert.ok(!['merge', 'review', 'approve'].includes(argv[1]), `forbidden gh call: ${argv.join(' ')}`);
      assert.ok(!argv.includes('--approve') && !argv.includes('--merge') && !argv.includes('--auto'));
    }
    for (const call of w.calls()) {
      if (call.tool === 'gh') assert.equal(call.env.GH_TOKEN, TOKEN);
      else assert.deepEqual(call.env, {}, `${call.tool} received a GitHub token`);
    }
    assert.doesNotMatch(JSON.stringify(w.cao.requests), new RegExp(TOKEN));
  });
});

describe('Herdr fallback', () => {
  it('falls back to a plain git worktree when Herdr cannot create worktree workspaces, and still reviews and publishes', async () => {
    w.script('herdr-failures.json', ['worktree create', 'worktree open']);
    shapedAndPassing();
    await w.poll();

    assert.deepEqual(w.worktrees(), [`${w.dirs.repo}/.worktrees/auth-refresh/api`]);
    assert.deepEqual(w.workspaces(), []);
    assert.equal(w.prs().length, 1);
  });
});

describe('plugin packaging', () => {
  it('keeps its non-derivable state under HERDR_PLUGIN_STATE_DIR', async () => {
    const { existsSync } = await import('node:fs');
    shapedAndPassing();
    await w.poll();
    assert.ok(existsSync(`${w.dirs.state}/ginflow-state.json`));
  });
});

describe('step tabs', () => {
  const stepTabs = () => w.stepTabs().map(({ workspace_id, label }) => ({ workspace_id, label }));

  it('runs a step as a tab under CAO\'s name while it runs, renamed to role and attempt once it settles', async () => {
    w.shape();
    w.cao.queue({ state: 'running' });
    await w.poll();
    const [request] = w.cao.requests;
    assert.equal(request.session_name, 'auth-refresh/api');
    assert.equal(request.teardown, false);
    assert.ok(request.timeout > 0);
    const [workspaceId] = Object.keys(JSON.parse(readFileSync(`${w.dirs.fake}/herdr.json`, 'utf8')).workspaces);
    assert.equal(stepTabs().length, 1);
    assert.equal(stepTabs()[0].workspace_id, workspaceId);
    assert.match(stepTabs()[0].label, /^ginflow-implementer-[0-9a-f]{4}$/);

    w.cao.finish(request.job_id, { state: 'completed', last_message: 'done' });
    w.cao.queue(reviewer('pass'));
    implementer()(request);
    await w.poll();
    assert.deepEqual(stepTabs().map((t) => t.label), ['implementer #1', 'reviewer #1']);
  });

  it('names a later step of the same role after its attempt', async () => {
    w.shape();
    w.cao.queue(implementer(), reviewer('fail', { defects: [{ id: 'D1', severity: 'major', description: 'x' }] }), implementer('src/more.js'), reviewer('pass'));
    await w.poll();
    assert.deepEqual(stepTabs().map((t) => t.label), ['implementer #2', 'reviewer #2']); // the latest tab per role stays
    assert.equal(w.calls('herdr').filter((c) => c.argv[0] === 'tab' && c.argv[1] === 'close').length, 2);
  });

  it('keeps a settled step\'s tab, and closes it only when the same role\'s next step starts', async () => {
    w.shape();
    w.cao.queue(implementer(), reviewer('fail', { defects: [{ id: 'D1', severity: 'major', description: 'x' }] }), { state: 'running' });
    await w.poll();
    assert.deepEqual(stepTabs().map((t) => t.label.replace(/-[0-9a-f]{4}$/, '')), ['reviewer #1', 'ginflow-implementer']); // implementer #1 closed as #2 began; reviewer #1 stays
    assert.equal(w.calls('herdr').filter((c) => c.argv[0] === 'tab' && c.argv[1] === 'close').length, 1);
  });

  it('finds a tab that Herdr shows only after the first Poll, then renames it and closes it before the next step of the role', async () => {
    w.shape();
    const file = `${w.dirs.fake}/herdr.json`;
    let late; // CAO's tab appears after the submit grace: hide it from the first Poll
    w.cao.queue((request) => {
      const state = JSON.parse(readFileSync(file, 'utf8'));
      late = state.tabs.pop();
      writeFileSync(file, JSON.stringify(state));
      return { state: 'running' };
    });
    await w.poll();
    assert.deepEqual(stepTabs(), []);
    const state = JSON.parse(readFileSync(file, 'utf8'));
    state.tabs.push({ ...late, tab_id: 'operator', label: 'ginflow-implementer-notes' }, late);
    writeFileSync(`${w.dirs.state}/requests.jsonl`, JSON.stringify({ action: 'rerun', task: 'auth-refresh/api' }) + '\n');
    writeFileSync(file, JSON.stringify(state));

    const [request] = w.cao.requests;
    w.cao.finish(request.job_id, { state: 'completed', last_message: 'done' });
    w.cao.queue(reviewer('fail', { defects: [{ id: 'D1', severity: 'major', description: 'x' }] }), implementer('src/more.js'), reviewer('pass'));
    implementer()(request);
    await w.poll();
    assert.deepEqual(stepTabs().map((t) => t.label), ['ginflow-implementer-notes', 'implementer #2', 'reviewer #2']); // #1 was found, renamed, then closed
  });

  it('closes the tab of a step that errored before the role\'s next step', async () => {
    w.shape();
    w.cao.queue({ state: 'error', error_message: 'agent crashed' });
    await w.poll();
    assert.deepEqual(stepTabs().map((t) => t.label), ['implementer #1']);
    w.cao.queue({ state: 'running' });
    await w.poll();
    assert.equal(w.cao.requests.length, 2);
    assert.equal(stepTabs().length, 1);
    assert.match(stepTabs()[0].label, /^ginflow-implementer-[0-9a-f]{4}$/); // the new step's tab, not #1
  });

  it('closes every agent tab when the Task merges', async () => {
    shapedAndPassing();
    await w.poll();
    assert.equal(stepTabs().length, 2);
    w.mergeOnGithub(w.prs()[0].number);
    await w.poll();
    assert.deepEqual(w.workspaces(), []);
    assert.deepEqual(stepTabs(), []);
  });

  it('does not fail the Poll or move the Task when a tab cannot be closed, or its id is lost', async () => {
    w.shape();
    w.cao.queue(implementer(), reviewer('fail', { defects: [{ id: 'D1', severity: 'major', description: 'x' }] }), implementer('src/more.js'), reviewer('pass'));
    w.script('herdr-failures.json', ['tab close']);
    const { code } = await w.poll();
    assert.equal(code, 0);
    assert.equal(w.prs().length, 1);
    assert.equal(w.workspaces()[0].tokens.state, 'READY_TO_MERGE');
  });

  // The Implementer's run changes Herdr's workspaces, so the check before the Reviewer's step sees them.
  const meddling = (change) => (request) => {
    const file = `${w.dirs.fake}/herdr.json`;
    const state = JSON.parse(readFileSync(file, 'utf8'));
    change(state);
    writeFileSync(file, JSON.stringify(state));
    return implementer()(request);
  };
  const reviewerRequest = async (change) => {
    w.shape();
    w.cao.queue(meddling(change), reviewer('pass'));
    await w.poll();
    assert.equal(w.cao.requests.length, 2);
    assert.equal(w.prs().length, 1);
    return w.cao.requests[1];
  };
  const own = (state) => Object.values(state.workspaces).find((ws) => ws.label === 'auth-refresh/api');

  it('sends no session name when two workspaces carry the Task\'s label', async () => {
    const request = await reviewerRequest((state) => (state.workspaces.w99 = { path: '/elsewhere', label: 'auth-refresh/api', tokens: {} }));
    assert.equal(request.session_name, undefined);
    assert.equal(request.teardown, true);
  });

  it('sends no session name when no workspace carries the Task\'s label', async () => {
    const request = await reviewerRequest((state) => (own(state).label = 'renamed'));
    assert.equal(request.session_name, undefined);
    assert.equal(request.teardown, true);
  });

  it('sends no session name when the one workspace with the label is not the Task\'s own', async () => {
    const request = await reviewerRequest((state) => {
      own(state).label = 'renamed';
      state.workspaces.w99 = { path: '/elsewhere', label: 'auth-refresh/api', tokens: {} };
    });
    assert.equal(request.session_name, undefined);
    assert.equal(request.teardown, true);
  });

  it('sends no session name when Herdr refuses to open the Task Workspace, and the Task still completes', async () => {
    w.shape();
    w.script('herdr-failures.json', ['worktree create', 'worktree open']);
    w.cao.queue(implementer(), reviewer('pass'));
    await w.poll();
    assert.equal(w.cao.requests.length, 2);
    for (const request of w.cao.requests) {
      assert.equal(request.session_name, undefined);
      assert.equal(request.teardown, true);
    }
    assert.equal(w.prs().length, 1);
    assert.deepEqual(stepTabs(), []);
  });
});

for (const result of [{ status: 'done' }, { status: 'question', summary: {} }]) {
  it(`retries a malformed ${result.status} result without advancing or blocking`, async () => {
    w.shape();
    w.cao.queue((request) => {
      implementer()(request);
      writeFileSync(`${stepDirOf(request)}/result.json`, JSON.stringify(result));
      return { state: 'completed' };
    });
    await w.poll();
    assert.equal(w.stateFile().tasks['auth-refresh/api'].phase, 'implement');
    assert.equal(w.cao.requests.length, 1);
    assert.equal(w.inboxMessages().length, 0);
  });
}
