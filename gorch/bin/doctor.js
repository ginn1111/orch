// Second stage of `gorch doctor`: no target repository or bot credential required.
import { envWithoutToken } from '../src/config.js';
import { run } from '../src/git.js';
import { createInbox } from '../src/inbox.js';
import { checkHerdr } from '../src/install.js';
import { checkServices } from '../src/integration-check.js';

const env = envWithoutToken();
const sh = (cmd, args) => run(cmd, args, { env });
const caoUrl = (env.GINFLOW_CAO_URL || 'http://localhost:9889').replace(/\/$/, '');
const inbox = createInbox({ inboxCommand: env.GINFLOW_INBOX_COMMAND || 'plannotator' }, env);

console.log('Checking Herdr, CAO, the Inbox and your GitHub login ...');
const { missing, manual } = await checkServices({ caoUrl }, {
  fetch: (url) => fetch(url, { signal: AbortSignal.timeout(5000) }),
  run: sh,
  inboxCall: inbox.call,
});
const versionError = checkHerdr(sh);
if (versionError) missing.unshift({ name: 'Herdr version', message: `${versionError} See https://github.com/herdrdev/herdr/releases` });
try {
  sh('gh', ['auth', 'status', '--hostname', 'github.com']);
} catch {
  missing.push({ name: 'gh login', message: 'Check connectivity and run `gh auth login` as yourself, not the bot.' });
}
for (const { name, message } of missing) console.error(`  - ${name}: ${message}`);
for (const line of manual) console.error(`MANUAL prerequisite: ${line}`);
console.log('Manual: select a Nerd Font Mono in the Herdr terminal (https://www.nerdfonts.com/font-downloads).');
if (missing.length) process.exitCode = 2;
else console.log('Machine checks passed. Use `gorch init <target-repo>` to configure and verify GitHub bot write access.');
