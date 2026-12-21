// Pure parts of the integration check (`bin/integration-check.js`): argument parsing, prerequisite checks, the throwaway Task Graph, the
// default-branch rules verdict, response-shape comparison against the unit-test mocks, Inbox question states, the Task Workspace tab
// and step-file judgements, and the pass/fail report.
// Nothing here touches a real tool; the script passes in what it read. Never part of CI: the script itself needs logged-in
// harnesses, the Inbox turned on, a bot token and model credits.
import { isCaoTabName, settledTabName } from './tab-names.js';
import { InboxRefused, InboxUnreachable, questionState } from './inbox.js';
import { findShapedCommits } from './handoff.js';
import { parseFrontmatter } from './yaml.js';

export const USAGE = `Ginflow integration check: runs the plugin against the real CAO, Plannotator Inbox, Herdr and a sandbox GitHub repository.
Run it by hand on your own machine. It needs logged-in harnesses, the Inbox turned on, a bot token and model credits; it is never part of CI.
It shapes a four-Task diamond (a; b and c each stacked on a; d on b and c), pushes every Task branch and its PR to the sandbox, and opens
the draft Parent PR. Four real Implementer and Reviewer runs, plus one deliberately timed-out step.

What it checks besides the PR flow (Task Workspace):
  - each step's tab appears in the Task's Herdr workspace under CAO's name (\`{agent}-{4 hex}\`) and is renamed \`{role} #{attempt}\` once the step settles;
  - the real Implementer and Reviewer write result.json (and the Reviewer its verdict file) in the step directory, and the plugin acts on them;
  - a step given a 5 second timeout settles as an error in CAO's handoff result, its tab survives (\`teardown: false\`), and the plugin then closes it.

Usage: node gorch/bin/integration-check.js [options]

Options:
  --prereqs-only        check the prerequisites, print the result and stop (starts nothing, creates nothing)
  --keep                keep the throwaway branches, worktrees, workspaces, Inbox thread and PRs for inspection
  --no-prompt           do not ask you to pick and send an Inbox answer; those two checks are skipped
  --out <dir>           where to save the real tools' responses (default: a temp directory, printed at the end)
  --timeout <minutes>   how long to wait for every Task to be reviewed and published (default 120)
  --branch <branch>     run the exact tip of a shaped branch already pushed to the configured sandbox (never seeds or changes it)
  --help                this text

Environment (the plugin's own, plus the sandbox):
  GINFLOW_SANDBOX_REPO  owner/name of the sandbox GitHub repository (required; it must not be a repository you care about)
  --branch mode requires your own \`status: shaped\` commit on that branch. It runs the real watcher against that commit in an isolated local parent branch; generated task branches/PRs are scoped to the spec slug. A Task that asks a question (a Blocked Run in the Inbox) waits for your sent answer (no terminal needed) and goes on from your Human Decision; with --no-prompt it ends the wait. It does not run an inferred build command.
  GINFLOW_GITHUB_TOKEN  the bot's token (it is passed only to gh and git push); or, for a GitHub App bot, GINFLOW_GITHUB_APP_ID and GINFLOW_GITHUB_APP_PRIVATE_KEY_PATH, the App installed on the sandbox repository
  GINFLOW_BOT_LOGIN     the bot's login, when you want it checked (optional)
  GINFLOW_CAO_URL       cao-server (default http://localhost:9889)
  GINFLOW_INBOX_COMMAND the Inbox command (default: the local \`plannotator\`; the check never touches a VPS)
Prerequisites it reads itself: CAO's \`terminal.backend = herdr\` and \`terminal.herdr_session = default\` (through \`cao config get\`; printed as a
manual prerequisite when the \`cao\` command cannot read them). After changing them, restart \`cao-server\` only when no Task is EXECUTING or
REVIEWING: a restart loses a step in progress.
Your own \`gh\` login (not the bot's) reads the default branch's rules. The script never attempts a merge.
`;

export function parseArgs(argv) {
  const args = { help: false, prereqsOnly: false, keep: false, prompt: true, out: null, timeoutMinutes: 120, branch: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') args.help = true;
    else if (a === '--prereqs-only') args.prereqsOnly = true;
    else if (a === '--keep') args.keep = true;
    else if (a === '--no-prompt') args.prompt = false;
    else if (a === '--out') args.out = argv[++i] ?? fail('--out needs a directory');
    else if (a === '--timeout') {
      args.timeoutMinutes = Number(argv[++i]);
      if (!(args.timeoutMinutes > 0)) fail('--timeout needs a positive number of minutes');
    } else if (a === '--branch') args.branch = argv[++i] ?? fail('--branch needs a branch name');
    else fail(`unknown option ${a}`);
  }
  return args;
}

