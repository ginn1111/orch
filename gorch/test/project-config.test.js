// The operator's untracked project file, `<repo>/.ginflow/.env.local`: it beats the environment, which beats the plugin's config.json.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig, PROJECT_FILE } from '../src/config.js';

/** A git repository whose `.ginflow/.env.local` holds `text` (mode 600), git-ignored unless `ignored` is false. */
function repoWith(text, { ignored = true, mode = 0o600 } = {}) {
  const repo = mkdtempSync(join(tmpdir(), 'ginflow-project-'));
  execFileSync('git', ['init', '-q', repo]);
  mkdirSync(join(repo, '.ginflow'));
  if (ignored) writeFileSync(join(repo, '.gitignore'), `${PROJECT_FILE}\n`);
  if (text !== null) {
    writeFileSync(join(repo, PROJECT_FILE), text);
    chmodSync(join(repo, PROJECT_FILE), mode);
  }
  return repo;
}
const configDir = (json) => {
  const dir = mkdtempSync(join(tmpdir(), 'ginflow-plugin-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify(json));
  return dir;
};
const quiet = (t) => t.mock.method(console, 'error', () => {});

describe('project file', () => {
  it('beats the environment and the plugin config.json, key by key', () => {
    const repo = repoWith('GINFLOW_CAO_URL=http://project:1/\n');
    const config = loadConfig({
      GINFLOW_REPO: repo,
      GINFLOW_CAO_URL: 'http://env:2',
      GINFLOW_DEFAULT_BRANCH: 'trunk',
      HERDR_PLUGIN_CONFIG_DIR: configDir({ caoUrl: 'http://file:3', defaultBranch: 'main', pollIntervalSeconds: 5 }),
    });
    assert.equal(config.caoUrl, 'http://project:1');
    assert.equal(config.defaultBranch, 'trunk', 'a key the project file does not set still follows the environment');
    assert.equal(config.pollIntervalSeconds, 5, 'and then config.json');
  });

  it('is optional', () => {
    assert.equal(loadConfig({ GINFLOW_REPO: repoWith(null), GINFLOW_GITHUB_TOKEN: 'env' }).githubToken, 'env');
  });

  it('parses comments, export, quotes and blank lines', () => {
    const repo = repoWith('# bot\n\nexport GINFLOW_GITHUB_APP_ID="42"\nGINFLOW_GITHUB_APP_PRIVATE_KEY_PATH = \'/k.pem\'\n');
    assert.deepEqual(loadConfig({ GINFLOW_REPO: repo }).githubApp, { id: '42', privateKeyPath: '/k.pem', apiUrl: 'https://api.github.com' });
  });

  it('expands a leading ~ in the private key path, which no shell reads here', () => {
    const repo = repoWith('GINFLOW_GITHUB_APP_ID=9\nGINFLOW_GITHUB_APP_PRIVATE_KEY_PATH=~/Downloads/bot.pem\n');
    assert.equal(loadConfig({ GINFLOW_REPO: repo }).githubApp.privateKeyPath, join(homedir(), 'Downloads/bot.pem'));
    assert.equal(loadConfig({ GINFLOW_REPO: repoWith(null), GINFLOW_GITHUB_APP_ID: '9', GINFLOW_GITHUB_APP_PRIVATE_KEY_PATH: '/abs/~/k.pem' }).githubApp.privateKeyPath, '/abs/~/k.pem');
  });

  it('replaces the whole GitHub credential of the environment and config.json, so a token and an App never mix across sources', () => {
    const app = repoWith('GINFLOW_GITHUB_APP_ID=9\nGINFLOW_GITHUB_APP_PRIVATE_KEY_PATH=/k.pem\n');
    const fromApp = loadConfig({ GINFLOW_REPO: app, GINFLOW_GITHUB_TOKEN: 'env-token', HERDR_PLUGIN_CONFIG_DIR: configDir({ githubToken: 'file-token' }) });
    assert.equal(fromApp.githubToken, undefined);
    assert.equal(fromApp.githubApp.id, '9');

    const token = repoWith('GINFLOW_GITHUB_TOKEN=project-token\n');
    const fromToken = loadConfig({ GINFLOW_REPO: token, GINFLOW_GITHUB_APP_ID: '9', GINFLOW_GITHUB_APP_PRIVATE_KEY_PATH: '/k.pem' });
    assert.equal(fromToken.githubToken, 'project-token');
    assert.equal(fromToken.githubApp, undefined);
  });

  it('still refuses a token and an App inside the project file itself', () => {
    const repo = repoWith('GINFLOW_GITHUB_TOKEN=t\nGINFLOW_GITHUB_APP_ID=9\nGINFLOW_GITHUB_APP_PRIVATE_KEY_PATH=/k.pem\n');
    assert.throws(() => loadConfig({ GINFLOW_REPO: repo }), /keep only one/);
  });

  it('names the line of a malformed entry, a key it may not set, and GINFLOW_REPO', () => {
    assert.throws(() => loadConfig({ GINFLOW_REPO: repoWith('GINFLOW_CAO_URL=http://x\nnot a setting\n') }), /\.env\.local:2: expected KEY=value/);
    assert.throws(() => loadConfig({ GINFLOW_REPO: repoWith('PATH=/evil\n') }), /\.env\.local:1: PATH cannot be set here/);
    assert.throws(() => loadConfig({ GINFLOW_REPO: repoWith('GINFLOW_REPO=/elsewhere\n') }), /GINFLOW_REPO cannot be set here \(this file is found through it\)/);
  });
});

describe('project file credentials safety', () => {
  it('warns once when a file with credentials is readable by others', (t) => {
    const warn = quiet(t);
    const repo = repoWith('GINFLOW_GITHUB_TOKEN=t\n', { mode: 0o644 });
    loadConfig({ GINFLOW_REPO: repo });
    loadConfig({ GINFLOW_REPO: repo });
    assert.equal(warn.mock.calls.filter((c) => /accessible to others.*chmod 600/.test(c.arguments[0])).length, 1);
  });

  it('warns when git would commit it, and stays quiet when it is ignored or holds no credentials', (t) => {
    const warn = quiet(t);
    loadConfig({ GINFLOW_REPO: repoWith('GINFLOW_GITHUB_TOKEN=t\n', { ignored: false }) });
    assert.equal(warn.mock.calls.filter((c) => /would commit its credentials/.test(c.arguments[0])).length, 1);

    warn.mock.resetCalls();
    loadConfig({ GINFLOW_REPO: repoWith('GINFLOW_GITHUB_TOKEN=t\n') });
    loadConfig({ GINFLOW_REPO: repoWith('GINFLOW_CAO_URL=http://x\n', { ignored: false, mode: 0o644 }) });
    assert.equal(warn.mock.callCount(), 0);
  });
});

describe('values in the project file and numeric settings', () => {
  it('strips a trailing comment from an unquoted value, and keeps a # without a space before it', () => {
    const repo = repoWith('GINFLOW_CAO_URL=http://cao:1 # local\nGINFLOW_DEFAULT_BRANCH=trunk#1\n');
    const config = loadConfig({ GINFLOW_REPO: repo });
    assert.equal(config.caoUrl, 'http://cao:1');
    assert.equal(config.defaultBranch, 'trunk#1');
  });

  it('strips a trailing comment after a quoted value, and keeps a # inside the quotes', () => {
    const repo = repoWith('GINFLOW_INBOX_COMMAND="my inbox #2" # mine\nGINFLOW_DEFAULT_BRANCH=\'dev\'  # x\n');
    const config = loadConfig({ GINFLOW_REPO: repo });
    assert.equal(config.inboxCommand, 'my inbox #2');
    assert.equal(config.defaultBranch, 'dev');
  });

  for (const [name, value] of [['not a number', 'soon'], ['empty', ''], ['zero', '0'], ['negative', '-5'], ['infinite', 'Infinity']]) {
    for (const key of ['GINFLOW_POLL_INTERVAL', 'GINFLOW_SUBMIT_GRACE_MS']) {
      it(`rejects ${key} that is ${name}`, () => {
        assert.throws(() => loadConfig({ GINFLOW_REPO: repoWith(null), [key]: value }), new RegExp(`${key} must be a positive number`));
      });
    }
  }

  it('rejects a commented-out number left in the project file as the value', () => {
    assert.throws(() => loadConfig({ GINFLOW_REPO: repoWith('GINFLOW_POLL_INTERVAL=# 60\n') }), /GINFLOW_POLL_INTERVAL must be a positive number/);
  });

  it('takes a positive number, with a trailing comment', () => {
    const config = loadConfig({ GINFLOW_REPO: repoWith('GINFLOW_POLL_INTERVAL=30 # seconds\n'), GINFLOW_SUBMIT_GRACE_MS: '250' });
    assert.equal(config.pollIntervalSeconds, 30);
    assert.equal(config.submitGraceMs, 250);
  });
});

it('rejects blank project credentials even when an operator token is available', () => {
  for (const value of ['GINFLOW_GITHUB_TOKEN=', 'GINFLOW_GITHUB_TOKEN="  "', 'GINFLOW_GITHUB_APP_ID=']) {
    assert.throws(() => loadConfig({ GINFLOW_REPO: repoWith(value), GH_TOKEN: 'operator' }), /cannot be empty/);
  }
});
