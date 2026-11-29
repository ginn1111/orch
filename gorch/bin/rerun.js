#!/usr/bin/env node
// The plugin's `rerun` action (bind it to a key): applies to the Task whose workspace is focused, or the `slug/task_id` given as an argument. The next poll applies it.
import { requestChange } from '../src/change.js';
import { loadConfig } from '../src/config.js';

try {
  const task = requestChange(loadConfig(), 'rerun', process.env, process.argv.slice(2));
  console.log(`rerun requested for ${task.slug}/${task.taskId}; the next poll applies it`);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
