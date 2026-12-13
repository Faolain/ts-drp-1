import { decodeCanonical, encodeCanonical } from "@ts-drp/canonical";

import {
	blueprint,
	CANVAS_LIMITS,
	createCanvasStateKernel,
	fromCanvasWireOperation,
	toCanvasWireOperation,
} from "./v3-canvas-kernel.js";
import type { CanvasOperation, CanvasState, CanvasStateKernel } from "./v3-canvas-types.js";

export { blueprint, CANVAS_LIMITS, createCanvasStateKernel, fromCanvasWireOperation, toCanvasWireOperation };
export type {
	CanvasOffset,
	CanvasOperation,
	CanvasRgb,
	CanvasState,
	CanvasStateKernel,
	CanvasWireOperation,
} from "./v3-canvas-types.js";

// Codec law: a pixel is a 2-byte array prefix + three at-most-9-byte integers.
// Decode counts each collection slot AND value: 8 items/pixel + 17 header items.
export const CANVAS_SNAPSHOT_LIMITS = Object.freeze({
	maxBytes: 128 + 29 * CANVAS_LIMITS.maxPixels,
	maxDepth: 3,
	maxItems: 17 + 8 * CANVAS_LIMITS.maxPixels,
});

// Closed {author, operation}: 64 ASCII author bytes, at most four operation
// fields and seven bounded integer coordinates/channels; <=39 decoder items.
const RETRY_LIMITS = Object.freeze({ maxBytes: 192, maxDepth: 3, maxItems: 39 });

export interface CanvasAcceptedOperation {
	/** Already authenticated by the protocol owner; this kernel does not verify signatures. */
	readonly vertexDigest: string;
	readonly author: string;
	readonly epoch: number;
	readonly operationIndex: number;
	readonly operation: CanvasOperation;
}

export interface CanvasProjectionInput {
	readonly epoch: number;
	readonly operations: readonly CanvasAcceptedOperation[];
	readonly base?: Readonly<{ epoch: number; state: unknown }>;
	/**
	 * Optional: an empty ledger the projection records each applied operation's retry key in, so that
	 * `continueAcceptedOperations` can continue this exact fold later.
	 */
	readonly retries?: CanvasRetryLedger;
}

/** The retry keys (`vertexDigest:operationIndex`) a fold has seen, with their exact {author, operation} bytes. */
export type CanvasRetryLedger = Map<string, Uint8Array>;

export interface CanvasContinuationInput {
	readonly epoch: number;
	/** The state a projection (or continuation) with the same epoch returned. */
	readonly state: CanvasState;
	readonly operations: readonly CanvasAcceptedOperation[];
	/** That fold's ledger; the continuation extends it in place. */
	readonly retries: CanvasRetryLedger;
}

export interface V3CanvasDescriptor {
	readonly artifactId: "v3-additive-rgb-canvas.v1";
	readonly initialState: CanvasState;
	readonly kernel: CanvasStateKernel;
	readonly batchableOperationActions: readonly ["paint", "splash"];
	readonly displacementPolicies: Readonly<{ paint: "rebase"; splash: "rebase" }>;
	canonicalStateBytes(state: unknown): Uint8Array;
	restoreState(bytes: Uint8Array): CanvasState;
	projectAcceptedOperations(input: CanvasProjectionInput): CanvasState;
	/**
	 * One left-fold step: `continueAcceptedOperations({ epoch, state: projectAcceptedOperations({ ..., operations: a,
	 * retries }), operations: b, retries })` equals `projectAcceptedOperations({ ..., operations: [...a, ...b] })`, and
	 * throws exactly where that projection would.
	 */
	continueAcceptedOperations(input: CanvasContinuationInput): CanvasState;
}

/**
 * Pure schema/transition descriptor; does not manufacture a host or catalog receipt.
 * @param width - Admitted canvas width.
 * @param height - Admitted canvas height.
 * @returns Shared kernel, projection and canonical snapshot operations.
 */
