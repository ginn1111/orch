#!/usr/bin/env node
// Installer. `plugin`: install gorch on this machine once. `init <repo>`: prepare a target repository and run the doctor against it.
// Both are idempotent and never overwrite the operator's files. `--help` explains.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { CREDENTIAL_KEYS, envWithoutToken, envWithToken, gorchConfigDir, loadConfig, PROJECT_FILE, readProjectFile } from '../src/config.js';
import { run } from '../src/git.js';
import { appAccessFor, originRepo } from '../src/github-app.js';
import { createInbox } from '../src/inbox.js';
import { agentProfiles, checkTools, copyMissing, ensureIgnored, envLocalAdditions, herdrLinkDecision, linkSkill, onPath, SKILL, skillDirs, writeEnvLocal } from '../src/install.js';
import { checkPrerequisites } from '../src/integration-check.js';

const USAGE = `gorch installer.

Usage:
  node gorch/bin/install.js plugin [--skills-dir <dir>]...
  node gorch/bin/install.js init <target-repo> [options]

plugin   Install gorch on this machine, once. Checks Node 20+, Herdr 0.8.0+ and cargo; builds the Task radar; links the plugin into
         Herdr; links the ${SKILL} skill into ~/.agents/skills and ~/.claude/skills (whichever exist); seeds the global role config
         (workflow.yaml and the CAO agent profiles in agents/) into ${gorchConfigDir()} without overwriting it; and installs those
         profiles into CAO. Rerun it after editing a profile.
  --skills-dir <dir>      link the skill here instead (repeatable; created when missing)

init     Prepare a target repository: copy the Ginflow prompts and templates it lacks into .ginflow/, ignore ${PROJECT_FILE} in
         .gitignore, add the missing settings to ${PROJECT_FILE} (mode 600), then run the doctor against the repository. Commits nothing.
         On a terminal it asks for the settings it lacks; the options below answer without asking.
  --cao-url <url>         GINFLOW_CAO_URL (default http://localhost:9889)
  --inbox-command <cmd>   GINFLOW_INBOX_COMMAND (default plannotator)
  --app-id <id>           GINFLOW_GITHUB_APP_ID: the bot is a GitHub App ...
  --app-key <path>        GINFLOW_GITHUB_APP_PRIVATE_KEY_PATH: ... with its private key here
  --token-stdin           GINFLOW_GITHUB_TOKEN: the bot's token, read from standard input (never give a token as an argument)

Settings already in ${PROJECT_FILE} are kept. Exit status: 0 done, 1 install error, 2 bad arguments or missing prerequisites.`;

const here = dirname(fileURLToPath(import.meta.url));
const pluginDir = resolve(here, '..');
const ginflowDir = join(pluginDir, '..', '.ginflow');
const PLUGIN_OPTIONS = ['skills-dir'];
const INIT_OPTIONS = ['cao-url', 'inbox-command', 'app-id', 'app-key', 'token-stdin'];

const safeEnv = envWithoutToken();
const sh = (cmd, argv) => run(cmd, argv, { env: safeEnv });
const say = (line) => console.log(line);
const warn = (line) => console.error(`warning: ${line}`);

class Missing extends Error {}

/** The `copyMissing` report: what was copied, and the operator's differing files that were kept. */
function reportCopy(what, dest, { copied, same, differs }) {
  say(`${what}: ${copied.length} copied, ${same.length} already there${differs.length ? `, ${differs.length} of yours kept` : ''} (${dest})`);
  for (const rel of differs) say(`  kept yours: ${rel}`);
}

