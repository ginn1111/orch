// The pure parts of the integration check (`bin/integration-check.js`). The script itself runs by hand against real tools and is never run here.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { InboxRefused, InboxUnreachable } from '../src/inbox.js';
import { checkPrerequisites, createReporter, diffShapes, describeDiff, evaluateRules, MOCK_SAMPLES, parseArgs, questionStates } from '../src/integration-check.js';
import { createWorld } from '../testkit/world.js';

const script = fileURLToPath(new URL('../bin/integration-check.js', import.meta.url));
const cfg = { caoUrl: 'http://cao', botToken: 't', sandboxRepo: 'bot/sandbox' };
const repoJson = JSON.stringify({ nameWithOwner: 'bot/sandbox', defaultBranchRef: { name: 'main' }, viewerPermission: 'WRITE' });
const goodIo = (over = {}) => ({
  fetch: async () => ({ status: 404 }),
  run: (cmd, args, { token } = {}) => (cmd === 'herdr' ? 'status: running\nversion: 1' : args[0] === 'repo' ? repoJson : token ? 'ginflow-bot\n' : 'maintainer\n'),
  inboxCall: () => ({ threads: [] }),
  ...over,
});

describe('prerequisites', () => {
  it('passes when everything is there', async () => {
    const { missing, facts } = await checkPrerequisites(cfg, goodIo());
    assert.deepEqual(missing, []);
    assert.deepEqual(facts, { botLogin: 'ginflow-bot', maintainerLogin: 'maintainer', defaultBranch: 'main' });
  });

  it('lists every missing prerequisite, in one go', async () => {
    const { missing } = await checkPrerequisites(
      { caoUrl: 'http://cao' },
      goodIo({
        fetch: async () => {
          throw new Error('ECONNREFUSED');
        },
        run: (cmd) => (cmd === 'herdr' ? 'status: not running' : (() => { throw new Error('not logged in'); })()),
        inboxCall: () => {
          throw new InboxRefused('inbox is off');
        },
      }),
    );
    assert.deepEqual(missing.map((m) => m.name), ['cao-server', 'herdr', 'Inbox', 'bot token', 'gh login', 'sandbox repository']);
    assert.match(missing[0].message, /not reachable at http:\/\/cao/);
  });

  it('tells an unusable Inbox command from an Inbox that is off', async () => {
    const { missing } = await checkPrerequisites(cfg, goodIo({ inboxCall: () => { throw new InboxUnreachable('no such command'); } }));
    assert.match(missing[0].message, /not usable/);
  });

  it('refuses to run when the maintainer login is the bot, a wrong bot, or the bot cannot write', async () => {
    assert.match((await checkPrerequisites(cfg, goodIo({ run: (c, a) => (c === 'herdr' ? 'status: running' : 'same') }))).missing[0].message, /same account/);
    assert.match((await checkPrerequisites({ ...cfg, botLogin: 'other' }, goodIo())).missing[0].message, /not other/);
    const readOnly = goodIo({ run: (c, a, o) => (c === 'herdr' ? 'status: running' : a[0] === 'repo' ? repoJson.replace('WRITE', 'READ') : o?.token ? 'bot' : 'me') });
    assert.match((await checkPrerequisites(cfg, readOnly)).missing[0].message, /READ permission/);
  });
});

