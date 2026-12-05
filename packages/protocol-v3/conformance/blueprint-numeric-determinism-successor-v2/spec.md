# Blueprint numeric-determinism successor

This successor resolves the Phase 0n package-manifest freeze without weakening
numeric determinism. It preserves the complete v1 inventory.

Since decision row 187 the workflow runs this checker from the pull request's
head only. Besides the audits below, it requires the governed freeze policy
(`packages/protocol-v3/conformance/governed-freeze/blueprint-numeric-determinism.json`):
every file of the v1 inventory and of this successor is pinned there, a change
to any of them comes with an updated pin, and every policy change appends a
history entry citing a decision row. The one-time bootstrap topology and the
merge-base checker copy are retired: an already-stale merge base could never be
repaired through them.

The successor governs only the durable package semantics: the numeric
supplement remains packed, deterministic-math runtime dependencies and exports
remain forbidden, and the Phase 4a blueprint-application export and errors
dependency must either both be absent before the product transition or both
match their specified values afterward. Unrelated manifest evolution is not
hash-frozen.
