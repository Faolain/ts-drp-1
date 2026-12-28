# Software renderer measurements

**None of the eleven two-seat matches with six CPU competitors met every latency limit.** All 11 confirmed four edits before the last scheduled tick. Independent playback agreed on all 2,050 per-seat checkpoints, outcomes and final frame hashes, with 128 validated keyboard/button transitions per direction in each game. Each seat must stay within 50 / 100 / 200 ms at p95 / p99 / maximum for both browser and event latency.

The closest run assigned a distinct CPU to each of the eight llvmpipe workers. The slower-seat browser p95 was 46.9 ms and native event p95 was 51.66 ms. Under the same settings, the latter rose to 54.94 and 60.98 ms on repeat. The two ordinary runs reached 97.11 and 85.03 ms. This setting depends on the software driver's Linux thread names. It remains an experiment. Host steal was between 0.05% and 0.13% during these matches, and each worker-placement trial changed how much CPU the six continuously runnable competitors actually received.

The tests use a single Boat Linux VM with eight vCPUs, a shared clock and two native graphical seats. Every live trial starts six continuously runnable, normal-priority Python workers five seconds before launching Playwright. They run until Playwright exits and can use all eight CPUs at all times. Nothing grants extra scheduling priority to a game process. The browser and UI always run without affinity restrictions. Both renderers draw at 800 × 600 with the pinned upstream verifier, with four Mesa workers per viewer. Each trial uses separate control and world rooms, simulated UDP delay of 1 ± 1 ms per direction, live keyboard and pointer events for 2,050 ticks, and four creator edits spaced 6.4 seconds apart. All latency limits are unchanged.

The prepared tree was bc40d05623189e9c987a1487d5450a1e1853c618. Applying base.patch, the difference between c0c702071 and a66c52a1a, gives b7185fe9c3bdcbeae3168ddee7d3f16b58d7558d. The integration includes the two-stride route and corrected survival XP display. Experiment names correspond to the following changes.

- first and second leave the native affinity unchanged. The latter runs after adding the inactive option in aff.patch.
- split uses aff.patch with CRIMSON_AFFINITY=1. Each native viewer sets its drawing thread to the lower or upper half of allowed CPUs before opening the window. Its software rendering workers inherit that mask. This does not reserve these CPUs.
- splitpipe adds pipe.patch. The browser submits ready inputs while the previous native draw finishes. The renderer consumes only complete waiting batches, never skipping a simulation step. The browser limits the unacknowledged window to 50 ticks. The pipe trial runs the same pipeline with affinity disabled.
- splitpipe2 uses aff-final.patch with explicit Linux and CPU-count checks, and logs the actual selected mask. See masks.log for sparse CPU sets and the single-CPU refusal.
- manualpipe, manual, manual2 and manual3 use a separate prototype, manual.py. It assigns one CPU per llvmpipe worker and leaves the game thread unrestricted. Only manualpipe uses the pipeline. This prototype depends on driver thread names.
- split2 returns to the two masks, with the pipeline removed and the separate worker option disabled.

Use the [live table](table.md) for componentwise slower-seat p95 / p99 / maximum milliseconds. The browser clock starts at scheduled tick and ends at the acknowledging browser frame. The native event clock starts at the sending browser event and ends after the receiving viewer completes the corresponding draw. Worker CPUs are the CPU seconds used per second by all six competitors. Busy excludes idle, I/O wait and steal. PSI measures kernel CPU some stall time per elapsed time. All are computed from samples taken roughly once a second within gameplay. summary also contains per-seat p50, draw rates and independently measured stage times.

## Native-only tests

Each completed trial draws the same official 2,050-tick reference match, one draw per tick, with no browser or competitors. These compare native cost and do not establish live latency. The recorded control data stays in the upstream checkout. Each native simulation verifies all reference checkpoints and its result. Nine framebuffer samples are compared to the original in stock.out.

The instrumented profile recorded 72 million calls. EndDrawing accounted for 6.69 s of the 28.74 s profiled run. The draw_creatures call tree accounted for 6.17 s. The f32 conversion routine took 2.07 s excluding callees. Profiling slows Python itself. In uninstrumented runs, stock took 9.70 seconds of wall time and 20.80 seconds of process CPU. Subsequent controls took 10.89 and 15.17 seconds. Host variation makes small differences inconclusive.

drivers.sh tests zero, one and two llvmpipe workers, Mesa threaded GL and 128-bit native vectors. alts.sh brackets CPython JIT and the early world-to-HUD flush experiment with two normal controls. The flush trial issues the same draws and asks the driver to start work before overlay submission. A separate attempt to request 512-bit native vectors crashed the renderer at startup. That configuration is excluded from reproduce.sh.

| Native test | Wall seconds | CPU seconds | Draw p95 ms | Draw p99 ms | Nine matching samples |
|---|---:|---:|---:|---:|---|
| profile | 28.74 | 45.33 | 13.44 | 16.26 | Yes |
| stock | 9.70 | 20.80 | 5.28 | 5.85 | Yes |
| vector | — | — | — | — | Failed startup |
| zero | 26.13 | 25.47 | 16.57 | 20.01 | Yes |
| one | 25.12 | 24.50 | 15.19 | 17.42 | Yes |
| two | 17.04 | 25.66 | 11.01 | 13.04 | Yes |
| thread | 11.21 | 23.79 | 6.84 | 7.89 | Yes |
| narrow | 9.99 | 21.35 | 5.42 | 6.37 | Yes |
| control | 10.89 | 23.41 | 6.88 | 8.55 | Yes |
| jit | 15.29 | 32.80 | 9.63 | 11.47 | Yes |
| flush | 11.57 | 26.62 | 6.71 | 7.68 | Yes |
| control2 | 15.17 | 32.62 | 9.2 | 22.36 | Yes |

## Reproduction

Place the included scripts and patches in a clean /tmp/load on a disposable copy of the prepared fixture with the authorized graphics directory at /tmp/graphics-install. Run bash reproduce.sh. It changes that checkout in place. See versions.txt and commands. The latter records argument values for each run, including worker count, rendering threads and background nice value. Use python3 table.py inside the evidence directory to recompute the live table. The independent audit output for each live run is in its .audit file. All evidence excludes game assets, media, core dumps and executable binaries.
