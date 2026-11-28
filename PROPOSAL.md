# Ginflow Light Orchestrator Architecture

A decoupled, spec-first multi-agent workflow combining **Ginflow** (protocol), **Git worktrees** (separate checkouts), **CAO** (agent orchestration), **Herdr** (tracking and bridging), and the **Plannotator Inbox** (decisions on blocked work). The Plannotator Inbox runs alone on a VPS; everything else runs on the operator's machine.

---

## 1. Design Principles

- **Decouple Methodology from Runtime:** Workflow rules, prompts, and PR policies live as plain Markdown and YAML files inside the repository (`.ginflow/`), completely independent of the execution engine.
- **Harness Agnosticism:** Standard CLI agents (`claude`, `gemini`, `codex`) act as interchangeable workers invoked by CAO with isolated context windows.
- **Filesystem & Git as State Machine:** Avoid external databases. Workflow state is driven by Git branches, YAML frontmatter, Plannotator Inbox threads for blocked work, and GitHub PR labels for published work.
- **Separate Checkouts:** Automated work runs in a dedicated `git worktree` that is pruned once the pull request merges. A worktree separates checkouts, not process permissions; workers are trusted local processes.
- **Blocked Work Stays Off GitHub:** A Blocked Run is never pushed or opened as a PR. Its questions and patch go to the Plannotator Inbox; GitHub receives only work that passed review. GitHub PR comments never trigger agents: changes to published work are requested through Herdr and decided in the Inbox. A Blocked Run's commits exist only in its worktree on the operator's machine and are disposable: if that machine loses them, rerun from the Shaped Spec.
- **Inbox-Only VPS:** The VPS runs only the Plannotator Inbox. Herdr, CAO, the worktrees, the workers, and the plugin run on the operator's machine. The Inbox's agent tools answer only on the machine it runs on, so the plugin reaches it through one **Inbox command** the operator configures, for example `ssh <host> plannotator`; the operator sets up SSH, never the plugin. The Inbox window binds `127.0.0.1`: Decision Makers reach it over an SSH tunnel or a tailnet, never a public port. Turn it on once on the VPS with `plannotator inbox`.

---

## 2. System Architecture

| Layer                   | Component                         | Responsibility                                                                                                                                               |
| :---------------------- | :-------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Spec-First Protocol** | **Ginflow** (`.ginflow/`)         | Owns the 4 phases, Markdown spec templates, role prompts (`discover`, `shape`, `implement`, `review`, `scribe`), `Decision Boundaries`, and PR rules.        |
| **Execution Workspace** | **Git worktree** (`.worktrees/`)  | Provides one checkout per task, `.worktrees/{slug}/{task_id}` on `feat/{slug}/{task_id}`, makes `.ginflow/` available to workers, and is pruned when that task's PR merges. |
| **Agent Orchestrator**  | **CAO**                           | Harness-agnostic runtime that runs the Implementer, Reviewer, and Scribe for one task inside the worktree the plugin provides, called over CAO's HTTP API.     |
| **Tracking & Bridge**   | **Herdr + Plugin**                | Opens one Herdr worktree workspace per Task Graph entry, prepares stacked branches, starts CAO steps per task, shows task status as workspace labels, posts Blocked Runs to the Inbox, polls their answers, and publishes reviewed work to GitHub. |
| **Decision Surface**    | **Plannotator Inbox** (VPS)       | Holds each Blocked Run's questions and patch until a Decision Maker answers.                                                                                  |

---

## 3. Repository & Plugin Layout

