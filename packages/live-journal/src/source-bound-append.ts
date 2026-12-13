import { captureLiveJournalInput } from "./contract.js";
import {
	arrayIsArray,
	failure,
	getOwnPropertyDescriptor,
	intrinsicArrayBufferLength,
	intrinsicBuffer,
	intrinsicByteLength,
	intrinsicByteOffset,
	isDigest,
	isSafeIntegerBetween,
	LOCAL_KEYS,
	objectFreeze,
	ownKeys,
	RECEIVED_KEYS,
	snapshotRecord,
} from "./internal-capture.js";
import { decodeJournalRetirementControl, LIVE_JOURNAL_RETIREMENT_CONTROL_MAX_BYTES } from "./retirement.js";
import {
	LIVE_JOURNAL_APPEND_BATCH_MAX_ROWS,
	type LiveJournalAcceptedRow,
	type LiveJournalFailureKind,
	type LiveJournalScope,
} from "./types.js";

type LiveJournalPendingRow =
	| Omit<Extract<LiveJournalAcceptedRow, { readonly sourceKind: "received" }>, "journalSequence">
	| Omit<Extract<LiveJournalAcceptedRow, { readonly sourceKind: "local-issued" }>, "journalSequence">;

type Captured<T> =
	| Readonly<{ readonly ok: true; readonly value: T }>
	| Readonly<{ readonly ok: false; readonly kind: LiveJournalFailureKind }>;

/** Captures an optional exact native currency restriction using the original row/control owners. */
export function captureSourceBoundJournalAppendInput(input: unknown): Captured<
	Readonly<{
		row: LiveJournalPendingRow;
		expectedNativeImage: Readonly<{ imageDigest: string; controlBytes: Uint8Array | null }>;
	}>
> {
	try {
		const sourceKind =
			typeof input === "object" && input !== null ? getOwnPropertyDescriptor(input, "sourceKind") : undefined;
		const keys =
			sourceKind !== undefined && "value" in sourceKind
				? sourceKind.value === "received"
					? RECEIVED_KEYS
					: sourceKind.value === "local-issued"
						? LOCAL_KEYS
						: undefined
				: undefined;
		if (keys === undefined) return failure("malformed-input");
		const record = snapshotRecord(input, [...keys, "expectedNativeImage"]);
		if (record === undefined) return failure("malformed-input");
		const expected = snapshotRecord(record.expectedNativeImage, ["imageDigest", "controlBytes"]);
		if (expected === undefined || !isDigest(expected.imageDigest)) return failure("malformed-input");
		let controlBytes: Uint8Array | null = null;
		if (expected.controlBytes !== null) {
			const carrier = expected.controlBytes,
				length = intrinsicByteLength.call(carrier) as number,
				buffer = intrinsicBuffer.call(carrier) as ArrayBuffer,
				offset = intrinsicByteOffset.call(carrier) as number;
			intrinsicArrayBufferLength.call(buffer);
			if (length === 0 || length > LIVE_JOURNAL_RETIREMENT_CONTROL_MAX_BYTES) return failure("malformed-input");
			controlBytes = new Uint8Array(new Uint8Array(buffer, offset, length));
			decodeJournalRetirementControl(controlBytes);
		}
		const { expectedNativeImage: _expected, ...row } = record;
		const captured = captureLiveJournalInput("append", row) as Captured<LiveJournalPendingRow>;
		if (!captured.ok) return captured;
		if (
			controlBytes !== null &&
			decodeJournalRetirementControl(controlBytes).objectId !== captured.value.scope.objectId
		)
			return failure("malformed-input");
		return objectFreeze({
			ok: true,
			value: objectFreeze({
				row: captured.value,
				expectedNativeImage: objectFreeze({ imageDigest: expected.imageDigest, controlBytes }),
			}),
		});
	} catch {
		return failure("malformed-input");
	}
}

/**
 * Captures one batched local append: one scope, one exact native source checkpoint, and 1 to
 * LIVE_JOURNAL_APPEND_BATCH_MAX_ROWS local rows, each captured exactly as a source-bound single append of
 * it would be. A row repeating another row's digest or local reference is malformed.
 * @param input - Untrusted batched append input.
 * @returns The detached scope, rows and checkpoint, or a closed failure.
 */
export function captureLocalBatchJournalAppendInput(input: unknown): Captured<
	Readonly<{
		scope: LiveJournalScope;
		rows: readonly Extract<LiveJournalPendingRow, { readonly sourceKind: "local-issued" }>[];
		expectedNativeImage?: Readonly<{ imageDigest: string; controlBytes: Uint8Array | null }>;
	}>
> {
	try {
		const hasExpected =
			typeof input === "object" &&
			input !== null &&
			getOwnPropertyDescriptor(input, "expectedNativeImage") !== undefined;
		const record = snapshotRecord(input, hasExpected ? ["expectedNativeImage", "rows", "scope"] : ["rows", "scope"]);
		if (record === undefined || !arrayIsArray(record.rows)) return failure("malformed-input");
		const lengthDescriptor = getOwnPropertyDescriptor(record.rows, "length");
		const length: unknown =
			lengthDescriptor !== undefined && "value" in lengthDescriptor ? lengthDescriptor.value : undefined;
		if (
			!isSafeIntegerBetween(length, 1, LIVE_JOURNAL_APPEND_BATCH_MAX_ROWS) ||
			ownKeys(record.rows).length !== (length as number) + 1
		)
			return failure("malformed-input");
		const rows: Extract<LiveJournalPendingRow, { readonly sourceKind: "local-issued" }>[] = [];
		let scope: LiveJournalScope | undefined;
		let expectedNativeImage: Readonly<{ imageDigest: string; controlBytes: Uint8Array | null }> | undefined;
		for (let index = 0; index < (length as number); index++) {
			const descriptor = getOwnPropertyDescriptor(record.rows, String(index));
			if (descriptor === undefined || !("value" in descriptor)) return failure("malformed-input");
			const row = snapshotRecord(descriptor.value, ["author", "authorSequence", "vertexDigest"]);
			if (row === undefined) return failure("malformed-input");
			let value: LiveJournalPendingRow;
			if (hasExpected) {
				const captured = captureSourceBoundJournalAppendInput({
					author: row.author,
					authorSequence: row.authorSequence,
					expectedNativeImage: record.expectedNativeImage,
					scope: record.scope,
					sourceKind: "local-issued",
					vertexDigest: row.vertexDigest,
				});
				if (!captured.ok) return captured;
				value = captured.value.row;
				expectedNativeImage ??= captured.value.expectedNativeImage;
			} else {
				const captured = captureLiveJournalInput("append", {
					author: row.author,
					authorSequence: row.authorSequence,
					scope: record.scope,
					sourceKind: "local-issued",
					vertexDigest: row.vertexDigest,
				}) as Captured<LiveJournalPendingRow>;
				if (!captured.ok) return captured;
				value = captured.value;
			}
			if (value.sourceKind !== "local-issued") return failure("malformed-input");
			if (
				rows.some(
					(prior) =>
						prior.vertexDigest === value.vertexDigest ||
						(prior.author === value.author && prior.authorSequence === value.authorSequence)
				)
			)
				return failure("malformed-input");
			scope ??= value.scope;
			rows.push(value);
		}
		if (scope === undefined || (hasExpected && expectedNativeImage === undefined)) return failure("malformed-input");
		return objectFreeze({
			ok: true,
			value: objectFreeze({
				scope,
				rows: objectFreeze(rows),
				...(expectedNativeImage === undefined ? {} : { expectedNativeImage }),
			}),
		});
	} catch {
		return failure("malformed-input");
	}
}
