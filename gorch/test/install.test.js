// The installer's steps (`src/install.js`) and the global role config's merge into the protocol (`src/protocol.js`).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { PROJECT_FILE, readProjectFile } from '../src/config.js';
import { checkTools, copyMissing, ensureIgnored, envLocalAdditions, herdrLinkDecision, linkSkill, skillDirs, writeEnvLocal } from '../src/install.js';
import { loadProtocol } from '../src/protocol.js';

const temp = () => mkdtempSync(join(tmpdir(), 'gorch-install-'));
const put = (root, rel, text) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
};
const gitRepo = () => {
  const repo = temp();
  execFileSync('git', ['init', '-q', repo]);
  mkdirSync(join(repo, '.ginflow'));
  return repo;
};

describe('copyMissing', () => {
  it('copies only missing files, keeps the operator\'s, and never copies the project file', () => {
    const from = temp();
    const to = temp();
    put(from, 'prompts/implement.md', 'implement');
    put(from, 'prompts/review.md', 'review');
    put(from, 'templates/shaped.md', 'shaped');
    put(from, '.env.local', 'GINFLOW_GITHUB_TOKEN=secret');
    put(to, 'prompts/implement.md', 'implement');
    put(to, 'prompts/review.md', 'my own review prompt');

    const result = copyMissing(from, to, ['prompts', 'templates', '.env.local']);

    assert.deepEqual(result, { copied: ['templates/shaped.md'], same: ['prompts/implement.md'], differs: ['prompts/review.md'] });
    assert.equal(readFileSync(join(to, 'prompts/review.md'), 'utf8'), 'my own review prompt');
    assert.equal(readFileSync(join(to, 'templates/shaped.md'), 'utf8'), 'shaped');
    assert.equal(existsSync(join(to, '.env.local')), false);
  });
});

describe('the project file', () => {
  it('keeps every key already set and adds the missing ones, readable back by the plugin', () => {
    const repo = gitRepo();
    put(repo, PROJECT_FILE, 'GINFLOW_CAO_URL=http://mine:1');
    chmodSync(join(repo, PROJECT_FILE), 0o644);
    const existing = readProjectFile(repo);

    const lines = envLocalAdditions(existing, { GINFLOW_CAO_URL: 'http://other:2', GINFLOW_INBOX_COMMAND: 'ssh vps plannotator', GINFLOW_GITHUB_TOKEN: 'tok', GINFLOW_DEFAULT_BRANCH: '' });
    writeEnvLocal(repo, lines);

    assert.deepEqual(readProjectFile(repo), { GINFLOW_CAO_URL: 'http://mine:1', GINFLOW_INBOX_COMMAND: 'ssh vps plannotator', GINFLOW_GITHUB_TOKEN: 'tok' });
    assert.equal(statSync(join(repo, PROJECT_FILE)).mode & 0o777, 0o600);
  });

  it('adds no credential when the file already has one, so a token and an App never mix', () => {
    assert.deepEqual(envLocalAdditions({ GINFLOW_GITHUB_APP_ID: '9', GINFLOW_GITHUB_APP_PRIVATE_KEY_PATH: '/k.pem' }, { GINFLOW_GITHUB_TOKEN: 'tok' }), []);
  });

  it('rejects a token with an App, and half an App', () => {
    assert.throws(() => envLocalAdditions({}, { GINFLOW_GITHUB_TOKEN: 't', GINFLOW_GITHUB_APP_ID: '9', GINFLOW_GITHUB_APP_PRIVATE_KEY_PATH: '/k.pem' }), /only one/);
    assert.throws(() => envLocalAdditions({}, { GINFLOW_GITHUB_APP_ID: '9' }), /both its ID/);
  });

  it('is created with mode 600 and not created when there is nothing to add', () => {
    const repo = gitRepo();
    writeEnvLocal(repo, []);
    assert.equal(existsSync(join(repo, PROJECT_FILE)), false);
    writeEnvLocal(repo, ['GINFLOW_GITHUB_TOKEN=tok']);
    assert.equal(statSync(join(repo, PROJECT_FILE)).mode & 0o777, 0o600);
  });
});

describe('ensureIgnored', () => {
  it('adds the project file to .gitignore once', () => {
    const repo = gitRepo();
    put(repo, '.gitignore', 'node_modules/');
    assert.equal(ensureIgnored(repo), 'added');
    assert.equal(ensureIgnored(repo), 'already');
    assert.equal(readFileSync(join(repo, '.gitignore'), 'utf8'), `node_modules/\n${PROJECT_FILE}\n`);
  });
});

