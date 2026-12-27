# Open PR review · 27 December 2026

[Tracking issue #140](https://github.com/Faolain/ts-drp-1/issues/140) · [Boat results](REPORT.md) · [Archive and verification instructions](README.md)

This is a snapshot of the 20 PRs open when review started. I checked the dependency graph and GitHub checks, inspected the affected code and tests, and tried merges in a temporary Git object directory. The [Boat report](REPORT.md) describes the earlier runtime tests. A clean Git merge by itself says nothing about runtime behavior.

## First merge

[Merge 2e36043](https://github.com/Faolain/ts-drp-1/commit/2e36043003b1532dd29d1ae1792a484de1e7a6fb) brought #120 and its ancestor #114 into main. The merged source tree matches the reviewed head. All 107 executed checks passed and three were skipped. The older review notes predate three fixes.

- The source room's signed settlement evidence decides which changes to resend. The [replacement regression](https://github.com/Faolain/ts-drp-1/blob/1b77dbc97d577f04941af027027a37c2ced758e9/tests/moved-rows-carried-once-native.test.ts#L329-L351) checks that an older block cannot overwrite the creator's newer placement, including after reload. The old v3-chat demo's migration feature had already been removed in [#122](https://github.com/Faolain/ts-drp-1/pull/122).
- The target's protected record is prepared before the received move is journaled. Recovery now handles the moved room's first rollover. The new tests simulate interrupted writes within one process.
- Grid hands pending unsigned operations to the destination policy in order, after in-flight work settles. This handles a transient refusal while the process remains alive. It does not prove crash durability of unsaved input.

## Items to resolve before merging

| PR | Reviewed branch at pinned head | Review |
|---|---|---|
| [#138](https://github.com/Faolain/ts-drp-1/pull/138) | [`fix/richtext-same-numbers`](https://github.com/Faolain/ts-drp-1/tree/224ce437c7c909472f5ac0d110842eabbea5d443) | **Potential edit loss despite green CI.** With a fixed clock, [newAuthorSeqFloor](https://github.com/Faolain/ts-drp-1/blob/224ce437c7c909472f5ac0d110842eabbea5d443/examples/richtext-editor/src/author-seq.ts#L14-L16) returns 471859200000000 at both 1800000000000 and 1800000000249 ms. Two openings by the same author with the same stale local state can reuse IDs. The helper collision was reproduced directly. A complete two-device loss was not reproduced. Add a fixed-clock reopen case and reserve disjoint ranges across openings. |
| [#137](https://github.com/Faolain/ts-drp-1/pull/137) | [`test/count-only-unforced-turns`](https://github.com/Faolain/ts-drp-1/tree/db2c86fbfab732861f54a136eab5c7dafc3669a6) | [The test](https://github.com/Faolain/ts-drp-1/blob/db2c86fbfab732861f54a136eab5c7dafc3669a6/tests/creator-issue-foreground-priority-native.test.ts#L125-L144) subtracts global release counts from recipient-only resumes. Unrelated work between samples can mask extra turns. Attribute each release to the measured task and test an unrelated release between two samples. |
| [#139](https://github.com/Faolain/ts-drp-1/pull/139) | [`fix/lagging-member-keeps-following`](https://github.com/Faolain/ts-drp-1/tree/092d55fbc670acd7f4bcf45ca6514a6b263f5384) | [Shard 24](https://github.com/Faolain/ts-drp-1/actions/runs/51936234610/job/160576295252) fails because the [weight table](https://github.com/Faolain/ts-drp-1/blob/092d55fbc670acd7f4bcf45ca6514a6b263f5384/scripts/vitest-shard-weights.json#L841) names a missing nonstop-writers-native.test.ts. Restore the intended test or remove the stale entry and rerun CI. |
| [#135](https://github.com/Faolain/ts-drp-1/pull/135) | [`feat/full-disk-recovery`](https://github.com/Faolain/ts-drp-1/tree/0c1ec6cee622e2edfa4c7588261bb6983ed9b9e0) | Conflicts with main in Grid, v3-room and two fixtures. Split the remaining work and reconcile quota handling with #145. Recheck the notice after a move and pending counts. |
| [#125](https://github.com/Faolain/ts-drp-1/pull/125) | [`feat/load-older-keeps-place`](https://github.com/Faolain/ts-drp-1/tree/9cf06ff6df6c8af54b57d0b555355819c8817f75) | [Shard 11](https://github.com/Faolain/ts-drp-1/actions/runs/51901524842/job/160465871767) timed out after 10 s parsing the creator fixture. #132 targets that cost. A trial merge after #136 conflicts in archive-history.ts and chat-room.ts. Keep the pagination change separate from the retry change. |
| [#132](https://github.com/Faolain/ts-drp-1/pull/132) | [`test/parse-live-source-once`](https://github.com/Faolain/ts-drp-1/tree/700d352a872e85578ad2f6ee893956479701396c) | [Shard 12](https://github.com/Faolain/ts-drp-1/actions/runs/51915822600/job/160577963315) returned CERTIFIED_UNAVAILABLE during a browser archive rollover. The PR reuses the parsed source and still builds fresh fixture state. Retest it with #136. |
| [#45](https://github.com/Faolain/ts-drp-1/pull/45) | [`chore/shadow-soak-ledger`](https://github.com/Faolain/ts-drp-1/tree/b5846cc9e7d63c226c3614e08aea75a0a6a9b0d3) | Automated soak ledger at 14 of 30 days. Leave this with the nightly process. |

## Reviewed changes awaiting checks or a parent merge

GitHub reported that no hosted macOS runner had acquired the cancelled storage job. I requested reruns for #133, #134, #136, #137 and #141. A queue delay is neither a passing test nor an assertion failure. Review fresh main-target checks after changing each stacked PR's base.

| PR | Reviewed branch at pinned head | Review |
|---|---|---|
| [#134](https://github.com/Faolain/ts-drp-1/pull/134) | [`fix/move-zone-after-replace`](https://github.com/Faolain/ts-drp-1/tree/c44efda4f1cba4e8d3389bffb3c1c40a462792ca) | Follows #120. Removes only the duplicate-placement rejection. The canonical fold still chooses the last placement and validates malformed blocks and trade outcomes. |
| [#133](https://github.com/Faolain/ts-drp-1/pull/133) | [`fix/crash-after-votes`](https://github.com/Faolain/ts-drp-1/tree/f63d60a060e6871e506d0ac6b70b3dd8758dbf6c) | [The revised test](https://github.com/Faolain/ts-drp-1/blob/f63d60a060e6871e506d0ac6b70b3dd8758dbf6c/tests/creator-crash-every-write-native.test.ts#L181-L238) snapshots acknowledged edits throughout recording and checks them on reopen and after another checkpoint. Grid can hide duplicate placements. The final floor check and publication still span two stores. |
| [#136](https://github.com/Faolain/ts-drp-1/pull/136) | [`fix/load-older-waits-for-rollover`](https://github.com/Faolain/ts-drp-1/tree/449e6adc15af624893407260f47b6ef7c17f4097) | Retries while the archive demonstrably advances, within a five-minute loop limit. The ordinary unavailable timeout stays at ten seconds. Recheck closing during a slow fetch. |
| [#141](https://github.com/Faolain/ts-drp-1/pull/141) | [`fix/opfs-worker-turns`](https://github.com/Faolain/ts-drp-1/tree/6779ea329f9d79e2b69381a8f0268ded6d3ab26b) | First game dependency. OPFS worker continuations yield after a completed operation. The test covers commit order, synchronous read refusal and rollback. [Storage CI](https://github.com/Faolain/ts-drp-1/actions/runs/52019322392). |
| [#142](https://github.com/Faolain/ts-drp-1/pull/142) | [`example/chess-recovery`](https://github.com/Faolain/ts-drp-1/tree/e4965eecd5f5a8f266dcf334c67b4f6caa484354) | After #141. Signed chess replay verifies the seat, turn, prior position and move legality. Prompt membership applies to opted-in rooms. Replay gaps and forks stop play. |
| [#143](https://github.com/Faolain/ts-drp-1/pull/143) | [`test/crimson-coop`](https://github.com/Faolain/ts-drp-1/tree/fe9b82a8c25e645c5aa69bf9d91abf9219052c2c) | After #142. Pinned external Crimson checkout, control transport and independent state verification. A correct final replay alone does not establish responsiveness. |
| [#144](https://github.com/Faolain/ts-drp-1/pull/144) | [`test/game-replay`](https://github.com/Faolain/ts-drp-1/tree/4d65a45bdaf4922f43824c0ddafe3c4709c2f96c) | After #143. Nightly chess and shared/split Crimson jobs. The short nightly checks do not certify graphical endurance. |
| [#145](https://github.com/Faolain/ts-drp-1/pull/145) | [`fix/room-storage-retry`](https://github.com/Faolain/ts-drp-1/tree/4631e2e7a136c92481532db718df630a38e34ec3) | After #144. Retry only the atomic quota-failed prefix. Verify unsaved edits and reserved sequence ranges through reopening, especially alongside #133. |
| [#146](https://github.com/Faolain/ts-drp-1/pull/146) | [`fix/room-rejoin-subscriptions`](https://github.com/Faolain/ts-drp-1/tree/032174cbb4e49294f172b3e1a014426c71ac9291) | After #144. Rebind paired streams on reconnection. The dependency patch needs retesting when GossipSub changes. Check fresh edits in both directions. |
| [#147](https://github.com/Faolain/ts-drp-1/pull/147) | [`fix/chat-retention-rendering`](https://github.com/Faolain/ts-drp-1/tree/7f2e7d95437cea00ec175834aae5f4709ff269aa) | After #144. Align concurrent message order before retention eviction. The two slow Chat sends in the report remain a latency concern. |
| [#148](https://github.com/Faolain/ts-drp-1/pull/148) | [`perf/crimson-realtime`](https://github.com/Faolain/ts-drp-1/tree/690309d0cf308aed9f9327821a0e6d8688247c50) | After #144. Verify native draws and every match against scheduled deadlines. Keep the 5 ms, contention and early-stop failures visible alongside the LAN pass. |

## Reconstruct the final integration source

The earlier report mentions a local commit `2cbbaf6b6`. I independently combined the four reviewed heads on #144 in order using Git's merge machinery and verified that the result matches that commit's entire source tree, `e718b54f02ef5c0b60806b77f8b533c55155ccea`. This identifies the final code. Individual runs used the revisions specified in the report.

In a disposable clone of this repository, fetch the pinned revisions and compare the resulting tree.

```sh
set -e
git fetch origin 4d65a45bdaf4922f43824c0ddafe3c4709c2f96c  # PR 144
git switch --detach 4d65a45bdaf4922f43824c0ddafe3c4709c2f96c
git fetch origin 4631e2e7a136c92481532db718df630a38e34ec3  # PR 145
git -c user.name=Verifier -c user.email=verifier@example.invalid merge --no-gpg-sign --no-ff --no-edit 4631e2e7a136c92481532db718df630a38e34ec3
git fetch origin 032174cbb4e49294f172b3e1a014426c71ac9291  # PR 146
git -c user.name=Verifier -c user.email=verifier@example.invalid merge --no-gpg-sign --no-ff --no-edit 032174cbb4e49294f172b3e1a014426c71ac9291
git fetch origin 7f2e7d95437cea00ec175834aae5f4709ff269aa  # PR 147
git -c user.name=Verifier -c user.email=verifier@example.invalid merge --no-gpg-sign --no-ff --no-edit 7f2e7d95437cea00ec175834aae5f4709ff269aa
git fetch origin 690309d0cf308aed9f9327821a0e6d8688247c50  # PR 148
git -c user.name=Verifier -c user.email=verifier@example.invalid merge --no-gpg-sign --no-ff --no-edit 690309d0cf308aed9f9327821a0e6d8688247c50
test "$(git rev-parse HEAD^{tree})" = e718b54f02ef5c0b60806b77f8b533c55155ccea
```
