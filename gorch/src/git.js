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

/** The longest diff put in a Reviewer prompt or an Inbox patch; the reader runs the rest. */
const MAX_DIFF_CHARS = 200_000;

/** Git bound to one repository. `env` must not carry the GitHub token; `pushEnv` may. */
export function createGit(repo, env, pushEnv = env) {
  const exec = (...args) => run('git', args, { cwd: repo, env });
  const adapter = {
    repo,
    /** Run git in the repository; trimmed stdout, throws CommandError on failure. */
    run: exec,
    cleanTaskWorktree({ path, branch }) {
      return exec('-C', path, 'branch', '--show-current') === branch &&
        exec('-C', path, 'status', '--porcelain', '--untracked-files=normal') === '';
    },
    try(...args) {
      try {
        return exec(...args);
      } catch {
        return null;
      }
    },
    lines: (...args) => exec(...args).split('\n').filter(Boolean),
    revParse: (rev) => exec('rev-parse', '--verify', rev),
    /** Whether `ancestor` is reachable from `descendant`. `cwd` resolves them in another worktree (its HEAD). */
    isAncestor: (ancestor, descendant, { cwd } = {}) => adapter.try(...(cwd ? ['-C', cwd] : []), 'merge-base', '--is-ancestor', ancestor, descendant) !== null,
    /** `git diff {range}`, cut at MAX_DIFF_CHARS with a line telling the reader to run `rerun` for the rest. Reviewer prompts and Inbox patches. */
    cappedDiff(range, rerun) {
      const diff = exec('diff', range);
      return diff.length > MAX_DIFF_CHARS ? `${diff.slice(0, MAX_DIFF_CHARS)}\n... diff truncated; run \`${rerun}\` for the rest` : diff;
    },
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
    /**
     * `git merge-tree --write-tree` of two commits, without touching any worktree: `{ tree }` (the merged tree), or `{ conflicts }` (the
     * conflicting files) when they conflict. Exit 1 means a conflict, so it is not run through `run`, which throws on any non-zero exit.
     */
    mergeTree(a, b) {
      const r = spawnSync('git', ['merge-tree', '--write-tree', '--name-only', a, b], { cwd: repo, env, encoding: 'utf8' });
      if (r.status === 1) return { conflicts: r.stdout.split('\n\n')[0].split('\n').slice(1).filter(Boolean) };
      if (r.error || r.status !== 0) throw new CommandError(`git merge-tree ${a} ${b} failed: ${r.error?.message ?? (r.stderr || r.stdout).trim()}`);
      return { tree: r.stdout.split('\n')[0] };
    },
    /**
     * `git commit-tree` of `tree` with `parents`, dated at the latest parent's commit time: the same tree, parents and message always make
     * the same commit, so building it again after a crash finds the one already merged.
     */
    commitTree(tree, parents, message) {
      const latest = Math.max(...run('git', ['show', '-s', '--format=%ct', ...parents], { cwd: repo, env }).split('\n').map(Number));
      const date = `@${latest} +0000`;
      return run('git', ['commit-tree', tree, ...parents.flatMap((p) => ['-p', p]), '-m', message], { cwd: repo, env: { ...(env ?? process.env), GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
    },
    fetch: (...refspecs) => run('git', [...BOT_CREDENTIALS, 'fetch', '-q', 'origin', ...refspecs], { cwd: repo, env: pushEnv }),
    push: (...refs) => run('git', [...BOT_CREDENTIALS, 'push', 'origin', ...refs], { cwd: repo, env: pushEnv }),
  };
  return adapter;
}
