# Protocol v3 freeze successor

This owner proves a bounded release-provenance claim: the governed files at the
checked release commit are the reviewed regular Git blobs, required workflows
still route through the genuine checker, and current root-checker failures are
not suppressed. It does not claim runtime protocol or product security.

The checker validates the checked-out head (`node check-freeze.mjs HEAD`): a
clean tracked worktree, the exact governed path inventory, regular-blob
mode/type, the HEAD blob equal to the worktree bytes, raw blob SHA-256 against
the policy, and two current root-checker process results run against `HEAD`
(exact checker Git object and SHA-256, empty stderr, exact stdout with the head
abbreviation in place of `<head>`). Missing, mixed, malformed, wrong-mode,
wrong-type, dirty or suppressed evidence fails closed.

Change control is the governed freeze policy of decision rows 187 and 192
(`packages/protocol-v3/conformance/governed-freeze/protocol-v3-freeze-successor.json`):
every governed file, this owner and its five workflows are pinned there, a
change to any of them needs a policy version that cites a decision row, and the
policy history is append-only. That replaces the earlier merge-base authority
(the bootstrap from signed ordinary-CI RED
`6692cd4ff2aaf008d059b9f38b5c73f50e544831` and the rule that every governed
object stays identical to the upstream's), which refused every reviewed repair.
A candidate still cannot authorize coordinated policy-and-artifact drift by
rewriting its own hashes: the governed policy pins this policy too, and the
merge base's governed policy is the authority for the change.

Human-readable `git diff` output and exact planning/RED/GREEN choreography are
not release authority. The exhaustive historical mutation corpus remains an
explicit certification/release test and is not part of ordinary developer CI.
Its frozen executable baseline is signed commit
`5872fae3c57f0d16d2c45ad2d66f1f12d7152dd5`; certification materializes that
commit in an isolated clean worktree and runs its successor test with one
worker. Current default discovery never invokes that roughly 40-minute lane.
