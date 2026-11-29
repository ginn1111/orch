// Behavior fixes from the final review. Mocked seam only; assertions on what is visible from outside: origin refs, PRs, CAO requests,
// Inbox messages, Herdr state, and the git invocations a `git` shim on PATH records (the real git still runs).
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { CHOICES } from '../src/inbox.js';
import { createWorld, implementer, reportResult, reviewer, specText, TOKEN } from '../testkit/world.js';

let w;
beforeEach(async () => {
  w = await createWorld();
});
afterEach(async () => {
  await w.close();
});

const API = 'feat/auth-refresh/api';
const A = 'feat/auth-refresh/a';
const B = 'feat/auth-refresh/b';
const C = 'feat/auth-refresh/c';
const SPEC = 'docs/shaped/auth-refresh.md';
const agents = () => w.cao.requests.map((r) => r.agent.replace('ginflow-', ''));
const workspaceOf = (id) => w.workspaces().find((ws) => ws.label === `auth-refresh/${id}`);
const prFor = (head) => w.prs().find((pr) => pr.head === head);
const commitIn = (dir, file, content, message = 'work') => {
  mkdirSync(join(dir, dirname(file)), { recursive: true });
  writeFileSync(join(dir, file), content);
  execFileSync('git', ['-C', dir, 'add', '-A']);
  execFileSync('git', ['-C', dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', message]);
};
const writer = (file, content) => (request) => {
  commitIn(request.working_directory, file, content, 'Implement task');
  return reportResult(request);
};

/** A `git` first on PATH that logs `$GH_TOKEN|args` to $FAKE_DIR/git.log, fails `push` while $FAKE_DIR/git-fail exists, then runs the real git. */
const gitShim = () => {
  const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const dir = join(w.dirs.fake, 'shim');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'git'), `#!/bin/sh\nprintf '%s|%s\\n' "$GH_TOKEN" "$*" >> "$FAKE_DIR/git.log"\ncase " $* " in *" push "*) [ -e "$FAKE_DIR/git-fail" ] && { echo 'push refused' >&2; exit 1; };; esac\nexec ${real} "$@"\n`);
  chmodSync(join(dir, 'git'), 0o755);
  return { PATH: `${dir}:${w.dirs.bin}:${process.env.PATH}` };
};
const gitLog = () => (existsSync(join(w.dirs.fake, 'git.log')) ? readFileSync(join(w.dirs.fake, 'git.log'), 'utf8').split('\n').filter(Boolean) : []);

