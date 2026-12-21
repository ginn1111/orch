# The role config is the operator's, in `~/.config/gorch/`, read at run time

The role config (`workflow.yaml`: each role's CAO agent and provider, `max_review_loops`, `step_timeout_seconds`) and the CAO agent profiles it names (`agents/*.md`, with model and provider in their frontmatter) live in the operator's global directory: `GORCH_CONFIG_DIR`, else `$XDG_CONFIG_HOME/gorch`, else `~/.config/gorch`. The installer seeds it from this repository's `.ginflow/` and installs the profiles into CAO, so a target repository no longer needs its own copy.

gorch reads the global `workflow.yaml` when it loads a spec's protocol, once per Poll, as the base. A `.ginflow/workflow.yaml` committed at the shaped commit still overrides it: top-level keys replace, and a role replaces the global role whole, so an agent and a provider never come from different files. The prompts and templates stay in the repository, pinned at the shaped commit.

This overrides the earlier rule that every protocol file is read at the shaped commit, so that execution uses exactly what was approved.

## Considered Options

- **Seed only:** keep reading `workflow.yaml` only at the shaped commit, and have the installer copy the global files into each repository. Runs stay pinned, but every repository carries the operator's agent choices and they drift apart.
- **One global directory for everything:** also move the operator settings (CAO URL, Inbox command, bot) out of `$HERDR_PLUGIN_CONFIG_DIR/config.json`. Not needed for the role config and would move a working precedence chain.

## Consequences

- A spec whose repository commits no `workflow.yaml` runs with whatever the global file says when each Poll reads it: editing it mid-run changes the agent, loop limit or timeout of steps not yet started. Commit a `workflow.yaml` to pin a repository.
- Two operators running the same repository can run different agents.
- A profile edited in `~/.config/gorch/agents/` reaches CAO only when the installer's `plugin` command runs again.
