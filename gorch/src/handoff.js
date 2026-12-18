// Handoff detector: finds commits that set a spec to `shaped` and the Parent Branch carrying each.
// A shaped commit hands off once (state.handoffs). Task branches and branches that merely contain it are never candidates.
import { parseFrontmatter } from './yaml.js';

/** What a rejected spec's author does: a shaped commit hands off once, so the fix is a new shaping, `draft` then `shaped` again. */
export const REJECTION_REMEDY = 'Fix the spec, commit it with `status: draft`, then commit `status: shaped` again to hand it off anew.';

const SPEC_PATH = /^docs\/shaped\/[^/]+\.md$/;

const statusAt = (git, rev, path) => {
  const text = git.show(rev, path);
  return text === null ? null : (parseFrontmatter(text)?.data.status ?? null);
};

/** Every (commit, spec path) where a spec's status became `shaped`, across all local branches. */
export function findShapedCommits(git) {
  const commits = git.lines('log', '--branches', '--full-history', '--no-merges', '--format=%H', '--', 'docs/shaped');
  const found = [];
  for (const commit of commits) {
    const files = git.lines('diff-tree', '--root', '--no-commit-id', '--name-only', '-r', commit, '--', 'docs/shaped').filter((f) => SPEC_PATH.test(f));
    const hasParent = git.try('rev-parse', '--verify', '--quiet', `${commit}^`) !== null;
    for (const path of files) {
      if (statusAt(git, commit, path) !== 'shaped') continue;
      if (hasParent && statusAt(git, `${commit}^`, path) === 'shaped') continue;
      found.push({ commit, path });
    }
  }
  return found;
}

/**
 * The branch where the spec was shaped: first-parent history holds the commit. A commit on the default branch's first-parent history was
 * shaped there, whatever branches were cut from it since, so the default branch is returned and the caller rejects it.
 */
function parentBranchOf(git, commit, slug, defaultBranch) {
  const candidates = git
    .lines('branch', '--contains', commit, '--format=%(refname:short)')
    .filter((b) => typeof slug !== 'string' || !b.startsWith(`feat/${slug}/`));
  const own = candidates.filter((b) => git.lines('rev-list', '--first-parent', b).includes(commit));
  if (own.includes(defaultBranch)) return defaultBranch;
  const pool = own.length > 0 ? own : candidates;
  return pool.sort((a, b) => (a === defaultBranch) - (b === defaultBranch) || a.localeCompare(b))[0] ?? null;
}

/**
 * New handoffs not yet in `state.handoffs`; the caller records them (`slug` is whatever the spec says, even when it is not a string). A spec a human already set to `completed` on its Parent Branch is
 * never handed off again, whatever the state file or the Task branches say.
 */
export function detectHandoffs(git, state, { defaultBranch }) {
  const fresh = [];
  for (const { commit, path } of findShapedCommits(git)) {
    const key = `${commit}:${path}`;
    if (state.handoffs[key]) continue;
    // A missing or non-string slug is still a handoff: the Task Graph reader rejects it, and the rejection is shown.
    const slug = parseFrontmatter(git.show(commit, path))?.data.slug;
    // State is rebuildable: a lost state file must not restart a spec whose Task branches already exist.
    if (typeof slug === 'string' && git.lines('branch', '--list', `feat/${slug}/*`, '--contains', commit, '--format=%(refname:short)').length > 0) continue;
    const parentBranch = parentBranchOf(git, commit, slug, defaultBranch);
    if (parentBranch && statusAt(git, parentBranch, path) !== 'completed') fresh.push({ key, commit, path, slug, parentBranch });
  }
  return fresh;
}
