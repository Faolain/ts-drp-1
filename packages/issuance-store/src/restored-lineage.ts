import {
	assertDurableIssueScope,
	copyDurableIssueScope,
	DurableIssuanceInvalidArgumentError,
	isClosedDurableIssuanceRecord,
	isValidDurableAuthorSequence,
} from "./contract.js";
import type { DurableIssueScope, DurableLineage } from "./types.js";

/** Input for explicit restored-device local lineage fast-forward. */
export interface DurableIssuanceRestoredLineageFastForwardInput {
	readonly admittedAuthorSequence: number;
	readonly expectedLineage: DurableLineage;
	readonly expectedPrunedThroughAuthorSequence: number | null;
	readonly scope: DurableIssueScope;
}

/** Detached immutable receipt returned after durably fast-forwarding a restored-device lineage floor. */
export interface DurableIssuanceRestoredLineageFastForwardReceipt {
	readonly admittedAuthorSequence: number;
	readonly nextAuthorSequence: number;
	readonly previousNextAuthorSequence: number;
	readonly prunedThroughAuthorSequence: number | null;
	readonly scope: DurableIssueScope;
}

/** Optional capability exposed by issuance-store pruning maintenance owners for restored-device healing. */
export interface DurableIssuanceRestoredLineageFastForwardMaintenance {
	/**
	 * Explicit restored-device healing: durably advances a stale local lineage floor to
	 * `admittedAuthorSequence + 1` (recording the skipped range from the previous device and clearing
	 * any stale settlement plan) before the caller issues an author fence at `admittedAuthorSequence + 1`.
	 */
	fastForwardRestoredLineage(input: unknown): Promise<DurableIssuanceRestoredLineageFastForwardReceipt>;
}

function invalid(message: string): DurableIssuanceInvalidArgumentError {
	return new DurableIssuanceInvalidArgumentError(message);
}

function copyLineage(value: unknown): DurableLineage {
	if (
		!isClosedDurableIssuanceRecord(value, ["exhausted", "next"]) ||
		typeof value.exhausted !== "boolean" ||
		!isValidDurableAuthorSequence(value.next) ||
		(value.exhausted && value.next !== Number.MAX_SAFE_INTEGER)
	) {
		throw invalid("expectedLineage must be an exact safe lineage record");
	}
	return { exhausted: value.exhausted, next: value.next };
}

function copyWatermark(value: unknown): number | null {
	if (value === null) return null;
	if (!isValidDurableAuthorSequence(value)) throw invalid("pruning watermark must be null or a safe ordinal");
	return value;
}

/**
 * Validates and detaches one restored-device lineage fast-forward request.
 * @param value - Untrusted request value.
 * @returns A detached validated fast-forward request.
 */
export function captureDurableIssuanceRestoredLineageFastForwardInput(
	value: unknown
): DurableIssuanceRestoredLineageFastForwardInput {
	try {
		if (
			!isClosedDurableIssuanceRecord(value, [
				"admittedAuthorSequence",
				"expectedLineage",
				"expectedPrunedThroughAuthorSequence",
				"scope",
			]) ||
			!isValidDurableAuthorSequence(value.admittedAuthorSequence) ||
			(value.admittedAuthorSequence as number) >= Number.MAX_SAFE_INTEGER
		) {
			throw invalid("restored-lineage fast-forward input must be one exact validated record");
		}
		assertDurableIssueScope(value.scope);
		const expectedLineage = copyLineage(value.expectedLineage);
		const expectedPrunedThroughAuthorSequence = copyWatermark(value.expectedPrunedThroughAuthorSequence);
		return {
			admittedAuthorSequence: value.admittedAuthorSequence as number,
			expectedLineage,
			expectedPrunedThroughAuthorSequence,
			scope: copyDurableIssueScope(value.scope),
		};
	} catch (error) {
		if (error instanceof DurableIssuanceInvalidArgumentError) throw error;
		throw invalid("restored-lineage fast-forward input could not be inspected as a closed record");
	}
}

/**
 * Creates a deeply detached immutable restored-lineage fast-forward receipt.
 * @param input - Captured fast-forward request.
 * @param previousNextAuthorSequence - Local next sequence observed before advancing.
 * @param prunedThroughAuthorSequence - Durable pruned watermark after advancing.
 * @returns A frozen detached receipt.
 */
export function createDurableIssuanceRestoredLineageFastForwardReceipt(
	input: DurableIssuanceRestoredLineageFastForwardInput,
	previousNextAuthorSequence: number,
	prunedThroughAuthorSequence: number | null
): DurableIssuanceRestoredLineageFastForwardReceipt {
	return Object.freeze({
		admittedAuthorSequence: input.admittedAuthorSequence,
		nextAuthorSequence: input.admittedAuthorSequence + 1,
		previousNextAuthorSequence,
		prunedThroughAuthorSequence,
		scope: Object.freeze(copyDurableIssueScope(input.scope)),
	});
}

/**
 * Resolves the restored-device lineage fast-forward method from a store's pruning maintenance facade.
 * @param maintenance - Backend pruning maintenance capability.
 * @returns Bound fast-forward function when supported by the backend maintenance owner.
 */
export function resolveDurableIssuanceRestoredLineageFastForward(
	maintenance: object | undefined
): ((input: unknown) => Promise<DurableIssuanceRestoredLineageFastForwardReceipt>) | undefined {
	if (maintenance === undefined) return undefined;
	const method: unknown = Reflect.get(maintenance, "fastForwardRestoredLineage");
	if (typeof method !== "function") return undefined;
	return (input: unknown): Promise<DurableIssuanceRestoredLineageFastForwardReceipt> =>
		Reflect.apply(method, maintenance, [input]) as Promise<DurableIssuanceRestoredLineageFastForwardReceipt>;
}
