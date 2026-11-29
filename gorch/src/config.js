// Plugin configuration: environment, then $HERDR_PLUGIN_CONFIG_DIR/config.json, then defaults.
// None of this lives in the repository's Ginflow config: hosts and tokens are the operator's.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const TOKEN_ENV_KEYS = ['GINFLOW_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'];

/** The GitHub App identity, or undefined. The key is only ever a path: it is never read into the environment or the config file. */
function loadGithubApp(env, file, githubToken) {
  const id = env.GINFLOW_GITHUB_APP_ID ?? file.githubAppId;
  const privateKeyPath = env.GINFLOW_GITHUB_APP_PRIVATE_KEY_PATH ?? file.githubAppPrivateKeyPath;
  if (id === undefined && privateKeyPath === undefined) return undefined;
  if (id === undefined) throw new Error('GitHub App: a private key path is set but no App ID (GINFLOW_GITHUB_APP_ID)');
  if (privateKeyPath === undefined) throw new Error('GitHub App: an App ID is set but no private key path (GINFLOW_GITHUB_APP_PRIVATE_KEY_PATH)');
  if (githubToken) throw new Error('both a GitHub token (GINFLOW_GITHUB_TOKEN / githubToken) and a GitHub App are configured; the bot has one identity, so keep only one');
  return { id: String(id), privateKeyPath, apiUrl: 'https://api.github.com' };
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
  const githubToken = env.GINFLOW_GITHUB_TOKEN ?? file.githubToken;
  const githubApp = loadGithubApp(env, file, githubToken);
  return {
    repo,
    stateDir: env.HERDR_PLUGIN_STATE_DIR ?? join(repo, '.git', 'ginflow'),
    caoUrl: (env.GINFLOW_CAO_URL ?? file.caoUrl ?? 'http://localhost:9889').replace(/\/$/, ''),
    // Unset means the local `plannotator`. Used by the Inbox bridge.
    inboxCommand: env.GINFLOW_INBOX_COMMAND ?? file.inboxCommand ?? 'plannotator',
    // The branch the Parent PR targets (the spec says `main`).
    defaultBranch: env.GINFLOW_DEFAULT_BRANCH ?? file.defaultBranch ?? 'main',
    githubToken,
    // Set when the bot is a GitHub App: `withInstallationToken` (`github-app.js`) turns it into `githubToken` for each Poll.
    githubApp,
    herdrBin: env.HERDR_BIN_PATH ?? 'herdr',
    pollIntervalSeconds: Number(env.GINFLOW_POLL_INTERVAL ?? file.pollIntervalSeconds ?? 90),
    submitGraceMs: Number(env.GINFLOW_SUBMIT_GRACE_MS ?? file.submitGraceMs ?? 5000),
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
