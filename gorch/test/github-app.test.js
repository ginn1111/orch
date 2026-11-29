// The bot as a GitHub App: the private key signs a JWT, the installation token it buys is what `gh` and `git push` get.
import assert from 'node:assert/strict';
import { createPublicKey, createVerify, generateKeyPairSync } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, before, describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';
import { createContext } from '../src/poll.js';
import { appJwt, clearInstallationTokens, installationToken, withInstallationToken } from '../src/github-app.js';

let dir;
let privateKeyPath;
let publicKey;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'ginflow-app-'));
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  privateKeyPath = join(dir, 'app.pem');
  writeFileSync(privateKeyPath, pair.privateKey, { mode: 0o600 });
  publicKey = createPublicKey(pair.publicKey);
});
afterEach(() => clearInstallationTokens());

const app = () => ({ id: '12345', privateKeyPath, apiUrl: 'https://api.test' });

/** A fake GitHub: records requests, answers the installation lookup and token exchange. */
function fakeGitHub({ expiresInMs = 3_600_000, now = () => Date.now(), fail } = {}) {
  const requests = [];
  let minted = 0;
  const fetch = async (url, init) => {
    requests.push({ url, method: init.method, authorization: init.headers.Authorization, body: init.body && JSON.parse(init.body) });
    const reply = (status, json) => ({ ok: status < 300, status, text: async () => JSON.stringify(json) });
    if (fail) return reply(fail.status, { message: fail.message });
    if (url.endsWith('/installation')) return reply(200, { id: 777 });
    return reply(201, { token: `ghs_token${++minted}`, expires_at: new Date(now() + expiresInMs).toISOString() });
  };
  return { fetch, requests };
}

describe('appJwt', () => {
  it('is an RS256 JWT of the App id that the App public key verifies, valid under ten minutes', () => {
    const now = Date.UTC(2026, 0, 1);
    const [header, payload, signature] = appJwt(app(), now).split('.');
    assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url')), { alg: 'RS256', typ: 'JWT' });
    const claims = JSON.parse(Buffer.from(payload, 'base64url'));
    assert.equal(claims.iss, '12345');
    assert.ok(claims.exp - claims.iat <= 600, 'GitHub rejects a JWT valid for more than 10 minutes');
    assert.ok(claims.iat <= now / 1000, 'iat is not in the future');
    assert.ok(createVerify('RSA-SHA256').update(`${header}.${payload}`).verify(publicKey, Buffer.from(signature, 'base64url')));
  });

  it('names the file when the key is missing or not a key', () => {
    assert.throws(() => appJwt({ ...app(), privateKeyPath: join(dir, 'nope.pem') }), /cannot read the GitHub App private key at .*nope\.pem/);
    const junk = join(dir, 'junk.pem');
    writeFileSync(junk, 'not a key');
    assert.throws(() => appJwt({ ...app(), privateKeyPath: junk }), /not a usable RSA key/);
  });
});

describe('private key permissions', () => {
  it('warns once about a key others can read, and still signs', (t) => {
    const loose = join(dir, 'loose.pem');
    writeFileSync(loose, readFileSync(privateKeyPath));
    chmodSync(loose, 0o644);
    const warn = t.mock.method(console, 'error', () => {});
    appJwt({ ...app(), privateKeyPath: loose });
    appJwt({ ...app(), privateKeyPath: loose });
    assert.equal(warn.mock.callCount(), 1);
    assert.match(warn.mock.calls[0].arguments[0], /loose\.pem.*mode 644.*chmod 600/);

    chmodSync(loose, 0o600);
    clearInstallationTokens();
    appJwt({ ...app(), privateKeyPath: loose });
    assert.equal(warn.mock.callCount(), 1, 'a 0600 key is silent');
  });
});

describe('installationToken', () => {
  it('finds the repository installation, then mints a token scoped to that one repository', async () => {
    const gh = fakeGitHub();
    assert.equal(await installationToken(app(), { owner: 'acme', repo: 'orch' }, { fetch: gh.fetch }), 'ghs_token1');
    assert.deepEqual(gh.requests.map((r) => `${r.method} ${r.url}`), ['GET https://api.test/repos/acme/orch/installation', 'POST https://api.test/app/installations/777/access_tokens']);
    assert.deepEqual(gh.requests[1].body, { repositories: ['orch'] });
    assert.ok(gh.requests.every((r) => /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/.test(r.authorization)));
  });

  it('reuses a token until it is near expiry, then mints a new one', async () => {
    let clock = Date.UTC(2026, 0, 1);
    const now = () => clock;
    const gh = fakeGitHub({ now });
    const get = () => installationToken(app(), { owner: 'acme', repo: 'orch' }, { fetch: gh.fetch, now });
    assert.equal(await get(), 'ghs_token1');
    clock += 30 * 60_000;
    assert.equal(await get(), 'ghs_token1');
    clock += 26 * 60_000; // 4 minutes of life left: inside the refresh margin
    assert.equal(await get(), 'ghs_token2');
  });

  it('fails with GitHub\'s reason, e.g. the App is not installed on the repository', async () => {
    const gh = fakeGitHub({ fail: { status: 404, message: 'Not Found' } });
    await assert.rejects(installationToken(app(), { owner: 'acme', repo: 'orch' }, { fetch: gh.fetch }), /GET \/repos\/acme\/orch\/installation failed \(404\): Not Found/);
  });
});