async function installPlugin(args) {
  const { missing, warnings } = checkTools({ nodeVersion: process.versions.node, run: sh, has: onPath });
  for (const line of warnings) warn(line);
  if (missing.length > 0) throw new Missing(['Prerequisites missing; nothing was changed:', ...missing.map((m) => `  - ${m}`)].join('\n'));

  say('Building the Task radar (cargo build --release) ...');
  const build = spawnSync('cargo', ['build', '--release', '--manifest-path', join(pluginDir, 'radar', 'Cargo.toml')], { stdio: 'inherit', env: safeEnv });
  if (build.status !== 0) throw new Error(`cargo build failed (exit ${build.status ?? build.error?.message})`);

  const link = herdrLinkDecision(sh('herdr', ['plugin', 'list', '--json']), pluginDir);
  if (link.action === 'conflict') throw new Error(link.message);
  if (link.action === 'link') {
    sh('herdr', ['plugin', 'link', pluginDir]);
    say(`Herdr: linked gorch from ${pluginDir}`);
  } else say('Herdr: gorch is already linked from this checkout');

  const dirs = skillDirs(homedir(), (args['skills-dir'] ?? []).map((dir) => resolve(dir)));
  if (dirs.length === 0) warn(`no skills folder found (~/.agents/skills, ~/.claude/skills); link the ${SKILL} skill with --skills-dir <dir>`);
  for (const dir of dirs) {
    const result = linkSkill(join(pluginDir, 'skills', SKILL), dir);
    if (result === 'foreign') warn(`${join(dir, SKILL)} exists and is not this checkout's skill; left alone`);
    else say(`Skill: ${result === 'linked' ? 'linked' : 'already linked'} ${join(dir, SKILL)}`);
  }

  const configDir = gorchConfigDir();
  reportCopy('Global role config', configDir, copyMissing(ginflowDir, configDir, ['workflow.yaml', 'agents']));
  const profiles = agentProfiles(join(configDir, 'agents'));
  if (!onPath('cao')) warn(`cao is not installed; once it is, rerun this to install the agent profiles in ${join(configDir, 'agents')}`);
  else
    for (const profile of profiles) {
      sh('cao', ['install', profile]);
      say(`CAO: installed ${profile}`);
    }

  say(`\nDone. Next, prepare a target repository: node ${join(pluginDir, 'bin', 'install.js')} init <target-repo>`);
}

/** Line prompts on the terminal; `secret` does not echo what is typed. */
function prompter() {
  let muted = false;
  const output = new Writable({
    write(chunk, encoding, done) {
      if (!muted) process.stdout.write(chunk, encoding);
      done();
    },
  });
  const rl = createInterface({ input: process.stdin, output, terminal: true });
  return {
    ask: async (question, fallback) => (await rl.question(fallback ? `${question} [${fallback}]: ` : `${question}: `)).trim() || fallback,
    async secret(question) {
      process.stdout.write(`${question}: `);
      muted = true;
      try {
        return (await rl.question('')).trim();
      } finally {
        muted = false;
        process.stdout.write('\n');
      }
    },
    close: () => rl.close(),
  };
}

/** A key path as the project file needs it: absolute (the watcher runs elsewhere), or `~/...` (the config expands it). */
const keyPath = (path) => (path === undefined || path.startsWith('~') ? path : resolve(path));

/** The settings to add, env var name to value: options first, then prompts on a terminal for what the project file still lacks. */
async function settings(args, existing) {
  const answers = {
    GINFLOW_CAO_URL: args['cao-url'],
    GINFLOW_INBOX_COMMAND: args['inbox-command'],
    GINFLOW_GITHUB_APP_ID: args['app-id'],
    GINFLOW_GITHUB_APP_PRIVATE_KEY_PATH: keyPath(args['app-key']),
    GINFLOW_GITHUB_TOKEN: args['token-stdin'] ? readFileSync(0, 'utf8').trim() : undefined,
  };
  if (!process.stdin.isTTY || args['token-stdin']) return answers;
  const p = prompter();
  try {
    if (!('GINFLOW_CAO_URL' in existing) && !answers.GINFLOW_CAO_URL) answers.GINFLOW_CAO_URL = await p.ask('CAO server URL', 'http://localhost:9889');
    if (!('GINFLOW_INBOX_COMMAND' in existing) && !answers.GINFLOW_INBOX_COMMAND) answers.GINFLOW_INBOX_COMMAND = await p.ask('Inbox command', 'plannotator');
    const credentialGiven = CREDENTIAL_KEYS.some((k) => k in existing || answers[k]);
    if (!credentialGiven) {
      const kind = (await p.ask('GitHub bot: (t)oken, GitHub (a)pp, or (s)kip', 's')).toLowerCase();
      if (kind.startsWith('t')) answers.GINFLOW_GITHUB_TOKEN = await p.secret('Bot token (not shown)');
      else if (kind.startsWith('a')) {
        answers.GINFLOW_GITHUB_APP_ID = await p.ask('GitHub App ID');
        answers.GINFLOW_GITHUB_APP_PRIVATE_KEY_PATH = keyPath(await p.ask('Path to the App private key (PEM)'));
      }
    }
  } finally {
    p.close();
  }
  return answers;
}