describe('default-branch rules', () => {
  const pr = (parameters = {}, ruleset_id = 7) => ({ type: 'pull_request', ruleset_id, parameters: { required_approving_review_count: 1, require_last_push_approval: true, ...parameters } });
  const ruleset = (bypass_actors = []) => ({ 7: { name: 'default', bypass_actors } });

  it('accepts a pull request rule with one approval, last-push approval and no bypass actors', () => {
    assert.deepEqual(evaluateRules([pr()], ruleset()).problems, []);
  });
  it('reports each missing requirement', () => {
    assert.match(evaluateRules([], {}).problems[0], /no active rule requires a pull request/);
    assert.equal(evaluateRules([pr({ required_approving_review_count: 0 })], ruleset()).problems.length, 1);
    assert.match(evaluateRules([pr({ require_last_push_approval: false })], ruleset()).problems[0], /most recent reviewable push/);
    assert.match(evaluateRules([pr()], ruleset([{ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' }])).problems[0], /bypass actors exist: default: RepositoryRole 5/);
  });
  it('does not call unreadable bypass actors empty', () => {
    assert.match(evaluateRules([pr()], {}).problems[0], /cannot read the bypass actors/);
  });
});

describe('real responses against the mocks', () => {
  it('finds nothing when the real reply has the mock shape (extra values aside)', () => {
    assert.deepEqual(diffShapes(MOCK_SAMPLES['CAO handoff-results'], { job_id: 'x', state: 'completed', last_message: 'hi' }), []);
  });
  it('flags missing, retyped and extra fields', () => {
    const diffs = diffShapes(MOCK_SAMPLES['CAO handoff-results'], { job_id: 'x', state: 3, status: 'ok' });
    assert.deepEqual(diffs.map((d) => d.kind).sort(), ['extra', 'missing', 'type']);
    assert.deepEqual(diffs.map(describeDiff).sort(), ['$.state is number in the real reply, string in the mock', 'the mock returns $.last_message, the real reply has none', 'the real reply has $.status, the mock has none']);
  });
  it('does not compare fields below an empty real array', () => {
    assert.deepEqual(diffShapes(MOCK_SAMPLES['gh pr list'], []), []);
  });

  it('keeps the samples equal to what the fakes return', async () => {
    const w = await createWorld();
    try {
      w.cao.queue({ state: 'completed', last_message: 'done' });
      const jobId = 'a'.repeat(32);
      const post = await (await fetch(`${w.cao.url}/terminals/run-step`, { method: 'POST', body: JSON.stringify({ job_id: jobId, agent: 'a', provider: 'p', prompt: 'x', working_directory: '/tmp' }) })).json();
      const result = await (await fetch(`${w.cao.url}/handoff-results/${jobId}`)).json();
      assert.deepEqual(diffShapes(MOCK_SAMPLES['CAO run-step'], post), []);
      assert.deepEqual(diffShapes(MOCK_SAMPLES['CAO handoff-results'], result), []);
      assert.deepEqual(diffShapes(post, MOCK_SAMPLES['CAO run-step']), []);
    } finally {
      await w.close();
    }
  });
});

describe('Inbox question states', () => {
  it('reads the states of read_thread questions', () => {
    const reply = { thread: { open_questions: [{ key: 'q-1', q: 'Q1', state: 'open' }, { key: 'q-2', state: 'picked, not sent' }], messages: [{ questions: [{ key: 'q-3', state: 'sent: "A"' }, { key: 'q-4', state: 'replaced by msg_2/q-1' }] }] } };
    assert.deepEqual(questionStates(reply).map((q) => q.state), ['open', 'picked_unsent', 'sent', 'closed']);
  });
});

describe('reporter and script', () => {
  it('prints one line per check and exits non-zero on a failure', () => {
    const lines = [];
    const r = createReporter((l) => lines.push(l));
    r.pass('a');
    r.fail('b', 'why');
    r.skip('c', 'because');
    r.diff('d', 'x');
    assert.deepEqual(lines, ['PASS  a', 'FAIL  b - why', 'SKIP  c - because', 'DIFF  d - x']);
    assert.equal(r.summary(), 1);
  });
  it('parses options and rejects unknown ones', () => {
    assert.deepEqual(parseArgs(['--keep', '--timeout', '5', '--prereqs-only']), { help: false, prereqsOnly: true, keep: true, prompt: true, out: null, timeoutMinutes: 5 });
    assert.throws(() => parseArgs(['--nope']), /unknown option/);
  });
  it('stops with a clear message before doing anything when prerequisites are missing', () => {
    const env = { PATH: process.env.PATH, GINFLOW_CAO_URL: 'http://127.0.0.1:1', GINFLOW_INBOX_COMMAND: '/nonexistent' };
    let failure;
    try {
      execFileSync('node', [script, '--prereqs-only'], { env, encoding: 'utf8', stdio: 'pipe' });
    } catch (error) {
      failure = error;
    }
    assert.equal(failure.status, 2);
    assert.match(failure.stderr, /Prerequisites missing; nothing was started or created/);
    assert.match(failure.stderr, /sandbox repository/);
  });
});
