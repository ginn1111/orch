// GitHub App identity for the bot: the App's private key signs a short-lived JWT, which GitHub exchanges for an installation token scoped to the
// target repository. That token is the same kind of credential as a bot's personal token (`GH_TOKEN` for `gh`, and git through `gh auth
// git-credential`), so nothing downstream knows which kind it holds.
import { createSign } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { envWithoutToken } from './config.js';
import { run } from './git.js';

const API_VERSION = '2022-11-28';
/** An installation token is reused until it has this little life left; they last an hour. */
const REFRESH_BEFORE_MS = 5 * 60 * 1000;

const cache = new Map();
const warned = new Set();

/** A private key readable by group or others is the operator's to fix: say so once per file, and carry on. */
function warnIfLoose(path) {
  if (warned.has(path)) return;
  const mode = statSync(path).mode & 0o777;
  if ((mode & 0o077) === 0) return;
  warned.add(path);
  console.error(`warning: the GitHub App private key ${path} is accessible to others (mode ${mode.toString(8)}); run \`chmod 600 ${path}\``);
}

const base64url = (value) => Buffer.from(value).toString('base64url');

/** A JWT for the App itself, valid for under the 10 minutes GitHub allows; `iat` is backdated a minute for clock skew. */
export function appJwt({ id, privateKeyPath }, now = Date.now()) {
  let key;
  try {
    key = readFileSync(privateKeyPath, 'utf8');
    warnIfLoose(privateKeyPath);
  } catch (error) {
    throw new Error(`cannot read the GitHub App private key at ${privateKeyPath}: ${error.message}`);
  }
  const seconds = Math.floor(now / 1000);
  const unsigned = `${base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${base64url(JSON.stringify({ iat: seconds - 60, exp: seconds + 540, iss: id }))}`;
  let signature;
  try {
    signature = createSign('RSA-SHA256').update(unsigned).sign(key);
  } catch (error) {
    throw new Error(`the GitHub App private key at ${privateKeyPath} is not a usable RSA key: ${error.message}`);
  }
  return `${unsigned}.${signature.toString('base64url')}`;
}

/** `{ owner, repo }` of the repository's `origin`, from an https or ssh URL. */
export function originRepo(config) {
  const url = run('git', ['remote', 'get-url', 'origin'], { cwd: config.repo, env: envWithoutToken() });
  const match = url.match(/[:/]([^/:]+)\/([^/]+?)(?:\.git)?\/?$/);
  if (!match) throw new Error(`cannot tell the GitHub repository from origin "${url}"`);
  return { owner: match[1], repo: match[2] };
}

async function api(fetchImpl, { apiUrl }, jwt, method, path, body) {
  const response = await fetchImpl(`${apiUrl}${path}`, {
    method,
    headers: { Authorization: `Bearer ${jwt}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': API_VERSION, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  if (!response.ok) {
    let message = text;
    try {
      message = JSON.parse(text).message ?? text;
    } catch {}
    throw new Error(`GitHub App: ${method} ${path} failed (${response.status}): ${message}`);
  }
  return JSON.parse(text);
}

/**
 * An installation token for `owner/repo`, scoped to that repository, with the permissions GitHub granted it: `{ token, permissions }`, e.g.
 * `permissions.contents === 'write'`. Cached in memory until close to expiry: a looping watcher exchanges the key about once an hour.
 */
export async function installationAccess(app, { owner, repo }, { fetch: fetchImpl = fetch, now = Date.now } = {}) {
  const key = `${app.apiUrl}|${app.id}|${app.privateKeyPath}|${owner}/${repo}`;
  const cached = cache.get(key);
  if (cached && cached.expiresAt - now() > REFRESH_BEFORE_MS) return cached;
  const jwt = appJwt(app, now());
  const installation = await api(fetchImpl, app, jwt, 'GET', `/repos/${owner}/${repo}/installation`);
  const minted = await api(fetchImpl, app, jwt, 'POST', `/app/installations/${installation.id}/access_tokens`, { repositories: [repo] });
  const access = { token: minted.token, permissions: minted.permissions ?? {}, expiresAt: Date.parse(minted.expires_at) };
  cache.set(key, access);
  return access;
}

export const installationToken = async (app, repoRef, deps) => (await installationAccess(app, repoRef, deps)).token;

/** `config` with `githubToken` set to an installation token for the repository's `origin`, when the config names a GitHub App; otherwise `config` itself. */
export async function withInstallationToken(config, deps) {
  if (!config.githubApp) return config;
  return { ...config, githubToken: await installationToken(config.githubApp, originRepo(config), deps) };
}

/** The App's bot login (`{slug}[bot]`), as commits and PRs show it. For the integration check. */
export async function appBotLogin(config, { fetch: fetchImpl = fetch, now = Date.now } = {}) {
  const app = await api(fetchImpl, config.githubApp, appJwt(config.githubApp, now()), 'GET', '/app');
  return `${app.slug}[bot]`;
}

/**
 * For the doctor: the GitHub App bot's access to `owner/repo`, `{ app: { token, permissions }, appLogin }`, or `{ appError }` saying what to
 * fix; `{}` when the config names no App.
 */
export async function appAccessFor(config, { owner, repo }) {
  if (!config.githubApp) return {};
  try {
    const app = await installationAccess(config.githubApp, { owner, repo });
    return { app, appLogin: await appBotLogin(config) };
  } catch (error) {
    return { appError: `${error.message}. Check that the configured key is readable here and that the App installation includes ${owner}/${repo}.` };
  }
}

export const clearInstallationTokens = () => {
  cache.clear();
  warned.clear();
};
