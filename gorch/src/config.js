// Plugin configuration, highest first: the project file `<repo>/.ginflow/.env.local`, the environment, $HERDR_PLUGIN_CONFIG_DIR/config.json, defaults.
// None of this is the repository's committed Ginflow config: hosts and tokens are the operator's. The project file is untracked.
import { spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const TOKEN_ENV_KEYS = ['GINFLOW_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'];

export const PROJECT_FILE = '.ginflow/.env.local';

/** The operator's global gorch directory: `workflow.yaml` (the role config's base) and `agents/*.md` (CAO profiles). */
export const gorchConfigDir = (env = process.env) => env.GORCH_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'gorch');

/** The GitHub credential's keys. A source that sets any of them supplies the whole credential. */
export const CREDENTIAL_KEYS = ['GINFLOW_GITHUB_TOKEN', 'GINFLOW_GITHUB_APP_ID', 'GINFLOW_GITHUB_APP_PRIVATE_KEY_PATH'];

/** The settings the project file may set: the plugin's environment variables, except GINFLOW_REPO (the file is found through it). */
const PROJECT_KEYS = new Set(['GINFLOW_CAO_URL', 'GINFLOW_INBOX_COMMAND', 'GINFLOW_DEFAULT_BRANCH', 'GINFLOW_POLL_INTERVAL', 'GINFLOW_SUBMIT_GRACE_MS', ...CREDENTIAL_KEYS]);

const warned = new Set();
const warnOnce = (key, message) => {
  if (warned.has(key)) return;
  warned.add(key);
  console.error(`warning: ${message}`);
};

