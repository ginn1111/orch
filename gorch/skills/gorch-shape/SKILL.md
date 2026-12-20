---
name: gorch-shape
description: Turn brainstorm notes into a gorch Shaped Spec under docs/shaped/ and commit it, draft first, then shaped. Use when writing a spec for gorch to run, or handing a spec off to gorch.
---

A Shaped Spec is the one document gorch executes: each Task becomes a branch, an Implementer run and a Review Gate. Whatever the spec leaves open, a worker either guesses or blocks on, so every brainstorm note lands somewhere explicit. Work in the target project's repository.

## 1. Branch

Cut a dedicated branch from the branch the finished work should merge into. Shape on that branch: it becomes the Parent Branch. gorch rejects a spec shaped on the default branch (`main` unless `GINFLOW_DEFAULT_BRANCH` says otherwise).

## 2. Slug and file

- The slug names every Task branch (`feat/{slug}/{task_id}`): letters, digits, `.`, `_`, `-`, starting with a letter or digit, no `..`, not ending in `.` or `.lock`.
- Pick one no existing branch uses: `git branch --list 'feat/{slug}/*'` prints nothing.
- The file is `docs/shaped/{slug}.md`, directly in that folder: gorch watches only `docs/shaped/*.md`.
- Start from the project's `.ginflow/templates/shaped.md`; if the project has none, from `../../../.ginflow/templates/shaped.md` relative to this skill.

## 3. Write

Frontmatter (`status: draft` while writing):

- `tasks`: each with an `id` (same character rules as the slug), a `title`, `acceptance` (a list of criterion IDs) and optional `depends_on` (Task IDs). A Task waits until every dependency has passed review, then builds on their reviewed heads. Make Tasks small enough for one review loop each.
- Every criterion appears once in the body's `## Acceptance criteria` section as `- **AC-n**: what must be true`, owned by exactly one Task. Write criteria a Reviewer can check from the diff and the tests.
- `## Allowed File Scope`: the paths each Task may touch.
- `## Decision Boundaries`: what the workers must not decide alone. Every open question from the brainstorm goes here, or back to the user.

Done when every brainstorm note is a Task, a criterion, scope, a Decision Boundary, or dropped with the user's agreement.

## 4. Check

```sh
node <this skill's dir>/check-spec.js docs/shaped/{slug}.md
```

It runs gorch's own Task Graph reader and prints `OK` with the Task list, or the rejection reasons (bad IDs, unknown dependencies, cycles, criteria owned by no Task or by several). Fix every reason and rerun until it prints `OK`.

## 5. Commit the draft

Commit the spec alone with `status: draft`: `spec({slug}): draft`. Show the user the Task list from the check and iterate; each round is another draft commit.

## 6. Hand off

Only on the user's explicit go: change the one line `status: draft` to `status: shaped`, rerun the check, and commit that change alone: `spec({slug}): shaped`. That commit is the handoff: on the next Poll gorch creates the Task branches, worktrees and workspaces. One spec per shaped commit.

A shaped commit hands off once. If gorch rejects it (a `{slug} · rejected` workspace shows the reason), fix the spec, commit `status: draft`, then commit `status: shaped` again.
