// The installer's steps (`bin/install.js`): tool checks, the Herdr link decision, skill links, copying Ginflow files without overwriting the
// operator's, and the project file's additions. Every step is idempotent: a rerun skips what is done and never replaces what the operator wrote.
// Commands go through an injected `run(cmd, argv)` (git.js's `run`: stdout, or a throw), so tests need no real tool.
import { spawnSync } from 'node:child_process';
import { accessSync, appendFileSync, chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, delimiter, dirname, join, relative } from 'node:path';
import { CREDENTIAL_KEYS, PROJECT_FILE } from './config.js';

export const MIN_NODE = '20.0.0';
export const MIN_HERDR = '0.8.0';
export const SKILL = 'gorch-shape';

/** Whether dotted version `version` is at least `min`, numerically part by part. */
export function versionAtLeast(version, min) {
  const a = version.split('.').map(Number);
  const b = min.split('.').map(Number);
  for (let i = 0; i < b.length; i++) if ((a[i] ?? 0) !== b[i]) return (a[i] ?? 0) > b[i];
  return true;
}

const firstVersion = (text) => String(text).match(/\d+\.\d+\.\d+/)?.[0];

/** Whether an executable `cmd` is on `PATH`; found without running it. */
export function onPath(cmd, env = process.env) {
  return (env.PATH ?? '').split(delimiter).some((dir) => {
    if (!dir) return false;
    try {
      accessSync(join(dir, cmd), constants.X_OK);
      return statSync(join(dir, cmd)).isFile();
    } catch {
      return false;
    }
  });
}

/** The installer and the machine doctor require the same Herdr CLI version. */
export function checkHerdr(run) {
  try {
    const version = firstVersion(run('herdr', ['--version']));
    if (!version || !versionAtLeast(version, MIN_HERDR)) return `herdr ${version ?? '(unknown version)'} is too old: gorch needs Herdr ${MIN_HERDR} or later.`;
  } catch {
    return `herdr is not installed (or not on PATH): gorch needs Herdr ${MIN_HERDR} or later.`;
  }
}

/**
 * What `plugin` needs before it changes anything: Node 20+, Herdr 0.8.0+ and cargo (`missing`, one line each). `plannotator` and `gh` are
 * needed only at run time, so their absence is a `warnings` line; `init`'s doctor checks them properly (`plugin` itself reports a missing
 * `cao` where it installs the profiles). `has(cmd)`: whether it is installed.
 */
export function checkTools({ nodeVersion, run, has }) {
  const missing = [];
  const warnings = [];
  if (!versionAtLeast(nodeVersion, MIN_NODE)) missing.push(`node ${nodeVersion} is too old: gorch needs Node ${MIN_NODE} or later.`);
  const herdrError = checkHerdr(run);
  if (herdrError) missing.push(herdrError);
  if (!has('cargo')) missing.push('cargo is not installed (or not on PATH): it builds the Task radar. Install a stable Rust toolchain.');
  for (const [tool, why] of [['plannotator', 'holds the Inbox'], ['gh', 'talks to GitHub']]) {
    if (!has(tool)) warnings.push(`${tool} is not installed (or not on PATH); gorch needs it at run time: it ${why}.`);
  }
  return { missing, warnings };
}

/**
 * What to do about Herdr's plugin `gorch`, from `herdr plugin list --json`: `link` it when absent, `skip` when it is this checkout linked
 * locally, else `conflict` with the reason (another checkout, or installed from GitHub): the operator unlinks it, never the installer.
 */
export function herdrLinkDecision(listJson, pluginDir) {
  const plugin = (JSON.parse(listJson).result?.plugins ?? []).find((p) => p.plugin_id === 'gorch');
  if (!plugin) return { action: 'link' };
  const root = plugin.plugin_root ? realPath(plugin.plugin_root) : undefined;
  if (plugin.source?.kind === 'local' && root === realPath(pluginDir)) return { action: 'skip' };
  const from = plugin.source?.kind === 'local' ? `linked from ${plugin.plugin_root}` : `installed from ${plugin.source?.kind ?? 'elsewhere'}`;
  return { action: 'conflict', message: `Herdr already has a gorch plugin ${from}. Remove it first (\`herdr plugin ${plugin.source?.kind === 'local' ? 'unlink' : 'uninstall'} gorch\`), then rerun.` };
}

const realPath = (path) => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/** The skill folders to link into: `override` when given (created when missing), else whichever of `~/.agents/skills` and `~/.claude/skills` exist; one per real path. */
export function skillDirs(home, override = []) {
  const candidates = override.length > 0 ? override : [join(home, '.agents', 'skills'), join(home, '.claude', 'skills')].filter((dir) => existsSync(dir));
  const seen = new Set();
  const dirs = [];
  for (const dir of candidates) {
    if (override.length > 0) mkdirSync(dir, { recursive: true });
    const real = realPath(dir);
    if (seen.has(real)) continue;
    seen.add(real);
    dirs.push(dir);
  }
  return dirs;
}

