import { encodeCanonical, hashDomain } from "@ts-drp/canonical";
import type { FinalitySigner } from "@ts-drp/keychain/finality";
import {
	type BrowserVoteCustody,
	type BrowserVoteSlot,
	mintBrowserSealSigner,
} from "@ts-drp/seal/internal/storage-port";

import { requestResult, transactionComplete } from "./seal-vote-store.js";
import type { openSigningBackend } from "./signing-backend.js";
import { readBrowserStorageManager } from "./storage-manager.js";

/**
 * Durable, linearizable first-write-wins by all fields EXCEPT targetDigest.
 * Return true only after committing this digest or finding the identical reservation.
 * Atomically bind (objectId, signerPeerId, epoch) to the first enrollmentId
 * with any reservation. Return STORAGE_LOSS for every other enrollment,
 * even for a different round or an identical digest. Never expire this binding
 * while that epoch can still sign. Legacy unbound history must fail closed.
 * A witness must be independent of the browser and stable across seed recovery.
 */
export interface ExternalVoteWitness {
	readonly epochBinding: "first-enrollment";
	reserve(slot: BrowserVoteSlot, enrollmentId: string): Promise<boolean | "STORAGE_LOSS">;
}

export type BrowserVoterPolicy =
	| Readonly<{
			custodyMode: "fate-shared-webcrypto";
			correlatedEvictionTrustLabel?: string;
			expectedPublicKey?: Uint8Array;
	  }>
	| Readonly<{
			custodyMode: "external-witness";
			witness: ExternalVoteWitness;
			witnessTimeoutMs?: number;
			signer: FinalitySigner;
			signerPublicKey: Uint8Array;
	  }>;

export interface BrowserVoterCustodyHealth {
	readonly storagePersisted: boolean;
	readonly custodyMode: BrowserVoterPolicy["custodyMode"];
	readonly lastActiveAtMs: number;
	readonly inactivityWarningThresholdMs: number;
	readonly correlatedEvictionWarning: boolean;
	readonly needsProactiveHandoff: boolean;
	readonly trustLabel: string;
}

/**
 * Computes an advisory signal without changing certified authority.
 * @param input - Storage grant, last activity, warning interval and current clock.
 * @returns Local handoff recommendation.
 */
export function browserVoterCustodyHealth(
	input: Pick<BrowserVoterCustodyHealth, "storagePersisted" | "custodyMode" | "lastActiveAtMs" | "trustLabel"> & {
		nowMs: number;
		inactivityWarningThresholdMs?: number;
	}
): BrowserVoterCustodyHealth {
	const { nowMs, inactivityWarningThresholdMs = 5 * 86400000, ...health } = input;
	const warning = !health.storagePersisted || nowMs - health.lastActiveAtMs >= inactivityWarningThresholdMs;
	return Object.freeze({
		...health,
		inactivityWarningThresholdMs,
		correlatedEvictionWarning: warning,
		needsProactiveHandoff: warning,
	});
}

type Backend = Awaited<ReturnType<typeof openSigningBackend>>;
const enrollmentKey = "browser-voter:v1";
type Enrollment = {
	key: string;
	incarnation: string;
	publicKey: Uint8Array;
	privateKey?: CryptoKey;
	witnessEnrollmentId?: string;
	mode: BrowserVoterPolicy["custodyMode"];
	lastActiveAtMs: number;
};
function loss(): never {
	throw new Error("STORAGE_LOSS");
}

async function image(tx: IDBTransaction): Promise<string> {
	const [slots, states] = await Promise.all([
		requestResult(tx.objectStore("voteSlots").count()),
		requestResult(tx.objectStore("signerState").getAll()),
	]);
	return JSON.stringify([
		slots,
		states.map((state: unknown) => Array.from(hashDomain("browser-voter/state/v1", encodeCanonical(state)))),
	]);
}

/**
 * Advances the loss detector atomically with votes and locks.
 * @param tx - Strict writer holding the signing stores.
 * @returns Completion of the checkpoint write.
 */
