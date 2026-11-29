#!/usr/bin/env node
// The plugin's `block` action (bind it to a key): applies to the Task whose workspace is focused, or the `slug/task_id` given as an argument. The next poll applies it.
import { requestChange } from '../src/change.js';
import { loadConfig } from '../src/config.js';

try {
  const task = requestChange(loadConfig(), 'block', process.env, process.argv.slice(2));
  console.log(`block requested for ${task.slug}/${task.taskId}; the next poll applies it`);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
