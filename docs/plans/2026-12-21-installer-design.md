# Installer

One Node script, `gorch/bin/install.js`, with two commands: `plugin` installs gorch on this machine once, `init <target-repo>` prepares a repository. Both are idempotent: a rerun skips what is already done and never overwrites the operator's files. Exit 0 when done, 1 on an install error, 2 when prerequisites are missing (the doctor's code). `npm run setup` runs `plugin`.

## `plugin`

1. Check Node 20+, `herdr --version` 0.8.0+ and `cargo`. Any miss: list them all, exit 2, change nothing. `cao`, `plannotator` and `gh` only warn here; `init`'s doctor checks them.
2. Build the radar: `cargo build --release --manifest-path gorch/radar/Cargo.toml`.
3. Link the plugin: `herdr plugin list --json`. Linked to this checkout: skip. Linked elsewhere or installed from GitHub: stop and say so. Absent: `herdr plugin link <abs gorch/>`.
4. Link the `gorch-shape` skill as a symlink (its `check-spec.js` imports `../../src/`) into every existing one of `~/.agents/skills` and `~/.claude/skills`, deduped by real path. `--skills-dir <dir>` (repeatable) replaces those. A `gorch-shape` entry that is not our link is left alone and reported.
5. Seed the global config directory (below) with this checkout's `.ginflow/workflow.yaml` and `.ginflow/agents/*.md`, copying only missing files, then `cao install` each `agents/*.md` in it. No `cao`: warn and skip.
6. Print the next step.

## Global config: `~/.config/gorch/`

`GORCH_CONFIG_DIR`, else `$XDG_CONFIG_HOME/gorch`, else `~/.config/gorch`. It holds the operator's role config: `workflow.yaml` (roles to CAO agent and provider, `max_review_loops`, `step_timeout_seconds`) and `agents/*.md` (CAO profiles, with model and provider in their frontmatter).

At run time `loadProtocol` reads the global `workflow.yaml` once per Poll as the base and the shaped commit's `.ginflow/workflow.yaml`, when committed, on top. Top-level keys replace; under `roles` a repository's role replaces the global role whole, so an agent and a provider never come from different files. Neither file is an error. Validation runs on the merged result. Prompts and templates stay in the repository, pinned at the shaped commit. The tradeoff is in ADR 0004.

## `init <target-repo>`

1. The path must be a Git work tree whose `origin` is on GitHub; its `owner/name` is used below.
2. Copy `.ginflow/prompts/` and `.ginflow/templates/` from this checkout, file by file, when missing. Identical files are skipped; differing ones are kept and listed. Nothing is committed.
3. Append `.ginflow/.env.local` to `.gitignore` unless `git check-ignore` already ignores it.
4. Fill `.ginflow/.env.local`: existing keys are kept, missing ones appended, the file is `chmod 600`. Each value comes from a flag (`--cao-url`, `--inbox-command`, `--app-id`, `--app-key`, `--token-stdin`), else a prompt on a TTY (defaults `http://localhost:9889` and `plannotator`; the credential is a token read without echo, a GitHub App, or skipped), else stays unset. The credential is asked for only when the file has none; a token and an App together are an error.
5. Run the doctor's `checkPrerequisites` against the target repository instead of a sandbox: it only reads (`gh repo view` and the bot's permission). The GitHub App token minting moves from `bin/integration-check.js` into a helper both use. Missing prerequisites print one line each and exit 2.

## Tests

`gorch/test/install.test.js`, with temp directories and an injected `run`: the copy plan (missing, identical, differing), the `.env.local` merge (keeps keys, mode 600, token and App rejected together), skill links (dedupe by real path, a foreign entry left alone), the Herdr link decision (absent, ours, elsewhere), and the workflow merge in `loadProtocol`. The test world points `GORCH_CONFIG_DIR` at an empty directory so the suite never reads the operator's real config.
