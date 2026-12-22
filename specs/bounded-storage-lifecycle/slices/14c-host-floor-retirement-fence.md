# 14c — Per-owner retirement fence in the host floor (S3)

Status: Retired / Dropped (dead unwired storage code removed)

Track M already protects retirement with `fenceDecision` before the room transaction.
On reopen, a retirement mark ahead of the floor fails closed.

The first retirement round runs per class and writes no per-owner fence. Requiring
one on reopen would reject valid rooms after that round, as recorded in
[row 57](../../../docs/realtime-latency/README.md). The opt-in IndexedDB implementation
had no production callers.

An IndexedDB floor rolls back with the rest of its origin, so it cannot detect
whole-origin rollback ([G6](../golden-path-guarantees.md)).
