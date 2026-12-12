# Wave 5 candidate, rich text (14b)

The strongest isolated result is the ProseMirror adapter. At 1,024 spans a single insertion currently causes **524,800 calls to `sameMarkSpan`**. A merge cursor takes **1,024 calls** and emits the same 1,025 ordered steps. The separate two-line change to copying frozen arrays benefits the core without introducing more cache state. I would trial those independently before adopting the higher-risk projection cache.

## Reproduce

From a checkout containing commit `745a1660feee67d058c7d0ea88617ff117976497` with installed workspace dependencies and Node 22.23.4, run the following. The script extracts pinned files with `git show` and builds five isolated modules beside itself. Only this artifact directory is written.

```sh
sh docs/production-hardening/benchmarks-wave4/richtext/run.sh "$PWD" > /tmp/yata-recheck.jsonl
node docs/production-hardening/benchmarks-wave4/richtext/stats.mjs /tmp/yata-recheck.jsonl
```

`01-copy.patch`, `02-projection.patch` and `03-adapter.patch` are reviewable unified diffs. `run.sh` builds baseline, 01, 01+02, 03, and 01+02+03 with the same esbuild settings. It checks strict TypeScript on the patched adapter and its dependencies. The recorded runs are in `final.jsonl`, `controls.jsonl`, and `counts.jsonl`. Scripts record seeds and assertions. `stats.mjs` outputs wall median, main-thread CPU median, CPU ratio and count of CPU wins over baseline in paired rounds. To skip timing, set `ONLY_FUZZ=1`.

## Results

Median **main-thread CPU µs per edit** (`process.threadCpuUsage`), nine rounds in alternating order after two warmup rounds per variant, Apple arm64 Darwin, Node 22.23.4, V8 12.4.254.21-node.57. Concurrent jobs made elapsed time very noisy. The raw wall samples are retained and unsuitable for a latency claim. CPU excludes background threads. Trial setup and final SHA-256 comparison are outside the timer. Each trial starts from the same frozen fixture with a fresh state identity and warmed index or projection. Every measured trial matched the baseline digest of its final state, final result and accumulated result lengths.

| Operation | Edits per round | Baseline | Candidate | CPU ratio |
|---|---:|---:|---:|---:|
| Append, 1 initial run | 512 | 2.12 | 1.51 (01) | 1.40× |
| Random insert, 1,449 initial runs | 256 | 68.43 | 18.65 (01) | 3.67× |
| Random delete, 1,449 initial runs | 256 | 63.45 | 17.55 (01) | 3.62× |
| Append, 1,449 initial runs | 256 | 44.98 | 1.33 (01) | 33.82× |
| Add mark, 512 initial marks | 256 | 24.89 | 3.05 (01) | 8.16× |
| Interior typing + resolve, 512 spans | 48 | 265.94 | 34.60 (01+02) | 7.69× |
| Endpoint typing + resolve, 512 spans | 32 | 297.09 | 321.69 (01+02) | 0.92× |
| Insert + PM delta, 512 spans | 8 | 4,853.50 | 718.63 (03) / 201.88 (all) | 6.75× / 24.04× |
| Mark + PM delta, 512 spans | 6 | 8,002.50 | 757.50 (03) / 575.17 (all) | 10.56× / 13.91× |
| Insert + PM delta, 1,024 spans | 4 | 18,056.75 | 1,572.00 (03) / 362.00 (all) | 11.49× / 49.88× |

The synthetic fragmented fixture alternates eight authors, four UTF-16 units per initial run. The formatting fixture has one five-unit mark per eight units. All timings include building and applying operations. PM adds step generation only. No DOM, wire, real browsers or network. The flagship demo uses `getMarks` at `examples/richtext-editor/src/richtext-room.ts:467` and `richtext-page.ts:359,618`. The PM numbers apply to the package adapter, separately. The endpoint fallback used 8.3% more median CPU, with only five of nine paired CPU wins. Copy alone also had a noisy 297.60 µs interior resolution median, versus 265.94 baseline. These are local measurements on synthetic workloads, independent of the earlier Wave 4 numbers.

