import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/gorch', import.meta.url));

/** A checkout in a temp dir, linked from a bin dir like ~/.local/bin, with a `docker` that records its arguments. */
function machine(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gorch-integration-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const checkout = join(dir, 'checkout');
  mkdirSync(join(checkout, 'gorch/bin'), { recursive: true });
  writeFileSync(join(checkout, 'gorch/bin/gorch'), readFileSync(cli), { mode: 0o755 });
  mkdirSync(join(checkout, 'docker/integration'), { recursive: true });
  writeFileSync(join(checkout, 'docker/integration/smoke-test.sh'), 'echo "smoke in $PWD"\n');
  mkdirSync(join(dir, 'bin'));
  symlinkSync(join(checkout, 'gorch/bin/gorch'), join(dir, 'bin/gorch'));
  const log = join(dir, 'docker.log');
  writeFileSync(join(dir, 'bin/docker'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\nexit "\${FAKE_DOCKER_STATUS:-0}"\n`, { mode: 0o755 });
  const cwd = join(dir, 'elsewhere');
  mkdirSync(cwd);
  const run = (args, env = {}) => spawnSync('gorch', args, {
    cwd, encoding: 'utf8', env: { PATH: `${dir}/bin:/usr/bin:/bin`, HOME: dir, ...env },
  });
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []);
  return { checkout, run, calls };
}

it('runs the check from the linked checkout whatever the working directory, passing the args after -- to it', (t) => {
  const { checkout, run, calls } = machine(t);
  const base = `compose -p orch -f ${checkout}/compose.yaml --project-directory ${checkout}`;
  assert.equal(run(['integration', '--', '--keep', '--timeout', '60']).status, 0);
  assert.equal(run(['integration', 'run', '--', '--no-prompt']).status, 0);
  assert.deepEqual(calls(), [
    `${base} run --rm --service-ports integration --keep --timeout 60`,
    `${base} run --rm --service-ports integration --no-prompt`,
  ]);
  // Docker would create these as root; the command creates them as you.
  assert.ok(existsSync(join(checkout, 'docker/integration/secrets')));
  assert.ok(existsSync(join(checkout, '.local/integration-check')));
});

it('maps each command to its compose invocation', (t) => {
  const { checkout, run, calls } = machine(t);
  const base = `compose -p orch -f ${checkout}/compose.yaml --project-directory ${checkout}`;
  for (const args of [['build'], ['gh-login'], ['prereqs', '--', '--timeout', '5'], ['shell']]) {
    assert.equal(run(['integration', ...args]).status, 0, args.join(' '));
  }
  assert.deepEqual(calls(), [
    `${base} build integration`,
    `${base} run --rm integration gh auth login`,
    `${base} run --rm integration --prereqs-only --timeout 5`,
    `${base} run --rm integration bash`,
  ]);
});

it('builds without creating host folders and smoke-tests from the checkout root', (t) => {
  const { checkout, run, calls } = machine(t);
  assert.equal(run(['integration', 'build']).status, 0);
  assert.equal(existsSync(join(checkout, '.local')), false);
  const smoke = run(['integration', 'smoke']);
  assert.equal(smoke.status, 0);
  assert.match(smoke.stdout, /smoke in /);
  assert.equal(calls().length, 1, 'smoke does not call docker itself');
});

it("exits with docker's status, and 2 for bad usage or a missing docker", (t) => {
  const { run, calls } = machine(t);
  assert.equal(run(['integration', 'shell'], { FAKE_DOCKER_STATUS: '3' }).status, 3);
  for (const args of [['integration', 'nope'], ['integration', 'build', '--', '--keep'], ['integration', '--keep']]) {
    const result = run(args);
    assert.equal(result.status, 2, args.join(' '));
    assert.match(result.stderr, /Usage: gorch integration|takes no arguments/);
  }
  assert.equal(calls().length, 1, 'bad usage never reaches docker');
  assert.equal(run(['integration', '--help']).status, 0);
  const noDocker = spawnSync('/bin/sh', [cli, 'integration', 'build'], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: '/' } });
  assert.equal(noDocker.status, 2);
  assert.match(noDocker.stderr, /docker is required/);
});