describe('skill links', () => {
  it('links once per real folder and leaves a foreign entry alone', () => {
    const home = temp();
    mkdirSync(join(home, '.agents', 'skills'), { recursive: true });
    mkdirSync(join(home, '.claude'));
    symlinkSync(join(home, '.agents', 'skills'), join(home, '.claude', 'skills'));
    const source = join(temp(), 'gorch-shape');
    mkdirSync(source);

    const dirs = skillDirs(home);
    assert.deepEqual(dirs, [join(home, '.agents', 'skills')]);
    assert.equal(linkSkill(source, dirs[0]), 'linked');
    assert.equal(linkSkill(source, dirs[0]), 'present');
    assert.ok(lstatSync(join(dirs[0], 'gorch-shape')).isSymbolicLink());

    const other = temp();
    mkdirSync(join(other, 'gorch-shape'));
    assert.equal(linkSkill(source, other), 'foreign');
    assert.equal(lstatSync(join(other, 'gorch-shape')).isSymbolicLink(), false);
  });

  it('creates the folders given instead of the defaults', () => {
    const dir = join(temp(), 'my', 'skills');
    assert.deepEqual(skillDirs(temp(), [dir]), [dir]);
    assert.ok(existsSync(dir));
  });
});

describe('herdrLinkDecision', () => {
  const list = (...plugins) => JSON.stringify({ result: { plugins } });
  it('links an absent plugin, skips this checkout, and refuses another one', () => {
    const here = temp();
    assert.deepEqual(herdrLinkDecision(list(), here), { action: 'link' });
    assert.deepEqual(herdrLinkDecision(list({ plugin_id: 'gorch', plugin_root: here, source: { kind: 'local' } }), here), { action: 'skip' });
    const elsewhere = herdrLinkDecision(list({ plugin_id: 'gorch', plugin_root: temp(), source: { kind: 'local' } }), here);
    assert.equal(elsewhere.action, 'conflict');
    assert.match(elsewhere.message, /herdr plugin unlink gorch/);
    assert.match(herdrLinkDecision(list({ plugin_id: 'gorch', source: { kind: 'github' } }), here).message, /herdr plugin uninstall gorch/);
  });
});

describe('checkTools', () => {
  const herdr = (version) => (cmd) => {
    if (cmd !== 'herdr' || version === null) throw new Error('not found');
    return `herdr ${version}`;
  };
  it('requires Node 20, Herdr 0.8.0 and cargo; only warns about run-time tools', () => {
    const ok = checkTools({ nodeVersion: '20.1.0', run: herdr('0.8.0'), has: () => true });
    assert.deepEqual(ok, { missing: [], warnings: [] });

    const bad = checkTools({ nodeVersion: '18.19.0', run: herdr('0.7.9'), has: (cmd) => cmd !== 'cargo' && cmd !== 'gh' });
    assert.equal(bad.missing.length, 3);
    assert.match(bad.missing.join('\n'), /node 18\.19\.0.*herdr 0\.7\.9.*cargo/s);
    assert.equal(bad.warnings.length, 1);
    assert.match(bad.warnings[0], /^gh /);

    assert.match(checkTools({ nodeVersion: '22.0.0', run: herdr(null), has: () => true }).missing[0], /herdr is not installed/);
  });
});

describe('the role config', () => {
  const files = (workflow) => ({
    '.ginflow/prompts/implement.md': 'implement',
    '.ginflow/prompts/review.md': 'review',
    '.ginflow/templates/pr_body.md': 'body',
    ...(workflow === undefined ? {} : { '.ginflow/workflow.yaml': workflow }),
  });
  const gitWith = (map) => ({ show: (commit, path) => map[path] ?? null });
  const globalDir = (text) => {
    const dir = temp();
    if (text !== undefined) writeFileSync(join(dir, 'workflow.yaml'), text);
    return dir;
  };
  const GLOBAL = 'roles:\n  implementer:\n    agent: g-impl\n    provider: omp\n  reviewer:\n    agent: g-rev\n    provider: omp\nmax_review_loops: 3\nstep_timeout_seconds: 3600\n';

  it('comes from the global workflow.yaml when the repository commits none', () => {
    const { workflow } = loadProtocol(gitWith(files()), 'abcdef123456', globalDir(GLOBAL));
    assert.equal(workflow.roles.implementer.agent, 'g-impl');
    assert.equal(workflow.max_review_loops, 3);
  });

  it('is overridden by a committed workflow.yaml, a role replaced whole', () => {
    const committed = 'roles:\n  implementer:\n    agent: r-impl\n    provider: claude_code\nmax_review_loops: 5\n';
    const { workflow } = loadProtocol(gitWith(files(committed)), 'abcdef123456', globalDir(GLOBAL));
    assert.deepEqual(workflow.roles.implementer, { agent: 'r-impl', provider: 'claude_code' });
    assert.deepEqual(workflow.roles.reviewer, { agent: 'g-rev', provider: 'omp' }, 'a role the repository does not set stays global');
    assert.equal(workflow.max_review_loops, 5);
    assert.equal(workflow.step_timeout_seconds, 3600);
  });

  it('is an error when neither file exists, naming both', () => {
    const dir = globalDir();
    assert.throws(() => loadProtocol(gitWith(files()), 'abcdef123456', dir), (error) => error.message.includes('.ginflow/workflow.yaml') && error.message.includes(join(dir, 'workflow.yaml')));
  });
});
