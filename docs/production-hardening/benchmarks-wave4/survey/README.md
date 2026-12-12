# Scope of the source survey

[scan.mjs](scan.mjs) read the Git blobs at c126606d9 directly. From the repository root, run `node docs/production-hardening/benchmarks-wave4/survey/scan.mjs > /tmp/wave4-files.json` to recreate [files.json](files.json). Each row records the file path, line count, parser diagnostic count and selected syntax sites by method and line. This covers tracked JS, TS, variants such as MJS and MTS, and AssemblyScript across the repository, including packages, examples, scripts, measure, site, root tests and configs. Historical .logs artifacts and declarations ending in .d.ts were excluded. AssemblyScript uses the TypeScript syntax parser, without semantic checking.

To scan the parent PR directly, pass `745a1660feee67d058c7d0ea88617ff117976497` as the script’s first argument. This second scan counted 3,095 files and 1,138,808 lines with no syntax diagnostics. It can be run even if the separate CI revision is unavailable.

For the recorded CI revision, the parser processed 3,113 files and 1,141,660 lines including 616 source and AssemblyScript files across 40 package and 10 example directories, with zero syntax diagnostics. The main trees account for 1,800 files and 751,555 lines. The root test tree adds 1,274 files and 387,173 lines. Markdown, CSS, Quint, Python reference models, shell scripts and other non-JS languages were outside the mechanical pass. Models and benchmarks were consulted specifically for the measured paths. The source count includes files located under src regardless of filename, including colocated tests.

The scan flags loop nesting and selected calls in loops and array callbacks. It resets depth at independent function bodies. It found 568 nested loops, 151 find calls and 761 awaits in the source group. A hit can reflect checking a tiny bounded set, deliberate serialization, or a completely cold path. The survey gives inspection locations and does not establish complexity or runtime costs.

High-count files with loops around find, findIndex, some, includes, indexOf, filter, sort or shift appear below.

| File under packages | Syntactic sites | Follow-up |
|---|---:|---|
| node/src/internal/creator-closed-rollback-data.ts | 341 | Instrument the proof accounting operands and paid material unions by epoch. Many loops enforce retention bounds. |
| node/src/v3-live.ts | 111 | [Refolds and order experiments](../engine/README.md) |
| node/src/v3-room.ts | 43 | [Late-insertion materialization control](../engine/README.md) |
| issuance-store/src/retirement.ts | 33 | Count row and scope comparisons on actual turnover traces before retaining any new index. |
| issuance-store/src/contract.ts and live-journal/src/retirement.ts | 20 each | Controlled comparisons need to include the refusal path and retained heap. |

The measured experiments are prioritized using the Wave 4 scenarios, observed work and repeatability. The inventory is broader than the individually profiled functions.
