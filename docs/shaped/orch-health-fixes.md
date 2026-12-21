---
slug: orch-health-fixes
status: completed # draft | shaped | completed. Committing `shaped` hands the spec off; this branch becomes the Parent Branch.
followup_count: 0
tasks:
  - id: suite-green
    title: Full node --test run passes reliably
    acceptance: [AC-1, AC-2, AC-3]
  - id: radar-ratatui
    title: Radar upgrades to ratatui 0.30 and drops vulnerable crates
    acceptance: [AC-4, AC-5, AC-6]
  - id: docker-pins
    title: Docker integration pins match the tools in use
    acceptance: [AC-7, AC-8]
---

# Spec: orch health fixes

Three independent fixes from the 2026-12-21 health check of this repository (issues #29, #30, #31). The Tasks do not depend on each other.

## Acceptance criteria

- **AC-1**: The root cause of the full-run failures is stated in the Task's PR description with evidence. In a health check, 82 of 289 tests failed under a full `node --test` run, with `TypeError: Cannot read properties of null (reading '1')` raised from `beforeEach` hooks after the test had ended, while `gorch/test/multi-deps.test.js` passed alone.
- **AC-2**: `node --test` from the repository root finishes with 0 failures and no unhandled rejections.
- **AC-3**: No test is skipped, deleted or loosened (assertions weakened, timeouts only raised to hide a hang) to reach AC-2; the fix lives in the test kit, its fakes or the code under test.
- **AC-4**: `gorch/radar/Cargo.lock` resolves `ratatui` to the 0.30 line and no longer contains `lru` 0.12.5 or `paste`; an OSV query of the lockfile reports no advisories (previously RUSTSEC-2026-0002, RUSTSEC-2026-0253 and RUSTSEC-2024-0436).
- **AC-5**: `cargo build --release --locked --manifest-path gorch/radar/Cargo.toml` succeeds and the radar's `cargo test --locked` passes.
- **AC-6**: The radar's rendered output for the Scope + Strip layout, in both the kitty and ASCII looks, is unchanged: the existing radar tests (Rust and `gorch/test/radar.test.js`) pass without edits to their expected output.
- **AC-7**: In `docker/integration/Dockerfile`, `omp` is bumped from 19.6.1 to 19.8.6 (the version in use on the maintainer's machine) with the checksums refreshed for both architectures, or left at 19.6.1 with a comment in the Dockerfile giving the reason. `gh` stays at 2.108.0 (newer than the maintainer's 2.105.0) with a Dockerfile comment saying the pin is intentionally ahead of the host.
- **AC-8**: `gorch/USAGE.md` quotes the pinned versions it names (Herdr, CAO, Plannotator, `omp`, `gh`) and they match the Dockerfile.

## Allowed File Scope

- `suite-green`: `gorch/test/**`, `gorch/testkit/**`, and `gorch/src/**` only where the root cause is a defect there.
- `radar-ratatui`: `gorch/radar/Cargo.toml`, `gorch/radar/Cargo.lock`, `gorch/radar/src/**`.
- `docker-pins`: `docker/integration/Dockerfile`, `docker/integration/smoke-test.sh`, `gorch/USAGE.md`.

## Decision Boundaries

- Workers must not skip, delete or weaken a test to make the suite pass (AC-3). A test that cannot pass for a reason outside the Task's scope is a Blocked Run.
- `radar-ratatui` must not change how the radar looks or behaves. If ratatui 0.30 forces a visible change, block and ask.
- `gh` is pinned newer than the version on the maintainer's machine; whether to downgrade the pin is the Decision Maker's call, not the worker's. Default: keep the pin.
- `docker-pins` cannot run Docker or fetch release assets in every worker environment. If `make integration-smoke` cannot run, the Task records that in its PR and does not claim it passed.
- The maintainer's working tree holds uncommitted edits in `gorch/radar/src/` (`ui.rs`, `kitty.rs`, `tests.rs`). They are not part of this spec; Tasks branch from the Parent Branch and never see them. If those edits land on `main` before this work merges, `radar-ratatui` may conflict and the Decision Maker resolves it.
- Plannotator's installed version could not be read from the host; the Dockerfile pin (0.29.32) stays unless the Decision Maker says otherwise.
