// Plugin configuration: environment, then $HERDR_PLUGIN_CONFIG_DIR/config.json, then defaults.
// None of this lives in the repository's Ginflow config: hosts and tokens are the operator's.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const TOKEN_ENV_KEYS = ['GINFLOW_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'];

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
  return {
    repo,
    stateDir: env.HERDR_PLUGIN_STATE_DIR ?? join(repo, '.git', 'ginflow'),
    caoUrl: (env.GINFLOW_CAO_URL ?? file.caoUrl ?? 'http://localhost:9889').replace(/\/$/, ''),
    // Unset means the local `plannotator`. Used by the Inbox bridge (ticket #4).
    inboxCommand: env.GINFLOW_INBOX_COMMAND ?? file.inboxCommand ?? 'plannotator',
    // The branch the Parent PR targets (the spec says `main`).
    defaultBranch: env.GINFLOW_DEFAULT_BRANCH ?? file.defaultBranch ?? 'main',
    githubToken: env.GINFLOW_GITHUB_TOKEN ?? file.githubToken,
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