```text
# 1. Target Repository (Spec-First State & Prompts)
your-repo/
├── .ginflow/
│   ├── workflow.yaml          # Maps roles to CAO agent profiles, retry caps, and PR labels
│   ├── prompts/
│   │   ├── discover.md        # Interactive alignment rules
│   │   ├── shape.md           # Acceptance criteria & Decision Boundary rules
│   │   ├── implement.md       # Coding + test verification instructions
│   │   ├── review.md          # Diff audit rubric & escalation triggers
│   │   └── scribe.md          # Records Inbox decisions into the current spec or a Follow-up Spec
│   └── templates/
│       ├── discovery.md
│       ├── shaped.md
│       └── pr_body.md
└── docs/
    ├── discovery/{slug}.md    # Phase 1 output
    └── shaped/{slug}.md       # Phase 2 output (frontmatter holds the status and the Task Graph)

# 2. Herdr Plugin on the operator's machine (Tracking, Inbox Bridge, GitHub Publisher)
ginflow-plugin/                # linked with `herdr plugin link`
├── herdr-plugin.toml          # Manifest: actions (attach, re-run, block), keybindings, the poller pane
├── watcher                    # One poll: shaped commits, CAO step results, Inbox answers, PR states
└── integration-check          # Script a human runs on the operator's machine against the real tools and the VPS Inbox
```

---

## 4. End-to-End 4-Phase Workflow

### Phase 1: Discovery (Human + Agent in Herdr)

- **Execution:** Open a Herdr pane in the main repository running an interactive CLI session loaded with `.ginflow/prompts/discover.md`.
- **Artifact:** `docs/discovery/{slug}.md` capturing goals, constraints, and open architectural questions.

### Phase 2: Shaping (Human + Agents via Herdr + CAO)

- **Execution:** Refine `docs/discovery/{slug}.md` into `docs/shaped/{slug}.md` using Herdr panes (or CAO parallel workers for architecture and risk critique).
- **Contract:** Enforces **Acceptance Criteria** (each with a stable ID such as `AC-1`), **Allowed File Scope**, **Decision Boundaries** (explicit triggers where agents must escalate rather than guess), and a **Task Graph** in the frontmatter: stable task IDs, a title, their dependencies, and the acceptance criteria each task owns. Every acceptance criterion belongs to exactly one task. Allowed File Scope covers the whole spec; tasks have no scope of their own, so parallel tasks may touch the same files and any conflict surfaces when a human merges their PRs.
- **Handoff Trigger:** Phases 1 and 2 run on a dedicated shaping branch. Committing `docs/shaped/{slug}.md` with frontmatter `status: shaped` on that branch hands off; the branch becomes the Parent Branch. Execution reads every doc it needs from the Parent Branch at that commit.

### Phase 3: Exec (Herdr Tasks + CAO per Task)

1. **Create Tasks:** On a commit that sets `status: shaped` on any local branch, the Herdr plugin treats that branch as the Parent Branch, reads the Task Graph from the spec at that commit, and tracks one task per entry. A graph with an unknown dependency, a cycle, or an acceptance criterion owned by no task or by several starts nothing. Each shaped commit hands off once: the plugin ignores task branches (`feat/{slug}/*`) and any other branch that later contains an already handed-off shaped commit, so task branches and merges never start a second run.
2. **Start Ready Tasks:** A task is ready when every dependency has passed review. The plugin creates branch `feat/{slug}/{task_id}` and worktree `.worktrees/{slug}/{task_id}`:
   - **No dependencies:** from the Parent Branch at the shaped commit.
   - **One dependency:** from that dependency's reviewed head.
   - **Several dependencies:** from the first dependency's reviewed head, then `git merge --no-ff` the others' reviewed heads. A conflict aborts the merge and makes the task a Blocked Run.

   The commit the branch starts at is the task's **base**. The plugin opens the worktree as a Herdr workspace (`herdr worktree create` or `herdr worktree open`), so the task is visible and attachable in Herdr. It then runs each worker as one CAO step through `POST /terminals/run-step`, with the worktree as `working_directory` and a caller-generated `job_id`, and collects the result from `GET /handoff-results/{job_id}` on later polls. It never uses CAO's `use_worktree`, which names branches after CAO terminal IDs and cuts them from `HEAD`, and never the MCP `assign` tool, which only works from inside a CAO terminal.
