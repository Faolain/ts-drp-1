# Protocol v3 Ed25519 acceptance profile, successor v2

Status: normative successor supplement

Profile: `ts-drp-ed25519-acceptance-v2`

Predecessor: `ts-drp-ed25519-acceptance-v1` (`docs/protocol/ed25519-acceptance-profile-v3.md`)

Protocol major: `3`

Suite: `ed25519-sha256-v3`

Approval: approved under owner standing rule #28 (2026-12-04). The rule approves a change that is coherent and does
not weaken trust assumptions in the p2p environment. This successor keeps the accepted set and changes only how it may
be computed.

## Authority and scope

The predecessor's change-control section requires an explicitly governed successor for any change to its supplement.
This document is that successor. Every predecessor artifact stays byte-identical and stays protected by the
predecessor's own freeze policy, `packages/protocol-v3/conformance/freeze-policy-ed25519-profile-v1.json`. This
successor's checker verifies those bytes again against the predecessor policy's own pins.

The successor replaces exactly one predecessor clause: the closing sentence of "Executable definition", which allowed no
Node `crypto`, OpenSSL, WebCrypto, platform-provider, retry or fallback path. Every other predecessor rule stays
normative unchanged: the message, the encodings, the scalar rule, the small-order public-key rule, the cofactored
equation, the challenge, mixed-order acceptance and the reference role.

## The accepted set

The accepted set is identical to `ts-drp-ed25519-acceptance-v1`. Its executable definition is still noble-curves 2.2.0:

`ed25519.verify(signature, rawRegisteredDigest, publicKey, { zip215: false })`

That call accepts exactly when:

1. `A` and `R_bytes` decode strictly: y < p, y is on the curve, and the encoding is not x = 0 with the sign bit set.
2. `0 <= S < L`.
3. `A` is not of small order. `R` may be of small order, and canonical mixed-order `A` and `R` are accepted.
4. The cofactored equation `[8][S]B = [8]R + [8][k]A` holds, with
   `k = SHA-512(R_bytes || A_bytes || raw_registered_digest) mod L`.

Implementations MUST NOT add a blanket mixed-order, torsion-free or full-subgroup rejection, and MUST NOT accept
anything this call refuses.

## How the answer may be computed

An implementation MAY compute the answer with a native Ed25519 engine, and only in this exact form:

1. **Malformed inputs.** If the signature or public key is not a byte array, or their widths are not 64 and 32, the
   implementation answers with the noble call itself, including the call's throw.
2. **Byte pre-check.** It refuses exactly what noble refuses from the bytes alone:
   - y >= p for `A` or `R_bytes` (y is the low 255 bits);
   - x = 0 with the sign bit set, for `A` or `R_bytes` (y = 1 or y = p - 1 with the top bit set);
   - S >= L;
   - `A` among the 8 small-order points. Once the first rule has been applied, each of them has exactly one encoding:
     `0100…00`, `ecff…ff7f`, `0000…00`, `0000…0080`,
     `c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a`,
     `c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa`,
     `26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05` and
     `26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85`.
3. **Native accept.** If the native engine accepts, the answer is accept.
4. **Everything else is noble.** On any native refusal, native error, or a host without an evidenced native engine, the
   answer is the noble call's answer.

**Why the answer is noble's.** A native accept means the engine recomputed `encode([S]B - [k]A)` and found it equal to
`R_bytes`, with `k` taken from the same raw bytes. Step 2 has made `R_bytes` canonical, so the points are equal. The
cofactorless equation then holds, and it implies the cofactored one. Steps 1 and 2 have already applied rules 1 to 3, so
noble accepts too. Every other answer comes from noble. The construction rests on two claims, and the governed evidence
tests both on every case:

- (i) every signature the native engine accepts after the pre-check, noble accepts;
- (ii) the pre-check refuses exactly noble's byte-level refusals.

**Evidenced native engines.** Only Node.js with OpenSSL (`process.versions.openssl`) is evidenced, through
`node:crypto` `verify(null, message, publicKey, signature)`. Before it trusts the engine, the implementation runs RFC
8032 section 7.1 TEST 2 and requires the engine to accept it and to refuse a tampered message. Browsers' WebCrypto
engines, Bun, Deno and Electron are not evidenced, and they compute the answer with noble. Adding an engine requires
that engine's own differential evidence under a further governed successor (G28: Chromium, Firefox and WebKit each).

The implementation is `packages/protocol-v3/src/internal/ed25519-strict-native.ts`. The protocol adapter
`packages/protocol-v3/src/internal/ed25519-verify.ts` routes every protocol-v3 verification through it. The adapter's
exact-byte memo is unchanged: its key is the exact input bytes, and its value is the answer.

## Governed evidence

The differential corpus is governed evidence:

- `tests/protocol-v3-ed25519-strict-native-differential.test.ts` runs the product implementation against noble over:
  - Wycheproof `ed25519_test.json`;
  - RFC 8032 section 7.1 TEST 1-3;
  - djb's `sign.input` (1,024 vectors);
  - ZIP 215;
  - the "Taming the many EdDSAs" edge cases;
  - malleations generated over 256 keys (S + nL, mixed-order and small-order R and A, non-canonical twins, x = 0 with
    the sign bit, bit flips, high-bit S);
  - a random fuzz in which every 50th case is a crafted torsion case.
- The bar is zero disagreements (accept, refuse or throw), zero claim (i) violations and zero claim (ii) violations.
  Every valid-cofactored, invalid-cofactorless case must take the noble fallback with noble's answer, and the Wycheproof
  valid and invalid expectations must hold against noble.
- The fast tier runs on every pull request: every vector and malleation, plus a 20,000-case fuzz. The nightly tier runs
  a 1,000,000-case fuzz (`ED25519_DIFFERENTIAL_FUZZ=1000000`).
- `tests/protocol-v3-ed25519-strict-native.test.ts` covers three further properties:
  - honest signatures take the fast path;
  - a host whose native engine is absent, throws, refuses everything, or fails its self-test still gets noble's answer
    on every case;
  - the pre-check's constants equal noble's.
- Evidence of record: the nightly tier on the pinned implementation (box EPYC, node 22.23.4, OpenSSL 3.5.9, 8 workers,
  182 s, 1,047,773 cases):
  - zero disagreements and zero claim violations;
  - 25,598 cofactored-only cases, all on the fallback with noble's answer;
  - all 500,000 valid fuzz signatures and all 1,024 `sign.input` vectors on the fast path;
  - raw OpenSSL without the pre-check would accept 2,031 of 18,432 small-order-`A` cases that noble refuses. It also
    differs from noble on 12 ZIP 215 vectors, 8 Wycheproof "acceptable" cases, 5 edge cases and every
    cofactored-only case.
  The fast tier (20,000-case fuzz, 67,773 cases) ran in 9.4 s with the same zero results and 7,322 cofactored-only
  cases on the fallback.

## Migration

Old peers implement the predecessor with the noble call alone, and new peers implement this successor. Both accept
identical sets. There is no wire change and no version gate, and the mixed-version wire rule needs no entry. A peer may
adopt this successor independently of every other peer.

## Change control

This successor's freeze policy, `packages/protocol-v3/conformance/freeze-policy-ed25519-profile-v2.json`, protects the
following, and hash-pins each one except the policy itself:

- this document and its machine amendment;
- the policy and its checker;
- the workflow;
- the implementation;
- both tests;
- every corpus file.

The checker also requires the adapter to route through the pinned implementation, and it requires that no other
protocol-v3 source calls noble's verify directly. A change to any protected artifact, including the implementation,
requires a further explicitly governed successor.
