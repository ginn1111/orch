import { spawnSync } from 'node:child_process';

export class CommandError extends Error {}

/** Run a command; returns trimmed stdout, throws CommandError with stderr on failure. */
export function run(cmd, args, { cwd, env, input } = {}) {
  const r = spawnSync(cmd, args, { cwd, env, input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw new CommandError(`${cmd}: ${r.error.message}`);
  if (r.status !== 0) throw new CommandError(`${cmd} ${args.join(' ')} exited ${r.status}: ${(r.stderr || r.stdout).trim()}`);
  return r.stdout.trim();
}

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
    fetch: (...refspecs) => run('git', ['fetch', '-q', 'origin', ...refspecs], { cwd: repo, env: pushEnv }),
    push: (...refs) => run('git', ['push', 'origin', ...refs], { cwd: repo, env: pushEnv }),
  };
}