const fail = (message) => {
  throw new Error(`${message}\n\n${USAGE}`);
};

// ---- prerequisites -------------------------------------------------------------------------------------------------

const REPO_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const WRITE_ROLES = new Set(['WRITE', 'MAINTAIN', 'ADMIN']);
/** What the plugin writes: branch pushes, pull requests, the `ready_to_merge` label. */
const APP_WRITE_PERMISSIONS = ['contents', 'pull_requests', 'issues'];

/** The checks that need neither a repository nor a GitHub identity. */
export async function checkServices(cfg, io) {
  const missing = [];
  const manual = [];
  const facts = {};
  const need = (name, message) => missing.push({ name, message });

  try {
    await io.fetch(`${cfg.caoUrl}/health`); // any HTTP answer means the server is up
  } catch (error) {
    need('cao-server', `cao-server is not reachable at ${cfg.caoUrl} (${error.message}). Start it, or set GINFLOW_CAO_URL.`);
  }

  const unread = [];
  for (const [key, want, fact] of CAO_SETTINGS) {
    try {
      const value = parseCaoSetting(io.run('cao', ['config', 'get', key]));
      facts[fact] = value;
      if (value !== want) need('CAO settings', `CAO has ${key} = ${value ?? 'nothing readable'}, the Task Workspace needs ${want}. Run \`cao config set ${key} ${want}\`, then restart cao-server when no Task is EXECUTING or REVIEWING.`);
    } catch (error) {
      unread.push(`${key} = ${want}`);
    }
  }
  if (unread.length > 0) manual.push(`could not read CAO's settings with the \`cao\` command; confirm by hand (\`cao config get <key>\`) that ${unread.join(' and ')}, and that cao-server was restarted after setting them.`);

  try {
    const out = io.run('herdr', ['status', 'server']);
    if (!/status:\s*running/i.test(out)) need('herdr', `the Herdr server is not running (\`herdr status server\` said: ${collapseWhitespace(out)}). Start Herdr.`);
  } catch (error) {
    need('herdr', `cannot ask Herdr for its server status (${error.message}). Install Herdr and start it.`);
  }

  try {
    io.inboxCall('read_thread', {});
  } catch (error) {
    if (error instanceof InboxRefused) need('Inbox', `the Plannotator Inbox is off or refused the call (${error.message}). Turn it on with \`plannotator inbox\` on the Inbox host.`);
    else if (error instanceof InboxUnreachable) need('Inbox', `the Inbox command is not usable (${error.message}). Check GINFLOW_INBOX_COMMAND or unset it to use the local \`plannotator\`.`);
    else throw error;
  }
  return { missing, manual, facts };
}

/**
 * Check every prerequisite and collect what is missing, so the operator fixes them in one go.
 * `io`: `fetch(url)` (rejects when unreachable), `run(cmd, args, { token })` (stdout; throws on failure; `token: true` runs with the bot's
 * token, `false` with the operator's own `gh` login; `run('cao', ['config', 'get', key])` reads CAO's settings), `inboxCall(action, payload)` (the plugin's Inbox bridge).
 * @returns {Promise<{ missing: { name: string, message: string }[], manual: string[], facts: object }>} `manual`: prerequisites the check could not read.
 */
