# Protocol v3 blueprint artifact profile

This additive supplement defines `ts-drp-blueprint-artifact-profile-v1`. It does not amend the frozen
protocol-v3 registry or the separately governed Ed25519 acceptance supplement.

## Exact artifact identity

The artifact digest is:

```text
hashDomain("ts-drp/blueprint-artifact/v3", exactArtifactBytes)
```

`exactArtifactBytes` is the copied, self-contained deployable ESM byte sequence. It is hashed without
text, newline, Unicode, source-map, path, URL, or bundler normalization. The same copied bytes are the
source evaluated by the package-owned loader. A leading UTF-8 BOM and malformed UTF-8 are rejected.
Static imports, re-exports, dynamic imports, source-phase imports, and `import.meta` are outside this
closed profile; the loader admits no module-resolution seam.

## Runtime profile

Two runtime profiles are supported: `ecmascript-2024-sync-v1` and `ecmascript-2024-sync-shared-state-v1`.
Both define export schema 1: the module
exports only `blueprint`, a closed own-data envelope containing `exportSchemaVersion`, `artifactId`,
`runtimeProfile`, and `reducers`. The reducer table exactly matches the canonical package operation
names and contains synchronous, non-generator own-data functions. Runtime preparation validates and
freezes the table but does not invoke a reducer.

`ecmascript-2024-sync-shared-state-v1` (realtime-latency row 183, owner decisions #30 and #32) runs the same
module under one more rule, on every application path: the reducer's state input is deep-frozen, and the
application state is plain data (null, booleans, finite numbers, well-formed strings, dense arrays and plain
objects). A write to the input throws, so the reducer is refused; a state outside plain data is refused as an
invalid result. A runtime may then hold an adopted state and share its unchanged subtrees between operations,
because no reducer under this profile can change or observe the difference. The artifact declares its profile,
so a build that does not list `ecmascript-2024-sync-shared-state-v1` refuses the artifact when it opens the
catalog and when it prepares the runtime, before evaluating it.

This capability proves exact package/artifact identity, supported local profile, and package-owned
export provenance. It does not prove arbitrary JavaScript deterministic or isolate hostile code.
Publisher lint, conformance, trusted-catalog binding, and later intrinsic-drift checks own those
separate claims.

## Pure ambient allowlist

The closed identifier allowlist is: `Infinity`, `NaN`, `undefined`.

The closed `Math` member allowlist is:

`E`, `LN10`, `LN2`, `LOG10E`, `LOG2E`, `PI`, `SQRT1_2`, `SQRT2`, `abs`, `acos`, `acosh`, `asin`,
`asinh`, `atan`, `atan2`, `atanh`, `cbrt`, `ceil`, `clz32`, `cos`, `cosh`, `exp`, `expm1`, `floor`,
`fround`, `hypot`, `imul`, `log`, `log10`, `log1p`, `log2`, `max`, `min`, `pow`, `round`, `sign`,
`sin`, `sinh`, `sqrt`, `tan`, `tanh`, `trunc`.

This allowlist is publisher-side authoring policy, not a claim that every listed transcendental is
cross-engine deterministic. Phase 0n and the Phase-4a exact-emitted-artifact prerequisite retain the
transcendental and locale-sensitive restrictions.

## Frozen lineage

The supplement pins checkpoint `e5f0aad285d44058a56bc7acb95585d4231e0e01`, base policy
`packages/protocol-v3/conformance/freeze-policy-v3.json` with SHA-256
`fa2a69d4113f73bbd657d4490189b472a2ae04b5bdc88d35d2de5c87e572ccc3`, 47 protected base paths,
and protected-state digest `506dea74ab040b0e2a2c5a073cb989582fc22f25fee7dcc0adb815ec5d9effd0`.
