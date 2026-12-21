// The mocked test seam. `createWorld()` builds, in a temp directory:
//   - a Git repository with a local bare `origin` (pushes are real), the repository's real `.ginflow/` protocol files, and a shaped spec;
//   - fake `gh`, `herdr` and `plannotator` executables first on PATH, all recording their calls;
//   - a fake CAO HTTP server.
// `world.poll()` runs ONE poll of the watcher as a real process. Tests then read only what is visible from outside:
// branches, worktrees, origin refs, CAO requests, Herdr workspaces, PRs, Inbox calls.
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeCao } from './fake-cao.js';

const here = dirname(fileURLToPath(import.meta.url));
const pluginRoot = join(here, '..');
const repoRoot = join(pluginRoot, '..');
export const TOKEN = 'ghp_test_secret_token';

export const specText = ({ slug = 'auth-refresh', status = 'shaped', tasks } = {}) => `---
slug: ${slug}
status: ${status}
followup_count: 0
tasks:
${(tasks ?? [{ id: 'api', title: 'Token refresh endpoint', acceptance: ['AC-1', 'AC-2'] }, { id: 'client', title: 'Silent client refresh', dependsOn: ['api'], acceptance: ['AC-3'] }])
  .map((t) => `  - id: ${t.id}\n    title: ${t.title}${t.dependsOn ? `\n    depends_on: [${t.dependsOn.join(', ')}]` : ''}\n    acceptance: [${t.acceptance.join(', ')}]`)
  .join('\n')}
---

# Spec: token refresh

## Acceptance criteria

- **AC-1**: A refresh request with a valid token returns a new token.
- **AC-2**: An expired token is rejected with 401.
- **AC-3**: The client refreshes silently.
`;

/** What `shape()` commits by default: one Task owning every criterion, so a Task never waits on another. Dependencies: pass `specText({ tasks })`. */
const ONE_TASK_SPEC = specText({ tasks: [{ id: 'api', title: 'Token refresh endpoint', acceptance: ['AC-1', 'AC-2', 'AC-3'] }] });

