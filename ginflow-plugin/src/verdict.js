// Verdict handler: the Review Verdict block, and what the plugin does with it.
// Ticket #2 implements `publish` and records every other outcome as `hold`; #4 adds loop back and Blocked Run here.

export const VERDICT_OPEN = '<<<GINFLOW_VERDICT';
export const VERDICT_CLOSE = 'GINFLOW_VERDICT>>>';
const VERDICTS = ['pass', 'defects', 'escalate', 'loops_exhausted'];

/** Instructions appended to the review prompt so the Reviewer ends its reply with a block the plugin can parse. */
export const verdictInstructions = ({ commit, specRevision }) => `
End your final reply with exactly one Review Verdict block: the line ${VERDICT_OPEN}, one JSON object, then the line ${VERDICT_CLOSE}.

${VERDICT_OPEN}
{"verdict": "pass | defects | escalate", "commit": "${commit}", "spec_revision": "${specRevision}", "defects": [], "decision_boundaries": [], "drift": []}
${VERDICT_CLOSE}

Set "commit" to the output of \`git rev-parse HEAD\` in your working directory and copy "spec_revision" as shown. A verdict for another commit or spec revision is discarded.
`;

/** The last well-formed verdict block in a reply, or null. A reply with no parseable block counts as `defects`. */
export function parseVerdict(reply) {
  const blocks = [...String(reply ?? '').matchAll(new RegExp(`${VERDICT_OPEN}\\s*([\\s\\S]*?)\\s*${VERDICT_CLOSE}`, 'g'))];
  for (const [, json] of blocks.reverse()) {
    try {
      const v = JSON.parse(json);
      if (v && VERDICTS.includes(v.verdict) && typeof v.commit === 'string' && typeof v.spec_revision === 'string') {
        return { defects: [], decision_boundaries: [], drift: [], ...v };
      }
    } catch {
      // try the previous block
    }
  }
  return null;
}

/** `publish` only for a `pass` that judged exactly this commit under exactly this spec revision. */
export function decide(verdict, { commit, specRevision }) {
  if (!verdict) return { action: 'hold', reason: 'no parseable Review Verdict (counts as defects)' };
  if (verdict.commit !== commit || verdict.spec_revision !== specRevision) {
    return { action: 'hold', reason: 'stale Review Verdict: judged another commit or spec revision (counts as defects)' };
  }
  return verdict.verdict === 'pass' ? { action: 'publish' } : { action: 'hold', reason: `verdict ${verdict.verdict}` };
}
