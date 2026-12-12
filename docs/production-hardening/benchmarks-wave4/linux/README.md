# Independent Linux replay

Node v22.23.4, pnpm 10.24.0, AMD EPYC x64, eight vCPUs. PR #15 was at 745a1660f. This second run used an isolated export of the concurrent CI branch at c126606d9 with frozen dependencies and rebuilt packages. The shared working branch was untouched. The [CPU log](mpstat.txt) during the sequential nonbrowser run gives 43 one-second samples, 0.0086% mean and 0.13% maximum steal. Binaries were rebuilt from sources. The tests use their original fixture sizes, not a cross-machine comparison to the PR's published timings.

Run `sh docs/production-hardening/benchmarks-wave4/linux/replay.sh` from a built checkout. The script prints its output path. With a source archive that lacks Git metadata, set DRP_ARCHIVE_REVISION to the actual source revision for the archive and editor scripts. The digest verification, ranked order and same-call refold checks all succeeded.

**Timing caveat.** Linux thread CPU samples on this host were often quantized to roughly one millisecond. The raw CPU columns can show zeros, infinities or large jumps in short cases. Ignore those. Use the Linux elapsed columns for short operations, the longer repeated blocks for aggregate CPU, and the Mac thread CPU results as a separate cross-check. The Linux measurements below use ratios of independent medians unless labeled otherwise.

| Fixture | Reference → prototype | Evidence |
|---|---|---|
| Random insert, 1,449 runs, two copy changes | 48.85 → 11.42 µs wall, 9/9 pairs faster | [Rich text](richtext.jsonl) |
| Random delete, same | 50.35 → 11.74 µs wall, 9/9 | [Rich text](richtext.jsonl) |
| Interior edit + mark resolution, 512 spans | 207.21 → 31.12 µs wall, 9/9 | [Rich text](richtext.jsonl) |
| At a mark boundary, same | 231.39 → 244.65 µs wall, 2/9 | [Rich text](richtext.jsonl) |
| Insert + ProseMirror steps, 1,024 spans | 12.53 → 1.10 ms wall, adapter alone, 9/9 | [Rich text](richtext.jsonl) |
| 16 distinct peers, 256 authors × 4 rows including build | 53.80 → 4.00 ms CPU per group | [Sync](sync.jsonl), [retained heap](churn.jsonl) |
| 4,095 appends / 64 independent writers | 57.19 → 21.62 ms CPU | [Order](ranks.txt) |
| Same, materialize every late insertion | 63.29 → 28.85 ms CPU | [Materialization](materialize.txt) |
| 4,095 operations, join every 64, without / with controls | 84.01 → 45.24 / 108.83 → 82.92 ms CPU | [Admission](refold.txt) |
| 1,000 signatures, one / 1,000 authors | 10.68 → 9.04 / 23.56 → 20.98 ms wall | [WASM](batch.txt) |
| 128 entities, select + encode | 20.91 → 10.83 µs wall | [AOI](aoi.json) |
| 1,000-message content read, Node | 5.88 → 2.44 ms wall, 16/17 | [Archive](archive.txt) |

## Wave 4 browser versions

Playwright 1.65.2, headless Chromium 159.0.8154.6 and Firefox 159.0, fresh baseline build. [Browser CPU samples](browser/browser.cpu). Each browser compared 2,500 segmentations and 36 DOM traces with zero page errors. Timers in Firefox were too coarse to measure sub-millisecond slice medians reliably. The corresponding zero and null values in the JSON are not speedups.

| 1,024 marks | [Chromium](browser/chrome.json) | [Firefox](browser/ff.json) |
|---|---:|---:|
| Full DOM render after the mark sweep and leaf index | 7.7 → 4.7 ms | 154 → 151 ms |
| 32 cursor overlay | 3.9 → 0.6 ms | 13 → 6 ms |
| One cursor | 0.058 → 0.025 ms | 0.167 → 0.167 ms |

Chromium again used one layout pass instead of 49. The [archive replay](browser/arch.txt) measured 10.20 → 3.65 ms for 1,000 chat records (median paired ratio 2.81×, IQR 2.73–2.93×) and 12.20 → 5.05 ms for mixed records (2.41×). The prototype won 17/17 pairs on both, and 4,000 reconstructed records matched.

The [240-frame SQLite replay](browser/store.jsonl) repeated the exact reductions in flushes (360 → 96) and write bytes (6,101,088 → 4,467,528). Firefox sums over 30 iterations in ABBA order were 299 / 143 / 155 / 218 ms with p95 of 17 / 8 / 8 / 10 ms. Chromium sums were 397 / 265.8 / 232.8 / 321.1 ms with p95 of 18.9 / 18.1 / 16.6 / 14.9 ms. All 24 reopens matched. Lower total time across devices is promising, but the tail and recovery gates in the [storage note](../storage/README.md) remain open.

From an unpatched checkout with matching Playwright browsers installed, run these separately.

```sh
D="$PWD/docs/production-hardening/benchmarks-wave4"
node "$D/editor/bench.cjs"
BROWSER=firefox node "$D/editor/bench.cjs"
node "$D/storage/probe.mjs" 240 30 4096
node "$D/archive/bench.mjs" "$PWD" --browser
```