export async function checkpointCustody(tx: IDBTransaction): Promise<void> {
	await requestResult(tx.objectStore("storageMeta").put({ key: "browser-voter:image", value: await image(tx) }));
}

async function transact<T>(
	backend: Backend,
	run: (tx: IDBTransaction, stored: Enrollment | undefined) => Promise<T>
): Promise<T> {
	const tx = backend.database.transaction(["storageMeta", "voteSlots", "signerState"], "readwrite", {
		durability: "strict",
	});
	const done = transactionComplete(tx);
	try {
		if (tx.durability !== "strict") loss();
		const meta = tx.objectStore("storageMeta");
		const [row, stored, checkpoint, current] = await Promise.all([
			requestResult(meta.get("incarnation")),
			requestResult(meta.get(enrollmentKey)),
			requestResult(meta.get("browser-voter:image")),
			image(tx),
		]);
		if (
			row?.value !== backend.incarnation ||
			(stored === undefined
				? checkpoint !== undefined || current !== "[0,[]]"
				: stored.incarnation !== backend.incarnation || checkpoint?.value !== current)
		)
			loss();
		const result = await run(tx, stored as Enrollment | undefined);
		await done;
		return result;
	} catch (error) {
		try {
			tx.abort();
		} catch {
			/* Already terminal. */
		}
		await done.catch(() => undefined);
		throw error;
	}
}

function sameKey(a: Uint8Array, b: Uint8Array): boolean {
	return a instanceof Uint8Array && a.length === 32 && b.length === 32 && a.every((v, i) => v === b[i]);
}

export interface BrowserVoterConfig {
	readonly signer: FinalitySigner;
	readonly signerPublicKey: Uint8Array;
	readonly expectedStorageIncarnation: string;
	health(nowMs?: number): BrowserVoterCustodyHealth;
}

async function bounded<T>(operation: Promise<T>, ms: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			operation,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error("TIMEOUT")), ms);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Checks an existing grant in workers and requests one where available.
 * @returns False on denial, unsupported APIs or a pending permission prompt.
 */
export async function requestBrowserVoterPersistence(): Promise<boolean> {
	try {
		return await bounded(
			(async (): Promise<boolean> => {
				const storage = readBrowserStorageManager();
				return (await storage?.persisted?.()) === true || (await storage?.persist?.()) === true;
			})(),
			1500
		);
	} catch {
		return false;
	}
}

/**
 * Restores an enrollment or creates a fresh browser identity.
 * Option 3 covers single-origin eviction. Restoring a whole profile backup
 * can roll back both key and log together. Full rollback protection requires
 * Option 2 with an external witness that also guards the latest consensus state.
 * @param backend - Original signing connection.
 * @param policy - Requested key custody.
 * @returns Bound signer, admission checks and telemetry.
 */
