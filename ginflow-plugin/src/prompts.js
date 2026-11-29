// The CAO requests of the three roles: the Implementer and the Reviewer of a Task, and the Scribe who records a Human Decision in the spec.
// Each is built from the Task's spec context (`ctx.specs.ofTask`), so every role sees the same spec revision.
import { parentBranchDrift, renderDrift } from './drift.js';
import { verdictInstructions } from './verdict.js';

const MAX_DIFF_CHARS = 200_000;

export const list = (items) => items.map((c) => `- ${c}`).join('\n');

const request = (protocol, role, task, prompt) => ({ agent: role.agent, provider: role.provider, workingDirectory: task.path, timeoutSeconds: protocol.workflow.step_timeout_seconds, prompt });

export function implementerRequest(ctx, task) {
  const { text, def, criteria, protocol } = ctx.specs.ofTask(task);
  const defects = task.defects?.length ? `\n\n# Defects found by the Reviewer in review loop ${task.loop - 1} (fix them, and only them, on top of your earlier commits)\n\n${list(task.defects)}` : '';
  return request(protocol, protocol.workflow.roles.implementer, task, `${protocol.implementPrompt}\n\n# Your Task\n\nID: ${def.id}\nTitle: ${def.title}\n\nAcceptance criteria:\n${list(criteria)}${defects}\n\n# Shaped Spec\n\n${text}`);
}

/** The Reviewer judges `commit` against the Task's acceptance criteria, on the diff from its base, told about Drift for context only. */
export function reviewerRequest(ctx, task, commit) {
  const { handoff, specRevision, def, criteria, protocol } = ctx.specs.ofTask(task);
  const range = `${task.base}...HEAD`;
  const drift = parentBranchDrift(ctx.g, { slug: task.slug, parentBranch: handoff.parentBranch, shapedCommit: handoff.commit });
  let diff = ctx.g.git('diff', `${task.base}...${commit}`);
  if (diff.length > MAX_DIFF_CHARS) diff = `${diff.slice(0, MAX_DIFF_CHARS)}\n... diff truncated; run \`git diff ${range}\` for the rest`;
  return request(
    protocol,
    protocol.workflow.roles.reviewer,
    task,
    `${protocol.reviewPrompt}\n\n# Review loop\n\n${task.loop} of ${protocol.workflow.max_review_loops}\n\n# Task acceptance criteria (check only these)\n\nTask ${def.id}: ${def.title}\n${list(criteria)}\n\n# Diff ${range}\n\n\`\`\`diff\n${diff}\n\`\`\`\n\n# Drift (commits made directly to ${handoff.parentBranch} since the shaped commit, not task PR merges; context only, never fail the Task for them)\n\n${renderDrift(drift)}\n${verdictInstructions({ commit, specRevision })}`,
  );
}

/** The Scribe records the Human Decision in the spec on the Task branch (or defers it to a draft Follow-up Spec). */
export function scribeRequest(ctx, task) {
  const { handoff, text, spec, def, protocol } = ctx.specs.ofTask(task);
  const role = protocol.workflow.roles.scribe;
  if (!role?.agent || !role?.provider) throw new Error('.ginflow/workflow.yaml: roles.scribe needs agent and provider');
  if (protocol.scribePrompt === null) throw new Error('.ginflow/prompts/scribe.md is missing at the shaped commit');
  const followupPath = `docs/shaped/${task.slug}-followup-${spec.followupCount + 1}.md`;
  const answers = task.decision.answers.map((a, i) => `## Question ${i + 1}: ${a.prompt}\n\nAnswer: ${a.answer || '(no answer text)'}`).join('\n\n');
  return request(
    protocol,
    role,
    task,
    `${protocol.scribePrompt}\n\n# Your Task\n\nID: ${def.id}\nTitle: ${def.title}\n\n# Human Decision (Inbox thread ${task.inboxThreadId})\n\n${answers}${task.decision.findings?.length ? `\n\n# What the Blocked Run found\n\n${list(task.decision.findings)}` : ''}${task.decision.choice === 'followup' ? '\n\n# Follow-up decision\n\nThe Decision Maker chose a Follow-up Spec for this Task, which will be abandoned: defer all of its work to the Follow-up Spec you write at the path below, and record the deferral in the current spec.' : ''}\n\n# Paths\n\nCurrent spec: ${handoff.path}\nFollow-up Spec, if the decision adds scope: ${followupPath}\n\n# Current spec\n\n${text}`,
  );
}
