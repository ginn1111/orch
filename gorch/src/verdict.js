// Verdict handler: the Review Verdict block, and what the plugin does with it: publish, loop back to the Implementer, or a Blocked Run.
import { BLOCKED_KINDS } from './blocked-run.js';

export const VERDICT_OPEN = '<<<GINFLOW_VERDICT';
export const VERDICT_CLOSE = 'GINFLOW_VERDICT>>>';
const VERDICTS = ['pass', 'defects', 'escalate', 'loops_exhausted'];

/** Instructions appended to the review prompt so the Reviewer writes a block the plugin can parse to its `verdict` file. */
export const verdictInstructions = ({ commit, specRevision }) => `
Write your verdict to the file \`verdict\` in your step directory (the \`GINFLOW_STEP_DIR\` you were given); your reply is never read. The file holds exactly one Review Verdict block: the line ${VERDICT_OPEN}, one JSON object, then the line ${VERDICT_CLOSE}.

${VERDICT_OPEN}
{"verdict": "pass | defects | escalate", "commit": "${commit}", "spec_revision": "${specRevision}", "defects": [], "decision_boundaries": []}
${VERDICT_CLOSE}

Set "commit" to the output of \`git rev-parse HEAD\` in your working directory and copy "spec_revision" as shown. A verdict for another commit or spec revision is discarded.
"defects" is a list of strings, one per defect. "decision_boundaries" is a list of {"question": "...", "choices": ["..."]}, one per Decision Boundary of the spec that the work hit and a human must decide (a plain string is a question with no choices). A verdict file with no valid block counts as \`defects\`.
`;

/** The last well-formed verdict block in a reply, or null. A reply with no parseable block counts as `defects`. */
export function parseVerdict(reply) {
  const blocks = [...String(reply ?? '').matchAll(new RegExp(`${VERDICT_OPEN}\\s*([\\s\\S]*?)\\s*${VERDICT_CLOSE}`, 'g'))];
  for (const [, json] of blocks.reverse()) {
    try {
      const v = JSON.parse(json);
      if (v && VERDICTS.includes(v.verdict) && typeof v.commit === 'string' && typeof v.spec_revision === 'string') {
        return { defects: [], decision_boundaries: [], ...v };
      }
    } catch {
      // try the previous block
    }
  }
  return null;
}

const asText = (item) => (typeof item === 'string' ? item : (item?.description ?? item?.text ?? item?.question ?? JSON.stringify(item)));
const asList = (items) => (Array.isArray(items) ? items.map(asText).filter((t) => t.trim() !== '') : []);
const asQuestion = (item) => ({ prompt: asText(item), choices: Array.isArray(item?.choices) ? item.choices.map(asText) : [] });

/**
 * What to do with a Reviewer's reply for `commit` under `specRevision`, on review number `loop` of at most `maxLoops`:
 * - `{ action: 'publish' }`: a `pass` that judged exactly this commit and spec revision;
 * - `{ action: 'loop_back', defects }`: `defects`, a reply with no parseable block, or a verdict for another commit or spec revision;
 *   `defects` on the last allowed review is `loops_exhausted` instead;
 * - `{ action: 'block', kind: BLOCKED_KINDS.escalate | 'loops_exhausted', findings, questions }`: a Blocked Run.
 */
export function decide(verdict, { commit, specRevision, loop, maxLoops }) {
  const current = verdict && verdict.commit === commit && verdict.spec_revision === specRevision;
  if (current && verdict.verdict === 'pass') return { action: 'publish' };
  if (current && verdict.verdict === 'escalate') {
    return { action: 'block', kind: BLOCKED_KINDS.escalate, findings: asList(verdict.defects), questions: (verdict.decision_boundaries ?? []).map(asQuestion) };
  }
  let defects;
  if (!verdict) defects = ['The Reviewer wrote no parseable Review Verdict.'];
  else if (!current) defects = ['The Reviewer judged another commit or spec revision than the current one.'];
  else defects = asList(verdict.defects);
  if (current && verdict.verdict === 'loops_exhausted') return { action: 'block', kind: BLOCKED_KINDS.loopsExhausted, findings: defects, questions: [] };
  if (defects.length === 0) defects = ['The Reviewer reported defects without listing any.'];
  if (loop >= maxLoops) return { action: 'block', kind: BLOCKED_KINDS.loopsExhausted, findings: defects, questions: [] };
  return { action: 'loop_back', defects };
}