export async function checkPrerequisites(cfg, io) {
  const { missing, manual, facts } = await checkServices(cfg, io);
  const need = (name, message) => missing.push({ name, message });
  const login = (token) => collapseWhitespace(io.run('gh', ['api', 'user', '--jq', '.login'], { token }));
  // `cfg.repoLabel`: what the repository checked for the bot's write access is called; the installer's doctor checks the target repository.
  const repoLabel = cfg.repoLabel ?? 'sandbox repository';
  if (!cfg.botToken) need('bot token', `no bot token: set GINFLOW_GITHUB_TOKEN to the bot account's token, or a GitHub App (GINFLOW_GITHUB_APP_ID and GINFLOW_GITHUB_APP_PRIVATE_KEY_PATH) installed on the ${repoLabel}.`);
  else {
    try {
      facts.botLogin = cfg.appLogin ?? login(true);
      if (cfg.botLogin && cfg.botLogin !== facts.botLogin) need('bot login', `the token belongs to ${facts.botLogin}, not ${cfg.botLogin}.`);
    } catch (error) {
      need('bot token', `gh cannot use the bot token (${error.message}).`);
    }
  }
  try {
    facts.operatorLogin = login(false);
    if (facts.botLogin && facts.botLogin === facts.operatorLogin) {
      need('gh login', `your own gh login and the bot token are the same account (${facts.botLogin}). The rules check needs your own login and the pull requests the bot's.`);
    }
  } catch (error) {
    need('gh login', `your own gh login is not usable (${collapseWhitespace(error.message)}). Run \`gh auth login\`; the rules check reads rulesets with it.`);
  }

  if (!REPO_NAME.test(cfg.sandboxRepo ?? '')) need(repoLabel, `no ${repoLabel}: set GINFLOW_SANDBOX_REPO to owner/name.`);
  else if (cfg.botToken && facts.botLogin) {
    try {
      const repo = JSON.parse(io.run('gh', ['repo', 'view', cfg.sandboxRepo, '--json', 'nameWithOwner,defaultBranchRef,viewerPermission'], { token: true }));
      facts.defaultBranch = repo.defaultBranchRef?.name;
      if (!facts.defaultBranch) need(repoLabel, `${cfg.sandboxRepo} has no default branch yet; push one commit to it first.`);
      if (cfg.appPermissions) {
        // An installation token has no repository role (`viewerPermission` is empty): the permissions GitHub granted the token are the answer.
        const short = APP_WRITE_PERMISSIONS.filter((p) => cfg.appPermissions[p] !== 'write' && cfg.appPermissions[p] !== 'admin');
        if (short.length > 0) need(repoLabel, `the GitHub App's installation on ${cfg.sandboxRepo} lacks write for ${short.join(', ')}; grant it in the App's Permissions & events, then accept the change on the installation.`);
      } else if (!WRITE_ROLES.has(repo.viewerPermission)) need(repoLabel, `the bot has ${repo.viewerPermission ?? 'no'} permission on ${cfg.sandboxRepo}; it needs write.`);
    } catch (error) {
      need(repoLabel, `the bot cannot read ${cfg.sandboxRepo} (${collapseWhitespace(error.message)}).`);
    }
  }
  return { missing, manual, facts };
}

/** The settings of CAO the Task Workspace depends on: key, required value, and the name of the fact it is reported as. */
const CAO_SETTINGS = [
  ['terminal.backend', 'herdr', 'caoBackend'],
  ['terminal.herdr_session', 'default', 'caoHerdrSession'],
];

/** A value printed by `cao config get` (JSON: `"herdr"`), or the bare text; undefined when empty. */
export function parseCaoSetting(out) {
  const text = String(out).trim();
  try {
    const value = JSON.parse(text);
    return typeof value === 'string' ? value : value === null ? undefined : String(value);
  } catch {
    return text || undefined;
  }
}

const collapseWhitespace = (text) => String(text).replace(/\s+/g, ' ').trim();

/** Find the unique shaped handoff that is exactly the selected ref tip and is not on the default branch's first-parent history. */
export function selectSourcedHandoff(git, ref, defaultBranch) {
  const commit = git.revParse(ref);
  const found = findShapedCommits(git).filter((entry) => entry.commit === commit && parseFrontmatter(git.show(entry.commit, entry.path))?.data.status === 'shaped');
  if (found.length !== 1) return { ok: false, reason: `ref ${ref} at ${commit.slice(0, 8)} must itself be the unique commit setting exactly one spec to status: shaped` };
  if (git.lines('rev-list', '--first-parent', defaultBranch).includes(commit)) return { ok: false, reason: `selected shaped commit ${commit} is on the default branch first-parent` };
  return { ok: true, commit, path: found[0].path };
}

/** Refuse to run when any generated task ref or any-state PR already occupies its namespace. */
export function sourcedCollision(branch, refs, pullRequests) {
  if (refs.includes(branch)) return `task branch ${branch} already exists; refusing to touch existing work`;
  if (pullRequests.length > 0) return `a pre-existing PR already uses ${branch}; refusing to touch it`;
  return null;
}

// ---- default-branch rules ------------------------------------------------------------------------------------------

