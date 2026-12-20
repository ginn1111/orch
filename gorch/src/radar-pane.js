// Controller of the Task radar. The Ratatui renderer (gorch/radar) owns the terminal; this module owns
// the Poll child, the state snapshot, Shaped Spec details and Herdr focus. Snapshots go to the renderer
// on fd 3 and its events come back on fd 4, one JSON object per line.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { envWithoutToken } from './config.js';
import { createGit } from './git.js';
import { createHerdr } from './herdr.js';
import { contacts, select } from './radar.js';
import { createSpecs } from './spec.js';
import { loadState } from './state.js';

const crate = fileURLToPath(new URL('../radar/', import.meta.url));

export function radarBinary(env = process.env) {
  return env.GINFLOW_RADAR_BIN || crate + 'target/release/gorch-radar';
}

export const buildHint = () => `cargo build --release --manifest-path ${crate}Cargo.toml`;

export function startRadar(config, previewTasks) {
  const bin = radarBinary();
  if (!existsSync(bin)) {
    console.error(`Radar renderer not found at ${bin}. Build it with: npm run radar:build (${buildHint()})`);
    process.exit(1);
  }
  const env = envWithoutToken();
  const herdr = !previewTasks && createHerdr(config, env);
  const git = !previewTasks && createGit(config.repo, env);
  let poll, timer, next, selected, specs, stateError, notice, noticeTimer, lastLog, lastLogFailed;
  let reseed = true;
  let points = [], detail = {};

  const renderer = spawn(bin, [], { stdio: ['inherit', 'inherit', 'inherit', 'pipe', 'pipe'] });
  const [, , , toRenderer, fromRenderer] = renderer.stdio;
  toRenderer.on('error', () => {});
  renderer.on('error', (error) => {
    console.error(`Cannot start the radar renderer ${bin}: ${error.message}`);
    process.exit(1);
  });

  function inspect() {
    detail = {};
    const task = points.find((p) => p.key === selected)?.task;
    if (previewTasks) {
      if (task) detail = { title: task.title, limit: 3 };
      return;
    }
    if (!task || !specs) return;
    try {
      const { def, protocol } = specs.ofTask(task);
      const deps = def.dependsOn.filter((id) => !task.droppedDeps?.includes(id));
      detail = { title: def.title, deps, limit: protocol.workflow.max_review_loops };
    } catch {
      // The shaped commit may no longer be available. Keep the state-only inspector.
    }
  }

  function refresh() {
    try {
      const state = loadState(config.stateDir);
      points = contacts(state.tasks, points);
      const kept = select(points, selected);
      if (kept !== selected) reseed = true;
      selected = kept;
      specs = createSpecs(git, state);
      inspect();
      stateError = '';
    } catch (error) {
      stateError = 'State unavailable: ' + error.message;
    }
  }

  function toPoint({ key, ring, angle, blocked, task }) {
    const current = key === selected;
    const block = task.blocked ?? task.pendingBlock;
    return {
      key, ring, angle, blocked, phase: task.phase, held: !!task.held,
      // PROTOTYPE: the preview sends every title and limit so the attention strip can show them.
      title: current ? detail.title : previewTasks ? task.title : undefined,
      step: task.step && {
        agent: task.step.agent, role: task.step.role, attempt: task.step.attempt ?? 1, startedAt: task.step.startedAt,
      },
      loop: task.loop ?? 0,
      limit: current ? detail.limit : previewTasks ? 3 : undefined,
      prUrl: task.prUrl,
      deps: (current && detail.deps) || Object.keys(task.depHeads ?? {}),
      branch: task.branch,
      block: block && { kind: block.kind, summary: block.summary },
    };
  }

  // A leading "!" marks an error for the renderer.
  function message() {
    if (notice) return notice;
    if (stateError) return '!' + stateError;
    return lastLogFailed ? '!' + lastLog : lastLog ?? '';
  }

  function send() {
    if (!toRenderer.writable) return;
    const status = previewTasks ? 'PREVIEW' : poll ? 'Polling'
      : 'Poll in ' + Math.max(0, Math.ceil((next - Date.now()) / 1000)) + 's';
    // PROTOTYPE: pollSecs drives the restyled sweep (one turn per poll).
    const pollSecs = previewTasks ? 20 : config.pollIntervalSeconds;
    const snapshot = { preview: !!previewTasks, status, message: message(), pollSecs, points: points.map(toPoint) };
    if (reseed) snapshot.selected = selected;
    reseed = false;
    toRenderer.write(JSON.stringify(snapshot) + '\n');
  }

  function say(text) {
    notice = text;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => { notice = ''; send(); }, 4000);
  }

  // Poll runs synchronous Git and Herdr commands. Keep them off the renderer's event loop.
  function runPoll() {
    poll = spawn(process.execPath, [process.argv[1], 'poll'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let failure;
    lastLog = '';
    lastLogFailed = false;
    for (const input of [poll.stdout, poll.stderr]) {
      createInterface({ input }).on('line', (line) => {
        if (line.includes('poll failed:')) failure = line;
        if (line && !line.startsWith('    at ')) lastLog = line;
      });
    }
    poll.on('error', (err) => { failure = err.message; });
    poll.once('close', (code) => {
      poll = null;
      if (code !== 0) {
        lastLog = failure ?? 'Poll failed: ' + lastLog;
        lastLogFailed = true;
      }
      next = Date.now() + config.pollIntervalSeconds * 1000;
      refresh();
      send();
      timer = setTimeout(runPoll, config.pollIntervalSeconds * 1000);
    });
    send();
  }

  function focus(key) {
    const task = points.find((p) => p.key === key)?.task;
    const id = task?.workspaceId;
    if (previewTasks) return say('Sample Task, no live workspace');
    if (!id) return say('No open workspace for this Task');
    try { herdr.focusWorkspace(id); } catch (error) { say('!Focus failed: ' + error.message); }
  }

  function stop() {
    clearTimeout(timer);
    clearTimeout(noticeTimer);
    poll?.kill();
    renderer.kill('SIGTERM');
    setTimeout(() => process.exit(0), 1000).unref();
  }

  createInterface({ input: fromRenderer }).on('line', (line) => {
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (event.quit) return stop();
    if (event.select && points.some((p) => p.key === event.select)) {
      selected = event.select;
      notice = '';
      inspect();
    } else if (event.focus) focus(event.focus);
    send();
  });
  renderer.once('exit', (code, signal) => {
    clearTimeout(timer);
    poll?.kill();
    process.exit(signal ? 1 : code ?? 0);
  });
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, stop);

  if (previewTasks) {
    points = contacts(previewTasks);
    selected = select(points);
    inspect();
  } else {
    refresh();
    runPoll();
    setInterval(refresh, 5000);
  }
  send();
  setInterval(send, 1000);
}
