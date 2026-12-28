# Established WebRTC route follow-up

The benchmark compares base commit `aa2a7721b31846822bd7a6f29444dfc2be205e98` (tree `ba56471a58a597d95c43f45cd5c0a88b9c316b9b`) with that same base plus `transport.patch` (tree `e19dc4dbe1e0cd6a8077b9b8e70c8a09d631edee`). This includes the original optimization, the signaling fixture fix, and closed-route peer enumeration. The host provided eight Linux virtual CPUs, pnpm 10.24.0 and both Node runtimes. We installed from the offline dependency store with the frozen lockfile and lifecycle scripts disabled. Other workspace packages were already built.

## Results

Both runtimes passed all 142 focused tests, both package builds, both typechecks, ESLint and Prettier. Each version delivered every expected frame to the receiving routes, totaling 240,000 deliveries per version per runtime.

| Node | Peers | Median publishes/s before | After | Change | Pairs faster | Median CPU time change |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 22.23.2 | 1 | 82,594 | 97,391 | +17.9% | 15/16 | −11.3% |
| 22.23.2 | 4 | 20,366 | 22,186 | +8.9% | 10/16 | −11.5% |
| 24.22.1 | 1 | 85,990 | 95,730 | +11.3% | 13/16 | −9.5% |
| 24.22.1 | 4 | 16,677 | 22,779 | +36.6% | 13/16 | −31.1% |

Each runtime had one paired run. The size of the four-peer gain varied between runtimes, so this is a sample under CPU contention. Compare within each row only.

## Correctness

`red-excerpts.log` contains two failures from Node 24.22.1. The first comes from the original PR tree `7a617592bb6747b77d06f63d25cedca8abcc6537`, where a frozen test stream prevented listener registration. The second uses the corrected fixture and adds regression assertions before changing production code. It shows a closed route still listing its sibling’s peer. The fix leaves live routes sharing the same link while closed handles return an empty list, even when a later route reconnects.

## Measurement

The original paired test uses the real Node ephemeral adapter, channel and raw route implementation with controlled signaling, writer roster and data channels. It publishes 28-byte unreliable sequenced controls over established links to one or four peers. The benchmark runs alongside one busy process on CPU 6. Each of 20 rounds alternates old-first and new-first order, with 6,000 expected deliveries per version per round. Timing omits the first four rounds. Per-round measurements record process CPU and elapsed microseconds per publication. Throughput is the reciprocal of median elapsed time. The test checks sender acceptance and each remote route’s receive count across all 20 rounds, including warm-up. These results characterize local transport work. They cannot establish browser or physical network latency.

## Reproduction

Use a disposable Linux checkout with workspace dependencies and prerequisite builds available. Set EVIDENCE to this directory’s absolute path outside the checkout. Apply the patch once, then run the two scripts for each Node version. Set CPU to an available core if necessary.

```sh
git checkout --detach aa2a7721b31846822bd7a6f29444dfc2be205e98
git apply --index "$EVIDENCE/transport.patch"
git write-tree
pnpm install --frozen-lockfile
bash "$EVIDENCE/verify.sh"
CPU=6 bash "$EVIDENCE/paired.sh" aa2a7721b31846822bd7a6f29444dfc2be205e98
```

Verification builds the two affected packages and runs four focused test suites, Prettier, ESLint and both package typechecks. The paired script creates temporary baseline modules from the specified Git tree and moves them out of the checkout at the end. The supplied logs replace the absolute checkout path with `<checkout>`. Run `python3 summarize.py` in this directory to recompute `results.txt` and `sha256sum -c SHA256SUMS` to check file integrity.