/**
 * Judge the default branch's active rules. `rules` is the reply of `GET /repos/{r}/rules/branches/{branch}` (it lists only active rules);
 * `rulesets` maps a ruleset id to `GET /repos/{r}/rulesets/{id}` (that reply carries `bypass_actors`; the branch rules do not).
 * Required: a pull request, one approval, approval of the last push, and no bypass actors on the ruleset that requires the pull request.
 * @returns {{ problems: string[], facts: object }}
 */
export function evaluateRules(rules, rulesets) {
  const problems = [];
  const prRules = (Array.isArray(rules) ? rules : []).filter((r) => r.type === 'pull_request');
  if (prRules.length === 0) return { problems: ['no active rule requires a pull request'], facts: { approvals: 0, lastPushApproval: false, bypassActors: [] } };
  const approvals = Math.max(...prRules.map((r) => Number(r.parameters?.required_approving_review_count ?? 0)));
  const lastPushApproval = prRules.some((r) => r.parameters?.require_last_push_approval === true);
  if (approvals < 1) problems.push(`the pull request rule requires ${approvals} approvals, not at least 1`);
  if (!lastPushApproval) problems.push('the pull request rule does not require approval of the most recent reviewable push');
  const bypassActors = [];
  for (const id of new Set(prRules.map((r) => r.ruleset_id))) {
    const detail = rulesets?.[id];
    if (!detail || !Array.isArray(detail.bypass_actors)) {
      problems.push(`cannot read the bypass actors of ruleset ${id} (reading them needs your gh login to have admin on the repository)`);
      continue;
    }
    for (const actor of detail.bypass_actors) bypassActors.push(`${detail.name ?? id}: ${actor.actor_type ?? 'actor'} ${actor.actor_id ?? ''} (${actor.bypass_mode ?? 'always'})`.replace(/\s+/g, ' '));
  }
  if (bypassActors.length > 0) problems.push(`bypass actors exist: ${bypassActors.join('; ')}`);
  return { problems, facts: { approvals, lastPushApproval, bypassActors } };
}

// ---- the throwaway Task Graph ----------------------------------------------------------------------------------------

/**
 * The diamond the check shapes: `a` at the shaped commit, `b` and `c` each stacked on `a` (their PRs target `a`'s branch), `d` on both
 * (its branch merges their reviewed heads; its PR targets the Parent Branch). Each Task writes its own file, so the heads never conflict.
 */
export const CHECK_TASKS = [
  { id: 'a', title: 'Add the integration check file', dependsOn: [], criterion: 'AC-1', text: 'The file INTEGRATION_CHECK.md exists at the repository root and contains the line "ginflow integration check".' },
  { id: 'b', title: 'Add the first stacked note', dependsOn: ['a'], criterion: 'AC-2', text: 'The file integration-check/b.md exists and contains the line "stacked on a".' },
  { id: 'c', title: 'Add the second stacked note', dependsOn: ['a'], criterion: 'AC-3', text: 'The file integration-check/c.md exists and contains the line "stacked on a".' },
  { id: 'd', title: 'Add the joined note', dependsOn: ['b', 'c'], criterion: 'AC-4', text: 'The file integration-check/d.md exists and contains the line "joined b and c".' },
];

/** The Shaped Spec of `CHECK_TASKS` under `slug`. */
export function checkSpecText(slug) {
  const tasks = CHECK_TASKS.map(({ id, title, dependsOn, criterion }) => `  - id: ${id}\n    title: ${title}\n${dependsOn.length > 0 ? `    depends_on: [${dependsOn.join(', ')}]\n` : ''}    acceptance: [${criterion}]`);
  const criteria = CHECK_TASKS.map(({ criterion, text }) => `- **${criterion}**: ${text} Change no other file. Commit it.`);
  return `---\nslug: ${slug}\nstatus: shaped\nfollowup_count: 0\ntasks:\n${tasks.join('\n')}\n---\n\n# Spec: integration check\n\n## Acceptance criteria\n\n${criteria.join('\n')}\n`;
}

const STUCK = new Set(['blocking', 'blocked']);

/**
 * Nothing more happens without a human: every Task is published, a Blocked Run, or waiting behind one (directly or further up the graph).
 * `phases`: Task id -> its phase, undefined while not recorded.
 */
export function graphSettled(defs, phases) {
  const byId = new Map(defs.map((d) => [d.id, d]));
  const stuck = (id) => STUCK.has(phases[id]) || (phases[id] === 'waiting' && byId.get(id).dependsOn.some(stuck));
  return defs.every(({ id }) => phases[id] === 'published' || stuck(id));
}