export async function createWorld() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ginflow-')));
  // `config`: an empty global config directory, so the suite never reads the operator's real `~/.config/gorch`.
  const dirs = { origin: join(root, 'origin.git'), repo: join(root, 'repo'), fake: join(root, 'fake'), bin: join(root, 'bin'), state: join(root, 'state'), config: join(root, 'config') };
  for (const d of [dirs.fake, dirs.bin, dirs.state, dirs.config]) mkdirSync(d, { recursive: true });

  const git = (...args) => execFileSync('git', ['-C', dirs.repo, ...args], { encoding: 'utf8', env: gitEnv }).trim();
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.com' };

  execFileSync('git', ['init', '--bare', '-q', '-b', 'main', dirs.origin], { env: gitEnv });
  execFileSync('git', ['init', '-q', '-b', 'main', dirs.repo], { env: gitEnv });
  git('remote', 'add', 'origin', dirs.origin);
  cpSync(join(repoRoot, '.ginflow'), join(dirs.repo, '.ginflow'), { recursive: true, filter: (src) => !src.endsWith('.env.local') });
  writeFileSync(join(dirs.repo, 'README.md'), '# target repo\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'initial');
  git('push', '-q', 'origin', 'main');

  for (const tool of ['gh', 'herdr', 'plannotator']) {
    const path = join(dirs.bin, tool);
    writeFileSync(path, `#!/bin/sh\nexec node ${join(here, 'fakes', `${tool}.js`)} "$@"\n`);
    chmodSync(path, 0o755);
  }
  const cao = await startFakeCao(dirs.fake);

  const readFake = (name, fallback) => {
    try {
      return JSON.parse(readFileSync(join(dirs.fake, name), 'utf8'));
    } catch {
      return fallback;
    }
  };

  const world = {
    dirs,
    cao,
    git,
    gitEnv,
    /** Create `branch` from main and commit a spec on it. Returns the shaped commit. */
    shape({ branch = 'shape/auth-refresh', text = ONE_TASK_SPEC, path = 'docs/shaped/auth-refresh.md', message = 'Shape: auth refresh' } = {}) {
      git('checkout', '-q', '-B', branch, 'main');
      mkdirSync(dirname(join(dirs.repo, path)), { recursive: true });
      writeFileSync(join(dirs.repo, path), text);
      git('add', '-A');
      git('commit', '-q', '-m', message);
      return git('rev-parse', 'HEAD');
    },
    commit(branch, file, content = 'x\n', message = `edit ${file}`) {
      git('checkout', '-q', branch);
      mkdirSync(dirname(join(dirs.repo, file)), { recursive: true });
      writeFileSync(join(dirs.repo, file), content);
      git('add', '-A');
      git('commit', '-q', '-m', message);
      return git('rev-parse', 'HEAD');
    },
    /** Run one poll of the watcher as a real process. */
    poll({ extraEnv = {} } = {}) {
      // The suite must never reach the developer's real Herdr or GitHub: drop every ambient HERDR_*/token variable
      // and point the plugin at the fakes explicitly.
      const ambient = Object.fromEntries(Object.entries(gitEnv).filter(([k]) => !/^(HERDR_|GH_|GITHUB_|GINFLOW_|GORCH_)/.test(k)));
      const env = {
        ...ambient,
        GORCH_CONFIG_DIR: dirs.config,
        HERDR_BIN_PATH: join(dirs.bin, 'herdr'),
        PATH: `${dirs.bin}:${process.env.PATH}`,
        FAKE_DIR: dirs.fake,
        GINFLOW_REPO: dirs.repo,
        HERDR_PLUGIN_STATE_DIR: dirs.state,
        GINFLOW_CAO_URL: cao.url,
        GINFLOW_GITHUB_TOKEN: TOKEN,
        GINFLOW_SUBMIT_GRACE_MS: '120000', // never reached: a held step ends the grace through hold-hook.js, every other POST settles on its own
        ...extraEnv,
      };
      return new Promise((resolve, reject) => {
        const child = spawn('node', ['--import', join(here, 'hold-hook.js'), join(pluginRoot, 'bin', 'watcher.js'), 'poll'], { cwd: root, env });
        let output = '';
        child.stdout.on('data', (d) => (output += d));
        child.stderr.on('data', (d) => (output += d));
        child.on('error', reject);
        child.on('close', (code) => resolve({ code, output }));
      });
    },
    /** Invoke a plugin action as a real process, as Herdr does from a keybinding: `await world.action('attach', { HERDR_WORKSPACE_ID })`. */
    action(name, extraEnv = {}, args = []) {
      const ambient = Object.fromEntries(Object.entries(gitEnv).filter(([k]) => !/^(HERDR_|GH_|GITHUB_|GINFLOW_|GORCH_)/.test(k)));
      const env = { ...ambient, GORCH_CONFIG_DIR: dirs.config, HERDR_BIN_PATH: join(dirs.bin, 'herdr'), PATH: `${dirs.bin}:${process.env.PATH}`, FAKE_DIR: dirs.fake, GINFLOW_REPO: dirs.repo, HERDR_PLUGIN_STATE_DIR: dirs.state, ...extraEnv };
      return new Promise((resolve, reject) => {
        const child = spawn('node', [join(pluginRoot, 'bin', `${name}.js`), ...args], { cwd: root, env });
        let output = '';
        child.stdout.on('data', (d) => (output += d));
        child.stderr.on('data', (d) => (output += d));
        child.on('error', reject);
        child.on('close', (code) => resolve({ code, output }));
      });
    },
    script: (name, value) => writeFileSync(join(dirs.fake, name), JSON.stringify(value)),

    // What is visible from outside.
    calls: (tool) => readFileSync(join(dirs.fake, 'calls.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((c) => !tool || c.tool === tool),
    branches: () => git('for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n').filter(Boolean),
    originRefs: () => Object.fromEntries(execFileSync('git', ['-C', dirs.origin, 'for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads'], { encoding: 'utf8', env: gitEnv }).split('\n').filter(Boolean).map((l) => l.split(' '))),
    worktrees: () => git('worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice(9)).filter((p) => p !== dirs.repo),
    /** Task (and rejection) workspaces; the spec's Parent PR workspace is `parentWorkspace()`. */
    workspaces: () => Object.values(readFake('herdr.json', { workspaces: {} }).workspaces).filter((ws) => !/^PARENT_PR_/.test(ws.tokens?.state ?? '')),
    /** The Herdr workspace showing the spec's Parent PR state, or undefined. */
    parentWorkspace: () => Object.values(readFake('herdr.json', { workspaces: {} }).workspaces).find((ws) => /^PARENT_PR_/.test(ws.tokens?.state ?? '')),
    notifications: () => readFake('herdr.json', { notifications: [] }).notifications ?? [],
    /** Task PRs (heads `feat/...`); the spec's Parent PR is `parentPrs()`. */
    prs: () => readFake('gh.json', { prs: [] }).prs.filter((pr) => pr.head.startsWith('feat/')),
    /** PRs from a Parent Branch (any head that is not a task branch). */
    parentPrs: () => readFake('gh.json', { prs: [] }).prs.filter((pr) => !pr.head.startsWith('feat/')),
    /** A human merges a task PR on GitHub. `mergeCommit` and `headOid` are what `gh pr view` then reports. */
    mergePr(number, { mergeCommit, headOid } = {}) {
      const gh = readFake('gh.json', { prs: [] });
      Object.assign(gh.prs.find((pr) => pr.number === number), { state: 'merged', mergeCommit, headOid });
      writeFileSync(join(dirs.fake, 'gh.json'), JSON.stringify(gh));
    },
    /**
     * A human merges a task PR on GitHub for real, as GitHub's button does with `method`: `merge` (`--no-ff`), `squash` (one new commit) or
     * `rebase` (the head's commits replayed onto the base). Origin's branch moves; the operator's local branches do not.
     */
    mergeOnGithub(number, { method = 'merge' } = {}) {
      const pr = readFake('gh.json', { prs: [] }).prs.find((p) => p.number === number);
      const clone = join(root, `merge-${number}`);
      const run = (...args) => execFileSync('git', ['-C', clone, ...args], { encoding: 'utf8', env: gitEnv }).trim();
      execFileSync('git', ['clone', '-q', dirs.origin, clone], { env: gitEnv });
      run('checkout', '-q', pr.base);
      const headOid = run('rev-parse', `origin/${pr.head}`);
      if (method === 'squash') {
        run('merge', '-q', '--squash', `origin/${pr.head}`);
        run('commit', '-q', '-m', `${pr.title} (#${number})`);
      } else if (method === 'rebase') {
        // GitHub rewrites every commit (new committer) even when the base has not moved.
        run('checkout', '-q', '-B', 'rebased', `origin/${pr.head}`);
        execFileSync('git', ['-C', clone, 'rebase', '-q', '--force-rebase', '--onto', pr.base, run('merge-base', pr.base, `origin/${pr.head}`)], { env: { ...gitEnv, GIT_COMMITTER_NAME: 'GitHub', GIT_COMMITTER_EMAIL: 'noreply@github.com' } });
        run('checkout', '-q', pr.base);
        run('merge', '-q', '--ff-only', 'rebased');
      } else run('merge', '-q', '--no-ff', '-m', `Merge PR #${number}`, `origin/${pr.head}`);
      const mergeCommit = run('rev-parse', 'HEAD');
      run('push', '-q', 'origin', pr.base);
      rmSync(clone, { recursive: true, force: true });
      world.mergePr(number, { mergeCommit, headOid });
    },
    inboxCalls: () => world.calls('plannotator'),
    /** Messages the Inbox holds (one per idempotency key). */
    inboxMessages: () => readFake('inbox.json', { messages: [] }).messages,
    ghCalls: () => world.calls('gh').map((c) => c.argv),
    /** Terminals (Herdr tabs) opened in a worktree: `{ workspace_id, cwd, label }`. */
    tabs: () => (readFake('herdr.json', { tabs: [] }).tabs ?? []).filter((t) => t.cwd && !t.root),
    /** Agent tabs CAO opened for steps: `{ tab_id, workspace_id, label }`. */
    stepTabs: () => (readFake('herdr.json', { tabs: [] }).tabs ?? []).filter((t) => !t.cwd),
    /** Tabs of the workspace labelled `label`, in order. */
    tabsOf(label) {
      const herdr = readFake('herdr.json', { tabs: [], workspaces: {} });
      const [id] = Object.entries(herdr.workspaces).find(([, ws]) => ws.label === label) ?? [];
      return (herdr.tabs ?? []).filter((t) => t.workspace_id === id);
    },
    /** The plugin's state file, as parsed. */
    stateFile: () => JSON.parse(readFileSync(join(dirs.state, 'ginflow-state.json'), 'utf8')),
    /** A Task Workspace's first tab, the status pane: `{ label, text }`. `text` is what its command shows now (run once, without the watch loop). */
    statusPane(workspaceLabel) {
      const herdr = readFake('herdr.json', { tabs: [], workspaces: {} });
      const [id] = Object.entries(herdr.workspaces).find(([, ws]) => ws.label === workspaceLabel) ?? [];
      const tab = (herdr.tabs ?? []).find((t) => t.workspace_id === id && t.root);
      if (!tab?.command) return undefined;
      return { label: tab.label, text: execFileSync('sh', ['-c', tab.command.replace(/ --watch$/, '')], { encoding: 'utf8', env: { ...process.env, ...gitEnv } }) };
    },
    /** Threads the plugin resolved in the Inbox. */
    resolvedThreads: () => readFake('inbox.json', { resolved: [] }).resolved ?? [],
    /**
     * The Decision Maker answers the question(s) of an Inbox message in the window: one entry per question, a choice label,
     * `{ text }` or `{ skipped: true }`. `sent: false` leaves it picked but not sent (the Send button not pressed).
     */
    answer(messageId, answers, { sent = true } = {}) {
      const inbox = readFake('inbox.json', { messages: [] });
      const message = inbox.messages.find((m) => m.id === messageId);
      message.questions.forEach((q, i) => {
        const a = answers[i];
        if (a === undefined) return;
        q.answer = typeof a === 'string' ? { selected: [a] } : a.skipped ? { selected: [], skipped: true } : { selected: [], text: a.text };
        q.state = sent ? 'sent' : 'picked';
      });
      writeFileSync(join(dirs.fake, 'inbox.json'), JSON.stringify(inbox));
    },

    async close() {
      await cao.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
  return world;
}

/** What every player replies: CAO 2.5.5 cannot read omp 19.2's replies, and gorch must never depend on `last_message`. */
export const NO_RESPONSE = { state: 'completed', last_message: '[NO RESPONSE: the agent produced no readable reply]' };

/** The step directory a prompt names on its first line (`GINFLOW_STEP_DIR: <abs path>`), as a real agent reads it. */
export const stepDirOf = (request) => request.prompt.split('\n', 1)[0].match(/^GINFLOW_STEP_DIR: (.+)$/)[1];

/** Write the step's `result.json`, as every role does; `skipResult: true` plays a worker that forgets it. */
export const reportResult = (request, { status = 'done', summary = 'Done.', skipResult = false } = {}) => {
  if (!skipResult) writeFileSync(join(stepDirOf(request), 'result.json'), JSON.stringify({ status, summary }));
  return NO_RESPONSE;
};

/** An agent run that behaves like an Implementer: commits a file in the Task's worktree, then writes result.json (the reply is useless). */
export const implementer = (file = 'src/refresh.js', result = {}) => (request) => {
  const dir = request.working_directory;
  mkdirSync(join(dir, dirname(file)), { recursive: true });
  writeFileSync(join(dir, file), 'export const refresh = () => {};\n');
  execFileSync('git', ['-C', dir, 'add', '-A']);
  execFileSync('git', ['-C', dir, '-c', 'user.name=Impl', '-c', 'user.email=i@example.com', 'commit', '-q', '-m', 'Implement task']);
  return reportResult(request, result);
};

/** An agent run that behaves like a Reviewer: judges the worktree's HEAD and the spec revision in its prompt, writes the verdict and result.json. */
export const reviewer = (verdict = 'pass', overrides = {}, result = {}) => (request) => {
  const commit = execFileSync('git', ['-C', request.working_directory, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const specRevision = request.fullPrompt.match(/"spec_revision": "([0-9a-f]+)"/)[1];
  const block = { verdict, commit, spec_revision: specRevision, defects: [], decision_boundaries: [], ...overrides };
  writeFileSync(join(stepDirOf(request), 'verdict'), `Looks fine.\n<<<GINFLOW_VERDICT\n${JSON.stringify(block)}\nGINFLOW_VERDICT>>>`);
  return reportResult(request, result);
};