/**
 * Symlink the skill folder `source` into `dir` (a symlink, not a copy: `check-spec.js` imports `../../src/`). `linked`, `present` when this
 * link is already there, or `foreign` when something else holds the name: it is left alone.
 */
export function linkSkill(source, dir) {
  const target = join(dir, basename(source));
  let stat;
  try {
    stat = lstatSync(target);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    symlinkSync(source, target, 'dir');
    return 'linked';
  }
  return stat.isSymbolicLink() && realPath(target) === realPath(source) ? 'present' : 'foreign';
}

/** Every file under `path`, recursively; `path` itself when it is a file. */
function filesUnder(path) {
  if (!statSync(path).isDirectory()) return [path];
  return readdirSync(path, { withFileTypes: true }).flatMap((entry) => filesUnder(join(path, entry.name)));
}

/**
 * Copy each file under `entries` (paths relative to `from`) into the same place under `to`, only where `to` has none. Never the project file.
 * Returns the relative paths `copied`, `same` (already identical) and `differs` (the operator's own, kept).
 */
export function copyMissing(from, to, entries) {
  const result = { copied: [], same: [], differs: [] };
  for (const entry of entries) {
    for (const file of filesUnder(join(from, entry))) {
      const rel = relative(from, file);
      if (basename(rel) === basename(PROJECT_FILE)) continue;
      const dest = join(to, rel);
      if (!existsSync(dest)) {
        mkdirSync(dirname(dest), { recursive: true });
        copyFileSync(file, dest);
        result.copied.push(rel);
      } else if (readFileSync(dest).equals(readFileSync(file))) result.same.push(rel);
      else result.differs.push(rel);
    }
  }
  return result;
}

/** Add `.ginflow/.env.local` to the repository's `.gitignore` unless git already ignores it: `added` or `already`. */
export function ensureIgnored(repo) {
  const check = spawnSync('git', ['check-ignore', '-q', PROJECT_FILE], { cwd: repo });
  if (check.status === 0) return 'already';
  if (check.status !== 1) throw new Error(`git check-ignore failed in ${repo}: ${(check.stderr || check.error?.message || '').toString().trim()}`);
  const path = join(repo, '.gitignore');
  const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
  appendFileSync(path, `${text === '' || text.endsWith('\n') ? '' : '\n'}${PROJECT_FILE}\n`);
  return 'added';
}

/** One `KEY=value` line the project file reads back as `value`: bare when it can be, else double-quoted. */
function envLine(key, value) {
  if (/^[^\s#"']*$/.test(value)) return `${key}=${value}`;
  if (!value.includes('"')) return `${key}="${value}"`;
  throw new Error(`${key}: a value with both a space or # and a double quote cannot be written to ${PROJECT_FILE}`);
}

/**
 * The lines to append to the project file, from `answers` (env var name to value; empty values ignored) over `existing` (the file as read):
 * a key already set is kept; the GitHub credential is added only when the file has none, and must be one token or one whole App.
 */
export function envLocalAdditions(existing, answers) {
  const given = Object.fromEntries(Object.entries(answers).filter(([, v]) => v !== undefined && v !== ''));
  const token = given.GINFLOW_GITHUB_TOKEN;
  const appId = given.GINFLOW_GITHUB_APP_ID;
  const appKey = given.GINFLOW_GITHUB_APP_PRIVATE_KEY_PATH;
  if (token && (appId || appKey)) throw new Error('both a GitHub token and a GitHub App were given; the bot has one identity, so give only one');
  if (Boolean(appId) !== Boolean(appKey)) throw new Error('a GitHub App needs both its ID (--app-id) and its private key path (--app-key)');
  const hasCredential = CREDENTIAL_KEYS.some((k) => k in existing);
  const lines = [];
  for (const [key, value] of Object.entries(given)) {
    if (key in existing) continue;
    if (CREDENTIAL_KEYS.includes(key) && hasCredential) continue;
    lines.push(envLine(key, value));
  }
  return lines;
}

/** Append `lines` to the project file (created when missing), and make it readable by its owner only, whatever it held before. */
export function writeEnvLocal(repo, lines) {
  const path = join(repo, PROJECT_FILE);
  const exists = existsSync(path);
  if (!exists && lines.length === 0) return path;
  const text = exists ? readFileSync(path, 'utf8') : '';
  if (!exists) writeFileSync(path, '', { mode: 0o600 });
  chmodSync(path, 0o600); // before a credential is appended, not after
  if (lines.length > 0) appendFileSync(path, `${text === '' || text.endsWith('\n') ? '' : '\n'}${lines.join('\n')}\n`);
  return path;
}

/** The CAO agent profiles in `dir` (`*.md`), as absolute paths in name order; none when the folder is missing. */
export function agentProfiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => name.endsWith('.md')).sort().map((name) => join(dir, name));
}