export function createV3CanvasDescriptor(width: number, height: number): V3CanvasDescriptor {
	const kernel = createCanvasStateKernel();
	const initialState = kernel.createState(width, height);
	const canonicalStateBytes = (value: unknown): Uint8Array => {
		const state = kernel.captureState(value);
		if (state.width !== width || state.height !== height) throw new TypeError("canvas snapshot dimensions differ");
		return encodeCanonical(state, CANVAS_SNAPSHOT_LIMITS);
	};
	const restoreState = (bytes: Uint8Array): CanvasState => {
		const state = kernel.captureState(decodeCanonical(bytes, CANVAS_SNAPSHOT_LIMITS));
		if (state.width !== width || state.height !== height) throw new TypeError("canvas snapshot dimensions differ");
		const exact = canonicalStateBytes(state);
		if (exact.byteLength !== bytes.byteLength || !exact.every((n, i) => n === bytes[i]))
			throw new TypeError("canvas snapshot is not canonical");
		return state;
	};
	/**
	 * The projection's fold over `operations` from `initial`, recording retry keys in `seen`.
	 * @param initial - The captured state the fold starts from.
	 * @param epoch - The epoch every operation must carry.
	 * @param operations - Authenticated operations in the room's order.
	 * @param seen - The fold's retry ledger so far.
	 * @returns The folded state.
	 */
	const applyOperations = (
		initial: CanvasState,
		epoch: number,
		operations: readonly CanvasAcceptedOperation[],
		seen: CanvasRetryLedger
	): CanvasState => {
		let state = initial;
		for (const row of operations) {
			if (
				typeof row.vertexDigest !== "string" ||
				!/^[0-9a-f]{64}$/u.test(row.vertexDigest) ||
				typeof row.author !== "string" ||
				!/^[0-9a-f]{64}$/u.test(row.author) ||
				row.epoch !== epoch ||
				!Number.isSafeInteger(row.operationIndex) ||
				row.operationIndex < 0
			)
				throw new TypeError("invalid authenticated canvas operation identity");
			const operation = kernel.captureOperation(row.operation);
			const bytes = encodeCanonical({ author: row.author, operation }, RETRY_LIMITS);
			const key = `${row.vertexDigest}:${row.operationIndex}`;
			const prior = seen.get(key);
			if (prior !== undefined) {
				if (prior.byteLength !== bytes.byteLength || !prior.every((n, i) => n === bytes[i]))
					throw new TypeError("canvas authenticated retry conflicts");
				continue;
			}
			seen.set(key, bytes);
			state = kernel.apply(state, operation).state;
		}
		return state;
	};
	const projectAcceptedOperations = (input: CanvasProjectionInput): CanvasState => {
		if (
			!Number.isSafeInteger(input.epoch) ||
			input.epoch < 0 ||
			(input.epoch === 0 ? input.base !== undefined : input.base?.epoch !== input.epoch - 1)
		)
			throw new TypeError("canvas snapshot/current epoch boundary differs");
		const state = kernel.captureState(input.base?.state ?? initialState);
		if (state.width !== width || state.height !== height) throw new TypeError("canvas projection dimensions differ");
		const retries = input.retries ?? new Map<string, Uint8Array>();
		if (!(retries instanceof Map) || retries.size !== 0) throw new TypeError("canvas retry ledger must start empty");
		return applyOperations(state, input.epoch, input.operations, retries);
	};
	const continueAcceptedOperations = (input: CanvasContinuationInput): CanvasState => {
		if (!Number.isSafeInteger(input.epoch) || input.epoch < 0) throw new TypeError("canvas continuation epoch differs");
		if (!(input.retries instanceof Map)) throw new TypeError("canvas retry ledger is invalid");
		const state = kernel.captureState(input.state);
		if (state.width !== width || state.height !== height) throw new TypeError("canvas projection dimensions differ");
		return applyOperations(state, input.epoch, input.operations, input.retries);
	};
	return Object.freeze({
		artifactId: blueprint.artifactId,
		initialState,
		kernel,
		batchableOperationActions: Object.freeze(["paint", "splash"] as const),
		displacementPolicies: Object.freeze({ paint: "rebase" as const, splash: "rebase" as const }),
		canonicalStateBytes,
		restoreState,
		projectAcceptedOperations,
		continueAcceptedOperations,
	});
}