/** `KEY=value` lines (`#` comments, also after a value when a space comes before the `#`; optional `export `, optional matching quotes; no interpolation) of the project file, or {} when absent. */
export function readProjectFile(repo) {
  const path = join(repo, PROJECT_FILE);
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new Error(`cannot read ${path}: ${error.message}`);
  }
  const values = {};
  text.split('\n').forEach((raw, index) => {
    const line = raw.trim().replace(/^export\s+/, '');
    if (line === '' || line.startsWith('#')) return;
    const match = line.match(/^([A-Z][A-Z0-9_]*)\s*=\s*(.*)$/);
    if (!match) throw new Error(`${path}:${index + 1}: expected KEY=value`);
    const [, key, rest] = match;
    if (!PROJECT_KEYS.has(key)) throw new Error(`${path}:${index + 1}: ${key} cannot be set here${key === 'GINFLOW_REPO' ? ' (this file is found through it)' : ''}`);
    const quoted = rest.match(/^(["'])(.*?)\1(?:\s+#.*)?$/);
    values[key] = quoted ? quoted[2] : rest.replace(/\s+#.*$/, '');
    if (CREDENTIAL_KEYS.includes(key) && !values[key].trim()) throw new Error(`${path}:${index + 1}: ${key} cannot be empty`);
  });
  if (CREDENTIAL_KEYS.some((k) => k in values)) {
    if ((statSync(path).mode & 0o077) !== 0) warnOnce(`mode:${path}`, `${path} holds GitHub credentials and is accessible to others; run \`chmod 600 ${path}\``);
    // Exit 1 is "not ignored"; anything else (not a repository, no git) says nothing.
    const ignored = spawnSync('git', ['check-ignore', '-q', PROJECT_FILE], { cwd: repo });
    if (ignored.status === 1) warnOnce(`ignore:${path}`, `${path} is not ignored by git, so \`git add -A\` would commit its credentials; add it to .gitignore or .git/info/exclude`);
  }
  return values;
}

/** A leading `~` or `~/` is the home directory: no shell reads these files, so nothing else would expand it. */
const expandHome = (path) => (path === '~' || path.startsWith('~/') ? join(homedir(), path.slice(1)) : path);

/** The GitHub App identity, or undefined. The key is only ever a path: it is never read into the environment or the config file. */
function loadGithubApp(env, file, githubToken) {
  const id = env.GINFLOW_GITHUB_APP_ID ?? file.githubAppId;
  const privateKeyPath = env.GINFLOW_GITHUB_APP_PRIVATE_KEY_PATH ?? file.githubAppPrivateKeyPath;
  if (id === undefined && privateKeyPath === undefined) return undefined;
  if (id === undefined) throw new Error('GitHub App: a private key path is set but no App ID (GINFLOW_GITHUB_APP_ID)');
  if (privateKeyPath === undefined) throw new Error('GitHub App: an App ID is set but no private key path (GINFLOW_GITHUB_APP_PRIVATE_KEY_PATH)');
  if (githubToken) throw new Error('both a GitHub token (GINFLOW_GITHUB_TOKEN / githubToken) and a GitHub App are configured; the bot has one identity, so keep only one');
  return { id: String(id), privateKeyPath: expandHome(String(privateKeyPath)), apiUrl: 'https://api.github.com' };
}

/** A setting that must be a finite number above zero: a bad one would make the watcher poll in a tight loop, or abort every submit at once. */
function positiveNumber(name, value) {
  const number = typeof value === 'string' && value.trim() === '' ? NaN : Number(value);
  if (!Number.isFinite(number) || number <= 0) throw new Error(`${name} must be a positive number, got ${JSON.stringify(value)}`);
  return number;
}

export function loadConfig(env = process.env) {
  let file = {};
  if (env.HERDR_PLUGIN_CONFIG_DIR) {
    try {
      file = JSON.parse(readFileSync(join(env.HERDR_PLUGIN_CONFIG_DIR, 'config.json'), 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error(`cannot read plugin config.json: ${error.message}`);
    }
  }
  const repo = env.GINFLOW_REPO ?? file.repo ?? process.cwd();
  const project = readProjectFile(repo);
  // The project file beats the environment, which beats config.json, key by key; except the GitHub credential, which comes whole from one
  // source: a project file that sets any of it replaces the environment's and config.json's, so a token and an App never mix across sources.
  const get = (name, fileKey) => project[name] ?? env[name] ?? file[fileKey];
  const projectCredential = CREDENTIAL_KEYS.some((k) => k in project);
  const credEnv = projectCredential ? project : env;
  const credFile = projectCredential ? {} : file;
  const githubToken = credEnv.GINFLOW_GITHUB_TOKEN ?? credFile.githubToken;
  const githubApp = loadGithubApp(credEnv, credFile, githubToken);
  return {
    repo,
    stateDir: env.HERDR_PLUGIN_STATE_DIR ?? join(repo, '.git', 'ginflow'),
    configDir: gorchConfigDir(env),
    caoUrl: (get('GINFLOW_CAO_URL', 'caoUrl') ?? 'http://localhost:9889').replace(/\/$/, ''),
    // Unset means the local `plannotator`. Used by the Inbox bridge.
    inboxCommand: get('GINFLOW_INBOX_COMMAND', 'inboxCommand') ?? 'plannotator',
    // The branch the Parent PR targets (the spec says `main`).
    defaultBranch: get('GINFLOW_DEFAULT_BRANCH', 'defaultBranch') ?? 'main',
    githubToken,
    // Set when the bot is a GitHub App: `withInstallationToken` (`github-app.js`) turns it into `githubToken` for each Poll.
    githubApp,
    herdrBin: env.HERDR_BIN_PATH ?? 'herdr',
    pollIntervalSeconds: positiveNumber('GINFLOW_POLL_INTERVAL', get('GINFLOW_POLL_INTERVAL', 'pollIntervalSeconds') ?? 90),
    submitGraceMs: positiveNumber('GINFLOW_SUBMIT_GRACE_MS', get('GINFLOW_SUBMIT_GRACE_MS', 'submitGraceMs') ?? 5000),
  };
}

/** Environment for every subprocess except the plugin's own GitHub calls: no GitHub token. */
export function envWithoutToken(env = process.env) {
  const clean = { ...env };
  for (const key of TOKEN_ENV_KEYS) delete clean[key];
  return clean;
}

/** Environment for `gh` and `git push` only: the plugin's token, as `GH_TOKEN`. */
export function envWithToken(config, env = process.env) {
  const clean = envWithoutToken(env);
  if (config.githubToken) clean.GH_TOKEN = config.githubToken;
  else for (const key of TOKEN_ENV_KEYS) if (env[key] !== undefined) clean[key] = env[key];
  return clean;
}
