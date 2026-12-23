export interface SealAuthorityIdentity {
	readonly anchor: string;
	readonly epoch: number;
	readonly objectId: string;
	readonly signerId: string;
}

const policies = new WeakMap<object, { quorum: number; publicKey: Uint8Array }>();

/**
 * Reads the certified quorum and voter key.
 * @param authority - Original seal capability.
 * @returns Detached policy for a genuine authority.
 */
export function sealAuthorityPolicy(authority: object): { quorum: number; publicKey: Uint8Array } | undefined {
	const policy = policies.get(authority);
	return policy && { ...policy, publicKey: Uint8Array.from(policy.publicKey) };
}

const identities = new WeakMap<object, SealAuthorityIdentity>();

/**
 * Registers the detached identity of one genuine seal authority.
 * @param authority - Genuine protocol-owned authority.
 * @param identity - Detached certified identity.
 * @param quorum - Certified signature threshold.
 * @param publicKey - Certified key selected for this signer.
 */
export function registerSealAuthorityIdentity(
	authority: object,
	identity: SealAuthorityIdentity,
	quorum: number,
	publicKey: Uint8Array
): void {
	policies.set(authority, { quorum, publicKey: Uint8Array.from(publicKey) });
	identities.set(authority, Object.freeze({ ...identity }));
}

/**
 * Resolves a genuine authority to detached voter-enrollment identity.
 * @param authority - Candidate authority.
 * @returns Detached identity, or undefined for foreign custody.
 */
export function resolveSealAuthorityIdentity(authority: unknown): SealAuthorityIdentity | undefined {
	if (authority === null || typeof authority !== "object") return undefined;
	const identity = identities.get(authority);
	return identity === undefined ? undefined : Object.freeze({ ...identity });
}
