// The snapshot pull bounds and peer-authorization type in a leaf module with no runtime imports.
// creator-successor-transport reads them at module top, and sits inside the transport/snapshot graph.

/** How long a snapshot pull read may wait for its next frame before it times out. */
export const SNAPSHOT_PULL_INACTIVITY_MS = 10_000 as const;
export const SNAPSHOT_PULL_TOTAL_MS = 120_000 as const;
export const SNAPSHOT_PULL_MAX_ATTEMPTS = 3 as const;
export const SNAPSHOT_PULL_MAX_GLOBAL_SESSIONS = 4 as const;

export interface SnapshotPeerAuthorization {
	authorForPeer(peerId: string): string | undefined;
	isAuthorizedAuthor(author: string): boolean;
}
