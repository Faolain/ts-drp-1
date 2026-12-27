# Boat merge verification · 27 December 2026

[Tracking issue #140](https://github.com/Faolain/ts-drp-1/issues/140) · [Earlier report](../REPORT.md) · [Review](../REVIEW.md) · [Run files](m140-supplement.tar.gz)

The base was [e82dafa](https://github.com/Faolain/ts-drp-1/commit/e82dafa89fe4c44700646488a381b9d6108d50e0), after #120 (including #114), #141, #134, #136 and #133. I merged the pinned heads listed in the review for #142 through #148 in numerical order in a disposable checkout. The base and those heads give tree `eb57581de876cb95bfbde2d816652b328edfe4b2`. I checked that tree on Boat before building. It includes proposed work that was still under review. The game verifier used [Crimson 807a134](https://github.com/banteg/crimson/tree/807a1347e75cb13d5a6b861b86f1fe02a8bc05cd).

## Results on the unmodified combined tree

- Frozen dependency installation, storage-browser build and Node build passed. The focused suites passed 123 tests with two skipped. The separate archive and delivery suites passed 37. These tests do not replace full repository CI.
- Two Chromium chess players reached the same checkmate. Black became ready 1,833 ms after the grant. Both players saw the interrupted move after 3,323 ms including worker crash recovery.
- The six-epoch Arena restart test passed with 22 blocks and WebGL on both clients.
- The two-seat Crimson browser replay passed at 1 ± 1 ms of simulated UDP delay per direction with a separate input room, software HUD and a headless game verifier. Both seats matched controls and replay states. The four edits finished during play. Scheduled response times were 21.4 / 23.6 / 40.1 ms and 21.8 / 23.8 / 39.4 ms at p95 / p99 / maximum. These are browser timings on one VM. This run did not measure native display latency or a physical WAN.
- **The 25-match endurance run failed.** The creator sealed epoch 48 and one view remained on 47 until the 30-second timeout. See `m140-continuous.log`. No full-run response percentiles can be inferred. The original shell wrapper read the status after substituting a date, so the zero in `m140-progress` for this run is incorrect. Use the Playwright and Vitest summaries in each log. The diagnostic scripts save the exit status immediately.

## Diagnostic changes on the same Boat machine

I added delivery counters, warning logs and periodic snapshots during the existing wait, without changing the deadlines. On this run the member displayed 20 blocks but stayed at epoch 19 when the creator sealed 20. The member received further offers, reported 19 installations and zero refusals, and timed out. The counters retained a previous dial error. They do not establish when it happened or whether it caused the stalled install. See `m140-diagnose.py` and `m140-diagnostic.log`.

I then restored the earlier announcement order on that diagnostic copy. The creator exported its offer, completed adoption and only then published it. Both players reached epoch 60. At checkpoint 73 the member displayed 73 blocks but remained at epoch 72 with 72 installs, zero refusals and further offers received. It hit the same 30-second timeout. See `m140-late.patch` for the entire change against the unmodified combined tree and `m140-late.log` for the run. The alternate order did not resolve the issue. These diagnostics do not isolate which change or dependency caused it.

**Keep #148 and the real-time release criterion open.** Investigate the member between receiving the announced successor and finishing installation. Check install scheduling, waiting on checkpoint material and the storage path independently. Do not relax the 30-second timeout or count a live block as an installed checkpoint.

## Reading the evidence

Check the archive against [SHA256SUMS](SHA256SUMS) with `shasum -a 256 -c SHA256SUMS` from this directory. The 20 files include scripts, CPU samples, logs and the completed short run's raw timing JSON. Early failures happened before the endurance harness wrote a complete timing file. For the two diagnostic runs, the test-only changes apply separately to the original tree. The scripts refer to paths on the Boat machine.
