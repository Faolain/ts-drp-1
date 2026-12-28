# Room-directory validation during live controls

The Node composition schedules one host task before checking each room record. The same validator still performs namespace, signature, replay, address, admission and expiry checks. The original cancellation signal is checked before scheduling and again by the validator after resumption. This keeps all seven retained-history request times, all directory attempts, all publication paths and the existing deadlines. No latency gate was modified.

## Browser measurement

The Linux host had eight virtual CPUs. Chromium, the test harness and local relays shared CPUs 2–5 with four runnable Python loops during each 25-second stream. The probe opened two independent Chromium pages, joined a bridge room and an input room over WebRTC, rolled the input room over once and waited for the other page to install the checkpoint. Each side then sent 1,500 synthetic controls at 60 Hz. UDP had 1 ± 1 ms simulated one-way delay. This measures controls recovery and worker scheduling. It omits native simulation, rendered frames, durable edits, real input and monitor scanout.

The probe counts worker resource timings for /v1/discover and records intervals over 10 ms on a 5 ms timer. A nearby gap starts within ±50 ms of the start of a directory fetch. This is a temporal association. Other JavaScript, garbage collection and OS scheduling can also delay timers. The first arrival of a tick can use a later packet's redundant payload. The timing files retain relative milliseconds from the scheduled start, with setup before zero. Results include events starting in the 25-second window. Percentiles use nearest ranks.

Baseline and changed versions share the combined browser fixture with separate input workers. The baseline tree was b7185fe9c3bdcbeae3168ddee7d3f16b58d7558d and the changed tree was 3820d07f930f0b3d4dfceb328a09bf2d4cdc3801 on Node 24.22.1. The measured patch is browser.patch. The final change includes an extra type guard for invalid cache records and tests. The trial order was before1, before2, yielded1, yielded2, with exploratory runs of a discarded strategy between the two baseline trials. There were no changes to the WebRTC sender or receiver for these measurements.

To recompute timings, run `python3 results.py`. To reproduce in a disposable, prepared checkout with the combined Chromium fixture, copy profile.config.ts, profile.pw.ts and profile.sh into the root. Use the pinned dependencies, Chromium and Linux iproute2 with support for unprivileged network namespaces. Build @ts-drp/node on each version. Run `BURN=4 bash profile.sh before1 1500` and repeat with the other labels. The probe writes /tmp/LABEL.json for each run.

## Findings

| Run | Creator lookups | Creator intervals over 20 ms | Longest creator interval near discovery | Slower direction p99 | Slower direction maximum |
| --- | ---: | ---: | ---: | ---: | ---: |
| Before 1 | 7 | 4 | 28.1 ms | 10.0 ms | 30.7 ms |
| Before 2 | 8 | 4 | 26.7 ms | 8.0 ms | 66.5 ms |
| Yielded 1 | 8 | 0 | 11.7 ms | 8.8 ms | 122.5 ms |
| Yielded 2 | 8 | 0 | 12.4 ms | 7.5 ms | 30.6 ms |

All 12,000 controls were recovered. All eight baseline creator intervals above 20 ms were near directory requests. The changed runs still saw eight creator intervals above 10 ms near directory requests in total. The evidence supports shorter creator worker pauses during directory activity in this fixture. Two observations per version do not establish an improvement in end-to-end latency. The first changed trial's maximum was the first tick sent at 1 ms, before its first in-window directory request at 781 ms. The original 50/100/200 ms game gates require separate full-game runs.

The file sanitize.py converts four locally captured raw files into the shared format. Run it in the directory containing the raw files. It writes the relative times to a sanitized subdirectory. The browser fixture used the combined development tree with no changes to the WebRTC sender or receiver. The standalone checks below use only the Node patch on main.

## Standalone checks

On main at aa2a7721b31846822bd7a6f29444dfc2be205e98 apply main.patch to get tree 12692001728513836ed10534489417bc1ea46e5e. On Linux with the pinned Node 22.23.2, pnpm 10.24.0, installed dependencies and prerequisite workspace packages built, run bash /path/to/check.sh in the checkout. The original host reused an offline store and installed with --frozen-lockfile --offline --ignore-scripts. The check builds Node and runs 99 tests in 14 files including recovery, discovery, cancellation, replay, expiry, retained settlement and source ownership. It runs Prettier, ESLint and the Node package typecheck. The sanitized check.log records the results.
