// Handoff detector: finds commits that set a spec to `shaped` and the Parent Branch carrying each.
// A shaped commit hands off once (state.handoffs). Task branches and branches that merely contain it are never candidates.
import { parseFrontmatter } from './yaml.js';

const SPEC_PATH = /^docs\/shaped\/[^/]+\.md$/;

const statusAt = (g, rev, path) => {
  const text = g.show(rev, path);
  return text === null ? null : (parseFrontmatter(text)?.data.status ?? null);
};

/** Every (commit, spec path) where a spec's status became `shaped`, across all local branches. */
export function findShapedCommits(g) {
  const commits = g.lines('log', '--branches', '--full-history', '--no-merges', '--format=%H', '--', 'docs/shaped');
  const found = [];
  for (const commit of commits) {
    const files = g.lines('diff-tree', '--root', '--no-commit-id', '--name-only', '-r', commit, '--', 'docs/shaped').filter((f) => SPEC_PATH.test(f));
    const hasParent = g.try('rev-parse', '--verify', '--quiet', `${commit}^`) !== null;
    for (const path of files) {
      if (statusAt(g, commit, path) !== 'shaped') continue;
      if (hasParent && statusAt(g, `${commit}^`, path) === 'shaped') continue;
      found.push({ commit, path });
    }
  }
  return found;
}

const DEFAULT_NAMES = new Set(['main', 'master']);

/** The branch where the spec was shaped: first-parent history holds the commit; default branches lose ties. */
function parentBranchOf(g, commit, slug) {
  const candidates = g
    .lines('branch', '--contains', commit, '--format=%(refname:short)')
    .filter((b) => !b.startsWith(`feat/${slug}/`));
  const own = candidates.filter((b) => g.lines('rev-list', '--first-parent', b).includes(commit));
  const pool = own.length > 0 ? own : candidates;
  return pool.sort((a, b) => DEFAULT_NAMES.has(a) - DEFAULT_NAMES.has(b) || a.localeCompare(b))[0] ?? null;
}

/** New handoffs not yet in `state.handoffs`; the caller records them. */
export function detectHandoffs(g, state) {
  const fresh = [];
  for (const { commit, path } of findShapedCommits(g)) {
    const key = `${commit}:${path}`;
    if (state.handoffs[key]) continue;
    const slug = parseFrontmatter(g.show(commit, path))?.data.slug;
    if (typeof slug !== 'string') continue;
    // State is rebuildable: a lost state file must not restart a spec whose Task branches already exist.
    if (g.lines('branch', '--list', `feat/${slug}/*`, '--contains', commit, '--format=%(refname:short)').length > 0) continue;
    const parentBranch = parentBranchOf(g, commit, slug);
    if (parentBranch) fresh.push({ key, commit, path, slug, parentBranch });
  }
  return fresh;
}
