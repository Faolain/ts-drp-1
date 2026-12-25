#!/usr/bin/env node
// Runs the Quint formal models on every merge. The policy (which module, which init/step, which
// invariant must hold, which pre-fix variant must violate which invariant) lives in
// scripts/quint/manifest.json; this file only executes it.
//
//   node scripts/quint/quint-ci.mjs run [--tier pr|nightly] [--jobs N] [--filter REGEX] [--shard K/N] [--json FILE]
//   node scripts/quint/quint-ci.mjs list [--tier pr|nightly] [--filter REGEX] [--shard K/N]
//   node scripts/quint/quint-ci.mjs coverage
//   node scripts/quint/quint-ci.mjs lint [--jobs N] [--filter REGEX] [FILE.qnt ...]
//
// Tiers
//   pr       typecheck every .qnt; `quint test` (one sample, explicit --match of every `run`);
//            every pr-tier `hold`, `violate` and `witness` check (simulation, fixed seed).
//   nightly  the pr tier with each hold's and witness's samples multiplied by `nightly.sampleScale` and shared out
//            over `nightly.seeds` seeds (one job each: the same number of traces, each job far from its time limit),
//            plus every check marked tier "nightly" (deeper `violate`s that need more samples,
//            Apalache `verify` at the model's recorded depth), plus the `external` runners.
//            A `verify` that names an `inductiveInvariant` also passes it as --inductive-invariant:
//            Apalache then checks that it holds initially, that every step preserves it, and that it
//            implies the `invariants`, i.e. at every depth rather than up to `maxSteps`.
//            A `verify` with `backend: "tlc"` enumerates states instead of solving for them: without `maxSteps` it covers
//            every reachable state, so it holds at every depth. Prefer it for a model with a finite state space.
//            A `verify` that names `jvmArgs` (e.g. "-Xmx12g") runs with JVM_ARGS set to it, on its own Apalache
//            endpoint, so the server quint starts for it gets that heap; every other check keeps the default.
//            Any check or external runner with `exclusive: true` (or `jvmArgs` requesting a heap > 4096 MiB,
//            unless `exclusive: false` is set) runs strictly alone after every concurrent simulator, external
//            runner, and default-heap verify job has exited, preventing OOM on 16 GB CI runners.
//
// A run fails when: a .qnt is missing from the manifest (or the manifest names a missing file);
// a file does not typecheck; a test fails or runs fewer tests than the module declares; a `hold`
// finds a violation or never reaches one of its witnesses; a `violate` does NOT violate its
// invariant (the pre-fix counterexample went stale, or the model drifted); a `verify` disagrees
// with its `expect`; an `external` exits non-zero; anything errors or times out.
//
// lint flags Quint's assignment-precedence trap, which silently turns a check vacuous: `x' = a and b`
// parses as `(x' = a) and b`, and likewise for `or`, `implies` and `iff`; and in `x' = if (c) a else b
// and d` the else branch swallows `and d`. It reads the parsed IR (quint parse --source-map) and the
// effects (quint typecheck) of every manifest file, so a split that spans lines is still caught, and
// it checks the source text between the operands, so a parenthesized right-hand side is not flagged.
// A reviewed, intentional case is allowed by a comment on the assignment's line, the operator's line,
// or the line above: `// quint-lint: allow-assign-conj (reason)` (or `allow-assign-else`). The
// fixtures in scripts/quint/lint-fixtures/ mark each line the lint must flag with
// `// quint-lint-expect: <rule>`; lint fails if the findings there differ from the marks.
//
// Every simulation is single-threaded (--n-threads 1) with a fixed seed, so a result reproduces
// with the printed command and --jobs is the only parallelism knob on one host.
//
// --shard K/N uses round robin for PRs and balances timeout budgets for nightly, so N hosts
// (a CI matrix) together run every check exactly once with the same arguments: sharding changes where
// a check runs, never what it checks. Coverage problems are reported by every shard.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { main } from "./runner.ts";

export { EXCLUSIVE_HEAP_THRESHOLD_MIB, isExclusiveEntry, parseJvmMaxHeapMiB, scheduleJobs } from "./runner.ts";

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
	await main(process.argv);
