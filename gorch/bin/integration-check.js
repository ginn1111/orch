#!/usr/bin/env node
// Integration check: run BY HAND on the operator's machine, never in CI. It drives one throwaway four-Task Shaped Spec (a diamond: a; b and c
// stacked on a; d on b and c) through the REAL cao-server, a local Plannotator Inbox, Herdr and a sandbox GitHub repository, pushes every
// Task branch and its PR to the sandbox, opens the draft Parent PR, and prints one PASS/FAIL line per check.
// It costs model credits (four real Implementer and Reviewer runs) and never attempts a merge. `--help` explains everything.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { postBlock, recordBlock, taskBranch, taskKey } from '../src/task-lifecycle.js';
import { advanceStep, createCao, readResult, STEP_FILES, stepDir } from '../src/cao.js';
import { closeRoleTab } from '../src/cleanup.js';
import { envWithToken, envWithoutToken, loadConfig, PROJECT_FILE } from '../src/config.js';
import { createGit, run } from '../src/git.js';
import { createHerdr } from '../src/herdr.js';
import { findShapedCommits } from '../src/handoff.js';
import { appBotLogin, installationAccess } from '../src/github-app.js';
import { createInbox, threadName } from '../src/inbox.js';
import { CHECK_TASKS, checkPrerequisites, checkSpecText, classifyTimeoutResult, createReporter, describeDiff, diffShapes, evaluateRules, graphSettled, isCaoTabName, judgeStepFiles, judgeStepTab, MOCK_SAMPLES, parseArgs, questionStates, roleOfStep, selectSourcedHandoff, sourcedCollision, settledTabName, threadMessages, TIMEOUT_STEP, USAGE } from '../src/integration-check.js';
import { createContext, poll } from '../src/poll.js';
import { readTaskGraph } from '../src/task-graph.js';
import { parseFrontmatter } from '../src/yaml.js';
import { READY_LABEL } from '../src/publisher.js';
import { loadState, saveState } from '../src/state.js';
import { decide, parseVerdict } from '../src/verdict.js';
import { parseYaml } from '../src/yaml.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tryJson = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

let args;
try {
  args = parseArgs(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exit(2);
}
if (args.help) {
  console.log(USAGE);
  process.exit(0);
}

const base = loadConfig();
const sandboxName = process.env.GINFLOW_SANDBOX_REPO;
// A GitHub App bot needs both its sandbox installation token and its `{slug}[bot]` login (`gh api user` refuses installation tokens).
const sandboxOwnerRepo = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(sandboxName ?? '');
let app, appLogin, appError;
if (base.githubApp && sandboxOwnerRepo) {
  const [, owner, repo] = sandboxOwnerRepo;
  try {
    const access = await installationAccess(base.githubApp, { owner, repo });
    appLogin = await appBotLogin(base);
    app = access;
  } catch (error) {
    appError = `${error.message}. Check that the configured key is readable here and that the App installation includes ${sandboxName}.`;
  }
}
const cfg = { caoUrl: base.caoUrl, botToken: base.githubToken ?? app?.token, appPermissions: app?.permissions, botLogin: process.env.GINFLOW_BOT_LOGIN, appLogin, sandboxRepo: sandboxName };
const botEnv = envWithToken({ githubToken: cfg.botToken });
const ownEnv = envWithoutToken(); // the operator's own `gh` login

// ---- prerequisites: nothing is created before they all hold ----------------------------------------------------------
const inboxProbe = createInbox(base, envWithoutToken());
const { missing, manual, facts } = await checkPrerequisites(cfg, {
  fetch: (url) => fetch(url, { signal: AbortSignal.timeout(5000) }),
  run: (cmd, argv, { token } = {}) => run(cmd === 'herdr' ? base.herdrBin : cmd, argv, { env: token ? botEnv : ownEnv }),
  inboxCall: (action, payload) => inboxProbe.call(action, payload),
});
if (missing.length > 0) {
  console.error('Prerequisites missing; no workflow resources were created:');
  for (const m of missing) {
    if (m.name === 'bot token' && base.githubApp && !sandboxOwnerRepo) continue;
    console.error(`  - ${m.name}: ${m.name === 'bot token' ? appError ?? m.message : m.message}`);
  }
  process.exit(2);
}
for (const line of manual) console.error(`MANUAL prerequisite: ${line}`);
if (args.prereqsOnly) {
  console.log(`All prerequisites hold: cao-server at ${cfg.caoUrl}${facts.caoBackend ? ` (terminal.backend = ${facts.caoBackend}, terminal.herdr_session = ${facts.caoHerdrSession})` : ''}, Herdr running, Inbox on, bot ${facts.botLogin}, you ${facts.operatorLogin}, sandbox ${cfg.sandboxRepo} (default branch ${facts.defaultBranch}).`);
  process.exit(0);
}

// ---- setup -----------------------------------------------------------------------------------------------------------
const report = createReporter();
const id = Date.now().toString(36);
const slug = `ic-${id}`;
const parentBranch = `ginflow-check/${id}/parent`;
const FORCED_ID = 'a-forced';
const keyOf = (taskId) => taskKey({ slug, taskId });
const forcedKey = keyOf(FORCED_ID);
const work = mkdtempSync(join(tmpdir(), 'ginflow-check-'));
const outDir = args.out ?? mkdtempSync(join(tmpdir(), 'ginflow-check-responses-'));
const clone = join(work, 'sandbox');
const stateDir = join(work, 'state');
const stateDirForced = join(work, 'state-forced');
mkdirSync(outDir, { recursive: true });

const made = { messages: new Set(), workspaces: new Set() };
const responses = []; // { name, mock, real }
let saved = 0;
const save = (name, real, mock) => {
  writeFileSync(join(outDir, `${String(++saved).padStart(2, '0')}-${name.replace(/\W+/g, '-')}.json`), JSON.stringify(real, null, 2));
  responses.push({ name, mock, real });
};

const gh = (argv, input) => run('gh', argv, { cwd: clone, env: botEnv, input });
const git = (...a) => run('git', a, { cwd: clone, env: ownEnv });
const gitBot = (...a) => run('git', a, { cwd: clone, env: botEnv });

async function check(name, fn) {
  try {
    const out = await fn();
    if (out?.skip) report.skip(name, out.skip);
    else report.pass(name, out);
    return true;
  } catch (error) {
    report.fail(name, String(error.message ?? error).split('\n')[0]);
    return false;
  }
}
const ensure = (condition, message) => {
  if (!condition) throw new Error(message);
};

// CAO traffic of in-process polls: every request and response, so the real shapes can be saved and compared.
const caoCalls = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const rec = String(url).startsWith(cfg.caoUrl) ? { method: init?.method ?? 'GET', url: String(url), body: init?.body ? tryJson(init.body) : undefined } : null;
  if (rec) caoCalls.push(rec); // recorded before the answer: a run-step POST is abandoned after the grace period and never answers
  const res = await realFetch(url, init);
  if (rec) {
    rec.status = res.status;
    res.clone().text().then((t) => (rec.response = tryJson(t)), () => {});
  }
  return res;
};