describe('withInstallationToken', () => {
  const repoWithOrigin = (url) => {
    const repo = mkdtempSync(join(tmpdir(), 'ginflow-origin-'));
    execFileSync('git', ['init', '-q', repo]);
    execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', url]);
    return repo;
  };

  it('leaves a token config alone', async () => {
    const config = { repo: dir, githubToken: 'pat' };
    assert.equal(await withInstallationToken(config), config);
  });

  it('takes the repository from origin, whether https or ssh', async () => {
    for (const url of ['https://github.com/acme/orch.git', 'git@github.com:acme/orch.git', 'https://github.com/acme/orch']) {
      clearInstallationTokens();
      const gh = fakeGitHub();
      const config = await withInstallationToken({ repo: repoWithOrigin(url), githubApp: app() }, { fetch: gh.fetch });
      assert.equal(config.githubToken, 'ghs_token1');
      assert.equal(gh.requests[0].url, 'https://api.test/repos/acme/orch/installation', url);
    }
  });
});

describe('a long Poll', () => {
  it('swaps the token that git and gh use in place when the cached one is near expiry', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'ginflow-ctx-'));
    execFileSync('git', ['init', '-q', repo]);
    execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://github.com/acme/orch.git']);
    const bin = mkdtempSync(join(tmpdir(), 'ginflow-bin-'));
    const log = join(bin, 'tokens.log');
    writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase " $* " in *" push "*) echo "$GH_TOKEN" >> ${log};; *) exec /usr/bin/git "$@";; esac\n`, { mode: 0o755 });
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    let clock = Date.UTC(2026, 0, 1);
    const gh = fakeGitHub({ now: () => clock });
    const real = globalThis.fetch;
    const realNow = Date.now;
    globalThis.fetch = gh.fetch;
    Date.now = () => clock;
    try {
      const config = await withInstallationToken({ ...loadConfig({ GINFLOW_REPO: repo }), githubApp: app() });
      assert.equal(config.githubToken, 'ghs_token1');
      const ctx = createContext(config, () => {});
      const push = () => ctx.git.push('HEAD');
      await ctx.refreshToken();
      push();
      assert.equal(gh.requests.length, 2, 'a fresh token is not exchanged again');
      clock += 56 * 60_000;
      await ctx.refreshToken();
      assert.equal(gh.requests.length, 4);
      push();
      assert.equal(readFileSync(log, 'utf8').trim().split('\n').at(-1), 'ghs_token2', 'git push carries the renewed token');
    } finally {
      process.env.PATH = path;
      globalThis.fetch = real;
      Date.now = realNow;
    }
  });
});

describe('configuration', () => {
  const env = (extra) => ({ GINFLOW_REPO: dir, ...extra });

  it('reads the App from the environment or config.json, the key only as a path', () => {
    const config = loadConfig(env({ GINFLOW_GITHUB_APP_ID: '9', GINFLOW_GITHUB_APP_PRIVATE_KEY_PATH: '/k.pem' }));
    assert.deepEqual(config.githubApp, { id: '9', privateKeyPath: '/k.pem', apiUrl: 'https://api.github.com' });
    assert.equal(config.githubToken, undefined);

    writeFileSync(join(dir, 'config.json'), JSON.stringify({ githubAppId: 42, githubAppPrivateKeyPath: '/f.pem' }));
    assert.deepEqual(loadConfig(env({ HERDR_PLUGIN_CONFIG_DIR: dir })).githubApp, { id: '42', privateKeyPath: '/f.pem', apiUrl: 'https://api.github.com' });
  });

  it('has no App unless configured', () => {
    assert.equal(loadConfig(env({ GINFLOW_GITHUB_TOKEN: 'pat' })).githubApp, undefined);
  });

  it('refuses half an App, and an App next to a token', () => {
    assert.throws(() => loadConfig(env({ GINFLOW_GITHUB_APP_ID: '9' })), /no private key path/);
    assert.throws(() => loadConfig(env({ GINFLOW_GITHUB_APP_PRIVATE_KEY_PATH: '/k.pem' })), /no App ID/);
    assert.throws(() => loadConfig(env({ GINFLOW_GITHUB_APP_ID: '9', GINFLOW_GITHUB_APP_PRIVATE_KEY_PATH: '/k.pem', GINFLOW_GITHUB_TOKEN: 'pat' })), /keep only one/);
  });
});