// ---- real responses against the unit-test mocks ---------------------------------------------------------------------

/** Sample replies as the unit-test mocks (`testkit/`) return them. A test keeps the two CAO samples equal to the fake CAO; the others are compared only against the real tools by the check. */
export const MOCK_SAMPLES = {
  'CAO run-step': { terminal_id: 't1', last_message: 'done', status: 'completed', torn_down: true },
  'CAO handoff-results': { job_id: 'a'.repeat(32), state: 'completed', last_message: 'done' },
  'Inbox send_message': { message_id: 'msg_1', thread_id: 'thr_1', new_thread: true, cursor: 'cur_msg_1', url: 'http://127.0.0.1:1/inbox/thr_1' },
  'Herdr workspace': { type: 'workspace_info', workspace: { workspace_id: 'w1', label: 'x' } },
  'gh pr list': [{ number: 1, url: 'https://github.com/example/orch/pull/1', baseRefName: 'main', headRefName: 'feat/x/y', isDraft: false, labels: [{ name: 'ready_to_merge' }] }],
};

const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);

/** Every path of a JSON value with the set of types seen there: `$`, `$.a.b`, `$.list[]`. Empty arrays have no `[]` children. */
export function shapePaths(value, path = '$', out = new Map()) {
  (out.get(path) ?? out.set(path, new Set()).get(path)).add(typeOf(value));
  if (Array.isArray(value)) for (const item of value) shapePaths(item, `${path}[]`, out);
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) shapePaths(v, `${path}.${k}`, out);
  return out;
}

/**
 * Differences between what a mock returns and what the real tool returned:
 * `missing` (the mock has it, the real reply does not), `type` (they disagree on the type), `extra` (the real reply has a field the mock lacks).
 * Fields below an empty real array are not compared.
 */
export function diffShapes(mockSample, real) {
  const expected = shapePaths(mockSample);
  const actual = shapePaths(real);
  const diffs = [];
  const underEmptyArray = (path) => {
    for (let at = path.lastIndexOf('['); at !== -1; at = path.lastIndexOf('[', at - 1)) {
      const array = path.slice(0, at);
      if (actual.has(array) && !actual.has(`${array}[]`)) return true;
    }
    return false;
  };
  for (const [path, types] of expected) {
    const got = actual.get(path);
    if (!got) {
      if (!underEmptyArray(path)) diffs.push({ kind: 'missing', path });
    } else if (![...got].every((t) => types.has(t) || t === 'null')) diffs.push({ kind: 'type', path, mock: [...types].join('|'), real: [...got].join('|') });
  }
  const parentOf = (path) => path.replace(/(\.[^.[\]]+|\[\])$/, '');
  for (const path of actual.keys()) if (!expected.has(path) && expected.has(parentOf(path))) diffs.push({ kind: 'extra', path });
  return diffs;
}

export const describeDiff = (d) =>
  d.kind === 'missing' ? `the mock returns ${d.path}, the real reply has none` : d.kind === 'type' ? `${d.path} is ${d.real} in the real reply, ${d.mock} in the mock` : `the real reply has ${d.path}, the mock has none`;

// ---- Task Workspace: tabs, step files, the timed-out step -------------------------------------------------------------

export { isCaoTabName, settledTabName } from './tab-names.js';

/**
 * Judge one step's tab from what the check saw: `running` is its label sampled while the step ran (undefined when never seen), `settled` its
 * label after the step settled (undefined when the tab is gone). A step that finished between two samples is not a failure, so a missing
 * running sample is reported as `observedRunning: false` for the caller to weigh across steps.
 * @returns {{ problems: string[], observedRunning: boolean }}
 */
export function judgeStepTab({ agent, role, attempt, running, settled }) {
  const problems = [];
  if (running !== undefined && !isCaoTabName(running, agent)) problems.push(`while running the tab is named "${running}", not CAO's \`${agent}-{4 hex}\``);
  if (settled === undefined) problems.push('the settled step has no tab in the Task Workspace');
  else if (settled !== settledTabName(role, attempt)) problems.push(`once settled the tab is named "${settled}", not "${settledTabName(role, attempt)}"`);
  return { problems, observedRunning: running !== undefined };
}

