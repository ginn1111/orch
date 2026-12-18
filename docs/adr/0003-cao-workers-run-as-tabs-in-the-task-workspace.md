---
status: accepted (trial run-step on CAO 2.5.5 and Herdr 0.9.5: the step opened as a tab in the Task Workspace, `teardown: false` kept it, and deleting the CAO terminal closed only that tab)
---

# CAO workers run as tabs in the Task Workspace, which keeps a fixed label

Clicking a Task's Herdr workspace showed an idle shell, because CAO ran its workers in tmux sessions that Herdr never sees. We decided to switch CAO to its Herdr terminal backend on the operator's default Herdr session and pass the Task Workspace's label as each run-step's `session_name`. Each Implementer, Reviewer and Scribe step then opens as a tab inside the Task Workspace, and `teardown: false` keeps the latest tab per role. CAO finds the workspace by an exact label match, so the label is fixed at `{slug}/{task_id}`. The Task's state moves out of the label into workspace metadata tokens, shown on a second sidebar line, and into a status pane.

## Considered Options

- **CAO's Herdr backend alone:** each step gets its own `cao-…` workspace, separate from the Task Workspace, and it disappears when the step ends.
- **Keep tmux and attach from a tab in the Task Workspace:** CAO records a step's terminal only when the step completes, so a running step can't be found.
- **Keep the state in the label:** a rename during a running step (for example a hold switching it to WAITING) breaks CAO's lookup.

## Consequences

- CAO's terminal backend becomes a global operator setting (`terminal.backend = herdr`, `terminal.herdr_session = default`), and that backend is experimental in CAO 2.5.5.
- The state shows in the sidebar only after the operator adds a `$state` row to `[ui.sidebar.spaces] rows`; the plugin can't set that itself.
- The plugin closes the agent tabs it keeps. Typing into one is access to the worktree, not a Human Decision.
- Workers return their outcome in files they write (`result.json`, and the Reviewer's verdict), never through CAO's `last_message`: CAO 2.5.5 cannot read a reply from omp 19.2's screen on either backend and returns `[NO RESPONSE …]`.
- CAO's omp provider only adds flags (`--model`, `--config`, `--append-system-prompt`, `--extension`) and never narrows omp's own configuration, so every worker loads the operator's `~/.omp` MCP servers, skills and mode whatever its `ginflow-*` profile says. Isolating workers needs a dedicated omp profile reached through omp's own environment, or a change to CAO.
