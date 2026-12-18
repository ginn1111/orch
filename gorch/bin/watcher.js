#!/usr/bin/env node
// The plugin's watcher. `poll` runs one poll and exits (the plugin's `poll` action, or a systemd/launchd timer).
// `loop` polls forever (the plugin's long-lived poller pane).
import { loadConfig } from '../src/config.js';
import { poll } from '../src/poll.js';

const mode = process.argv[2] ?? 'poll';
const config = loadConfig();
const log = (line) => console.log(`${new Date().toISOString()} ${line}`);

async function once() {
  try {
    await poll(config, log);
    return 0;
  } catch (error) {
    log(`poll failed: ${error.stack ?? error.message}`);
    return 1;
  }
}

if (mode === 'poll') process.exit(await once());
else if (mode === 'loop' && process.stdin.isTTY && process.stdout.isTTY && process.env.TERM !== 'dumb') {
  const { startRadar } = await import('../src/radar-pane.js');
  startRadar(config);
} else if (mode === 'loop') {
  for (;;) {
    await once();
    await new Promise((resolve) => setTimeout(resolve, config.pollIntervalSeconds * 1000));
  }
} else {
  console.error('usage: watcher.js [poll|loop]');
  process.exit(2);
}