const configFor = (dir) => ({ ...base, repo: clone, stateDir: dir, githubToken: cfg.botToken, defaultBranch: facts.defaultBranch, submitGraceMs: 5000 });
const log = (line) => report.info(line);
const rawResult = async (jobId) => tryJson(await (await fetch(`${cfg.caoUrl}/handoff-results/${jobId}`)).text());
const workflowRoles = () => parseYaml(readFileSync(join(clone, '.ginflow/workflow.yaml'), 'utf8')).roles;
const herdrJson = (...argv) => JSON.parse(run(base.herdrBin, argv, { env: ownEnv }));
const tabList = (workspaceId) => herdrJson('tab', 'list', '--workspace', workspaceId);
/** tab id -> `{ agent, label }` as first seen under CAO's name while its step ran. A settled step's tab is renamed in the Poll that settles it, so it is sampled between Polls. */
const runningTabs = new Map();
function sampleTabs() {
  for (const task of Object.values(tasksNow())) {
    const { tabId, agent } = task?.step ?? {};
    if (!tabId || !task.workspaceId || runningTabs.has(tabId)) continue;
    try {
      const label = (tabList(task.workspaceId).result?.tabs ?? []).find((t) => t.tab_id === tabId)?.label;
      if (isCaoTabName(label, agent)) runningTabs.set(tabId, { agent, label });
    } catch (error) {
      log(`could not sample tabs of ${task.workspaceId}: ${error.message}`);
    }
  }
}
/** Task id -> its record in the real state, undefined while not recorded. */
const tasksNow = () => {
  const { tasks } = loadState(stateDir);
  return Object.fromEntries(CHECK_TASKS.map(({ id }) => [id, tasks[keyOf(id)]]));
};
const handoffNow = () => Object.values(loadState(stateDir).handoffs).find((h) => h.slug === slug);
const isAncestor = (ancestor, rev) => {
  try {
    git('merge-base', '--is-ancestor', ancestor, rev);
    return true;
  } catch {
    return false;
  }
};
/** The branch a Task's PR targets: its one dependency's branch, else the Parent Branch. */
const expectedBase = (def) => (def.dependsOn.length === 1 ? taskBranch({ slug, taskId: def.dependsOn[0] }) : parentBranch);

async function ask(text) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    await rl.question(`\n>>> ${text}\n    Press Enter when done: `);
  } finally {
    rl.close();
  }
}
const interactive = args.prompt && process.stdin.isTTY;