/**
 * Judge a settled step's files, as the plugin reads them. `result` is `readResult(stepDir)` (`{ status, summary }` or `{ error }`), `verdict`
 * whether the verdict file exists, `acted` whether the Task moved on from the step (the plugin consumed the files, not CAO's `last_message`).
 * A Reviewer needs its verdict file; a `question` result is not a failure but means the Task is waiting for a human.
 * @returns {string[]} problems
 */
export function judgeStepFiles({ role, result, verdict, acted }) {
  if (result.error) return [result.error];
  const problems = [];
  if (result.status === 'error') problems.push(`result.json says the ${role} failed: ${result.summary}`);
  if (role === 'reviewer' && !verdict) problems.push('the Reviewer wrote no verdict file');
  if (result.status === 'done' && !acted) problems.push(`result.json says done, but the plugin did not act on it (the Task has not moved on from the ${role} step)`);
  return problems;
}

/** The step the timeout check runs: a prompt that keeps the agent busy far beyond its timeout, never writing result.json. */
export const TIMEOUT_STEP = { seconds: 5, prompt: 'This is a timeout probe. Run `sleep 600` in your shell and wait for it. Do not write result.json, do not edit anything, and do not stop early.' };

/**
 * CAO's handoff result of the timed-out step. `settled`: CAO reports `state: error` (the case the check proves); `error`: its message, which
 * the check records as it is the "timed out" wording the plugin will show; `timedOut`: that message mentions a timeout.
 */
export function classifyTimeoutResult(raw) {
  const error = raw?.error_message ?? raw?.error ?? null;
  return { settled: raw?.state === 'error', state: raw?.state ?? null, error, timedOut: /time(d)?[ -]?out/i.test(String(error ?? '')) };
}

/** The role of a CAO step, by the agent profile its request names; null for an agent no role uses. `roles`: `workflow.yaml`'s `roles`. */
export const roleOfStep = (agent, roles) => Object.keys(roles ?? {}).find((role) => roles[role]?.agent === agent) ?? null;

// ---- Inbox question states -----------------------------------------------------------------------------------------

/**
 * Every question found in a `read_thread` reply (any object with a `state` text and a `key` or `q`), with its state normalised to
 * `open`, `picked_unsent` ("picked, not sent"), `sent`, `closed` or `other`. Only `sent` is an answer the plugin may act on.
 */
export function questionStates(reply) {
  const found = [];
  const walk = (node) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== 'object') return;
    if (typeof node.state === 'string' && (node.key !== undefined || node.q !== undefined)) {
      const state = questionState(node.state);
      found.push({ key: node.key ?? null, state, raw: node.state });
    }
    Object.values(node).forEach(walk);
  };
  walk(reply);
  return found;
}

/** The messages of a `read_thread` reply (`thread.messages`), or null when the reply has none in that shape. */
export const threadMessages = (reply) => (Array.isArray(reply?.thread?.messages) ? reply.thread.messages : null);

// ---- report --------------------------------------------------------------------------------------------------------

/**
 * One line per check: `PASS`, `FAIL` or `SKIP`; `DIFF` lines flag real replies that differ from the mocks. `info` lines are the polls' log: each
 * poll repeats a running step's status (`slug/task: implementer running`), so a line equal to the last one for its subject (the text before
 * the first `: `) is dropped until that subject says something else.
 */
export function createReporter(write = (line) => console.log(line)) {
  const counts = { pass: 0, fail: 0, skip: 0, diff: 0 };
  const lastInfo = new Map();
  const line = (tag, name, detail) => write(`${tag}  ${name}${detail ? ` - ${detail}` : ''}`);
  return {
    counts,
    pass: (name, detail) => (counts.pass++, line('PASS', name, detail)),
    fail: (name, detail) => (counts.fail++, line('FAIL', name, detail)),
    skip: (name, detail) => (counts.skip++, line('SKIP', name, detail)),
    diff: (name, detail) => (counts.diff++, line('DIFF', name, detail)),
    info(text) {
      const colon = text.indexOf(': ');
      const subject = colon === -1 ? text : text.slice(0, colon);
      if (lastInfo.get(subject) === text) return;
      lastInfo.set(subject, text);
      write(`      ${text}`);
    },
    summary() {
      write(`\n${counts.pass} passed, ${counts.fail} failed, ${counts.skip} skipped; ${counts.diff} real replies differ from the mocks${counts.diff ? ' (update the mocks)' : ''}.`);
      return counts.fail === 0 ? 0 : 1;
    },
  };
}
