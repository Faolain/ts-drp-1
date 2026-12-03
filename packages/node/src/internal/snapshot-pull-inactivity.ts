// The snapshot pull inactivity bound, in a module with no imports. creator-successor-transport reads it at
// module top, and it sits inside the import cycle snapshot-transfer -> v3-live -> creator-adoption ->
// creator-successor-transport: when that cycle is entered at snapshot-transfer, the transport module runs
// before snapshot-transfer's body, so the bound must come from a module that is fully evaluated on first
// import. snapshot-transfer re-exports it; its value and meaning are unchanged.

/** How long a snapshot pull read may wait for its next frame before it times out. */
export const SNAPSHOT_PULL_INACTIVITY_MS = 10_000 as const;