try {
  console.log(`Integration check ${slug}: sandbox ${cfg.sandboxRepo}, working directory ${work}\n`);
  if (args.branch) await runSourcedScenario();
  else {
  gitCloneAndShape();
  const config = configFor(stateDir);
  const repoGit = createGit(clone, envWithoutToken(), envWithToken(config));
  // Old shaped specs in the sandbox's history are not ours: mark them handled so the poll starts only the throwaway Tasks.
  const handoffs = {};
  for (const { commit, path } of findShapedCommits(repoGit).filter((f) => f.path !== `docs/shaped/${slug}.md`)) handoffs[`${commit}:${path}`] = { rejected: 'before the integration check', reported: true, path };
  saveState(stateDir, { handoffs, tasks: {} });
  const shapedCommit = git('rev-parse', 'HEAD~1');

  // 1. Herdr: the root Task's workspace from a specific commit, with its status label; the stacked Tasks wait.
  await poll(config, log);
  let tasks = tasksNow();
  sampleTabs();
  await check('Herdr opens the root Task workspace from a specific commit and shows its fixed label and status', async () => {
    const task = tasks.a;
    ensure(task, 'the poll did not start Task a (see the log lines above)');
    ensure(task.workspaceId, 'Herdr gave no workspace: the plugin fell back to a plain git worktree');
    ensure(task.base === shapedCommit, `the Task base is ${task.base?.slice(0, 8)}, not the shaped commit ${shapedCommit.slice(0, 8)}`);
    const tip = git('rev-parse', parentBranch);
    ensure(tip !== shapedCommit, 'internal: the Parent Branch did not move past the shaped commit');
    ensure(git('merge-base', task.branch, parentBranch) === shapedCommit, `${task.branch} was not created at the shaped commit ${shapedCommit.slice(0, 8)}`);
    const real = JSON.parse(run(base.herdrBin, ['workspace', 'get', task.workspaceId], { env: ownEnv })).result;
    save('Herdr workspace get', real, 'Herdr workspace');
    const label = real.workspace?.label ?? '';
    ensure(label === keyOf('a'), `the workspace label is "${label}", not the fixed ${keyOf('a')}`);
    const shown = /EXECUTING|REVIEWING/.test(JSON.stringify(real)) ? 'status visible in the reply' : 'status token not visible in the reply (not checked)';
    return `workspace ${task.workspaceId} "${label}" (${shown}), branch ${task.branch} at ${shapedCommit.slice(0, 8)} while ${parentBranch} is at ${tip.slice(0, 8)}`;
  });
  await check('Herdr shows each Task with dependencies under its fixed label, WAITING until they pass review', () => {
    const labels = [];
    for (const { id } of CHECK_TASKS.filter((d) => d.dependsOn.length > 0)) {
      const task = tasks[id];
      ensure(task?.phase === 'waiting', `Task ${id} is ${task?.phase ?? 'not recorded'}, not waiting`);
      ensure(task.workspaceId, `Herdr gave Task ${id} no waiting workspace`);
      const real = JSON.parse(run(base.herdrBin, ['workspace', 'get', task.workspaceId], { env: ownEnv })).result;
      const label = real.workspace?.label ?? '';
      ensure(label === keyOf(id), `Task ${id}'s workspace label is "${label}", not the fixed ${keyOf(id)}`);
      labels.push(`"${label}"${/WAITING/.test(JSON.stringify(real)) ? ' WAITING' : ' (WAITING token not visible, not checked)'}`);
    }
    return labels.join(', ');
  });

  // Drive the real Implementers and Reviewers until every Task is published, or nothing more happens without a human.
  const deadline = Date.now() + args.timeoutMinutes * 60_000;
  const phases = () => Object.fromEntries(CHECK_TASKS.map(({ id }) => [id, tasks[id]?.phase]));
  while (!graphSettled(CHECK_TASKS, phases()) && Date.now() < deadline) {
    await sleep(20_000);
    await poll(config, log);
    tasks = tasksNow();
    sampleTabs();
  }
  const allPublished = CHECK_TASKS.every(({ id }) => tasks[id]?.phase === 'published');
  if (allPublished && !handoffNow()?.parentPr) await poll(config, log); // the Parent PR opens in the poll after a failed attempt
  const steps = caoCalls.filter((c) => c.method === 'POST' && c.url.endsWith('/terminals/run-step') && c.body);
  const reviewSteps = steps.filter((c) => c.body.prompt.includes('# Review loop'));
  const implSteps = steps.filter((c) => !c.body.prompt.includes('# Review loop'));
  const cao = createCao(config);
  const stuck = (task) => `phase ${task?.phase ?? 'none'}${task?.blocked ? ` (${task.blocked.kind})` : ''}${Date.now() >= deadline ? ' after the timeout' : ''}`;

  // 2. CAO: every step ran the harness in its Task's worktree; handoff-results reports the step by job ID (its reply is never read).
  await check('CAO run-step runs the harness in each Task worktree and handoff-results reports the step', async () => {
    const task = tasks.a;
    const worktrees = new Set(CHECK_TASKS.map(({ id }) => tasks[id]?.path).filter(Boolean));
    const stray = steps.find((s) => !worktrees.has(s.body.working_directory));
    ensure(!stray, `a step ran in ${stray?.body.working_directory}, not a Task worktree`);
    const step = implSteps.findLast((s) => s.body.working_directory === task?.path);
    ensure(step, 'no Implementer step for Task a reached CAO');
    const real = await rawResult(step.body.job_id);
    save('CAO handoff-results (Implementer)', real, 'CAO handoff-results');
    if (step.response && step.status === 200) save('CAO run-step (Implementer)', step.response, 'CAO run-step');
    const r = await cao.result(step.body.job_id);
    ensure(r.status === 'completed', `handoff-results for ${step.body.job_id} reads as ${r.status}${r.error ? `: ${r.error}` : ''}`);
    ensure(step.body.session_name === keyOf('a') && step.body.teardown === false, `the step was sent with session_name ${step.body.session_name} and teardown ${step.body.teardown}, not the Task's label and false`);
    const commits = git('rev-list', '--count', `${task.base}..${task.branch}`);
    ensure(Number(commits) >= 1, 'the harness made no commit on the Task branch');
    return `job ${step.body.job_id}: ${commits} commit(s) on ${task.branch}; session_name ${step.body.session_name}, teardown false`;
  });

  // 2a. The Task Workspace: each step's tab carried CAO's name while it ran and the plugin's once it settled.
  await check('Each step opens as a tab in the Task Workspace under CAO\'s name and is renamed once it settles', () => {
    const roles = workflowRoles();
    const lines = [];
    let observed = 0;
    for (const { id } of CHECK_TASKS) {
      const task = tasks[id];
      if (!task?.workspaceId) continue;
      const real = tabList(task.workspaceId);
      save(`Herdr tab list (${id})`, real);
      const labels = (real.result?.tabs ?? []).map((t) => t.label);
      ensure(labels.includes('status'), `Task ${id}'s workspace has no status tab (tabs: ${labels.join(', ')})`);
      for (const [role, { tabId }] of Object.entries(task.tabs ?? {})) {
        if (task.step?.role === role) continue; // still running: not settled
        const agent = roles[role]?.agent;
        const judged = judgeStepTab({ agent, role, attempt: task.attempts?.[role], running: runningTabs.get(tabId)?.label, settled: (real.result?.tabs ?? []).find((t) => t.tab_id === tabId)?.label });
        ensure(judged.problems.length === 0, `Task ${id} ${role}: ${judged.problems.join('; ')}`);
        if (judged.observedRunning) observed++;
        lines.push(`${id}/${role} "${runningTabs.get(tabId)?.label ?? '(not sampled while running)'}" -> "${settledTabName(role, task.attempts?.[role])}"`);
      }
    }
    ensure(lines.length > 0, 'no step tab was recorded for any Task (did the steps run without a Task Workspace session? see the log lines above)');
    ensure(observed > 0, `no step's tab was seen under CAO's name while it ran (the poll samples every 20 s; ${lines.join('; ')})`);
    return lines.join('; ');
  });

  // 2b. The agents wrote result.json (and the Reviewer its verdict file) and the plugin acted on them.
  await check('Every real step wrote result.json (the Reviewer also its verdict file) and the plugin acted on it', () => {
    const roles = workflowRoles();
    const problems = [];
    const lines = [];
    for (const [i, step] of steps.entries()) {
      const task = CHECK_TASKS.map(({ id }) => tasks[id]).find((t) => t?.path === step.body.working_directory);
      const role = roleOfStep(step.body.agent, roles);
      if (!task || !role) continue;
      const dir = stepDir(config, step.body.job_id);
      const result = readResult(dir);
      const later = steps.slice(i + 1).some((s) => s.body.working_directory === step.body.working_directory && s.body.agent === step.body.agent);
      const moved = later || task.step?.jobId !== step.body.job_id && (role === 'implementer' ? task.phase !== 'implement' : task.phase !== 'review');
      const found = judgeStepFiles({ role, result, verdict: existsSync(join(dir, STEP_FILES.verdict)), acted: moved });
      problems.push(...found.map((p) => `${task.taskId}/${role} ${step.body.job_id.slice(0, 8)}: ${p}`));
      lines.push(`${task.taskId}/${role} ${result.status ?? 'invalid'}`);
    }
    ensure(lines.length > 0, 'no step reached CAO');
    ensure(problems.length === 0, problems.join('; '));
    return lines.join(', ');
  });

  // 3. A real Review Verdict in the real verdict file.
  await check('The plugin finds and parses a Review Verdict in the Reviewer\'s verdict file', async () => {
    ensure(reviewSteps.length > 0, 'no Reviewer step reached CAO');
    const step = reviewSteps.at(-1);
    const real = await rawResult(step.body.job_id);
    save('CAO handoff-results (Reviewer)', real, 'CAO handoff-results');
    const r = await cao.result(step.body.job_id);
    ensure(r.status === 'completed', `the Reviewer step reads as ${r.status}${r.error ? `: ${r.error}` : ''}`);
    const verdictPath = join(stepDir(config, step.body.job_id), STEP_FILES.verdict);
    ensure(existsSync(verdictPath), `the Reviewer wrote no ${verdictPath}`);
    const verdict = parseVerdict(readFileSync(verdictPath, 'utf8'));
    ensure(verdict, 'no well-formed verdict block in the verdict file (the plugin would count it as defects)');
    const current = verdict.spec_revision === handoffNow()?.specRevision;
    return `verdict "${verdict.verdict}" for commit ${verdict.commit.slice(0, 8)}; spec revision ${current ? 'matches' : 'does NOT match'}`;
  });

  // 4. Every pass pushes the reviewed commit to the sandbox and opens a task PR, targeted by the graph, with ready_to_merge.
  for (const def of CHECK_TASKS) {
    await check(`Task ${def.id}: a pass pushes its reviewed commit and opens a task PR into ${expectedBase(def)} with ready_to_merge`, () => {
      const task = tasks[def.id];
      ensure(task?.phase === 'published', `Task ${def.id} did not reach a pass: ${stuck(task)}`);
      const remote = git('ls-remote', '--heads', 'origin', task.branch).split('\t')[0];
      ensure(remote === task.reviewedCommit, remote ? `origin has ${task.branch} at ${remote.slice(0, 8)}, not the reviewed ${task.reviewedCommit.slice(0, 8)}` : `${task.branch} is not on origin`);
      const raw = JSON.parse(gh(['pr', 'list', '--head', task.branch, '--state', 'open', '--json', 'number,url,baseRefName,headRefName,isDraft,labels']));
      save(`gh pr list (${def.id})`, raw, def.id === 'a' ? 'gh pr list' : undefined);
      ensure(raw.length === 1, `${raw.length} open PRs for ${task.branch}`);
      const [pr] = raw;
      ensure(pr.baseRefName === expectedBase(def), `the PR targets ${pr.baseRefName}, not ${expectedBase(def)}`);
      ensure(pr.labels.some((l) => l.name === READY_LABEL), `the PR lacks the ${READY_LABEL} label`);
      if (def.dependsOn.length > 1) {
        const { body } = JSON.parse(gh(['pr', 'view', pr.url, '--json', 'body']));
        const unlisted = def.dependsOn.filter((id) => !tasks[id]?.prUrl || !body.includes(tasks[id].prUrl));
        ensure(body.startsWith('Merge after:') && unlisted.length === 0, `the PR body does not say to merge ${unlisted.join(', ') || def.dependsOn.join(', ')} first`);
      }
      return `${pr.url} into ${pr.baseRefName}, labelled ${READY_LABEL}`;
    });
  }

  // 5. The stack: b and c start on a's reviewed head; d's base merges b's and c's reviewed heads.
  await check("Stacked Tasks start on their dependencies' reviewed heads, and d's base holds both b's and c's", () => {
    const { a, b, c, d } = tasks;
    ensure(a?.reviewedCommit, `Task a has no reviewed head: ${stuck(a)}`);
    for (const t of [b, c]) ensure(t?.base === a.reviewedCommit, `Task ${t?.taskId ?? '?'} started at ${t?.base?.slice(0, 8) ?? 'nothing'}, not a's reviewed head ${a.reviewedCommit.slice(0, 8)}`);
    ensure(d?.base, `Task d did not start: ${stuck(d)}`);
    for (const t of [b, c]) ensure(t.reviewedCommit && isAncestor(t.reviewedCommit, d.base), `d's base ${d.base.slice(0, 8)} lacks ${t.taskId}'s reviewed head`);
    return `b and c at ${a.reviewedCommit.slice(0, 8)}; d at ${d.base.slice(0, 8)}, holding b ${b.reviewedCommit.slice(0, 8)} and c ${c.reviewedCommit.slice(0, 8)}`;
  });

  // 6. Once every Task passed review, the Parent Branch reaches origin and the draft Parent PR opens. Nobody merges, so it stays a draft.
  await check('Once every Task passed review, the Parent Branch is pushed and a draft Parent PR opens into the default branch', () => {
    ensure(allPublished, `not every Task passed review: ${CHECK_TASKS.map(({ id }) => `${id} ${tasks[id]?.phase ?? 'none'}`).join(', ')}`);
    const parentPr = handoffNow()?.parentPr;
    ensure(parentPr?.url, 'no Parent PR was recorded (see the log lines above)');
    ensure(git('ls-remote', '--heads', 'origin', parentBranch) !== '', `${parentBranch} is not on origin`);
    const pr = JSON.parse(gh(['pr', 'view', parentPr.url, '--json', 'number,url,state,isDraft,baseRefName,headRefName']));
    save('gh pr view (Parent PR)', pr);
    ensure(pr.state === 'OPEN' && pr.isDraft, `the Parent PR is ${pr.state}${pr.isDraft ? ' (draft)' : ', not a draft'}`);
    ensure(pr.headRefName === parentBranch && pr.baseRefName === facts.defaultBranch, `the Parent PR goes from ${pr.headRefName} into ${pr.baseRefName}, not ${parentBranch} into ${facts.defaultBranch}`);
    return `${pr.url}: draft, ${parentBranch} into ${facts.defaultBranch}`;
  });

  // 6a. A step past its timeout: CAO settles it as an error, `teardown: false` keeps its tab, and the plugin closes that tab.
  await timeoutCheck();

  // 7. A forced escalate posts one Inbox message; a re-run does not post twice; a picked-but-unsent answer triggers nothing.
  const commit = tasks.a && ['published', 'blocked', 'blocking'].includes(tasks.a.phase) ? git('rev-parse', tasks.a.branch) : null;
  if (!commit) {
    for (const name of ['A forced escalate posts one Inbox message', 'A re-run does not post the Blocked Run twice', 'A picked-but-unsent answer triggers nothing', 'A sent answer reads as sent']) report.skip(name, 'Task a did not reach review');
  } else await inboxChecks(tasks.a, commit);

  // 8. The default branch's active rules, read with the operator's own gh login. Never a merge.
  await check("The sandbox's default branch requires a pull request, one approval, last-push approval and has no bypass actors", () => {
    const branch = facts.defaultBranch;
    const rules = JSON.parse(run('gh', ['api', `repos/${cfg.sandboxRepo}/rules/branches/${encodeURIComponent(branch)}`], { env: ownEnv }));
    save('gh rules/branches', rules);
    const rulesets = {};
    for (const rulesetId of new Set(rules.filter((r) => r.type === 'pull_request').map((r) => r.ruleset_id))) {
      try {
        rulesets[rulesetId] = JSON.parse(run('gh', ['api', `repos/${cfg.sandboxRepo}/rulesets/${rulesetId}`], { env: ownEnv }));
        save(`gh rulesets ${rulesetId}`, rulesets[rulesetId]);
      } catch {
        // evaluateRules reports it as unreadable
      }
    }
    const { problems, facts: found } = evaluateRules(rules, rulesets);
    ensure(problems.length === 0, problems.join('; '));
    return `${branch}: ${found.approvals} approval(s), last-push approval, no bypass actors (read as ${facts.operatorLogin})`;
  });

  for (const { name, mock, real } of responses) {
    if (!mock) continue;
    for (const d of diffShapes(MOCK_SAMPLES[mock], real)) report.diff(name, describeDiff(d));
  }
  }
} catch (error) {
  report.fail('Integration check', error.stack ?? error.message);
} finally {
  globalThis.fetch = realFetch;
  if (!args.branch) {
    await cleanup();
    console.log(`\nReal responses saved in ${outDir}`);
    process.exitCode = report.summary();
  }
}

