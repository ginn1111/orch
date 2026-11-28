// Shared by the fake gh / herdr / plannotator executables. Every fake appends one JSON line per call to
// $FAKE_DIR/calls.jsonl and keeps its scripted state in $FAKE_DIR/<tool>.json.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const DIR = process.env.FAKE_DIR;
export const argv = process.argv.slice(2);

const BOOLEAN_FLAGS = new Set(['force', 'draft', 'focus', 'no-focus', 'trust-repository']);

/** `--name value` flags (repeatable) and positional arguments. */
export function parseArgs(args) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const name = a.slice(2);
      const value = BOOLEAN_FLAGS.has(name) ? true : args[++i];
      (flags[name] ??= []).push(value);
    } else positional.push(a);
  }
  return { flags, positional };
}

export function readJson(name, fallback) {
  try {
    return JSON.parse(readFileSync(join(DIR, name), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

export const writeJson = (name, value) => writeFileSync(join(DIR, name), JSON.stringify(value, null, 2));

const TOKEN_KEYS = ['GH_TOKEN', 'GITHUB_TOKEN', 'GINFLOW_GITHUB_TOKEN'];

export function record(tool, extra = {}) {
  const env = Object.fromEntries(TOKEN_KEYS.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
  appendFileSync(join(DIR, 'calls.jsonl'), JSON.stringify({ tool, argv, cwd: process.cwd(), env, ...extra }) + '\n');
}
