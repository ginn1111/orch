// Fake `plannotator` (the Inbox command): records `inbox call <action> -` with its stdin JSON.
// $FAKE_DIR/plannotator.json scripts it: { unreachable: true } exits 255 like a dropped SSH connection,
// { refused: true } exits 1, { responses: { <action>: <json> } } sets replies.
import { readFileSync } from 'node:fs';
import { argv, readJson, record } from './lib.js';

const script = readJson('plannotator.json', {});
const stdin = argv.at(-1) === '-' ? readFileSync(0, 'utf8') : '';
record('plannotator', { stdin: stdin ? JSON.parse(stdin) : undefined });

const action = argv[2];
if (script.unreachable) process.exit(255);
if (script.refused) process.exit(1);
process.stdout.write(JSON.stringify(script.responses?.[action] ?? { ok: true }) + '\n');