export async function enrollBrowserVoter(
	backend: Backend,
	policy: BrowserVoterPolicy
): Promise<BrowserVoterConfig & { custody: BrowserVoteCustody }> {
	const custodyMode = policy.custodyMode;
	if (custodyMode === "fate-shared-webcrypto") {
		if (
			Reflect.ownKeys(policy).some(
				(key) => key !== "custodyMode" && key !== "correlatedEvictionTrustLabel" && key !== "expectedPublicKey"
			)
		)
			throw new Error("BROWSER_CUSTODY_REQUIRED");
	} else if (custodyMode !== "external-witness") throw new Error("BROWSER_CUSTODY_REQUIRED");
	const storagePersisted = await requestBrowserVoterPersistence();
	const label = custodyMode === "fate-shared-webcrypto" ? policy.correlatedEvictionTrustLabel?.trim() : undefined;
	if (custodyMode === "fate-shared-webcrypto" && !storagePersisted && !label)
		throw new Error("PERSISTENT_STORAGE_REQUIRED");
	const witness = custodyMode === "external-witness" ? policy.witness : undefined;
	const timeout = custodyMode === "external-witness" ? (policy.witnessTimeoutMs ?? 5000) : 5000;
	if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2147483647)
		throw new RangeError("INVALID_WITNESS_TIMEOUT");
	if (
		custodyMode === "external-witness" &&
		(witness?.epochBinding !== "first-enrollment" || typeof witness.reserve !== "function")
	)
		throw new Error("EXTERNAL_WITNESS_REQUIRED");
	const expected = custodyMode === "external-witness" ? policy.signerPublicKey : policy.expectedPublicKey;
	// Generate outside the writer transaction. Concurrent first opens must adopt only the winner.
	const existing = await transact(backend, (_tx, row) => Promise.resolve(row));
	const pair =
		existing === undefined && custodyMode === "fate-shared-webcrypto" && expected === undefined
			? ((await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"])) as CryptoKeyPair)
			: undefined;
	const freshKey =
		pair === undefined ? undefined : new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
	const enrollment = await transact(backend, async (tx, row) => {
		if (row !== undefined) {
			if (row.mode !== custodyMode || (expected !== undefined && !sameKey(row.publicKey, expected))) loss();
			return row;
		}
		if (existing !== undefined || (custodyMode === "fate-shared-webcrypto" && !pair)) loss();
		const created: Enrollment = {
			key: enrollmentKey,
			incarnation: backend.incarnation,
			publicKey: freshKey ?? expected ?? loss(),
			...(pair ? { privateKey: pair.privateKey } : { witnessEnrollmentId: crypto.randomUUID() }),
			mode: custodyMode,
			lastActiveAtMs: Date.now(),
		};
		await requestResult(tx.objectStore("storageMeta").add(created));
		await checkpointCustody(tx);
		return created;
	});
	const signer =
		custodyMode === "external-witness"
			? policy.signer
			: mintBrowserSealSigner(enrollment.privateKey ?? loss(), enrollment.publicKey);
	const check = (row?: Enrollment): Enrollment => {
		if (
			!row ||
			row.mode !== custodyMode ||
			!sameKey(row.publicKey, enrollment.publicKey) ||
			(custodyMode === "fate-shared-webcrypto" && row.privateKey?.extractable !== false)
		)
			loss();
		return row;
	};
	let lastActiveAtMs = enrollment.lastActiveAtMs;
	const custody: BrowserVoteCustody = {
		signer,
		check: (publicKey) =>
			transact(backend, (_tx, row) => {
				if (!sameKey(check(row).publicKey, publicKey)) loss();
				return Promise.resolve();
			}),
		async reserve(slot) {
			if (witness) {
				try {
					// Pre-binding enrollments can participate in fresh epochs only.
					const id = enrollment.witnessEnrollmentId ?? enrollment.incarnation;
					const result = await bounded(witness.reserve(slot, id), timeout);
					if (result === "STORAGE_LOSS") return result;
					if (result !== true) return "VOTE_CONFLICT";
				} catch {
					return "WITNESS_UNAVAILABLE";
				}
			}
			return transact(backend, async (tx, row) => {
				const current = check(row);
				const meta = tx.objectStore("storageMeta");
				const key =
					"browser-voter:slot:" + JSON.stringify([slot.objectId, slot.signerPeerId, slot.epoch, slot.round, slot.step]);
				const occupied = await requestResult(meta.get(key));
				if (occupied !== undefined && occupied.value !== slot.targetDigest) return "VOTE_CONFLICT";
				if (occupied === undefined) await requestResult(meta.add({ key, value: slot.targetDigest }));
				lastActiveAtMs = Date.now();
				await requestResult(meta.put({ ...current, lastActiveAtMs }));
				return undefined;
			});
		},
	};
	return {
		custody,
		signer,
		signerPublicKey: Uint8Array.from(enrollment.publicKey),
		expectedStorageIncarnation: enrollment.incarnation,
		health: (nowMs = Date.now()): BrowserVoterCustodyHealth =>
			browserVoterCustodyHealth({
				nowMs,
				lastActiveAtMs,
				storagePersisted,
				custodyMode,
				trustLabel: witness
					? "External epoch and vote witness"
					: label || "Persistent browser custody · correlated eviction can stall quorum",
			}),
	};
}