// ---- helpers (function declarations: hoisted above their use) -----------------------------------------------------------

function gitCloneAndShape() {
  run('gh', ['repo', 'clone', cfg.sandboxRepo, clone], { env: botEnv });
  git('config', 'credential.helper', '!gh auth git-credential'); // `git push` uses the bot's token through gh
  git('config', 'user.name', facts.botLogin);
  git('config', 'user.email', `${facts.botLogin}@users.noreply.github.com`);
  git('checkout', '-q', '-b', parentBranch, facts.defaultBranch);
  cpSync(join(repoRoot, '.ginflow'), join(clone, '.ginflow'), { recursive: true, filter: (src) => basename(src) !== basename(PROJECT_FILE) }); // never the operator's untracked credentials: `git add -A` follows
  mkdirSync(join(clone, 'docs/shaped'), { recursive: true });
  writeFileSync(join(clone, `docs/shaped/${slug}.md`), checkSpecText(slug));
  git('add', '-A');
  git('commit', '-q', '-m', `Shape: ${slug}`);
  // The Parent Branch moves on after the handoff, so a workspace made "from a specific commit" is distinguishable from one made from its tip.
  writeFileSync(join(clone, 'DRIFT.md'), 'the Parent Branch moved after the handoff\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'Parent Branch moves on');
}

async function inboxChecks(task, commit) {
  const handoff = handoffNow();
  const forcedConfig = configFor(stateDirForced);
  const forcedTask = { ...task, taskId: FORCED_ID, workspaceId: null, phase: 'review', step: null, loop: 1, reportedTokens: undefined };
  // Copies of the Task states in their own state dir: the forced Blocked Run never touches the real ones. Every real Task's copy is inert
  // (blocked, no workspace), so a poll here starts, publishes and shows nothing for them.
  const real = loadState(stateDir);
  const inert = Object.fromEntries(Object.entries(real.tasks).map(([k, t]) => [k, { ...t, workspaceId: null, phase: 'blocked' }]));
  saveState(stateDirForced, { handoffs: real.handoffs, tasks: { ...inert, [forcedKey]: forcedTask } });
  const open = () => {
    const ctx = createContext(forcedConfig, log);
    const rawSends = [];
    const call = ctx.inbox.call;
    ctx.inbox.call = (action, payload) => {
      const reply = call(action, payload);
      if (action === 'send_message') rawSends.push(reply);
      return reply;
    };
    return { ctx, rawSends };
  };
  const threadReply = (threadId) => inboxProbe.call('read_thread', { thread_id: threadId, format: 'full' });
  const agentMessages = (reply) => {
    const messages = threadMessages(reply);
    if (messages) return messages.filter((m) => m.author?.kind !== 'person').length;
    const count = reply?.thread?.message_count ?? reply?.message_count;
    ensure(typeof count === 'number', 'cannot count the thread\'s messages in the read_thread reply (see the saved response)');
    return count;
  };

  const first = open();
  const ctx = first.ctx;
  const forcedState = ctx.state.tasks[forcedKey];
  const verdict = { verdict: 'escalate', commit, spec_revision: handoff.specRevision, defects: [], decision_boundaries: [{ question: 'Forced by the integration check: which option should the Task take?', choices: ['Option A', 'Option B'] }] };
  const decision = decide(verdict, { commit, specRevision: handoff.specRevision, loop: 1, maxLoops: workflowLoops() });
  recordBlock(ctx, forcedState, { ...decision, maxLoops: workflowLoops() }, { commit, specRevision: handoff.specRevision, title: CHECK_TASKS[0].title });
  const pending = structuredClone(forcedState.pendingBlock);
  let threadId = null;
  let firstMessage = null;

  await check('A forced escalate posts one Inbox message', () => {
    ensure(postBlock(ctx, forcedState), 'the Inbox did not take the Blocked Run (see the log lines above)');
    ensure(first.rawSends.length === 1, `${first.rawSends.length} send_message calls`);
    save('Inbox send_message', first.rawSends[0], 'Inbox send_message');
    threadId = forcedState.inboxThreadId;
    firstMessage = forcedState.blocked.messageId;
    made.messages.add(firstMessage);
    ensure(forcedState.phase === 'blocked', `the Task is in phase ${forcedState.phase}, not blocked`);
    const thread = threadReply(threadId);
    save('Inbox read_thread', thread);
    ensure(agentMessages(thread) === 1, `the thread holds ${agentMessages(thread)} messages from the plugin, not 1`);
    return `thread ${threadId} "${threadName({ slug, taskId: FORCED_ID })}", message ${firstMessage}${first.rawSends[0].url ? `, ${first.rawSends[0].url}` : ''}`;
  });

  await check('A re-run does not post the Blocked Run twice', () => {
    ensure(threadId, 'there is no first message to re-run');
    const again = open();
    const retried = again.ctx.state.tasks[forcedKey];
    retried.phase = 'blocking'; // as after a poll that crashed before it saw the reply
    retried.pendingBlock = structuredClone(pending);
    delete retried.blocked;
    ensure(postBlock(again.ctx, retried), 'the re-run was not accepted by the Inbox');
    ensure(retried.blocked.messageId === firstMessage, `the re-run got message ${retried.blocked.messageId}, not ${firstMessage}`);
    const thread = threadReply(threadId);
    ensure(agentMessages(thread) === 1, `the thread holds ${agentMessages(thread)} messages after the re-run`);
    return `same message ${firstMessage}, still 1 message in the thread`;
  });

  if (!interactive) {
    report.skip('A picked-but-unsent answer triggers nothing', args.prompt ? 'stdin is not a terminal' : '--no-prompt');
    report.skip('A sent answer reads as sent', args.prompt ? 'stdin is not a terminal' : '--no-prompt');
    return;
  }
  await ask(`In the Inbox thread ${threadId}${first.rawSends[0]?.url ? ` (${first.rawSends[0].url})` : ''}, PICK a choice for the question but do NOT send the reply.`);
  await check('A picked-but-unsent answer triggers nothing', async () => {
    const before = snapshot(forcedKey, threadId);
    const thread = threadReply(threadId);
    save('Inbox read_thread (picked, not sent)', thread);
    const states = questionStates(thread);
    ensure(states.some((s) => s.state === 'picked_unsent'), `no question reads as "picked, not sent" (states seen: ${states.map((s) => s.raw).join(', ') || 'none'}); did you pick without sending?`);
    ensure(!states.some((s) => s.state === 'sent'), 'a question already reads as sent');
    await poll(forcedConfig, log);
    const after = snapshot(forcedKey, threadId);
    ensure(JSON.stringify(before) === JSON.stringify(after), `a poll changed something: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
    return 'a poll left the Task, the thread, origin and the sandbox PRs unchanged';
  });
  await ask('Now SEND the reply, so the answer is sent.');
  await check('A sent answer reads as sent', () => {
    const thread = threadReply(threadId);
    save('Inbox read_thread (sent)', thread);
    const states = questionStates(thread);
    ensure(states.some((s) => s.state === 'sent'), `no question reads as sent (states seen: ${states.map((s) => s.raw).join(', ') || 'none'})`);
    return `states: ${states.map((s) => s.raw).join(', ')}`;
  });
}

/**
 * A throwaway Task Workspace and a real Implementer step with a 5 second timeout, driven through the plugin's own `advanceStep` (so its
 * submit, tab tracking, settle and rename are what run). The agent is told to sleep and never write result.json, so only the timeout can end it.
 * Expected: CAO's handoff result is `error`, the tab is still in the workspace (`teardown: false`), and the plugin's `closeRoleTab` (what the
 * role's next step runs first) closes it.
 */
async function timeoutCheck() {
  const label = keyOf('timeout-probe');
  let ws = null;
  let outcome = null;
  const settled = await check('A step past its timeout settles as an error in CAO\'s handoff result and its tab survives teardown: false', async () => {
    const config = configFor(join(work, 'state-timeout'));
    saveState(config.stateDir, { handoffs: {}, tasks: {} });
    const ctx = createContext(config, log);
    ws = ctx.herdr.createWorkspace({ label });
    made.workspaces.add(ws);
    const task = { slug, taskId: 'timeout-probe', workspaceId: ws, path: clone, phase: 'implement' };
    const implementer = workflowRoles().implementer;
    const request = () => ({ agent: implementer.agent, provider: implementer.provider, workingDirectory: clone, timeoutSeconds: TIMEOUT_STEP.seconds, prompt: TIMEOUT_STEP.prompt });
    const stop = Date.now() + 5 * 60_000;
    let r = await advanceStep(ctx, task, 'implementer', request, { tab: true });
    while (r.status === 'running' && Date.now() < stop) {
      await sleep(3000);
      r = await advanceStep(ctx, task, 'implementer', request, { tab: true });
    }
    ensure(r.status === 'error', `the step with a ${TIMEOUT_STEP.seconds} s timeout ended as ${r.status}, not error`);
    const post = caoCalls.findLast((c) => c.method === 'POST' && c.url.endsWith('/terminals/run-step') && c.body?.timeout === TIMEOUT_STEP.seconds);
    ensure(post, 'no run-step with the tiny timeout reached CAO');
    const raw = await rawResult(post.body.job_id);
    save('CAO handoff-results (timed-out step)', raw);
    const judged = classifyTimeoutResult(raw);
    ensure(judged.settled, `handoff-results for the timed-out step reads state ${judged.state}, not error`);
    outcome = { jobId: post.body.job_id, ...judged };
    const tabId = task.tabs?.implementer?.tabId;
    ensure(tabId, 'the plugin never noted the timed-out step\'s tab (no tab appeared in the Task Workspace under the agent name)');
    const tabs = tabList(ws).result?.tabs ?? [];
    ensure(tabs.some((t) => t.tab_id === tabId), `the timed-out step's tab ${tabId} is gone: CAO tore it down despite teardown: false`);
    Object.assign(outcome, { tabId, task, ctx, ws });
    return `job ${post.body.job_id}: state error, CAO says "${String(judged.error).slice(0, 120)}"${judged.timedOut ? '' : ' (no mention of a timeout)'}; tab ${tabId} still open`;
  });
  await check('The plugin closes the timed-out step\'s tab before the role\'s next step', () => {
    if (!settled) return { skip: 'the timed-out step did not settle as expected' };
    closeRoleTab(outcome.ctx, outcome.task, 'implementer');
    const tabs = tabList(outcome.ws).result?.tabs ?? [];
    ensure(!tabs.some((t) => t.tab_id === outcome.tabId), `tab ${outcome.tabId} is still in the Task Workspace after closeRoleTab`);
    ensure(!outcome.task.tabs?.implementer, 'the plugin still tracks the closed tab');
    return `tab ${outcome.tabId} closed; workspace keeps ${tabs.map((t) => `"${t.label}"`).join(', ')}`;
  });
}

function workflowLoops() {
  return Number(parseYaml(readFileSync(join(clone, '.ginflow/workflow.yaml'), 'utf8')).max_review_loops ?? 3);
}

/** What a poll must not change while an answer is picked but unsent. */
function snapshot(taskKeyName, threadId) {
  const state = loadState(stateDirForced);
  const reply = inboxProbe.call('read_thread', { thread_id: threadId, format: 'full' });
  return {
    task: state.tasks[taskKeyName],
    messages: (threadMessages(reply) ?? []).map((m) => m.id),
    origin: git('ls-remote', '--heads', 'origin'),
    prs: gh(['pr', 'list', '--state', 'all', '--json', 'number']),
  };
}

/** The throwaway run's open PRs on the sandbox: the task PRs from the bottom of the stack up (d before a), then the Parent PR. */
function openPrs() {
  const rank = (head) => (head === parentBranch ? -1 : CHECK_TASKS.findIndex(({ id }) => taskBranch({ slug, taskId: id }) === head));
  return JSON.parse(gh(['pr', 'list', '--state', 'open', '--limit', '200', '--json', 'url,headRefName']))
    .filter((pr) => pr.headRefName === parentBranch || pr.headRefName.startsWith(`feat/${slug}/`))
    .sort((x, y) => rank(y.headRefName) - rank(x.headRefName));
}

/** Every Herdr workspace the run's polls left open: the Tasks' (worktree or waiting) and the Parent PR's. */
function openWorkspaces() {
  const state = loadState(stateDir);
  return [...made.workspaces, ...Object.values(state.tasks).map((t) => t.workspaceId), ...Object.values(state.handoffs).flatMap((h) => [h.workspaceId, h.parentPr?.workspaceId])].filter(Boolean);
}

async function runSourcedScenario() {
  let sourceCommit;
  let scenarioBranch;
  let scenarioSlug;
  try {
    run('gh', ['repo', 'clone', cfg.sandboxRepo, clone], { env: botEnv });
    git('config', 'credential.helper', '!gh auth git-credential');
    git('config', 'user.name', facts.botLogin);
    git('config', 'user.email', `${facts.botLogin}@users.noreply.github.com`);
    git('check-ref-format', '--branch', args.branch);
    git('fetch', '--no-tags', 'origin', `refs/heads/${args.branch}`);
    sourceCommit = git('rev-parse', 'FETCH_HEAD');
    scenarioBranch = `ginflow-check/${id}/parent`;
    git('checkout', '-q', '-b', scenarioBranch, sourceCommit);
    const repoGit = createGit(clone, envWithoutToken(), envWithToken({ ...base, githubToken: cfg.botToken }));
    const selected = selectSourcedHandoff(repoGit, sourceCommit, `origin/${facts.defaultBranch}`);
    ensure(selected.ok, selected.reason);
    const handoff = selected;
    const spec = readTaskGraph(git('show', `${handoff.commit}:${handoff.path}`));
    ensure(spec.ok, `selected handoff ${handoff.path} is invalid: ${spec.reason}`);
    scenarioSlug = spec.spec.slug;
    for (const task of spec.spec.tasks) {
      const branch = taskBranch({ slug: scenarioSlug, taskId: task.id });
      const remoteRefs = git('ls-remote', '--heads', 'origin', branch).split('\n').filter(Boolean).map((line) => line.split('\t')[1]?.replace('refs/heads/', '')).filter(Boolean);
      const prs = JSON.parse(gh(['pr', 'list', '--state', 'all', '--head', `${cfg.sandboxRepo.split('/')[0]}:${branch}`, '--json', 'number,url']));
      ensure(!sourcedCollision(branch, remoteRefs, prs), sourcedCollision(branch, remoteRefs, prs));
    }
    const oldHandoffs = Object.fromEntries(findShapedCommits(repoGit).filter((f) => f.commit !== handoff.commit).map((f) => [`${f.commit}:${f.path}`, { commit: f.commit, path: f.path, rejected: 'historical handoff excluded by selected branch scenario', reported: true }]));
    saveState(stateDir, { handoffs: oldHandoffs, tasks: {} });
    report.pass('Source ref provenance', `${args.branch} resolved to ${sourceCommit}; selected shaped event ${handoff.commit} (${handoff.path})`);
    const config = configFor(stateDir);
    await poll(config, log);
    const state = loadState(stateDir);
    const recorded = Object.values(state.handoffs).find((h) => h.commit === handoff.commit && h.path === handoff.path);
    ensure(recorded, `watcher did not record ${handoff.commit}:${handoff.path} during poll`);
    report.pass('Watcher scan and handoff', `${recorded.slug} detected at ${recorded.commit}`);
    const taskDefs = spec.spec.tasks;
    const states = () => loadState(stateDir);
    const scheduled = () => taskDefs.map((d) => states().tasks[taskKey({ slug: scenarioSlug, taskId: d.id })]);
    ensure(scheduled().some(Boolean), `poll did not schedule tasks for ${scenarioSlug}`);
    report.pass('Task scheduling', scheduled().filter(Boolean).map((t) => `${t.taskId}:${t.phase}`).join(', '));
    // A Blocked Run waits for your answer in the Inbox, and the Task goes on from your Human Decision; --no-prompt ends the wait there.
    // Nothing is read from stdin (the answer is the Inbox's), so this needs no terminal: `docker compose run -T` waits too.
    const waitForAnswers = args.prompt;
    const settledPhases = waitForAnswers ? ['published', 'abandoned'] : ['published', 'blocked', 'blocking', 'abandoned'];
    const awaiting = new Map(); // task key -> the Blocked Run message waiting for an answer
    const watchDecisions = () => {
      const current = scheduled();
      for (const [i, def] of taskDefs.entries()) {
        const task = current[i];
        if (!task) continue;
        const key = taskKey(task);
        if (task.phase === 'blocked' && awaiting.get(key) !== task.blocked.messageId) {
          awaiting.set(key, task.blocked.messageId);
          const question = task.blocked.questions?.[0]?.prompt ?? task.blocked.summary;
          report.pass(`Task ${def.id} Blocked Run posted to the Inbox`, `${task.blocked.kind}: ${question} (thread ${task.inboxThreadId}, message ${task.blocked.messageId})`);
          if (waitForAnswers) {
            const choices = task.blocked.questions?.[0]?.choices ?? [];
            console.log(`\n>>> ${key} asks in the Inbox (in Docker: http://127.0.0.1:19400/, run with --service-ports).${choices.length ? ` Pick one of ${choices.join(', ')}, or answer in words (that narrows the spec),` : ' Answer it'} and SEND the reply; the next poll takes it.\n`);
          }
        } else if (awaiting.has(key) && !['blocked', 'blocking'].includes(task.phase)) {
          awaiting.delete(key);
          const decision = task.decision ? `${task.decision.choice}${task.decision.answers?.length ? `: ${task.decision.answers.map((a) => a.answer).join('; ')}` : ''}` : 'recorded';
          report.pass(`Task ${def.id} Human Decision taken from the Inbox`, `${decision}; now ${task.phase}`);
        }
      }
    };
    watchDecisions();
    const deadline = Date.now() + args.timeoutMinutes * 60_000;
    while (Date.now() < deadline && scheduled().some((t) => !t || !settledPhases.includes(t.phase))) {
      await sleep(20_000);
      await poll(config, log);
      watchDecisions();
    }
    for (const key of awaiting.keys()) {
      if (waitForAnswers) report.fail(`${key} Human Decision`, 'no sent answer was taken before the timeout');
      else report.skip(`${key} Human Decision`, '--no-prompt');
    }
    const tasks = scheduled();
    for (const [i, def] of taskDefs.entries()) {
      const task = tasks[i];
      if (!task) report.fail(`Task ${def.id} review/publish`, 'no task state was recorded');
      else if (task.phase === 'published') {
        try {
          const prs = JSON.parse(gh(['pr', 'list', '--head', `${cfg.sandboxRepo.split('/')[0]}:${task.branch}`, '--state', 'open', '--json', 'number,url,headRefName,baseRefName,labels']));
          ensure(prs.length === 1, `${prs.length} open PRs for ${task.branch}`);
          ensure(prs[0].headRefName === task.branch, `PR head ${prs[0].headRefName} does not match ${task.branch}`);
          ensure(prs[0].labels.some((label) => label.name === READY_LABEL), `PR does not have ${READY_LABEL}`);
          report.pass(`Task ${def.id} review/publish`, `${task.reviewedCommit} -> ${prs[0].url} into ${prs[0].baseRefName}, ${READY_LABEL}`);
        } catch (error) { report.fail(`Task ${def.id} review/publish`, error.message); }
      } else if (task.phase === 'abandoned') report.skip(`Task ${def.id} review/publish`, 'abandoned by the Human Decision');
      else report.fail(`Task ${def.id} review/publish`, `ended in ${task.phase}${task.blocked ? ` (${task.blocked.kind})` : ''}`);
    }
    const parent = loadState(stateDir).handoffs[`${handoff.commit}:${handoff.path}`];
    if (parent?.parentPr) report.pass('Parent outcome', `${parent.parentPr.url} (${parent.parentPr.ready ? 'ready' : 'draft'})`);
    else if (tasks.every((t) => t?.phase === 'published')) {
      await poll(config, log);
      const synced = loadState(stateDir).handoffs[`${handoff.commit}:${handoff.path}`];
      if (synced?.parentPr) report.pass('Parent outcome', `${synced.parentPr.url} (${synced.parentPr.ready ? 'ready' : 'draft'})`);
      else report.fail('Parent outcome', 'all tasks passed review but Parent PR was not recorded; inspect poll logs');
    } else report.skip('Parent outcome', 'not all tasks passed review');
    report.skip('Project build/verification', 'no explicit project verification command is configured in the selected project');
  } catch (error) {
    report.fail('Sourced scenario', error.message);
  } finally {
    if (args.keep) console.log(`--keep: selected branch ${args.branch} unchanged; scenario branches ${scenarioBranch ?? 'not created'}, workspace ${work}`);
    else {
      // Only delete the generated scenario branch; the selected source ref is never pushed or deleted.
      if (scenarioBranch && existsSync(clone)) {
        const tasks = loadState(stateDir).tasks;
        const refs = Object.values(tasks).map((task) => task.branch).filter(Boolean);
        for (const branch of refs) {
          try {
            const prs = JSON.parse(gh(['pr', 'list', '--head', `${cfg.sandboxRepo.split('/')[0]}:${branch}`, '--state', 'open', '--json', 'number,url']));
            for (const pr of prs) gh(['pr', 'close', pr.url]);
          } catch (error) { report.fail(`cleanup: close scenario PR ${branch}`, error.message); }
        }
        try {
          const parent = Object.values(loadState(stateDir).handoffs).find((h) => h.commit === sourceCommit)?.parentPr;
          if (parent?.url) gh(['pr', 'close', parent.url]);
        } catch (error) { report.fail('cleanup: close scenario Parent PR', error.message); }
        for (const messageId of Object.values(loadState(stateDir).tasks).map((t) => t.inboxMessageId).filter(Boolean)) {
          try { inboxProbe.call('resolve_message', { message_id: messageId }); } catch (error) { report.fail(`cleanup: resolve Inbox message ${messageId}`, error.message); }
        }
        for (const ws of Object.values(loadState(stateDir).tasks).map((t) => t.workspaceId).filter(Boolean)) {
          try { run(base.herdrBin, ['workspace', 'close', ws], { env: ownEnv }); } catch (error) { report.fail(`cleanup: workspace ${ws}`, error.message); }
        }
        try {
          for (const line of git('worktree', 'list', '--porcelain').split('\n')) if (line.startsWith('worktree ') && line.slice(9) !== clone) git('worktree', 'remove', '--force', line.slice(9));
        } catch (error) { report.fail('cleanup: remove task worktrees', error.message); }
        try {
          const remote = git('ls-remote', '--heads', 'origin', ...refs, scenarioBranch).split('\n').map((line) => line.split('\t')[1]?.replace('refs/heads/', '')).filter(Boolean);
          if (remote.length) gitBot('push', 'origin', '--delete', ...remote);
        } catch (error) { report.fail('cleanup: delete scenario refs', error.message); }
        try { git('branch', '-D', ...refs, scenarioBranch); } catch (error) { report.fail('cleanup: local scenario branches', error.message); }
      }
      if (existsSync(work)) rmSync(work, { recursive: true, force: true });
    }
    for (const { name, mock, real } of responses) if (mock) for (const d of diffShapes(MOCK_SAMPLES[mock], real)) report.diff(name, describeDiff(d));
    console.log(`\nReal responses saved in ${outDir}`);
    process.exitCode = report.summary();
  }
}

async function cleanup() {
  if (args.keep) {
    const prs = existsSync(clone) ? openPrs().map((pr) => pr.url) : [];
    console.log(`\n--keep: left in place: ${clone} (branches ${parentBranch}, feat/${slug}/*), Herdr workspaces ${openWorkspaces().join(', ') || 'none'}, Inbox threads of messages ${[...made.messages].join(', ') || 'none'}, PRs ${prs.join(', ') || 'none'}.`);
    return;
  }
  const step = (name, fn) => {
    try {
      fn();
    } catch (error) {
      report.fail(`cleanup: ${name}`, String(error.message).split('\n')[0]);
    }
  };
  if (!existsSync(clone)) return void rmSync(work, { recursive: true, force: true });
  // A task PR closed with its branch deleted closes the PRs stacked on it: close from the bottom of the stack up. The Parent Branch, the
  // base of the Parent PR and of d's PR, is deleted last, with the other throwaway branches.
  let prs = [];
  step('list the throwaway PRs', () => (prs = openPrs()));
  for (const { url, headRefName } of prs) step(`close ${url}`, () => gh(['pr', 'close', url, ...(headRefName === parentBranch ? [] : ['--delete-branch'])]));
  for (const workspaceId of openWorkspaces()) step(`close Herdr workspace ${workspaceId}`, () => run(base.herdrBin, ['workspace', 'close', workspaceId], { env: ownEnv }));
  step('remove worktrees and local branches', () => {
    for (const line of git('worktree', 'list', '--porcelain').split('\n')) if (line.startsWith('worktree ') && line.slice(9) !== clone) git('worktree', 'remove', '--force', line.slice(9));
    for (const branch of git('for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n')) {
      if (branch.startsWith('feat/') && branch.includes(slug)) git('branch', '-D', branch);
    }
  });
  step('delete the throwaway branches on origin', () => {
    const remote = git('ls-remote', '--heads', 'origin').split('\n').map((l) => l.split('\t')[1]?.replace('refs/heads/', '')).filter((b) => b && (b === parentBranch || b.startsWith(`feat/${slug}/`)));
    if (remote.length > 0) gitBot('push', 'origin', '--delete', ...remote);
  });
  for (const messageId of made.messages) step(`resolve the Inbox thread of message ${messageId}`, () => inboxProbe.call('resolve_message', { message_id: messageId }));
  step('remove the working directory', () => rmSync(work, { recursive: true, force: true }));
}