3. **Implement:** CAO runs the **Implementer** in the task's worktree with `docs/shaped/{slug}.md`, the task's ID, title, and acceptance criteria, and `.ginflow/prompts/implement.md`. It builds only that task's acceptance criteria.
4. **Review Gate:** CAO runs a fresh **Reviewer** against `git diff {base}...HEAD`, the task's acceptance criteria, and `.ginflow/prompts/review.md`, checking only those criteria. The Reviewer returns a **Review Verdict** for the exact commit and spec revision, as a delimited block in its final reply (CAO's `last_message`) that the plugin parses; a reply without a parseable verdict counts as `defects`. It never posts or publishes anything. The Parent Branch is not frozen: the plugin also gives the Reviewer the commits on the Parent Branch since the shaped commit that are not task PR merges, and the Reviewer lists them as **Parent Branch drift** in its verdict. Drift is reported, never blocking; the plugin copies it into the task PR body.
   - **`pass`:** Proceeds to publishing.
   - **`defects`:** Loops back to the Implementer (capped by `max_review_loops`).
   - **`escalate`:** A Decision Boundary was hit; the task becomes a Blocked Run.
   - **`loops_exhausted`:** `max_review_loops` was reached with defects remaining; the task becomes a Blocked Run.
5. **Publish PR (`pass` only):** The plugin pushes `feat/{slug}/{task_id}` and opens or updates its PR using `.ginflow/templates/pr_body.md`, then applies `ready_to_merge` for that reviewed head and the current Shaped Spec. The PR targets the Parent Branch when the task has no dependencies, the dependency's branch when it has one, and the Parent Branch with `Merge after: <dependency PR URLs>` in the body when it has several. When a dependency's PR merges, the plugin retargets PRs based on that dependency's branch to its own base. The plugin clears `ready_to_merge` before publishing a replacement head and when the spec changes.
6. **Hold Blocked Run (`escalate`, `loops_exhausted`, or a dependency merge conflict):** Nothing is pushed and no PR is opened or updated. The plugin sends one Inbox message to the thread named `ginflow/{slug}/{task_id}`: one question per open Decision Boundary; for `loops_exhausted`, the unresolved defects; for a merge conflict, the conflicting dependency branches. The last two offer the choices *narrow the spec*, *fix it manually*, or *abandon*. It includes the patch (`git diff {base}...HEAD`, omitted when the merge never produced a base) as a fenced `diff` block in the message body and uses the spec revision, task ID, and commit as the `idempotency_key`, so a retried send never posts twice. The task's badge becomes `NEED_DECISION`; tasks that depend on it stay waiting.
7. **Open Parent PR:** Once every task that was not abandoned has an open PR with `ready_to_merge`, the plugin pushes the Parent Branch and opens one **Parent PR** from it into `main` as a draft. Its body lists every task PR. It is opened once per spec; later task updates do not open another. When the Parent Branch contains every remaining task's latest reviewed head, the plugin marks the Parent PR ready for review. This also covers a stacked task PR that a human merged into its dependency's branch, whose commits reach the Parent Branch only through the dependency's PR. Agents and the plugin only create PRs and change their draft state: they never merge any PR, task or Parent; a human merges them.

### Phase 4: Decision & Re-Exec Loop (Human in Plannotator Inbox -> Herdr Plugin -> CAO)