async function initRepo(target, args) {
  let repo;
  try {
    repo = sh('git', ['-C', resolve(target), 'rev-parse', '--show-toplevel']);
  } catch {
    throw new Error(`${resolve(target)} is not a Git work tree`);
  }
  let origin;
  try {
    origin = originRepo({ repo });
  } catch (error) {
    throw new Error(`${repo} needs an origin on GitHub: ${error.message}`);
  }

  const copied = copyMissing(ginflowDir, join(repo, '.ginflow'), ['prompts', 'templates']);
  reportCopy('Ginflow prompts and templates', join(repo, '.ginflow'), copied);
  const ignored = ensureIgnored(repo);
  say(ignored === 'added' ? `.gitignore: added ${PROJECT_FILE}` : `.gitignore: ${PROJECT_FILE} is already ignored`);

  writeEnvLocal(repo, []); // an existing file goes to mode 600 before it is read
  const existing = readProjectFile(repo);
  const lines = envLocalAdditions(existing, await settings(args, existing));
  const envPath = writeEnvLocal(repo, lines);
  say(lines.length ? `${PROJECT_FILE}: added ${lines.map((l) => l.split('=')[0]).join(', ')} (mode 600)` : `${PROJECT_FILE}: nothing to add`);
  if (copied.copied.length > 0 || ignored === 'added') say(`Commit .ginflow/ and .gitignore in ${repo} (never ${PROJECT_FILE}).`);

  say(`\nDoctor: checking the prerequisites against ${origin.owner}/${origin.repo} (read only) ...`);
  const base = loadConfig({ ...process.env, GINFLOW_REPO: repo });
  const { app, appLogin, appError } = await appAccessFor(base, origin);
  const cfg = { caoUrl: base.caoUrl, botToken: base.githubToken ?? app?.token, appPermissions: app?.permissions, botLogin: process.env.GINFLOW_BOT_LOGIN, appLogin, sandboxRepo: `${origin.owner}/${origin.repo}`, repoLabel: 'target repository' };
  const botEnv = envWithToken({ githubToken: cfg.botToken });
  const inbox = createInbox(base, safeEnv);
  const { missing, manual, facts } = await checkPrerequisites(cfg, {
    fetch: (url) => fetch(url, { signal: AbortSignal.timeout(5000) }),
    run: (cmd, argv, { token } = {}) => run(cmd === 'herdr' ? base.herdrBin : cmd, argv, { env: token ? botEnv : safeEnv }),
    inboxCall: (action, payload) => inbox.call(action, payload),
  });
  if (!existsSync(join(base.configDir, 'workflow.yaml')) && !existsSync(join(repo, '.ginflow', 'workflow.yaml'))) {
    missing.push({ name: 'role config', message: `no workflow.yaml in ${base.configDir} or ${join(repo, '.ginflow')}. Run \`node ${join(pluginDir, 'bin', 'install.js')} plugin\`.` });
  }
  for (const line of manual) console.error(`MANUAL prerequisite: ${line}`);
  if (missing.length > 0) {
    const lines = missing.map((m) => `  - ${m.name}: ${m.name === 'bot token' ? (appError ?? m.message) : m.message}`);
    throw new Missing([`Prerequisites missing (settings are in ${envPath}):`, ...lines].join('\n'));
  }
  say(`All prerequisites hold: cao-server at ${cfg.caoUrl}, Herdr running, Inbox on, bot ${facts.botLogin}, you ${facts.operatorLogin}, ${cfg.sandboxRepo} (default branch ${facts.defaultBranch}).`);
  say(`\nNext: in a Herdr pane in ${repo}, start the poller: node ${join(pluginDir, 'bin', 'watcher.js')} loop`);
}

let args, positionals;
try {
  ({ values: args, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      'skills-dir': { type: 'string', multiple: true },
      'cao-url': { type: 'string' },
      'inbox-command': { type: 'string' },
      'app-id': { type: 'string' },
      'app-key': { type: 'string' },
      'token-stdin': { type: 'boolean' },
    },
  }));
  const [command, ...rest] = positionals;
  if (!args.help) {
    if (command !== 'plugin' && command !== 'init') throw new Error(command ? `unknown command: ${command}` : 'name a command: plugin or init');
    const wrong = Object.keys(args).filter((k) => !(command === 'plugin' ? PLUGIN_OPTIONS : INIT_OPTIONS).includes(k));
    if (wrong.length > 0) throw new Error(`${command} does not take ${wrong.map((k) => `--${k}`).join(', ')}`);
    if (rest.length !== (command === 'init' ? 1 : 0)) throw new Error(command === 'init' ? 'init takes one target repository' : 'plugin takes no arguments');
  }
} catch (error) {
  console.error(`${error.message}\n\n${USAGE}`);
  process.exit(2);
}
if (args.help) {
  console.log(USAGE);
  process.exit(0);
}

try {
  if (positionals[0] === 'plugin') await installPlugin(args);
  else await initRepo(positionals[1], args);
} catch (error) {
  console.error(error.message);
  process.exit(error instanceof Missing ? 2 : 1);
}
