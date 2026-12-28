# PR #137 · Linux shard 1 of 28

## Checkout and workflow

The run used commit `1e41e36dd2b19079c151be71539f726cce8c649a`, tree `e274262ecba4497841b107c94a58367bc8b53dd8`, on an eight-vCPU Ubuntu 24.04.4 x86-64 disposable Boat machine. Node was 22.23.2, pnpm 10.24.0, Vitest 3.1.1 and Playwright 1.66.1. The working tree was clean before testing. The committed workflow and lockfile hashes match the local Git revision. The runner's repository had shallow history, so the missing 61 commits after its base were supplied and the exact head checked out in a fresh Git worktree. The GitHub workflow requests full history. This check used the PR head, with no synthetic merge.

The frozen install ran with lifecycle scripts enabled. The workflow's Chromium, Firefox and WebKit install with system dependencies succeeded. Chromium was already cached. Both runs used the same prepared checkout and the following test command, with CI and GitHub Actions reporting enabled.

```sh
export TEST_SHARD=1/28 VITEST_MIN_FORKS=1 VITEST_MAX_FORKS=1
pnpm test
```

## Results

The full rerun passed all eight files with 499 tests passed, two skipped and no failures in 186.54 seconds. It exited successfully and generated the 39 MiB shard blob. The tree, workflow and lockfile hashes remained unchanged.

The first run passed 498 tests with one failure and two skips across eight files in 210.06 seconds. The P2-e fresh-worktree test failed on its offline frozen install. The checkout under home used the populated pnpm store. In a temporary checkout under /tmp, pnpm chose a different empty store. A separate reproduction on this host confirmed that TypeScript 6.0.3 was missing from the latter. The same untouched checkout created under home reused all 1,123 packages with zero downloads. See `store-checks.log`.

For the second run we set `TMPDIR=$HOME/pr137-tmp` so temporary worktrees would use the checkout's pnpm store and moved the previous blob report out of the report directory. No source, test, dependency, workflow, timeout, coverage or shard selection changed.

The two skips are explicit test gates in this revision. One is the opt-in hand-back profile (`SKIP_PROFILE=1`), the other is nightly cross-engine conformance (`RUN_PHASE_0J_C_NIGHTLY=true`). The PR conformance test ran.

## Scope

The included excerpts remove paths, dependency installation noise and diagnostic counters. They retain the per-file results, exit status, tree identity, SHA-256 checksums of the frozen lockfile and workflow, and the digest of each emitted blob report. The raw reports were not uploaded. The full 28-shard coverage merge was outside this check. This independent verification does not change GitHub status or establish why the hosted job was cancelled.

To reproduce, start in a disposable checkout at the commit above with Node 22 and pnpm 10.24.0. Run `bash /path/to/reproduce.sh`. If home and /tmp resolve to separate pnpm stores, create a temporary directory under home and set TMPDIR to that directory for the test command as in the second run. The script installs Playwright's Linux system dependencies.
