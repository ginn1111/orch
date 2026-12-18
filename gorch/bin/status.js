#!/usr/bin/env node
// A workspace's status pane (its first tab): `status.js slug/task_id`, `status.js --parent-pr <handoff key>` or `status.js --rejected <handoff key>`,
// each with an optional `--watch`. Read-only; see src/status.js.
import { loadConfig } from '../src/config.js';
import { REFRESH_SECONDS, renderParentPr, renderRejected, renderTask } from '../src/status.js';

const args = process.argv.slice(2);
const watch = args.includes('--watch');
const [first, second] = args.filter((a) => a !== '--watch');
const renderers = { '--parent-pr': renderParentPr, '--rejected': renderRejected };
if (!first || (first in renderers && !second)) {
  console.error('usage: status.js (slug/task_id | --parent-pr handoff_key | --rejected handoff_key) [--watch]');
  process.exit(1);
}
const config = loadConfig();
const show = () => (first in renderers ? renderers[first](config, second) : renderTask(config, first));
if (watch) {
  // A transient failure (the state file read while a Poll writes it, Git busy) shows in the pane and the loop goes on.
  const draw = () => {
    let text;
    try {
      text = show();
    } catch (error) {
      text = `Could not read the Task's state: ${error.message}\nRetrying in ${REFRESH_SECONDS}s.\n`;
    }
    process.stdout.write(`\x1b[H\x1b[2J${text}`);
  };
  draw();
  setInterval(draw, REFRESH_SECONDS * 1000);
} else process.stdout.write(show());
