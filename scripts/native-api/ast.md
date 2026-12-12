# Native syntax pilot

After installing the workspace, run `pnpm native-api:ast` from the repository root.
Only this Vitest configuration redirects the exact `typescript` import. It runs the same five unmodified test files in
two isolated projects. The native project also asserts that every file used the RC parser. The 150 tests per project
include runtime checks alongside the syntax checks. The cold discovery suite mutates arguments, selectors and call
counts to verify that the guard still rejects invalid wiring.

The adapter supports the guards' latest-target TypeScript input with parent links. It releases each native source lease
after decoding the local tree and closes the compiler session after each suite. It leaves program operations, transforms,
parse diagnostics and other script kinds outside its scope. Consumers that depend on these need separate checks.

## Measurements

The pilot also scans tracked TypeScript files that import the compiler under `packages/` and `tests/`.
It compares declaration and call names and source offsets in those files. Only the paired Vitest projects
execute their tests with both parsers. The corpus scan does not prove that all compiler calls can be ported.

The script reads `v3-room.ts` and `v3-live.ts` once. It verifies the ordered file names, identifier spellings and start
and end offsets of named function declarations and direct identifier calls on every run. It times six scans per compiler
after one warmup, alternating order. Timings include parsing, tree transfer, lease disposal and traversal. They exclude
disk reads, startup and result comparison.

On Node 22.23.2 with 2,364,105 input bytes and 8,674 matching records, one local run measured median times of
152.9 ms for TypeScript 6.0.3 and 120.9 ms for 7.1.1-rc. These measurements are workload-specific and have no pass threshold.

## Other guards considered

Four additional suites had failures on the classic baseline and remain outside this comparison.

- Both object guards for authoritative state atomicity and post-commit publication read the missing `packages/object/src/drp-applier.ts`.
- The `n1prime-e2` governance guard expects `vite.config.mts` to export a direct `defineConfig(...)` call.
- The phase 3a1b P2 outbox publication suite failed a pinned hash assertion. Its interface check also calls
  `isMethodSignature`, which the RC AST namespace does not expose under that name.
