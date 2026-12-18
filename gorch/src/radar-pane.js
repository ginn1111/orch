import { spawn } from 'node:child_process';
import { createInterface, emitKeypressEvents } from 'node:readline';
import { envWithoutToken } from './config.js';
import { createGit } from './git.js';
import { createHerdr } from './herdr.js';
import { contacts, renderRadar, select } from './radar.js';
import { createSpecs } from './spec.js';
import { loadState } from './state.js';

export function startRadar(config, previewTasks) {
  const { stdin, stdout } = process;
  const env = envWithoutToken();
  const herdr = !previewTasks && createHerdr(config, env);
  const git = !previewTasks && createGit(config.repo, env);
  let child, timer, next, selected, specs, stateError, notice, lastLog, help;
  let points = [], detail = {};

  function inspect() {
    detail = {};
    const task = points.find((p) => p.key === selected)?.task;
    if (previewTasks) {
      detail = { title: task.title, limit: 3 };
      return;
    }
    if (!task || !specs) return;
    try {
      const { def, protocol } = specs.ofTask(task);
      const deps = def.dependsOn.filter((id) => !task.droppedDeps?.includes(id));
      detail = { title: def.title, deps: deps.join(', ') || '-', limit: protocol.workflow.max_review_loops };
    } catch {
      // The shaped commit may no longer be available. Keep the state-only inspector.
    }
  }

  function refresh() {
    try {
      const state = loadState(config.stateDir);
      points = contacts(state.tasks, points);
      selected = select(points, selected);
      specs = createSpecs(git, state);
      inspect();
      stateError = '';
    } catch (error) {
      stateError = 'State unavailable: ' + error.message;
    }
  }

  function draw() {
    if (stdout.writableNeedDrain) return;
    const status = previewTasks ? 'PREVIEW' : child ? 'Polling' : 'Poll in ' + Math.max(0, Math.ceil((next - Date.now()) / 1000)) + 's';
    const hint = previewTasks ? 'Arrows cycle / q closes preview' : 'Arrows cycle / Enter opens workspace / q stops polling';
    const message = help ? hint : notice || stateError || lastLog;

    const frame = renderRadar({ preview: !!previewTasks, points, key: selected, detail, status, message, width: stdout.columns - 1, height: stdout.rows });
    stdout.write('\x1b[H' + frame.replaceAll('\r\n', '\x1b[K\r\n') + '\x1b[K\x1b[J');
  }

  // Poll runs synchronous Git and Herdr commands. Keep them off the animation event loop.
  function runPoll() {
    child = spawn(process.execPath, [process.argv[1], 'poll'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let failure;
    lastLog = '';
    for (const input of [child.stdout, child.stderr]) {
      createInterface({ input }).on('line', (line) => {
        if (line.includes('poll failed:')) failure = line;
        if (line && !line.startsWith('    at ')) lastLog = line;
      });
    }
    child.on('error', (err) => { failure = err.message; });
    child.once('close', (code) => {
      child = null;
      if (code !== 0) lastLog = failure ?? 'Poll failed: ' + lastLog;
      next = Date.now() + config.pollIntervalSeconds * 1000;
      refresh();
      timer = setTimeout(runPoll, config.pollIntervalSeconds * 1000);
    });
  }

  function quit() {
    clearTimeout(timer);
    child?.kill();
    process.exit(0);
  }
  process.once('exit', () => {
    stdin.setRawMode(false);
    stdout.write('\x1b[?25h\x1b[?1049l');
  });
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, quit);
  stdin.setRawMode(true);
  emitKeypressEvents(stdin);
  stdin.on('keypress', (text, key) => {
    if (text === 'q' || (key.ctrl && key.name === 'c')) return quit();
    notice = '';
    if (text === '?') help = !help;
    else {
      help = false;
      const offset = { up: -1, left: -1, down: 1, right: 1 }[key.name];
      if (offset) {
        selected = select(points, selected, offset);
        inspect();
      } else if (key.name === 'return') {
        const id = points.find((p) => p.key === selected)?.task.workspaceId;
        if (previewTasks) notice = 'Sample Task / no live workspace';
        else if (!id) notice = 'No open workspace for this Task';
        else {
          try { herdr.focusWorkspace(id); }
          catch (error) { notice = 'Focus failed: ' + error.message; }
        }
      }
    }
    draw();
  });
  stdout.write('\x1b[?1049h\x1b[?25l');
  if (previewTasks) {
    points = contacts(previewTasks);
    selected = select(points);
    inspect();
  } else {
    refresh();
    runPoll();
    setInterval(refresh, 5000);
  }
  draw();
  stdout.on('resize', draw);
  setInterval(draw, 125);
}
