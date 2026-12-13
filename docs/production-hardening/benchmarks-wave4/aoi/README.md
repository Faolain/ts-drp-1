# Exact top-32 selection and ordered deltas

Grid [selects 32 neighbors then encodes a projection](https://github.com/Faolain/ts-drp-1/blob/745a1660feee67d058c7d0ea88617ff117976497/examples/grid/src/v3-zone.ts#L1495-L1528). This is adjacent to Wave 4's high-rate ephemeral work. Its targeted population path is separate from the single-pose WAN test.

The existing [selector](https://github.com/Faolain/ts-drp-1/blob/745a1660feee67d058c7d0ea88617ff117976497/packages/ephemeral/src/aoi-delta.ts#L53-L91) uses BigInt for every distance, freezes all candidates and sorts all visible records. The [sender](https://github.com/Faolain/ts-drp-1/blob/745a1660feee67d058c7d0ea88617ff117976497/packages/ephemeral/src/aoi-projection.ts#L125-L150) then builds two maps and sorts again to find deltas between two sets that are already ordered by id.

## Two independent changes

[nearest.patch](nearest.patch) keeps a max-heap of at most k candidates and captures input fields once. Every candidate still goes through range and duplicate-id checks, even outside the radius. The maximum key is the worst retained (distance, id) pair. Before k arrivals all visible records qualify. Subsequently a smaller key replaces exactly that worst record, preserving the k smallest by induction. The final sort touches at most 32 entries. Work is O(n log(k+1)) plus expected linear validation. The duplicate-ID set remains O(n). The heap itself uses O(k). This is [streaming selection](https://people.mpi-inf.mpg.de/~mehlhorn/ftp/NewToolbox/sort.pdf#page=28).

**Exact arithmetic.** Following [Shewchuk's adaptive precision principle](https://www.cs.cmu.edu/~quake/robust.html), carry just the error information a comparison needs. The modular correction here is specific to this integer domain.

1. Both coordinate differences are exact binary64 integers with magnitude at most 2³²−1. Each product is below 2⁶⁴, so rounding adds at most 1,024 units. The subsequent sum below 2⁶⁵ adds at most 2,048. Thus the rounded sum differs from the integer answer by at most 4,096. A rounded sum below 2⁵³ is exact since all summands are nonnegative integers and no larger product could round into this range.
2. The low 16 bits of each exact square are available from Math.imul even for negative differences. Subtract the rounded sum's low bits, then sign-extend 16 bits. The unique answer in [−4,096,4,096] is the missing residual. The intermediate low-word additions and subtraction fit exactly in binary64.
3. Compare two rounded distances by subtracting them first and adding the residual difference. Whenever the residual could change the sign, the first difference is an integer of magnitude at most 8,192 and exactly representable. Larger differences cannot round through this threshold. Equality and the inclusive radius therefore work even at radius² + 1 or for extreme distances differing by two. No approximate-neighbor tolerance is introduced.

[projection.patch](projection.patch) walks the two sorted unique-id lists in tandem. The smaller id emits either the original leave record or an upsert. For equal ids it consumes both, emitting just the changed record. That partitions the union once and preserves record order. The delta phase becomes O(b+c) for base and current lengths. Validation, the initial sort, keyframes and chunking stay in the owner.

## Measurements and checks

Run `node docs/production-hardening/benchmarks-wave4/aoi/bench.mjs` from an unpatched pre-Wave-4 checkout, Node 22.23.4; it copies the original sources into a fresh temporary directory and applies both patches. On `main` (where the Wave 4 AOI changes have already landed), set `DRP_WAVE4_BASELINE=<pre-wave4-checkout>` (`DRP_WAVE4_BASELINE=<path> node docs/production-hardening/benchmarks-wave4/aoi/bench.mjs`) so the script compares the current tree against the pre-Wave-4 baseline instead of re-applying `nearest.patch` and `projection.patch` onto already-patched files. It checks one million residuals against BigInt (largest error 4,023), compares 10,000 selections and encoded projection packet arrays byte for byte, and asserts detached output freezing. The two existing E4 suites also passed 23/23 on the candidate locally. The benchmark alternates 15 timed pairs following four warm-up pairs. Inputs are prebuilt. The table gives elapsed µs per call, plus the median of paired ratios on [Linux](../linux/aoi.json). [Mac raw pairs](evidence.json) include competing workloads.

| Workload | Original | Candidate | Paired ratio |
|---|---:|---:|---:|
| E4-02, 34 ordered candidates, select | 3.47 | 3.11 | 1.12× |
| E4-04, 128 candidates, select | 11.63 | 4.71 | 2.48× |
| E4-04, encode only | 7.18 | 4.62 | 1.58× |
| E4-04, select and encode | 20.91 | 10.83 | 1.96× |
| Dense random, 1,024 candidates, select | 259.67 | 28.77 | 9.11× |
| Reverse order, 1,024 candidates, select | 93.45 | 37.35 | 2.51× |
| Full signed-coordinate range, 1,024 candidates, select | 256.32 | 30.60 | 8.47× |

The 128-candidate shape follows [E4-04](https://github.com/Faolain/ts-drp-1/blob/745a1660feee67d058c7d0ea88617ff117976497/tests/e4-04-zone-bandwidth-proof.pw.ts#L121-L146). The sender uses a 1,024-byte payload ceiling. Measurements exclude transport, browser layout and object construction by the caller. This saves roughly 10 µs per publication there. Treat the 1,024+ population cases as scaling projections. Prefer the simpler ordered merge first if room traces seldom exceed 128 entities per observer.
