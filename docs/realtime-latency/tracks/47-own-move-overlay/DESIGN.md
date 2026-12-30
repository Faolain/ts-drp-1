# Own-move view: an accepted move never leaves its author's screen

## The problem

A rollover can seal an epoch without a member's accepted move, when the creator had not received its row yet.
The move is never lost: the settlement drain signs it again in the next epoch, or the settlement window hands it
back and the application offers it again. But the room publishes the new epoch's projection when it installs the
epoch, before the drain runs. Until the move's new row is in, it is in neither the sealed state nor the epoch's
rows, so an application that renders `onProjection` shows the author's own edit vanish and come back.

## The rule

From its call on, an accepted move is on its author's screen until the room holds it as a confirmed row again, or
until it is declined; then it leaves and is reported. The authoritative projection, admission, what is signed and
what other peers see do not change.

## How

`V3RoomSession` takes `onViewProjection(projection, pending)`. The room calls it after every `onProjection` and
whenever the author's own pending moves change. `projection` is the authoritative projection with the author's
pending moves folded after it; `pending` names them with where each one is:

| State | Meaning |
|---|---|
| `displaced` | Accepted; its row was left out of a sealed epoch and waits to be signed again. |
| `given-back` | Accepted; the settlement window handed it back and the application has not offered it again yet. |
| `kept` | Never accepted: refused for now (not reaching the host, read-only, busy) and kept by the rollover policy. |

An application renders the view and must not present a pending move as confirmed: digests and counts still read
`onProjection`. Grid and the three.js arena render the view and list `pendingBlockIds`. A player's next move may
build on what they see: the arena stacks a block on their own pending one.

**Order.** Pending moves fold after every authoritative row, in the author's order. That is where the room will put
them: a move signed again depends on every row its author holds, so it sorts after them. A write another peer made
in the meantime therefore stays under the author's pending move, before and after it is signed again.

**An older move never shows over a newer one.** For actions whose displacement policy is `rebase`, a pending move is
hidden while a newer own move of the same `displacedOperationIdentity` is pending, in a row, or settled. Hidden, not
dropped: if the newer one is declined, the older one the author still has shows again. A move is as old as its first
row, however many replacements, hand-backs and reloads it went through.

**Kept moves** live in the application's rollover policy, which hands them to the room
(`setPendingLocalMoves`) with their place in the order they were asked. While a newer move of the same cell is being
issued it is listed too (`issuing`, not shown), so the room can drop the older one in the same step in which it
accepts the newer. A kept move being offered again is `offered`: only a move in `issue()` can be the row that commits.

**Leaving.** `onDiagnostic` reports `own-move-left-view` for every exit that is not a settlement: `declined` (with the
reason given to `declineHandBack`), `superseded`, `expired` (its policy ends displaced moves), `abandoned` (`abandonUnresolvedAcceptedWork`), `evicted`
(the bound).

**Cost.** The ledger (`packages/node/src/internal/own-move-overlay.ts`) holds only moves the creator has not
received, bounded by the undelivered-move limit. With an application fold step (`foldAcceptedOperations`) a view costs
one fold of the pending rows; without one it is a full projection, only while a move is pending. With nothing pending
the view is the same object as the authoritative projection.

**Reload.** The ledger is memory. The first settlement drain of a reopened room rebuilds it from the settlement plan,
the rebase outbox and the epoch's rows.

## Limits

- Kept moves are the rollover policy's memory: a reload loses them, as before.
- A reopened room shows its displaced moves from its first drain, a moment after its first projection.
- A displaced move whose policy is `expire` (a trade) is not signed again, so it is not shown as pending.
- A row that carries several moves is replaced whole. If one of them was superseded by a newer own row and that row is
  replaced first, the older move lands last: the confirmed state then shows it, for everyone. The settlement drain did
  this before the view existed.
- `onViewProjection` is called like `onProjection`: an application error thrown from either ends the session.
- The creator's own moves, and rooms without the v1 settlement profile, have no ledger.
- Chat, Canvas and Rich text still render `onProjection`.

## Evidence

- `packages/node/formal/own-move-view.qnt`: the rule as an invariant over rollovers, hand-backs, declines, writes by
  other peers and reloads. Rendering the authoritative projection violates it, and so do five wrong overlays.
- `tests/own-move-view-native.test.ts`: every recorded screen of a real two-peer room through each case.
- `tests/app-rollover-kept-in-view.test.ts`, `tests/app-rollover-own-move-overlay-native.test.ts`: the rollover policy.
- `packages/node/tests/own-move-overlay.test.ts`: the ledger, with its cost.