1. **Human Decision:** A Decision Maker answers the Blocked Run's questions in the Inbox. Access to the VPS Inbox is the authorization boundary: only Decision Makers get the SSH or tailnet access that reaches it. Replies that answer no question remain discussion.
2. **Event Detection:** The plugin polls the thread by running `read_thread` through the Inbox command (`<inbox command> inbox call read_thread -`, JSON on stdin), passing the last `cursor`. Only answers the Decision Maker has sent count; a choice that is picked but not sent is ignored. It acts only when no question of the Blocked Run's latest message is still open, and at most once per answered message. The task's status label flips to `RECONCILING` when work starts. An unreachable Inbox changes nothing and is retried on the next poll.
3. **Apply the Decision:** The spec, not the Inbox, is the durable record of every decision.
   - **Decision clarifies or narrows current work:** CAO runs the **Scribe** in `.worktrees/{slug}/{task_id}` with `.ginflow/prompts/scribe.md`, the Inbox answers, and `docs/shaped/{slug}.md`. Scribe updates the spec and commits it to `feat/{slug}/{task_id}`. The edit reaches the Parent Branch only when that task's PR merges, so it is reviewed with the code; tasks stacked on it inherit it.
   - **Decision adds new work or expands Allowed File Scope:** Scribe records in the current spec that this work is deferred, then writes a Follow-up Spec at `docs/shaped/{slug}-followup-{n}.md` with `status: draft`; the current task restarts at Implement without the deferred work. The Follow-up Spec does not run until a human copies it onto its own shaping branch and marks it `shaped` there; then it gets its own Task Graph, branches, and PRs.
   - **Fix it manually:** The Decision Maker attaches to `.worktrees/{slug}/{task_id}` through Herdr and commits the fix; the plugin then reruns the Review Gate.
   - **Abandon:** The plugin resolves the thread, prunes `.worktrees/{slug}/{task_id}`, and deletes the unpublished task branch. Tasks that depend on it never start.
4. **Re-Exec & Cleanup:** A current-spec update re-triggers **Phase 3** for that task, starting at Implement. A Follow-up Spec does not change the current work. Once a task's PR merges, the plugin removes its worktree and closes its Herdr workspace, and resolves its Inbox thread.
5. **Change Published Work:** To request a change on a task PR that is `ready_to_merge`, block the task from Herdr. The plugin removes `ready_to_merge`, opens a question in the task's Inbox thread, and holds every task stacked on it. The decision is applied as above. Once the fix passes review and the PR is updated, the plugin merges the new reviewed head into each dependent task branch, never rebasing, so published branches need no force-push. That reviewed head becomes the dependent task's new base, so its next review still covers only its own changes. The plugin then runs that task's Review Gate again; a merge conflict makes that dependent task a Blocked Run.

---

## 5. State Machine & Frontmatter Schema

### Spec Frontmatter (`docs/shaped/{slug}.md`)

```yaml
---
slug: auth-token-refresh
status: shaped # draft | shaped | completed (human-written; runtime state is derived)
followup_count: 0
tasks:
  - id: api
    title: Token refresh endpoint
    acceptance: [AC-1, AC-2]
  - id: ui
    title: Silent refresh in the client
    depends_on: [api]
    acceptance: [AC-3]
---
```