describe('publishing', () => {
  it('pushes the commit that was reviewed, not a newer branch tip', async () => {
    w.shape();
    let reviewed;
    const lateCommit = (request) => {
      reviewed = execFileSync('git', ['-C', request.working_directory, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
      const reply = reviewer('pass')(request);
      commitIn(request.working_directory, 'src/late.js', 'unreviewed\n'); // the human attached and committed while the review ran
      return reply;
    };
    w.cao.queue(implementer(), lateCommit);
    await w.poll();

    assert.equal(w.originRefs()[API], reviewed);
    assert.notEqual(w.git('rev-parse', API), reviewed);
    assert.equal(w.prs().length, 1);
  });

  it('uses the bot credentials for every push and fetch, and the token only for those', async () => {
    w.shape();
    w.cao.queue(implementer(), reviewer('pass'));
    await w.poll({ extraEnv: gitShim() });

    const lines = gitLog();
    const network = lines.filter((l) => / (push|fetch) /.test(l));
    assert.ok(network.length >= 2, 'the poll pushed and fetched');
    for (const l of network) {
      assert.ok(l.startsWith(`${TOKEN}|`), `token env on: ${l}`);
      assert.ok(l.includes('-c credential.helper= -c credential.helper=!gh auth git-credential'), `bot credential helper on: ${l}`);
    }
    for (const l of lines.filter((x) => !/ (push|fetch) /.test(x))) assert.ok(l.startsWith('|'), `no token for: ${l}`);
  });

  it('does not run the Reviewer again when publishing failed after a pass', async () => {
    w.shape();
    w.cao.queue(implementer(), reviewer('pass'));
    writeFileSync(join(w.dirs.fake, 'git-fail'), '');
    await w.poll({ extraEnv: gitShim() });
    assert.deepEqual(w.prs(), []);

    execFileSync('rm', [join(w.dirs.fake, 'git-fail')]);
    await w.poll({ extraEnv: gitShim() });

    assert.deepEqual(agents(), ['implementer', 'reviewer']);
    assert.equal(w.prs().length, 1);
    assert.equal(w.originRefs()[API], w.git('rev-parse', API));
  });
});

describe('the poll lock', () => {
  const stateModule = new URL('../src/state.js', import.meta.url).href;
  const contender = (dir) =>
    new Promise((resolve) => {
      const code = `import { acquireLock } from '${stateModule}'; const unlock = acquireLock(${JSON.stringify(dir)}); console.log(unlock ? 'won' : 'lost'); if (unlock) { await new Promise((r) => setTimeout(r, 1500)); unlock(); }`;
      const child = spawn('node', ['--input-type=module', '-e', code]);
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      child.on('close', () => resolve(out.trim()));
    });

  it('lets exactly one of several simultaneous pollers run', async () => {
    const results = await Promise.all(Array.from({ length: 8 }, () => contender(w.dirs.state)));
    assert.equal(results.filter((r) => r === 'won').length, 1, results.join());
  });

  it('lets exactly one poller take over the lock of a dead poll', async () => {
    writeFileSync(join(w.dirs.state, 'poll.lock'), '2147483646');
    const results = await Promise.all(Array.from({ length: 8 }, () => contender(w.dirs.state)));
    assert.equal(results.filter((r) => r === 'won').length, 1, results.join());
  });

  it('takes over an empty lock file left by a poller that died before writing its pid', async () => {
    writeFileSync(join(w.dirs.state, 'poll.lock'), '');
    assert.equal(await contender(w.dirs.state), 'won');
  });
});

describe('handoff', () => {
  it('does not hand off a spec that was set to completed on its Parent Branch', async () => {
    w.shape();
    w.commit('shape/auth-refresh', SPEC, readFileSync(`${w.dirs.repo}/${SPEC}`, 'utf8').replace('status: shaped', 'status: completed'), 'Complete');
    await w.poll();
    assert.equal(w.cao.requests.length, 0);
    assert.deepEqual(w.branches().filter((b) => b.startsWith('feat/')), []);
  });
});

describe('re-running a Task', () => {
  it('is refused while a worker step is running, and applies once it has finished', async () => {
    w.shape();
    w.cao.queue(writer('src/api.js', 'v1\n'), { state: 'running' });
    await w.poll();
    const id = Object.entries(JSON.parse(readFileSync(`${w.dirs.fake}/herdr.json`, 'utf8')).workspaces).find(([, ws]) => ws.label === 'auth-refresh/api')[0];

    const refused = await w.action('rerun', { HERDR_WORKSPACE_ID: id });
    assert.notEqual(refused.code, 0);

    w.cao.finish(w.cao.requests.at(-1).job_id, reviewer('pass')({ ...w.cao.requests.at(-1), working_directory: `${w.dirs.repo}/.worktrees/auth-refresh/api` }));
    await w.poll();
    assert.equal(w.prs().length, 1);
    assert.deepEqual(agents(), ['implementer', 'reviewer']);
  });
});

/** Blocks the one Task with the three standard choices and has the Decision Maker answer. */
async function blockedAndAnswered(choice) {
  w.shape();
  w.cao.queue(implementer(), reviewer('escalate', { decision_boundaries: [] }));
  await w.poll();
  w.answer('msg_1', [choice]);
}

describe('a Scribe that cannot record the decision', () => {
  it('is tried a bounded number of times, then the Task is a Blocked Run again', async () => {
    await blockedAndAnswered(CHOICES.narrow);
    w.cao.queue((request) => reportResult(request), (request) => reportResult(request), (request) => reportResult(request));
    for (let i = 0; i < 5; i++) await w.poll();

    assert.equal(agents().filter((a) => a === 'scribe').length, 3);
    assert.equal(w.inboxMessages().length, 2);
    assert.equal(workspaceOf('api').tokens.state, 'NEED_DECISION');
    assert.deepEqual(w.prs(), []);
  });
});

describe('a conflict between the dependencies, once decided', () => {
  const joined = specText({ tasks: [{ id: 'a', title: 'Refresh endpoint', acceptance: ['AC-1'] }, { id: 'b', title: 'Token store', acceptance: ['AC-2'] }, { id: 'c', title: 'Silent client refresh', dependsOn: ['a', 'b'], acceptance: ['AC-3'] }] });
  const cWorktree = () => `${w.dirs.repo}/.worktrees/auth-refresh/c`;
  const conflicted = async () => {
    w.shape({ text: joined });
    w.cao.queue(writer('src/token.js', 'memory\n'), reviewer('pass'), writer('src/token.js', 'disk\n'), reviewer('pass'));
    await w.poll();
    assert.equal(workspaceOf('c').tokens.state, 'NEED_DECISION');
  };

  it('narrowing never lets the Task publish without the other dependency: it is blocked again while they conflict', async () => {
    await conflicted();
    w.answer('msg_1', [CHOICES.narrow]);
    const scribe = (request) => {
      commitIn(request.working_directory, SPEC, `${readFileSync(join(request.working_directory, SPEC), 'utf8')}\n## Decisions\n\n- Narrowed.\n`, 'Record decision');
      return reportResult(request);
    };
    w.cao.queue(scribe, writer('src/c.js', 'c\n'), reviewer('pass'));
    await w.poll();
    await w.poll();

    assert.equal(prFor(C), undefined);
    assert.equal(w.originRefs()[C], undefined);
    assert.equal(workspaceOf('c').tokens.state, 'NEED_DECISION');
  });

  it('a manual resolution that merges every dependency is the Task base, and the Task publishes with both', async () => {
    await conflicted();
    w.answer('msg_1', [CHOICES.manual]);
    await w.poll();
    const dir = cWorktree();
    assert.throws(() => execFileSync('git', ['-C', dir, '-c', 'user.name=H', '-c', 'user.email=h@example.com', 'merge', '--no-ff', '-m', 'Merge b', B], { stdio: 'pipe' }));
    writeFileSync(join(dir, 'src/token.js'), 'memory+disk\n');
    execFileSync('git', ['-C', dir, 'add', '-A']);
    execFileSync('git', ['-C', dir, '-c', 'user.name=H', '-c', 'user.email=h@example.com', 'commit', '-q', '-m', 'Merge b']);
    w.cao.queue(reviewer('pass'));
    await w.poll(); // the human commit is noticed and the base refreshed
    await w.poll();

    assert.equal(prFor(C).base, 'shape/auth-refresh');
    assert.equal(w.git('show', `${C}:src/token.js`), 'memory+disk');
    assert.equal(execFileSync('git', ['-C', w.dirs.repo, 'merge-base', '--is-ancestor', B, C]).length, 0);
  });
});

describe('step files and kept tabs', () => {
  const worktree = () => `${w.dirs.repo}/.worktrees/auth-refresh/api`;
  const state = () => workspaceOf('api').tokens.state;

  it('never puts a step file in the Task branch, even after the Implementer stages everything', async () => {
    w.shape();
    w.cao.queue(implementer(), reviewer('pass'));
    await w.poll();
    await w.poll();

    const files = w.git('ls-tree', '-r', '--name-only', API).split('\n');
    assert.ok(files.includes('src/refresh.js'));
    for (const name of ['prompt.md', 'result.json', 'verdict']) assert.ok(!files.some((f) => f.split('/').pop() === name), `${name} is in the Task branch`);
  });

  it('hands a 200 000-character prompt to the agent through prompt.md while the CAO request stays short', async () => {
    w.shape({ text: `${specText({ tasks: [{ id: 'api', title: 'Token refresh endpoint', acceptance: ['AC-1', 'AC-2', 'AC-3'] }] })}\n${'x'.repeat(200_000)}\n` });
    w.cao.queue(implementer());
    await w.poll();

    const request = w.cao.requests[0];
    assert.ok(request.fullPrompt.length > 200_000);
    assert.ok(request.prompt.length < 2_000);
  });

  it('a commit made by hand in a kept tab\'s worktree changes no phase and starts no review', async () => {
    w.shape();
    w.cao.queue(implementer(), reviewer('pass'));
    await w.poll();
    await w.poll();
    assert.equal(state(), 'READY_TO_MERGE');
    const requests = w.cao.requests.length;

    commitIn(worktree(), 'src/by-hand.js', 'hand\n', 'Typed in the tab');
    await w.poll();

    assert.equal(state(), 'READY_TO_MERGE');
    assert.equal(w.cao.requests.length, requests);
  });

  it('a commit made by hand while the Implementer still runs changes no phase and starts no review', async () => {
    w.shape();
    w.cao.queue({ state: 'running' });
    await w.poll();
    assert.equal(state(), 'EXECUTING');

    commitIn(worktree(), 'src/by-hand.js', 'hand\n', 'Typed in the tab');
    await w.poll();

    assert.equal(state(), 'EXECUTING');
    assert.deepEqual(agents(), ['implementer']);
  });
});
