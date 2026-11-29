// Ginflow protocol files, read from the Parent Branch at the shaped commit so execution uses exactly what was approved.
import { parseYaml } from './yaml.js';

const FILES = {
  workflow: '.ginflow/workflow.yaml',
  implement: '.ginflow/prompts/implement.md',
  review: '.ginflow/prompts/review.md',
  prBody: '.ginflow/templates/pr_body.md',
};

export function loadProtocol(git, commit) {
  const text = {};
  for (const [name, path] of Object.entries(FILES)) {
    text[name] = git.show(commit, path);
    if (text[name] === null) throw new Error(`${path} is missing at shaped commit ${commit.slice(0, 8)}`);
  }
  const workflow = parseYaml(text.workflow);
  for (const role of ['implementer', 'reviewer']) {
    const r = workflow.roles?.[role];
    if (!r?.agent || !r?.provider) throw new Error(`.ginflow/workflow.yaml: roles.${role} needs agent and provider`);
  }
  if (!Number.isInteger(workflow.max_review_loops) || workflow.max_review_loops < 1) throw new Error('.ginflow/workflow.yaml: max_review_loops must be a positive integer');
  // The Scribe is only needed once a Human Decision is applied, so a repository without it still runs Tasks that never block.
  return { workflow, implementPrompt: text.implement, reviewPrompt: text.review, prBodyTemplate: text.prBody, scribePrompt: git.show(commit, '.ginflow/prompts/scribe.md') };
}
