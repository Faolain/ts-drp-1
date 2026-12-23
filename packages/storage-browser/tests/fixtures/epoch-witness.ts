import type { ExternalVoteWitness } from "../../src/seal-signing.js";

/**
 * Models atomic epoch ownership and exact slots independently of the test database.
 * @returns An isolated in-memory witness.
 */
export function epochWitness(): ExternalVoteWitness {
	const owners = new Map<string, string>(),
		slots = new Map<string, string>();
	return {
		epochBinding: "first-enrollment",
		reserve({ targetDigest, ...slot }, id): Promise<boolean | "STORAGE_LOSS"> {
			const epoch = JSON.stringify([slot.objectId, slot.signerPeerId, slot.epoch]);
			if (owners.has(epoch) && owners.get(epoch) !== id) return Promise.resolve("STORAGE_LOSS" as const);
			owners.set(epoch, id);
			const key = JSON.stringify(slot);
			if (!slots.has(key)) slots.set(key, targetDigest);
			return Promise.resolve(slots.get(key) === targetDigest);
		},
	};
}
