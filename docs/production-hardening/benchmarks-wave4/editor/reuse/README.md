# Reuse text nodes for an unformatted tail edit

**Recommendation.** Evaluate a narrow fast path in the browser demo. The [base editor change](../findings.md) is enough for the cursor overlay but left Firefox rebuilding most of the document. On the 1,024-mark fixture, alternating an append and deletion at the plain-text end of a 16,384-unit document took 162 → 1 ms in Firefox and 7.67 → 1.03 ms in Chromium. These are synchronous calls into the surface on a synthetic document, including the common overlay layout read. They exclude native typing, event dispatch by the browser, compositor presentation, durable storage and synchronization.

| Marks | [Chromium 159](chromium.json) ms | [Firefox 159](firefox.json) ms |
|---:|---:|---:|
| 64 | 0.400 → 0.075 | 0.667 → 0.083 |
| 512 | 3.317 → 0.450 | 53.5 → 0.5 |
| 1,024 | 7.667 → 1.033 | 162 → 1 |

The [alternative patch](editor.patch) includes the base mark sweep, leaf offsets and overlay batching. Apply it **in place of** [the base patch](../editor.patch). Compare these results with their own paired baseline. The Linux runner used a fresh unpatched c126606d9 checkout, Playwright 1.65.2, AB then BA, 14 timed batches per variant after warmup. Each batch includes 12, 6 or 3 operations respectively. Lower medians are shown, and Firefox has coarse timing resolution. The complete alternative passed the [editor typecheck](type.txt) on its own.

## Why restrict reuse

The first [broader variant](broad.patch) accepted a change anywhere if the wrappers still matched. [Chromium](broad-chromium.json) passed, but [Firefox](broad-firefox.json) reported the third caret at 343.1 instead of 352.567 CSS px on mixed-edit frame 30, both focused and blurred. Its HTML and selection agreement alone would have missed this. The [diagnostic harness](diag.cjs) records the first differing characters of the serialized overlay. The cause within the browser remains unconfirmed. Reject this variant.

The revised guard requires matching nonempty leaf counts, the same ordered type and attribute snapshots, an unmarked last segment, identical text in all earlier leaves and one full text being a prefix of the other. It excludes CR normalization, dirty native input and pending DOM mutations. The existing render entry point defers during composition. If any condition fails, the candidate reconstructs the DOM. With canonical data and an unmodified subtree, the wrappers are determined by those snapshots and the old leaves' values are the previous slices. Only the last leaf can need a data write. Recomputing offsets and restoring selection gives the same logical text and markup. The algorithm still scans the segments and the common prefix. The reduction is in DOM writes and layout work.

Both browsers passed 2,500 segmentation comparisons, 36 DOM traces and **640 additional edit frames each**. Four 160-frame runs combined mixed-position or tail insertions with focus on or off. They include surrogate pairs, href and comment changes, deliberately dirty text, extra children and attributes. Checks compared editor HTML, overlay HTML including pixel coordinates, logical selection, and native offsets when focused. The first child survived 132/160 frames on each tail run and 0/160 on each mixed run. The timed append/delete cases also compare final state. Browser automation used synthetic composition events. Native IME, undo history, accessibility clients and third-party DOM observers may distinguish an in-place write from subtree replacement. Measure eligible edit frequency and slow-path costs on a real session before adoption.

From the unmodified checkout with built packages and the matching Playwright browsers installed, run the following.

```sh
D="$PWD/docs/production-hardening/benchmarks-wave4/editor/reuse"
node "$D/bench.cjs"
BROWSER=firefox node "$D/bench.cjs"
BROWSER=firefox node "$D/diag.cjs"
```