## Correctness arguments and limits

Paths below are relative to `packages/blueprints/src/richtext` at the pinned revision.

1. **Dense copies.** `yata-peritext.ts:307,1908` clones frozen arrays even after the cursor hits. For canonical dense ordinary arrays with standard iteration, spread copies every indexed reference in order into a fresh mutable array, as does zero-argument slice. Splice, validation, order, freezing and the [YATA](https://publications.rwth-aachen.de/record/681247) conflict scan at lines 1416–1490 stay intact. `richtext-blueprint.ts:117–132` refuses sparse and extra-key inputs. This equivalence excludes custom iterators, subclasses or altered intrinsics. [V8's spread implementation notes](https://v8.dev/blog/spread-elements) motivated testing. Both copies remain linear and the gain is engine dependent. Prefix repair and shifting author indices can also remain linear (404–432, 510–522).

2. **Guarded projection.** [Peritext §4.5](https://www.inkandswitch.com/peritext/cscw-publication.pdf#page=21) motivates checking incremental formatting against full recomputation. This prototype uses its own restricted rule. Capture all raw endpoints including removals, collapsed spans and base boundary marks at lines 2030–2105. Reject missing item references and overlapping author ranges. For an insert of length d, derive the actual gap p from the old prefix and successful integration outcome at 3966–3976. The coalesced run ends at p, a single inserted run takes the old prefix there, and a split adds the surviving left length to the old prefix. Rebuilds and other operations have no transfer. If any endpoint equals p, recompute. Otherwise every old endpoint x maps to x + d when x > p and to x otherwise. This map strictly preserves order and ties. Old item deletion flags stay fixed, so expansion, active ranks, removals, span merging and final ordering are unchanged. Translate the output and endpoints in O(M + S) for M input intervals and S spans, plus possible O(R) prefix repair. State-keyed WeakMaps keep one-step pending translations and resolved projections, costing O(M + S) per retained projected state. Same-state reads can now reuse a frozen result. Compaction still calls the full resolver at 2615. Measure retained history and endpoint frequency before adopting.

3. **Merge cursor.** [Graefe §5.2](https://people.eecs.berkeley.edu/~prabal/teaching/resources/eecs582/graefe93queryeval.pdf) describes merging sorted streams. `adapters/tiptap-prosemirror.ts:709,736,761` scans the opposite span array for every match. Both starts and mapped starts are nondecreasing because the position transform at 624–637 is monotone. Discard only smaller starts and check every equal-start candidate with the original predicate, including attrs. The subset covering the inserted interval is prefiltered once. Canonical disjoint spans admit at most seven equal-start or covering candidates, giving linear matching work. Unsorted inputs and regressing queries fall back to scans. Overlapping noncanonical spans can still degrade. For n disjoint unchanged mapped spans, the old matcher visits 1 + … + n candidates. `count.mjs` directly instruments both implementations for n = 64, 256, 512, 1,024 and asserts identical ordered steps and exactly n(n+1)/2 versus n calls.

## Verification

`fuzz.mjs` compared 6,170 transitions with the unmodified core, checking JSON equality of constructed operations, full state, visible marks, and ordered PM steps, plus text, tombstone counts, freezing and retained-parent immutability. It includes all 2,304 ordered pairs of nonempty link ranges on “abc” × expansion pairs × insertion gaps, seeded eight-writer edits using seven mark types, Unicode, 24 cuts with displaced inserts, 120 concurrent inserts, 84 duplicates, and 60 retained branches. Of 3,557 pending translations, 1,419 hit. `controls.mjs` independently checked all six delivery orders for three concurrent same-gap inserts at five gaps under four policies (120 schedules), and rejected all three mutants that remove the endpoint, missing-anchor or equal-start guard. These are bounded checks and an equivalence argument. They do not establish general convergence or replace the repository's CI and formal gates.
