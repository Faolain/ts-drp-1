# P1: the room folds the projection forward

Decision row 181 (owner approved 2026-12-04, P1). Model: `packages/node/formal/projection-fold.qnt`.

## The application member

`V3RoomApplication.foldAcceptedOperations?({ projection, operations })` is optional and additive. An application
that declares it states that its projection is a left fold of the epoch's operations in the room's projection
order, and supplies the step. The law, for every authenticated base and operation lists `a` and `b`:

```
foldAcceptedOperations({ projection: projectAcceptedOperations({ authenticatedBase, currentEpochOperations: a }),
                         operations: b })
  equals projectAcceptedOperations({ authenticatedBase, currentEpochOperations: [...a, ...b] })
```

The step must also:

- be deterministic;
- leave `projection` and the operations unchanged (the room may still hold the projection for readers);
- throw a direct TypeError exactly where the full projection would refuse.

Declaring the member makes `migration.canonicalStateBytes` required, because the debug cross-check compares state
bytes. The session refuses to open otherwise.

`projection` is always one the application itself produced, by projection or by fold. An application may keep data
beside the projections it produced, for example in a `WeakMap`, and may refuse to fold a projection it has no such
data for. The room then projects in full.

## What the room does

The room keeps the projection it last committed, the exact rows that projection covers and the authenticated base
it was projected over. That carry lives in memory for one epoch. It is never persisted and never authority (G10).

- **One fold step.** A staged move takes one step when all of these hold: the room still holds the carried
  projection, the base is the same, and the carried rows are exactly a prefix of the candidate's rows by identity
  (every new row sorts after every folded row). The step receives only the new rows.
- **The full projection, exactly as before P1:**
  - a late row that sorts before a folded one;
  - a removed or replaced row (displacement, rebase);
  - an epoch change, which clears the carry;
  - a reopen;
  - a step that throws, after which the contained re-projection still decides which operation is dropped;
  - the startup re-projection;
  - presentation rows;
  - the migration checks.
- **Debug** (`TS_DRP_DEBUG_PROJECTION_FOLD=1`): every step is also projected in full. A different canonical state,
  or a refusal on one side only, throws a non-TypeError, so nothing is dropped and the move is refused.

## The shipped applications

- **Shipping Chat** (`examples/chat/src/v3-chat-projection-fold.ts`; the lifetime, window and shares formats). The
  step continues the reducer state the projection ended with, kept beside the projection. It then finishes with the
  same canonical re-capture as the full projection, so a capture refusal of the same state refuses in both. The step
  skips the base restore and the replay of the epoch's earlier operations. The per-operation reducer call and the
  finishing capture still cost O(state).
- **Grid** (`examples/grid/src/v3-zone.ts`). The step continues the kept zone fold (`foldZone`), which was already
  memoized by prefix. The continued fold becomes the memo, so a later full projection of the same rows continues
  from it; the presentation overlay's projections are an example.
- **Canvas** (`packages/node/src/applications/canvas.ts`, `packages/blueprints/src/v3-canvas.ts`). The projection's
  retry rule needs every key the epoch has seen, so the projection records a retry ledger.
  - The ledger is append-only and shared with the fold that continues the projection. The first continuation
    extends it in place.
  - A second continuation of the same projection copies its prefix.
  - A projection with no ledger is refused, and the room projects it in full.
