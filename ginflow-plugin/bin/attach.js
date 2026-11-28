#!/usr/bin/env node
// The plugin's `attach` action (bind it to a key): open a terminal in the worktree of the Task whose workspace is focused.
import { attachTerminal } from '../src/attach.js';
import { loadConfig } from '../src/config.js';

try {
  const task = attachTerminal(loadConfig(), process.env, process.argv.slice(2));
  console.log(`terminal opened in ${task.path}`);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
