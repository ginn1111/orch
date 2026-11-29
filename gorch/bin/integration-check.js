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
import { createCao } from '../src/cao.js';
import { envWithToken, envWithoutToken, loadConfig, PROJECT_FILE } from '../src/config.js';
import { createGit, run } from '../src/git.js';
import { findShapedCommits } from '../src/handoff.js';
import { appBotLogin, installationAccess } from '../src/github-app.js';
import { createInbox, threadName } from '../src/inbox.js';
import { CHECK_TASKS, checkPrerequisites, checkSpecText, createReporter, describeDiff, diffShapes, evaluateRules, graphSettled, MOCK_SAMPLES, parseArgs, questionStates, threadMessages, USAGE } from '../src/integration-check.js';
import { createContext, poll } from '../src/poll.js';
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
// A GitHub App bot: its installation token for the sandbox, and its `{slug}[bot]` login (`gh api user` is refused to installation tokens).
const sandboxOwnerRepo = /^([^/]+)\/([^/]+)$/.exec(sandboxName ?? '');
const app = base.githubApp && sandboxOwnerRepo ? await installationAccess(base.githubApp, { owner: sandboxOwnerRepo[1], repo: sandboxOwnerRepo[2] }) : undefined;
const cfg = { caoUrl: base.caoUrl, botToken: base.githubToken ?? app?.token, appPermissions: app?.permissions, botLogin: process.env.GINFLOW_BOT_LOGIN, appLogin: base.githubApp ? await appBotLogin(base) : undefined, sandboxRepo: sandboxName };
const botEnv = envWithToken({ githubToken: cfg.botToken });
const ownEnv = envWithoutToken(); // the operator's own `gh` login

// ---- prerequisites: nothing is created before they all hold ----------------------------------------------------------
const inboxProbe = createInbox(base, envWithoutToken());
const { missing, facts } = await checkPrerequisites(cfg, {
  fetch: (url) => fetch(url, { signal: AbortSignal.timeout(5000) }),
  run: (cmd, argv, { token } = {}) => run(cmd === 'herdr' ? base.herdrBin : cmd, argv, { env: token ? botEnv : ownEnv }),
  inboxCall: (action, payload) => inboxProbe.call(action, payload),
});
if (missing.length > 0) {
  console.error('Prerequisites missing; nothing was started or created:');
  for (const m of missing) console.error(`  - ${m.name}: ${m.message}`);
  process.exit(2);
}
if (args.prereqsOnly) {
  console.log(`All prerequisites hold: cao-server at ${cfg.caoUrl}, Herdr running, Inbox on, bot ${facts.botLogin}, you ${facts.operatorLogin}, sandbox ${cfg.sandboxRepo} (default branch ${facts.defaultBranch}).`);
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

const made = { messages: new Set() };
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
  await check('Herdr opens the root Task workspace from a specific commit and shows its status label', async () => {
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
    ensure(/\[(EXECUTING|REVIEWING)\]/.test(label), `the workspace label "${label}" shows no status`);
    return `workspace ${task.workspaceId} "${label}", branch ${task.branch} at ${shapedCommit.slice(0, 8)} while ${parentBranch} is at ${tip.slice(0, 8)}`;
  });
  await check('Herdr shows each Task with dependencies as WAITING until they pass review', () => {
    const labels = [];
    for (const { id } of CHECK_TASKS.filter((d) => d.dependsOn.length > 0)) {
      const task = tasks[id];
      ensure(task?.phase === 'waiting', `Task ${id} is ${task?.phase ?? 'not recorded'}, not waiting`);
      ensure(task.workspaceId, `Herdr gave Task ${id} no waiting workspace`);
      const label = JSON.parse(run(base.herdrBin, ['workspace', 'get', task.workspaceId], { env: ownEnv })).result.workspace?.label ?? '';
      ensure(/\[WAITING\]/.test(label), `Task ${id}'s workspace label "${label}" does not show WAITING`);
      labels.push(`"${label}"`);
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
  }
  const allPublished = CHECK_TASKS.every(({ id }) => tasks[id]?.phase === 'published');
  if (allPublished && !handoffNow()?.parentPr) await poll(config, log); // the Parent PR opens in the poll after a failed attempt
  const steps = caoCalls.filter((c) => c.method === 'POST' && c.url.endsWith('/terminals/run-step') && c.body);
  const reviewSteps = steps.filter((c) => c.body.prompt.includes('# Review loop'));
  const implSteps = steps.filter((c) => !c.body.prompt.includes('# Review loop'));
  const cao = createCao(config);
  const rawResult = async (jobId) => tryJson(await (await fetch(`${cfg.caoUrl}/handoff-results/${jobId}`)).text());
  const stuck = (task) => `phase ${task?.phase ?? 'none'}${task?.blocked ? ` (${task.blocked.kind})` : ''}${Date.now() >= deadline ? ' after the timeout' : ''}`;

  // 2. CAO: every step ran the harness in its Task's worktree; handoff-results returns a reply by job ID.
  await check('CAO run-step runs the harness in each Task worktree and handoff-results returns its reply', async () => {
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
    ensure(r.lastMessage.trim() !== '', 'handoff-results returned an empty reply');
    const commits = git('rev-list', '--count', `${task.base}..${task.branch}`);
    ensure(Number(commits) >= 1, 'the harness made no commit on the Task branch');
    return `job ${step.body.job_id}: ${commits} commit(s) on ${task.branch}; reply "${r.lastMessage.trim().slice(0, 60).replace(/\s+/g, ' ')}"`;
  });

  // 3. A real Review Verdict in the real `last_message`.
  await check('The plugin finds and parses a Review Verdict in the real last_message', async () => {
    ensure(reviewSteps.length > 0, 'no Reviewer step reached CAO');
    const step = reviewSteps.at(-1);
    const real = await rawResult(step.body.job_id);
    save('CAO handoff-results (Reviewer)', real, 'CAO handoff-results');
    const r = await cao.result(step.body.job_id);
    ensure(r.status === 'completed', `the Reviewer step reads as ${r.status}${r.error ? `: ${r.error}` : ''}`);
    const verdict = parseVerdict(r.lastMessage);
    ensure(verdict, 'no well-formed verdict block in the Reviewer reply (the plugin would count it as defects)');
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
} catch (error) {
  report.fail('Integration check', error.stack ?? error.message);
} finally {
  globalThis.fetch = realFetch;
  await cleanup();
  console.log(`\nReal responses saved in ${outDir}`);
  process.exitCode = report.summary();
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
  const forcedTask = { ...task, taskId: FORCED_ID, workspaceId: null, phase: 'review', step: null, loop: 1, reportedState: undefined };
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
  return [...Object.values(state.tasks).map((t) => t.workspaceId), ...Object.values(state.handoffs).flatMap((h) => [h.workspaceId, h.parentPr?.workspaceId])].filter(Boolean);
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
