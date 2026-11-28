// Task Graph reader: side-effect-free. Input: a spec's text at the shaped commit. Output: the Tasks, or a rejection reason.
// Ticket #2 checks only what it needs to start a Task safely (shape of the frontmatter, ids usable as a branch component).
// Graph-level rejections (unknown dependency, cycle, criterion owners, duplicate ids) belong to ticket #3: add them in `readTaskGraph`.
import { parseFrontmatter } from './yaml.js';

const SAFE_COMPONENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const isStringList = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string');

export function readTaskGraph(specText) {
  const doc = parseFrontmatter(specText);
  if (!doc) return { ok: false, reason: 'spec has no readable frontmatter' };
  const { slug, status, followup_count: followupCount = 0, tasks } = doc.data;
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
  return { ok: true, spec: { slug, status, followupCount, tasks: parsed, body: doc.body } };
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
