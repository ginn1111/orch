import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const cli = join(root, 'gorch/bin/gorch');
const installer = join(root, 'install.sh');
function machine(t) {
  const dir = mkdtempSync(join(tmpdir(), 'gorch-doctor-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tool = (name, body) => writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  for (const path of ['/bin/ln', '/bin/mkdir', '/usr/bin/readlink']) symlinkSync(path, join(dir, path.split('/').pop()));
  const check = (env = {}) => new Promise((resolve, reject) => {
    const child = spawn('gorch', ['doctor'], { cwd: dir, env: { PATH: `${dir}/.local/bin:${dir}`, HOME: dir, ...env } });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => { output += data; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, output }));
  });
  return { dir, tool, check };
}

it('reports all missing tools and installation sources without needing Node or npm', async (t) => {
  const { check, dir, tool } = machine(t);
  symlinkSync(cli, join(dir, 'gorch'));
  const { status, output } = await check();
  assert.equal(status, 2);
  for (const source of ['nodejs.org', 'git-scm.com', 'rustup.rs', 'herdrdev/herdr', 'cli-agent-orchestrator', 'backnotprop/plannotator', 'cli.github.com']) assert.ok(output.includes(source), output);
  tool('node', 'echo v18.20.0');
  assert.match((await check()).output, /v18\.20\.0.*Node\.js 20/);
});

it('the one-line installer leaves a usable local doctor even when plugin setup cannot start', async (t) => {
  const { check, dir, tool } = machine(t);
  // Simulate the remote checkout without fetching or requiring the developer's Git configuration.
  tool('git', `case "$1" in
    clone)
      for dest do :; done
      mkdir -p "$dest/.git"
      ln -s "$SOURCE/gorch" "$dest/gorch" ;;
    -C)
      case "$3" in
        config) echo https://github.com/ginn1111/orch.git ;;
        symbolic-ref) echo main ;;
        status|fetch|merge-base|merge) exit 0 ;;
        *) exit 1 ;;
      esac ;;
    *) exit 1 ;;
  esac`);
  const install = () => spawnSync('/bin/sh', [], {
    input: readFileSync(installer), cwd: dir, encoding: 'utf8',
    env: { HOME: dir, PATH: dir, SOURCE: root, XDG_DATA_HOME: join(dir, 'custom data') },
  });
  for (let i = 0; i < 2; i++) {
    const setup = install();
    assert.equal(setup.status, 2, setup.stderr);
    assert.match(setup.stdout, /export PATH=/);
    const result = await check();
    assert.equal(result.status, 2);
    assert.match(result.output, /install Node\.js 20/);
  }
  const command = join(dir, '.local/bin/gorch');
  rmSync(command);
  writeFileSync(command, 'another command');
  assert.match(install().stderr, /left alone/);
  assert.equal(readFileSync(command, 'utf8'), 'another command');
});

it('checks services with a remote Inbox, no bot credentials and no target repo; reports multiple fixes at once', async (t) => {
  const { check, dir, tool } = machine(t);
  symlinkSync(process.execPath, join(dir, 'node'));
  for (const cmd of ['rustc', 'git', 'cao-server']) tool(cmd, '[ "$*" = --version ]');
  tool('cargo', '[ "$1" = build ] || [ "$1" = --version ]');
  tool('herdr', `case "$*" in
    --version) echo herdr 0.8.0;;
    "status server") echo status: running;;
    "plugin list --json") echo '{"result":{"plugins":[]}}';;
    "plugin link "*) exit 0;;
    *) exit 1;;
  esac`);
  const setup = spawnSync('/bin/sh', [installer, '--local'], { cwd: root, env: { HOME: dir, PATH: dir }, encoding: 'utf8' });
  assert.equal(setup.status, 0, setup.stderr);
  tool('cao', 'case "$*" in "config get terminal.backend") echo herdr;; "config get terminal.herdr_session") echo default;; *) exit 1;; esac');
  tool('remote', 'read -r payload; [ "$payload" = "{}" ] && [ "$*" = "plannotator inbox call read_thread -" ] && echo "{}"');
  tool('gh', '[ "$*" = "auth status --hostname github.com" ] && [ -z "$GH_TOKEN$GITHUB_TOKEN$GINFLOW_GITHUB_TOKEN" ]');
  const server = createServer((req, res) => res.end('ok'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const env = { GINFLOW_CAO_URL: `http://127.0.0.1:${server.address().port}`, GINFLOW_INBOX_COMMAND: 'remote plannotator', GH_TOKEN: 'bot' };
  const ready = await check(env);
  assert.equal(ready.status, 0, ready.output);
  assert.match(ready.output, /Nerd Font Mono/);
  assert.match(ready.output, /bot write access/);

  tool('herdr', 'echo herdr 0.7.9');
  tool('gh', 'exit 1');
  tool('cao', 'echo tmux');
  tool('remote', 'read -r payload; exit 1');
  const bad = await check(env);
  assert.equal(bad.status, 2, bad.output);
  for (const fix of ['herdr 0.7.9', 'Start Herdr', 'gh auth login', 'cao config set terminal.backend herdr', 'plannotator inbox']) assert.ok(bad.output.includes(fix), bad.output);
});
