#!/usr/bin/env node
// The Task Workspace's status pane (its first tab): `status.js slug/task_id [--watch]`. Read-only; see src/status.js.
import { loadConfig } from '../src/config.js';
import { REFRESH_SECONDS, renderTask } from '../src/status.js';

const [key, flag] = process.argv.slice(2);
if (!key) {
  console.error('usage: status.js slug/task_id [--watch]');
  process.exit(1);
}
const config = loadConfig();
const show = () => renderTask(config, key);
if (flag === '--watch') {
  const draw = () => process.stdout.write(`\x1b[H\x1b[2J${show()}`);
  draw();
  setInterval(draw, REFRESH_SECONDS * 1000);
} else process.stdout.write(show());
