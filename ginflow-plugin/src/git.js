import { spawnSync } from 'node:child_process';

export class CommandError extends Error {}

/** Run a command; returns trimmed stdout, throws CommandError with stderr on failure. */
export function run(cmd, args, { cwd, env, input } = {}) {
  const r = spawnSync(cmd, args, { cwd, env, input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw new CommandError(`${cmd}: ${r.error.message}`);
  if (r.status !== 0) throw new CommandError(`${cmd} ${args.join(' ')} exited ${r.status}: ${(r.stderr || r.stdout).trim()}`);
  return r.stdout.trim();
}

// Git only reads credentials from a helper, never from GH_TOKEN, so the plugin's own pushes and fetches name one: `gh` answers with the
// token in `pushEnv` (or the operator's `gh` login when none is set). The empty `credential.helper=` first drops the operator's own helpers,
// so the bot is the pusher and no other identity is used.
export const BOT_CREDENTIALS = ['-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential'];

/** Git bound to one repository. `env` must not carry the GitHub token; `pushEnv` may. */
export function createGit(repo, env, pushEnv = env) {
  const git = (...args) => run('git', args, { cwd: repo, env });
  return {
    repo,
    git,
    try(...args) {
      try {
        return git(...args);
      } catch {
        return null;
      }
    },
    lines: (...args) => git(...args).split('\n').filter(Boolean),
    revParse: (rev) => git('rev-parse', '--verify', rev),
    /** Content of `path` at `rev`, or null when absent. */
    show(rev, path) {
      try {
        return run('git', ['show', `${rev}:${path}`], { cwd: repo, env });
      } catch {
        return null;
      }
    },
    /** `git patch-id --stable` of each non-merge commit in `revs` (a `git log` range): Map commit -> patch id. Same change, same id, whatever its parent. */
    patchIds(...revs) {
      const patches = run('git', ['log', '-p', '--no-merges', '--format=commit %H', ...revs], { cwd: repo, env });
      if (!patches) return new Map();
      const ids = run('git', ['patch-id', '--stable'], { cwd: repo, env, input: `${patches}\n` });
      return new Map(ids.split('\n').filter(Boolean).map((line) => line.split(' ').reverse()));
    },
    fetch: (...refspecs) => run('git', [...BOT_CREDENTIALS, 'fetch', '-q', 'origin', ...refspecs], { cwd: repo, env: pushEnv }),
    push: (...refs) => run('git', [...BOT_CREDENTIALS, 'push', 'origin', ...refs], { cwd: repo, env: pushEnv }),
  };
}
