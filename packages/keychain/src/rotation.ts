import { sha256 } from "@noble/hashes/sha2";
import { verifyEd25519Async } from "@ts-drp/protocol-v3/internal/received-vertex-authentication";
import { fromString } from "uint8arrays/from-string";

export interface RotationScope {
	readonly objectId: string;
	readonly epoch: number;
}
export interface AuthorRotation extends RotationScope {
	readonly oldPublicKey: string;
	readonly newPublicKey: string;
	readonly timestamp: number;
	readonly nonce: string;
	readonly signature: string;
}

const key = /^[0-9a-f]{64}$/u;
export function rotationDigest({
	objectId,
	epoch,
	oldPublicKey,
	newPublicKey,
	timestamp,
	nonce,
}: Omit<AuthorRotation, "signature">): Uint8Array {
	if (
		typeof objectId !== "string" ||
		!/^[A-Za-z0-9._:-]{1,256}$/u.test(objectId) ||
		!Number.isSafeInteger(epoch) ||
		epoch < 0 ||
		!Number.isSafeInteger(timestamp) ||
		timestamp < 0 ||
		![oldPublicKey, newPublicKey, nonce].every((value) => typeof value === "string" && key.test(value)) ||
		oldPublicKey === newPublicKey
	)
		throw new TypeError("invalid author rotation");
	return sha256(
		new TextEncoder().encode(
			"ts-drp/author-rotation/v1\0" + JSON.stringify([objectId, epoch, oldPublicKey, newPublicKey, timestamp, nonce])
		)
	);
}

/** Authenticate the handoff. The caller must independently check current ACL membership. */
export async function verifyAuthorRotation(rotation: AuthorRotation, scope: RotationScope): Promise<boolean> {
	try {
		const record = { ...rotation };
		if (
			Object.keys(record).length !== 7 ||
			record.objectId !== scope.objectId ||
			record.epoch !== scope.epoch ||
			typeof record.signature !== "string" ||
			!/^[0-9a-f]{128}$/u.test(record.signature)
		)
			return false;
		return await verifyEd25519Async(
			fromString(record.signature, "hex"),
			rotationDigest(record),
			fromString(record.oldPublicKey, "hex")
		);
	} catch {
		return false;
	}
}
