import type * as RoomHead from "../room-head.js";

export type NodeDisposableSessionAccountLease = RoomHead.NodeDisposableSessionAccountLease;
export type NodeRoomHeadAuthority = RoomHead.NodeRoomHeadAuthority;

// Both registries remain private to room-head. The catalog and file owners
// receive only the original readers, with no authority to mint leases.
type Describe = typeof RoomHead.describeNodeDisposableSessionAccount;
type Resolve = typeof RoomHead.resolveNodeDisposableSessionAccount;
let readers: Readonly<{ describe: Describe; resolve: Resolve }> | undefined;

/** Bind the two lookups once when the native account owner initializes.
 * @param describe - Looks up an existing independent account.
 * @param resolve - Looks up an original lease by identity.
 */
export function installDisposableSessionAccountReaders(describe: Describe, resolve: Resolve): void {
	if (readers !== undefined) throw new TypeError("DISPOSABLE_SESSION_ACCOUNT_PROVIDER_ALREADY_INSTALLED");
	readers = Object.freeze({ describe, resolve });
}

export const describeNodeDisposableSessionAccount: Describe = (authority, input) => {
	if (readers === undefined) throw new TypeError("DISPOSABLE_SESSION_ACCOUNT_PROVIDER_REQUIRED");
	return readers.describe(authority, input);
};

export const resolveNodeDisposableSessionAccount: Resolve = (lease) => {
	if (readers === undefined) throw new TypeError("UNTRUSTED_DISPOSABLE_SESSION_ACCOUNT_LEASE");
	return readers.resolve(lease);
};
