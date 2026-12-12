# Track 14e • adaptive signed-window Ed25519 batches

A local source patch against [Wave 4, a99f6b0e9](https://github.com/Faolain/ts-drp-1/commit/a99f6b0e9c89da534e72f2477d77d5e1097e9f5c) reduced median CPU time **64% on 16 signatures by one author** and **10–12% on 1,000 signatures**. The compiled module shrank from 27,892 to 27,794 bytes. No new dependencies, worker, runtime flag or wire changes.

## Measurements

Apple M1 Max, macOS arm64, Node 22.23.4, AssemblyScript 0.27.35. The benchmark used the public synchronous API with fresh randomizers, 32-byte digests, valid signatures and interleaved authors. It excluded signing, key generation, caller-side hashing and module initialization. Baseline and patched builds verified the same input per pair. After warmup, 19 trials alternated execution order. Shared host contention affected wall time. The table reports median calling-thread CPU milliseconds and their ratio. [Raw data](timings.txt) includes wall medians and the paired CPU ratio quartiles.

| Signatures | Authors | Wave 4 ms | Trial ms | Speedup |
|---:|---:|---:|---:|---:|
|16|1|1.521|0.547|2.78×|
|16|16|2.043|0.961|2.13×|
|24|24|2.256|1.254|1.80×|
|64|1|2.250|1.318|1.71×|
|128|128|5.737|4.858|1.18×|
|256|256|9.822|8.808|1.12×|
|1,000|1|15.355|13.468|1.14×|
|1,000|128|18.172|15.985|1.14×|
|1,000|1,000|33.475|29.982|1.12×|
|4,096|4,096|129.703|116.413|1.11×|

The relevant callers are [archive.ts L1834–1847](https://github.com/Faolain/ts-drp-1/blob/a99f6b0e9c89da534e72f2477d77d5e1097e9f5c/packages/compaction/src/archive.ts#L1834-L1847) and [archive-availability.ts L1057–1096](https://github.com/Faolain/ts-drp-1/blob/a99f6b0e9c89da534e72f2477d77d5e1097e9f5c/packages/compaction/src/archive-availability.ts#L1057-L1096). Their complete application latency remains unmeasured. Use paired ratios on the same machine for comparison with Wave 4.

## Why it helps

- The actual [AssemblyScript kernel, L824, L848–864, L987–1079](https://github.com/Faolain/ts-drp-1/blob/a99f6b0e9c89da534e72f2477d77d5e1097e9f5c/packages/compaction/src/wasm-accelerator/assembly/ed25519-batch.as#L987-L1079) uses fixed 8-bit signed Pippenger. Below the 128-bit signature coefficient cutoff there are N+U+1 terms, above it only U+1, where U counts distinct keys. Choose 4, 5, 6, 7 or 8 bits independently for each range, switching at 32, 96, 240 and 640 terms. Copy the first occupied bucket into the running and window sums. A 16/1 sample fell from 3,446 to 621 full additions, with 30 to 341 mixed additions, [modeled from actual digits](digits.txt). The [dalek implementation](https://docs.rs/curve25519-dalek/latest/src/curve25519_dalek/backend/serial/scalar_mul/pippenger.rs.html) explains the bucket count tradeoff. These two-range thresholds are local heuristics.
- In the same file at L445–493 and L545–584, cache 2dT in the implicit affine Z slot after decompression. Set Z back to 1 on initial bucket copies. Mixed additions now use one multiplication for C = T1 × (2dT2) instead of two. This follows the [extended Edwards addition formula](https://www.hyperelliptic.org/EFD/g1p/auto-twisted-extended-1.html#addition-madd-2008-hwcd-3). At L336–416, retain limbs locally across consecutive squarings with identical signed 32-bit truncations and [point recovery](https://datatracker.ietf.org/doc/html/rfc8032#section-5.1.3).
- In [index.ts L60, L447, L458](https://github.com/Faolain/ts-drp-1/blob/a99f6b0e9c89da534e72f2477d77d5e1097e9f5c/packages/compaction/src/wasm-accelerator/index.ts#L437-L460), a 256-byte table derived from the exact point set short-circuits string allocation if the first byte cannot match. All candidates still receive an exact comparison. The CSPRNG, scalar reductions, chunk limits, WASM checks and per-signature fallback remain in place.

## Equivalence checks and limits

For each window of width w, raw bits plus incoming carry equal the signed digit plus 2^w times the outgoing carry. The same recurrence spans the width change. The low range spans 130–136 bits, enough for the 128-bit coefficients. Both ranges together span at least 254 bits for reduced scalars below L. The top carry vanishes. Signed digits fit in 33 and 64 bytes within the original 36 and 68-byte slots. Horner evaluation doubles by the width of the digit being added.

[34 valid workloads](checks.txt), including threshold neighbors and a two-chunk 4,128-item case, passed both APIs and both builds with 21,366 independent Node per-signature checks. The benchmark sets minBatchSize to 1 to exercise tiny boundary cases. Timed cases all meet the normal threshold of 16. [21 additional direct WASM checks](digits.txt) used identical fresh randomizers for both builds. BigInt reconstruction from emitted digits matched all 8,688 per-build scalars across all 15 width pairs. These checks cover ordinary valid workloads only. Formal verification, browser performance, full repository tests and cryptographic review remain outstanding.

## Reproduce

From a checkout with the Wave 4 commit, installed pnpm workspace dependencies, protocol-v3 built and Node 22.23.4, run the following. The script extracts a fresh temporary copy, applies [the patch](ed25519.patch) there, rebuilds the embedded WASM with the repository script and runs both benchmarks and arithmetic checks. Its printed temporary directory retains the generated bytes. Keys and randomizers vary on each run.

```sh
sh docs/production-hardening/benchmarks-wave4/batch/run.sh "$PWD"
```
