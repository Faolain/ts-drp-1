# Wave 5 candidate for the browser rich-text editor

The [Wave 4 report](https://github.com/Faolain/ts-drp-1/pull/15#issuecomment-7570734813) measures local edits and cursor wire bytes. The remaining cost here is visible in the browser after projection. On the largest fixture, batching DOM writes and indexing text nodes cut Chromium layout passes per 32-cursor update from **49 to 1**, measured via CDP `Performance.getMetrics` over five updates with a final layout flush on both paths.

## What changes

* [Surface lines 53–74](https://github.com/Faolain/ts-drp-1/blob/745a1660feee67d058c7d0ea88617ff117976497/examples/richtext-editor/src/richtext-editor-surface.ts#L53-L74) scan all M marks at every one of S boundaries. [The resolver already sorts spans](https://github.com/Faolain/ts-drp-1/blob/745a1660feee67d058c7d0ea88617ff117976497/packages/blueprints/src/richtext/yata-peritext.ts#L2537-L2551). Sweep starts once, expiring ends first. Between adjacent endpoints, a span covers the interval iff it has started and has not expired. Stable filtering and appending preserve input order, including ties. This takes O(M + S + total emitted active spans), linear with the seven canonical mark types. Unordered, empty-width, fractional or out-of-range spans go through the old implementation. The CRDT and link sanitation are untouched. The distinction between stable mark anchors and deterministic rendering follows [Litt et al., Peritext, CSCW 2022](https://groups.csail.mit.edu/sdg/pubs/2022/Peritext_PACM_HCI_2022.pdf).
* [Lines 229–300, 352–425 and 473–484](https://github.com/Faolain/ts-drp-1/blob/745a1660feee67d058c7d0ea88617ff117976497/examples/richtext-editor/src/richtext-editor-surface.ts#L281-L425) repeatedly walk from the first text node, then interleave rectangle reads with live DOM writes. Index UTF-16 leaf ends during canonical rendering. Lower-bound search for the first end ≥ offset preserves the original left bias at shared boundaries. Offset lookup drops from O(S) to O(log S), reverse lookup for canonical text nodes to expected O(1), at O(S) retained space. A MutationObserver plus synchronous takeRecords invalidates the index on child/text mutations. Nontext, dirty and CR-normalized reverse lookups use the original walkers. Build the absolutely positioned overlay off-document and replace it once after measurement, following [browser guidance on forced layout](https://web.dev/articles/avoid-large-complex-layouts-and-layout-thrashing). No frames are skipped.
* [The live page](https://github.com/Faolain/ts-drp-1/blob/745a1660feee67d058c7d0ea88617ff117976497/examples/richtext-editor/src/richtext-page.ts#L277-L296) requests the whole overlay on each peer update. The example [allows 32 sequenced senders](https://github.com/Faolain/ts-drp-1/blob/745a1660feee67d058c7d0ea88617ff117976497/examples/richtext-editor/src/richtext-room.ts#L78-L89). Separate follow-up potential remains at page lines 355–362 where rendering a new document also paints the previous cursors before replacing them.

## Measured medians in milliseconds

| Marks | Operation | chromium 156.0.8078.4 |
|---:|---|---:|
| 64 | slice | 0.0305 → 0.0047 (6.49×) |
| 64 | render | 0.375 → 0.35 (1.07×) |
| 64 | cursor1 | 0.0333 → 0.025 (1.33×) |
| 64 | cursor32 | 1.8667 → 0.5333 (3.5×) |
| 512 | slice | 1.3625 → 0.0375 (36.33×) |
| 512 | render | 3.9 → 2.5 (1.56×) |
| 512 | cursor1 | 0.05 → 0.025 (2×) |
| 512 | cursor32 | 3.2 → 0.5 (6.4×) |
| 1024 | slice | 5.55 → 0.1 (55.5×) |
| 1024 | render | 10.5 → 5.1 (2.06×) |
| 1024 | cursor1 | 0.075 → 0.025 (3×) |
| 1024 | cursor32 | 4.7 → 0.5 (9.4×) |

## Reproduction and limits

From the repository root with dependencies installed, blueprints built and the matching Playwright browser installed, leave the checkout unpatched. The harness applies `editor.patch` in memory to the actual TypeScript surface, bundles both versions with esbuild, and injects the original stylesheet and editor structure into a blank local Playwright page.

```sh
D="$PWD/docs/production-hardening/benchmarks-wave4/editor"
git apply --check "$D/editor.patch"
node "$D/bench.cjs" > "$D/repeat-chromium.json"
BROWSER=firefox node "$D/bench.cjs" > "$D/repeat-firefox.json"
```

Use `BROWSER_EXE` for another executable and `PLAYWRIGHT_CORE` for a matching driver module path. Node 22.23.4, macOS arm64, baseline c126606d9, surface blob 7aca506acd0b07ab61c8b5e1ba566a05373afbf1. The surface differs from Wave 4 be81305f9 only in its import path. The prototype passed standalone strict TypeScript checking against workspace declarations and `git apply --check`.

* Each fixture repeats 16 UTF-16 units per mark, with five marked units, cycling all seven types. Cursor coordinates vary every frame. The 32-peer case has 16 carets and 16 forward/backward selections of four units. Each path runs in AB then BA order with three warmup calls per block and 14 timed batches per path. The harness reports the lower median, batch sizes, raw samples and browser version. Render alternates a one-character append and removal, including JSON comparison, relative selection handling, DOM rebuild and layout, without remote cursors or focus. The overlay test explicitly flushes the last live element's layout.
* The seeded checks compare 2,500 mark arrays including overlapping types, ties, unordered and clipped spans, plus 36 DOM traces covering exact HTML and overlay geometry, every forward/backward offset pair of the form (i, length − i), empty text, surrogate pairs, line endings, synthetic composition and same-task DOM mutation. Each timed case checks final HTML, overlay and selection equality. No full network, worker, native IME, multi-user E2E, paint throughput or heap claims.
* Small cases are order-sensitive. An initial Chromium run with selection/IME traces **before** timing gave 0.117 → 0.167 ms for 64 marks and one peer, versus 0.033 → 0.025 ms with the traces after timing. The same run gave 10.3 → 5.0 ms full render and 4.7 → 0.5 ms for 32 peers at 1,024 marks. Treat tiny-document results as inconclusive. Review native IME, browser-generated block nodes, memory retention and active selection on the full demo before shipping.

Local macOS Firefox timings were unavailable because of a mismatched driver and a slow retry during concurrent CI. The [Linux replay](../linux/README.md) succeeded on Firefox 159 and Chromium 159. See also the [separate tail-edit experiment](reuse/README.md).
