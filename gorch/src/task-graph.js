// Task Graph reader: side-effect-free. Input: a spec's text at the shaped commit. Output: the Tasks, or a rejection reason.
// Rejects a malformed graph as a whole (every problem in one reason, so the author fixes the spec once): bad frontmatter shape,
// task ids invalid as a branch component, duplicate ids, unknown dependencies, cycles, acceptance criteria owned by no Task or several.
import { parseFrontmatter } from './yaml.js';

const SAFE_CHARS = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
// Conservative subset of `git check-ref-format` for one path component (also never starts with `-` or `.`).
const SAFE_COMPONENT = { test: (s) => SAFE_CHARS.test(s) && !s.includes('..') && !s.endsWith('.') && !s.endsWith('.lock') };
const isStringList = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string');

export function readTaskGraph(specText) {
  const doc = parseFrontmatter(specText);
  if (!doc) return { ok: false, reason: 'spec has no readable frontmatter' };
  const { slug, status, followup_count: followupCount = 0, tasks } = doc.data;
  const body = doc.body;
  if (typeof slug !== 'string' || !SAFE_COMPONENT.test(slug)) return { ok: false, reason: `slug "${slug}" is not usable in a branch name` };
  if (!Array.isArray(tasks) || tasks.length === 0) return { ok: false, reason: 'spec declares no tasks' };

  const parsed = [];
  for (const entry of tasks) {
    const id = entry?.id;
    if (typeof id !== 'string' || !SAFE_COMPONENT.test(id)) return { ok: false, reason: `task id "${id}" is not valid as a branch name component` };
    if (typeof entry.title !== 'string' || entry.title === '') return { ok: false, reason: `task "${id}" has no title` };
    const dependsOn = entry.depends_on ?? [];
    const acceptance = entry.acceptance ?? [];
    if (!isStringList(dependsOn)) return { ok: false, reason: `task "${id}": depends_on must be a list of task ids` };
    if (!isStringList(acceptance)) return { ok: false, reason: `task "${id}": acceptance must be a list of criterion ids` };
    parsed.push({ id, title: entry.title, dependsOn, acceptance });
  }
  const problems = graphProblems(parsed, body);
  if (problems.length > 0) return { ok: false, reason: problems.join('; ') };
  return { ok: true, spec: { slug, status, followupCount, tasks: parsed, body: doc.body } };
}

/** Criterion ids declared in the body's "Acceptance criteria" section: list items starting with the id, e.g. `- **AC-1**: ...`. */
export function declaredCriteria(body) {
  const lines = body.split(/\r?\n/);
  const ids = [];
  let inSection = false;
  for (const line of lines) {
    const heading = line.match(/^#{1,6}\s+(.*?)\s*$/);
    if (heading) inSection = /^acceptance criteria$/i.test(heading[1]);
    else if (inSection) {
      const item = line.match(/^(?:[-*+]|\d+\.)\s+\**([A-Za-z0-9][\w.-]*?)\**\s*(?::|\.|\)|—|$)/);
      if (item) ids.push(item[1]);
    }
  }
  return ids;
}

function findCycle(tasks) {
  const deps = new Map(tasks.map((t) => [t.id, t.dependsOn]));
  const done = new Set();
  const walk = (id, path) => {
    if (path.includes(id)) return [...path.slice(path.indexOf(id)), id];
    if (done.has(id) || !deps.has(id)) return null;
    for (const next of deps.get(id)) {
      const cycle = walk(next, [...path, id]);
      if (cycle) return cycle;
    }
    done.add(id);
    return null;
  };
  for (const { id } of tasks) {
    const cycle = walk(id, []);
    if (cycle) return cycle;
  }
  return null;
}

function graphProblems(tasks, body) {
  const problems = [];
  const ids = new Set();
  for (const { id } of tasks) {
    if (ids.has(id)) problems.push(`duplicate task id "${id}"`);
    ids.add(id);
  }
  for (const t of tasks) for (const dep of t.dependsOn) if (!ids.has(dep)) problems.push(`task "${t.id}" depends on unknown task "${dep}"`);
  const cycle = findCycle(tasks);
  if (cycle) problems.push(`dependency cycle: ${cycle.join(' -> ')}`);
  const owners = new Map(declaredCriteria(body).map((c) => [c, []]));
  for (const t of tasks) for (const c of t.acceptance) (owners.get(c) ?? owners.set(c, []).get(c)).push(t.id);
  for (const [criterion, by] of owners) {
    if (by.length === 0) problems.push(`acceptance criterion "${criterion}" is owned by no task`);
    else if (by.length > 1) problems.push(`acceptance criterion "${criterion}" is owned by several tasks (${by.join(', ')})`);
  }
  return problems;
}

/** The text of each acceptance criterion: its list item in the spec body (plus indented continuation lines), else just its id. */
export function criteriaText(body, ids) {
  const lines = body.split(/\r?\n/);
  return ids.map((id) => {
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const start = lines.findIndex((l) => new RegExp(`^\\s*(?:[-*+]|\\d+\\.)\\s+\\**${escaped}\\**(?![\\w-])`).test(l));
    if (start === -1) return id;
    const indent = lines[start].match(/^\s*/)[0].length;
    const out = [lines[start].trim().replace(/^(?:[-*+]|\d+\.)\s+/, '')];
    for (let i = start + 1; i < lines.length && lines[i].trim() !== '' && lines[i].match(/^\s*/)[0].length > indent; i++) out.push(lines[i].trim());
    return out.join(' ');
  });
}
