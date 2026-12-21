// Ginflow protocol files, read from the Parent Branch at the shaped commit so execution uses exactly what was approved. The role config
// (`workflow.yaml`) is the exception: the operator's global `<configDir>/workflow.yaml` is its base, read when the protocol is loaded, and a
// `.ginflow/workflow.yaml` committed at the shaped commit overrides it (ADR 0004).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseYaml } from './yaml.js';

const WORKFLOW = '.ginflow/workflow.yaml';

const FILES = {
  implement: '.ginflow/prompts/implement.md',
  review: '.ginflow/prompts/review.md',
  prBody: '.ginflow/templates/pr_body.md',
};

/** `override` on top of `base`: top-level keys replace, and under `roles` a role replaces the base's role whole, so an agent and a provider never come from different files. */
export function mergeWorkflow(base, override) {
  if (!base) return override;
  if (!override) return base;
  const merged = { ...base, ...override };
  if (base.roles || override.roles) merged.roles = { ...base.roles, ...override.roles };
  return merged;
}

/** The parsed global `workflow.yaml` in `configDir`, or null when there is none. */
function readGlobalWorkflow(configDir) {
  if (!configDir) return null;
  const path = join(configDir, 'workflow.yaml');
  try {
    return parseYaml(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error(`${path}: ${error.message}`);
  }
}

export function loadProtocol(git, commit, configDir) {
  const text = {};
  for (const [name, path] of Object.entries(FILES)) {
    text[name] = git.show(commit, path);
    if (text[name] === null) throw new Error(`${path} is missing at shaped commit ${commit.slice(0, 8)}`);
  }
  const committed = git.show(commit, WORKFLOW);
  const global = readGlobalWorkflow(configDir);
  if (committed === null && global === null) throw new Error(`no workflow.yaml: ${WORKFLOW} is missing at shaped commit ${commit.slice(0, 8)} and ${configDir ? join(configDir, 'workflow.yaml') : 'the global config directory'} does not exist`);
  const workflow = mergeWorkflow(global, committed === null ? null : parseYaml(committed));
  for (const role of ['implementer', 'reviewer']) {
    const r = workflow.roles?.[role];
    if (!r?.agent || !r?.provider) throw new Error(`workflow.yaml: roles.${role} needs agent and provider`);
  }
  if (!Number.isInteger(workflow.max_review_loops) || workflow.max_review_loops < 1) throw new Error('workflow.yaml: max_review_loops must be a positive integer');
  // The Scribe is only needed once a Human Decision is applied, so a repository without it still runs Tasks that never block.
  return { workflow, implementPrompt: text.implement, reviewPrompt: text.review, prBodyTemplate: text.prBody, scribePrompt: git.show(commit, '.ginflow/prompts/scribe.md') };
}