The Parent Branch is not stored: it is the branch where the spec was shaped. Task IDs are unique within the spec, valid as a Git branch name component, and fixed once the spec is shaped; each task's branch and worktree are derived from its ID. A branch named `feat/{slug}` never exists, because Git cannot hold both it and `feat/{slug}/{task_id}`. The approved spec lives on the Parent Branch; the Scribe's edits live on a task branch until its PR merges. The plugin derives each task's state on every poll from the Task Graph, the worktree, CAO step results, the Inbox thread, and the PR, and shows it as a status label on the task's Herdr workspace (`herdr workspace report-metadata`); it never writes runtime state into the frontmatter. The few values it cannot derive (CAO `job_id`s, Inbox cursors, the last answered message acted on, each task's base) live in a rebuildable file under `HERDR_PLUGIN_STATE_DIR`.

### Task State Transitions

| State / Badge             | Source of Truth                          | Next Transition                              |
| :------------------------ | :--------------------------------------- | :------------------------------------------- |
| `DISCOVERING` / `SHAPING` | `docs/discovery/*.md` or `status: draft` | Human commits `status: shaped` on the Parent Branch |
| `WAITING`                 | Task Graph entry with a dependency that has no `ready_to_merge` PR | Every dependency passes review → Herdr creates the task branch and starts CAO |
| `EXECUTING` / `REVIEWING` | Active `.worktrees/{slug}/{task_id}` + CAO session | Review Verdict: `pass` → publish PR; `escalate` or `loops_exhausted` → Blocked Run |
| `NEED_DECISION`           | Open questions in Inbox thread `ginflow/{slug}/{task_id}` | Decision Maker answers → plugin applies the decision |
| `READY_TO_MERGE`          | Open task PR with `ready_to_merge` for the reviewed head and current Shaped Spec | Human merges PR -> Plugin retargets stacked PRs and prunes the worktree; when every remaining task is here, plugin opens the Parent PR |
| `PARENT_PR_DRAFT`         | Draft Parent PR from the Parent Branch into `main` | Parent Branch contains every remaining task's latest reviewed head → plugin marks the Parent PR ready for review |
| `PARENT_PR_READY`         | Parent PR ready for review                | Human approves and merges into `main`; human sets `status: completed` |

---

## 6. Herdr Plugin Responsibilities (~250 Lines)

Keep the plugin thin so it acts purely as an adapter between Git, the Plannotator Inbox, GitHub, Herdr UI tracking, and CAO execution:

- **Herdr surface:** Herdr has no task objects, custom badges, or supervised daemons. A task is a Herdr worktree workspace; its state is a workspace status label; a Blocked Run also raises `herdr notification show`. The poller runs as a long-lived plugin pane, or as a systemd timer or launchd job that invokes the plugin's poll action; manifest startup hooks run once and exit, so they cannot poll.
- **State Provider:** Reads `docs/shaped/*.md` frontmatter, CAO step results, Inbox threads of Blocked Runs, and `gh` PR state on an interval (60–120s) to render per-task status labels and PR links inside Herdr.
- **Lifecycle Hooks:** Creates task branches and worktrees, opens them as Herdr workspaces, removes them when done, and starts each CAO step over HTTP with the worktree as its `working_directory` and the role's agent profile from `.ginflow/workflow.yaml`.
- **Inbox Bridge:** The only component that posts to or reads the Inbox, through `inbox call` on the configured Inbox command. Attachments are paths on the Inbox's machine, so the patch travels in the message body. Workers return verdicts; they never message the Inbox.
- **GitHub Credential:** Only the plugin's GitHub operations receive a fine-grained token scoped to the target repository, with write access to Contents (branch pushes), Pull requests (PRs), and Issues (the `ready_to_merge` label). The token belongs to a separate bot account with the Write role, never a human's account and never Administration access. A human cannot approve a PR they authored, so a token on the Decision Maker's own account would leave them unable to approve the Parent PR. Do not store the token in the repository or pass it to CAO or worker environments.
- **Human-Only Merge (one-time setup, human):** A human with admin access creates a ruleset on the default branch with their own `gh` login, not the plugin's token:

  ```sh
  gh api --method POST repos/{owner}/{repo}/rulesets --input - <<'EOF'
  {
    "name": "ginflow-human-merge",
    "target": "branch",
    "enforcement": "active",
    "conditions": { "ref_name": { "include": ["~DEFAULT_BRANCH"], "exclude": [] } },
    "rules": [
      { "type": "deletion" },
      { "type": "non_fast_forward" },
      { "type": "pull_request", "parameters": {
          "required_approving_review_count": 1,
          "dismiss_stale_reviews_on_push": true,
          "require_last_push_approval": true,
          "require_code_owner_review": false,
          "required_review_thread_resolution": false } }
    ]
  }
  EOF
  ```

  With no bypass actors, no one can merge the Parent PR into `main` until a human other than the last pusher approves it; the bot cannot approve its own PR. After that approval, GitHub would technically accept a merge from the plugin's token too, so "only humans merge" remains a plugin rule; the ruleset guarantees that nothing reaches `main` without human approval. Parent Branches stay unprotected, because the plugin pushes to them; never merging task PRs there is enforced by the plugin, not by GitHub.
- **Manual Overrides:** Exposes keybindings to attach a live terminal pane into `.worktrees/{slug}/{task_id}` for debugging or a manual fix, force a re-run, or block a task, including a published one to request changes.

## 7. Verification

- **Unit tests (automated, every change):** CAO, GitHub, the Plannotator Inbox, and Herdr are all mocked: fake `gh` and `herdr` executables on `PATH`, a mock module in place of the Inbox command, and a fake CAO HTTP server. Each test runs one watcher poll against a temporary Git repository and checks only what is visible from outside.
- **Integration check (manual):** a script on the operator's machine that a human runs. It drives one throwaway one-task spec through the real CAO, a local Plannotator Inbox, Herdr, and a sandbox GitHub repository, then prints a pass or fail line for each check. It never touches the VPS and never runs in CI; the SSH hop is the operator's setup.
- **Clarifications go in the PR:** when an implementation needs a decision the spec does not settle, the implementing agent picks the safest option, writes it under a **Needs verification** section in its PR description, and a human verifies it before merging.

## 8. Execution Runtime Roadmap

**Decision:** Build the first version on plain Git worktrees and CAO. Evaluate Scion in the next phase as the worker runtime instead of CAO, not as a layer beneath it. The original “Scion Pattern” described a worktree wrapper; it did not specify running Scion itself. Scion can use Git worktrees too. The choice for the next phase is who runs the workers and whether they need a container boundary.

| Concern | Plain Git worktree + CAO | Scion Workstation |
| :-- | :-- | :-- |
| Checkout and isolation | [Git worktree](https://git-scm.com/docs/git-worktree): one checkout per task branch, shared Git repository. Workers run as local processes with host-user access. | [Scion workspaces](https://googlecloudplatform.github.io/scion/local/workspace/#linked-git-projects): containers with per-agent homes. The [normal linked-worktree mount implementation](https://github.com/GoogleCloudPlatform/scion/blob/v0.4.0-preview.4/pkg/runtime/common.go#L615-L631) exposes the selected worktree and shared Git metadata under `/repo-root`, not the main checkout’s working files. The Git repository is still shared. Linked worktrees require Git 2.48+ and enable a repository extension that older Git clients cannot read. |
| Handoffs and cleanup | [CAO](https://github.com/awslabs/cli-agent-orchestrator#what-cao-does) runs the worker sessions; the plugin manages one checkout per task through review, Scribe, and PR merge. | [Scion](https://googlecloudplatform.github.io/scion/concepts/) manages its own worker sessions, messaging, and lifecycle. [Branch reuse](https://googlecloudplatform.github.io/scion/local/workspace/#reusing-existing-worktrees) can select an existing checkout, including the main checkout if the requested branch is checked out there. Use `--preserve-branch` when deleting a Scion agent if its branch must survive. No native CAO-to-Scion handoff was identified. |
| Local operations | Local `cao-server`, tmux, Git, and the worker CLIs; no container runtime or second agent manager. | [Workstation Hub](https://googlecloudplatform.github.io/scion/choosing-a-mode/#workstation-mode) on loopback with embedded SQLite, plus agent images and a supported [container runtime](https://googlecloudplatform.github.io/scion/concepts/#runtime) (Docker, Podman, or Apple Container on macOS). No hosted Hub required. |
| GitHub credentials | A dedicated publisher token need not be passed to workers. This does not lock down other credentials already accessible to the host user. | Linked local worktrees [need no token to prepare](https://googlecloudplatform.github.io/scion/local/workspace/#on-the-local-workstation-hub-a-worktree-of-your-checkout). Keep the publisher token out of agent configuration and launch environments. [Scion can forward harness credentials](https://googlecloudplatform.github.io/scion/local/agent-credentials/#workstation-vs-hosted-brokers); containerization does not mean agents receive no credentials. |

**Next-phase trigger:** Evaluate Scion when workers need restricted access to the host or standardized container toolchains. Keep Ginflow’s review gate, the Inbox bridge, and GitHub publishing in the Herdr plugin either way.

---

Refs:

Ginflow: https://github.com/ginn1111/ginflow
CAO: https://github.com/awslabs/cli-agent-orchestrator
SCION: https://github.com/GoogleCloudPlatform/scion
