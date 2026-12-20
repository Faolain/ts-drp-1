import { compareBytes, decodeCanonical, encodeCanonical } from "@ts-drp/canonical";
import {
	canonicalBytesResourceForSizing,
	canonicalPrimitiveResourceForSizing,
	canonicalRecordResourceForSizing,
	type CanonicalResourceFootprint,
	canonicalValueResourceForSizing,
} from "@ts-drp/canonical/resource";
import { readFileSync } from "node:fs";
import * as ts from "typescript";
import { describe, expect, it } from "vitest";

import { expectPresent } from "./helpers/expect-present.js";
import { prepareJournalOrdinaryFinishingCapacityProjection } from "../../live-journal/src/retirement.js";
import { LARGE_ROOM_MAINTENANCE_PROOF_BYTES } from "../src/internal/creator-capacity.js";
import { CREATOR_SETTLEMENT_RETAINED_FENCE_RESERVE } from "../src/internal/creator-source-custody.js";

// Execute the actual suffix/accepted-update bodies. Nominal proof, current
// currency and primitive width/evaluator laws are explicit controlled premises
// here, NOT crypto/native or full-envelope dominance evidence. The independent
// original constructor controls test the actual producer laws separately.
const text = readFileSync(new URL("../src/internal/creator-closed-rollback-data.ts", import.meta.url), "utf8");
const tree = ts.createSourceFile("original.ts", text, ts.ScriptTarget.Latest, true);
function declaration(name: string): string {
	const found = tree.statements.filter(
		(node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === name
	);
	if (found.length !== 1) throw Error(`missing actual owner:${name}:${found.length}`);
	return found[0].getText(tree).replace(/^export /u, "");
}
function actual<T>(names: readonly string[], name: string, bindings: Record<string, unknown>): T {
	const code = ts.transpileModule(`${names.map(declaration).join("\n")}\nreturn ${name};`, {
		compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
	}).outputText;
	return new Function("bindings", `const {${Object.keys(bindings).join(",")}}=bindings;\n${code}`)(bindings) as T;
}
const equal = (a: unknown, b: unknown): boolean => compareBytes(encodeCanonical(a), encodeCanonical(b)) === 0;
const resource = (value: unknown): CanonicalResourceFootprint =>
	canonicalValueResourceForSizing(value, 128, { maxBytes: 4194304, maxItems: 65536 }, "exact");
const anchor = "a".repeat(64),
	author = "b".repeat(64),
	digest = "c".repeat(64),
	scope = { objectId: "room", author };
const preimage = encodeCanonical({
	kind: "drp-vertex",
	protocolMajor: 3,
	objectId: "room",
	epoch: 2,
	anchor,
	author,
	authorSequence: 1,
	logicalTime: 17,
	dependencies: [anchor],
	operation: { action: "causalJoin" },
});
const derivative = encodeCanonical({
	kind: "drp-vertex",
	objectId: "room",
	epoch: 2,
	anchor,
	hash: digest,
	dependencies: [anchor],
	operation: { action: "causalJoin" },
});
type Frame = [string, unknown, Record<string, unknown>];
interface ProjectionIndex {
	project(): { whole: number; protected: number };
	projectAdmission(): { whole: number; protected: number };
	projectCurrentProtected(): { whole: number; protected: number };
	appendAccepted(raw: readonly Uint8Array[]): ProjectionIndex;
}
type RuntimeRequest = {
	maxAdditionalCurrentJournalRows: number;
	maxCurrentJournalRows: number;
	maxIssuerDescriptors: number;
	canonicalPreimageByteLength: number;
	canonicalEpochVertexByteLength: number;
	successorFencePreimageByteLength: number;
};
type JournalRequest = {
	maxAdditionalCurrentRows: number;
	canonicalPreimageByteLength: number;
	futureRows: object;
	actualCanonicalRows: Uint8Array[];
};
type IssuerRequest = {
	maxAdditionalCurrentIssued: number;
	rows: { issued: object[] };
	maxCanonicalPreimageByteLength: number;
};
type Call = ["runtime", RuntimeRequest] | ["journal", JournalRequest] | ["issuer", IssuerRequest];
interface SuffixSource {
	identity: object;
	journal: { canonicalRows: Uint8Array[] };
	capacity: {
		template: { ordinary: { sourceBasis: { maxRecoveryContentBytes: number } } };
		readiness?: {
			reader(): undefined;
			geometry: {
				acceptedCount: number;
				localIssuedCount: number;
				graphVersion: number;
				acceptedWitnessPayloadBytes: number;
				baseWitnessPayloadBytes: number;
				runtimeWidths: { project(input: RuntimeRequest): object };
			};
		};
	};
}
interface SuffixFacts {
	settlementCapacity?: { canonicalSuccessorFencePreimageByteLength: number };
	knownResourceTotals: { unknownEncodedBytes: number };
	current: {
		runtime: { graphVersion: number; kind: string };
		currentEpochVertexCount: number;
		nativeCounts: { currentJournalRows: number };
		currentSignedPreimageByteLengths: number[];
		candidate: { control: boolean };
	};
	proofFacts: {
		runtime: { readCapacityWidths(input: RuntimeRequest): object };
		capture: {
			nativeIssuance: { rows: { issued: object[]; outbox: object[] } };
			journal: { canonicalRows: Uint8Array[]; image: { rowCount: number }; control: null | { revision: number } };
			journalFrames: object[];
		};
	};
}
type SuffixResult = {
	capacity: {
		knownCarriers: Uint8Array[];
		unknownEncodedLengths: number[];
		fullFutureProofEnvelopeByteLengths: number[];
	};
};
function fixture(): {
	run(): SuffixResult | undefined;
	facts: SuffixFacts;
	source: SuffixSource;
	suffix: {
		additionalLocalVertices: number;
		graphVersion: number;
		applicationOperationCount: number;
		exactCanonicalApplicationOperationBytes: Uint8Array;
	};
	result: {
		capacity: {
			knownCarriers: Uint8Array<ArrayBuffer>[];
			unknownEncodedLengths: number[];
			fullFutureProofEnvelopeByteLengths: number[];
		};
		commit(): never;
	};
	calls: Call[];
	evaluated: ReadonlyMap<string, number>[];
	proof: { accounting: { maxBytes: number; chargedBytes: number } };
	excess(): void;
} {
	const owner = {
		projectByteLengths: (known: readonly Uint8Array[]): { whole: number } => ({
			whole: 10000 + known.reduce((n, raw) => n + raw.byteLength, 0),
		}),
		captureKnownProtectedMaterial: (): Uint8Array<ArrayBuffer>[] => [preimage.slice()],
	};
	const proof = { accounting: { maxBytes: 1310720, chargedBytes: 10000 } };
	const proofMaterialOwners = new WeakMap([[proof.accounting, owner]]);
	const index: ProjectionIndex = {
		project: (): { whole: number; protected: number } => ({ whole: 30000, protected: 20000 }),
		projectAdmission: (): { whole: number; protected: number } => ({ whole: 20000, protected: 20000 }),
		projectCurrentProtected: (): { whole: number; protected: number } => ({ whole: 20000, protected: 20000 }),
		appendAccepted: (_raw: readonly Uint8Array[]) => index,
	};
	const calls: Call[] = [],
		evaluated: ReadonlyMap<string, number>[] = [];
	const runtimeResult = (
		n: number
	): {
		currentClose: number;
		successorReserved: number;
		successorEntered: number;
		successorFinal: number;
		runtimeCensusOverheadShape: { [k: string]: { items: number; maxDepth: number } };
	} => ({
		currentClose: 2000 + n * 100,
		successorReserved: 1000,
		successorEntered: 1000,
		successorFinal: 1500,
		runtimeCensusOverheadShape: Object.fromEntries(
			["currentClose", "successorReserved", "successorEntered", "successorFinal"].map((phase) => [
				phase,
				{ items: 50 + n * 3, maxDepth: 5 },
			])
		),
	});
	const runtimeWidths = {
		...runtimeResult(1),
		project: (input: RuntimeRequest): ReturnType<typeof runtimeResult> => {
			calls.push(["runtime", input]);
			return runtimeResult(input.maxAdditionalCurrentJournalRows);
		},
	};
	const rows = {
		lineages: [{ ...scope, next: 1, exhausted: false }],
		issued: [] as object[],
		outbox: [] as object[],
		plans: [],
	};
	// ea4eb158: the header drain is read from the genuine journal projection,
	// which validates each row's own scope and journal sequence.
	const header = encodeCanonical([
		"scopes",
		["room", 2, anchor],
		{
			objectId: "room",
			epoch: 2,
			anchorDigest: anchor,
			nextJournalSequence: 1,
			exactCanonicalParametersCarrierBytes: encodeCanonical({ version: 1 }),
		},
	]);
	const oldReceived = encodeCanonical([
		"acceptedEntries",
		["room", 2, anchor, 0],
		{
			objectId: "room",
			epoch: 2,
			anchorDigest: anchor,
			journalSequence: 0,
			sourceKind: "received",
			vertexDigest: digest,
			exactCanonicalPreimageBytes: new Uint8Array(4096),
			detachedSignature: new Uint8Array(64),
		},
	]);
	const journal = {
		canonicalRows: [header, oldReceived],
		image: { rowCount: 1, scopeCount: 1, byteCharge: 4200, imageDigest: digest },
		control: null,
	};
	const reader = (): undefined => undefined,
		identity = {},
		profile = {
			kind: "ordinary-resource-program",
			preparedMaterial: true,
			sourceIdentity: identity,
			sourceBasis: {
				recoveryScopes: 0,
				recoveryContentBytes: 0,
				retiredSnapshotCount: 0,
				retiredSnapshotContentBytes: 0,
				maxRecoveryScopes: 8,
				maxRecoveryContentBytes: 1000000,
			},
			preparedParameters: [],
			program: {},
			firstStageThroughNode: 1,
			journalScopeKeys: [JSON.stringify(["room", 2, anchor])],
		};
	const source = {
		identity,
		nativeIssuance: { rows, control: null },
		journal,
		inventoryBytes: encodeCanonical({
			scopes: [],
			owner: {
				recoveryScopes: 0,
				recoveryContentBytes: 0,
				limits: { maxRecoveryScopes: 8, maxRecoveryContentBytes: 1000000 },
			},
		}),
		maintenanceResourceFacts: { snapshotScopesRetiring: [] },
		capacity: {
			template: { kind: "creator-finishing-source-programs-1", ordinary: profile },
			material: index,
			readiness: {
				reader,
				sourceIdentity: identity,
				geometry: {
					graphVersion: 3,
					baseGraphCount: 2,
					basePreimageCount: 1,
					baseWitnessPayloadBytes: 4100,
					acceptedWitnessPayloadBytes: 0,
					acceptedCount: 0,
					localIssuedCount: 0,
					runtimeWidths,
					journalObservationFields: {
						control: resource(null),
						image: resource(journal.image),
						canonicalRows: resource(journal.canonicalRows),
					},
					journalContextControlWidth: 0,
				},
			},
		},
	};
	const current = {
		runtime: {
			kind: "pending-local-issuance",
			objectId: "room",
			epoch: 2,
			anchorDigest: anchor,
			profileId: "creator-trusted-settlement-v1",
			issuanceScope: scope,
			graphVersion: 3,
			epochBytes: 10000,
		},
		parameters: { maxEpochVertices: 8192, maxEpochBytes: 8388608 },
		currentEpochVertexCount: 2,
		nativeCounts: { currentJournalRows: 1 },
		currentSignedPreimageByteLengths: [4000],
		successorFenceCount: 1,
		candidate: {
			control: true,
			exactCanonicalEpochVertexBytes: derivative,
			exactCanonicalOperationBytes: encodeCanonical({ action: "causalJoin" }),
		},
	};
	const facts = {
		sourceFacts: source,
		current,
		applicationResource: { value: resource({ blocks: [] }) },
		settlementCapacity: {
			successorFenceCount: 1,
			canonicalSuccessorFencePreimageByteLength: 1900,
			nativeControlRevisionDelta: 7,
		},
		knownResourceTotals: { knownBytes: 10000, protectedBytes: 5000, unknownEncodedBytes: 0 },
		proofFacts: {
			capture: {
				nativeIssuance: { rows: structuredClone(rows), control: null },
				journal: structuredClone(journal),
				journalFrames: [] as object[],
				snapshot: { image: { chunkCount: 0 } },
			},
			runtime: {
				readCapacityLeafWidths: (): {
					canonicalPreimageByteLength: number;
					canonicalEpochVertexByteLength: number;
				} => ({ canonicalPreimageByteLength: 8334, canonicalEpochVertexByteLength: 8192 }),
				readCapacityWidths: (input: RuntimeRequest): ReturnType<typeof runtimeResult> => {
					calls.push(["runtime", input]);
					return runtimeResult(input.maxAdditionalCurrentJournalRows ?? 1);
				},
			},
		},
	};
	const suffix = {
		additionalLocalVertices: 4,
		graphVersion: 3,
		applicationOperationCount: 1,
		exactCanonicalApplicationOperationBytes: encodeCanonical({ action: "placeBlock", id: "block", x: 4, y: 2 }),
	};
	const options = { reader },
		result = {
			capacity: {
				knownCarriers: [preimage.slice()],
				unknownEncodedLengths: [123, 456],
				fullFutureProofEnvelopeByteLengths: [100000, 200000, 300000, 400000],
			},
			commit: (): never => {
				throw Error("not committed by pure preflight");
			},
		};
	let excessM = false;
	const evaluate = (
		_program: unknown,
		parameters: ReadonlyMap<string, number>,
		through?: number
	): Map<string, number> => {
		evaluated.push(new Map(parameters));
		return new Map([
			["artifacts.chunkCount", 1],
			["artifacts.payload.bytes", 4096],
			["artifacts.manifest.bytes", 256],
			["artifacts.anchor.bytes", 1024],
			["membership.bytes", 2048],
			...[0, 1, 2, 3].map(
				(n) => [`envelope.${n}`, excessM && through === undefined ? 4194305 : 500000 + n * 1000] as [string, number]
			),
		]);
	};
	const preflight = actual<(...args: unknown[]) => SuffixResult | undefined>(
		[
			"creatorOrdinaryJournalDescriptorGroupsForSizing",
			"creatorOrdinaryJournalScopeCollectibleForSizing",
			"creatorOrdinaryResourceNativeCapacityForSizing",
			"creatorOrdinaryJournalRawSupplementForSizing",
			"creatorOrdinarySuffixCapacityForSizing",
			// 974f78d0/3a28ab80: the original retained-fence reserve helpers.
			"settlementAdoptionReserveFences",
			"settlementAdoptionReserveProtections",
		],
		"creatorOrdinarySuffixCapacityForSizing",
		{
			CREATOR_SETTLEMENT_RETAINED_FENCE_RESERVE,
			// 1515daab: source custody geometry is a controlled premise here (no custody
			// alternative), as in creator-ordinary-readiness-producer.test.ts.
			creatorSourceCustodyGeometryForSizing: () => undefined,
			// ea4eb158: header drain comes from the genuine journal projection.
			prepareJournalOrdinaryFinishingCapacityProjection,
			decodeCanonical,
			compareBytes,
			canonicalBytesResourceForSizing,
			canonicalPrimitiveResourceForSizing,
			canonicalRecordResourceForSizing,
			creatorOrdinarySizingRecord: (value: unknown) =>
				value !== null && typeof value === "object" && !Array.isArray(value),
			creatorOrdinarySizingRecordValue: decodeCanonical,
			closedRetirementEqual: equal,
			record: decodeCanonical,
			settlementProfileFor: () => "v1",
			CREATOR_MAINTENANCE_PROOF_MAX_BYTES: 4194304,
			CREATOR_ORDINARY_PROOF_MAX_BYTES: 1310720,
			LARGE_ROOM_MAINTENANCE_PROOF_BYTES,
			maintenanceProofLimit: (): number => 4194304,
			LIVE_JOURNAL_RETIREMENT_LIMITS: { maxRows: 8192 },
			// The close's per-carrier encode cap (CLOSED_RETIREMENT_BYTES, AHE maxUnionBytes).
			CLOSED_RETIREMENT_BYTES: { maxBytes: 786_432, maxItems: 65_536, maxDepth: 128 },
			maintenanceWidthSum: (parts: readonly number[]) => {
				const n = parts.reduce((a, b) => a + b, 0);
				if (n > 4194304) throw Error("finite arithmetic");
				return n;
			},
			creatorOrdinaryPreimageResourceGeometryForSizing: ({
				canonicalOperationByteLength: n,
			}: {
				canonicalOperationByteLength: number;
			}) => ({
				canonicalPreimageByteLength: Math.max(512, n) + 1536,
				canonicalEpochVertexByteLength: Math.max(512, n) + 1400,
			}),
			evaluateCreatorNoneResourceProgramForSizing: evaluate,
			proofMaterialOwners,
			creatorOrdinaryNativeJournalFrames: () => {
				throw Error("validated held frames must be reused");
			},
			creatorOrdinaryAssertCounterHorizon: (control: { revision: number } | null, delta: number) => {
				if (control !== null && control.revision > Number.MAX_SAFE_INTEGER - delta) throw Error("counter");
			},
			snapshotQuarantineContract: { recoveryContentBytes: (a: number, b: number) => a + b },
			snapshotRetirementContract: { maxChunks: 256 },
			journalOrdinarySchemaFinishingCapacityWidths: (input: JournalRequest) => {
				calls.push(["journal", input]);
				return {
					additionalFrameByteLength: 9000,
					newHeaderFrame: { byteLength: 2000 },
					rowCount: 1 + input.maxAdditionalCurrentRows + 1,
					scopeCount: 2,
					canonicalRowByteLengthsTotal: 5000 + input.maxAdditionalCurrentRows * 9000,
					canonicalRows: {
						byteLength: 5000 + input.maxAdditionalCurrentRows * 9000,
						items: 10 + input.maxAdditionalCurrentRows * 2,
						maxDepth: 1,
					},
					successorFenceFrameByteLength: 9000,
				};
			},
			issuanceOrdinaryFinishingCapacityWidths: (input: IssuerRequest) => {
				calls.push(["issuer", input]);
				const phase = { nativeCensusBytes: 1000 + input.maxAdditionalCurrentIssued * 9000 };
				return {
					ordinaryPending: phase,
					ordinaryFinal: phase,
					nativeImageByteLength: 1000,
					nativeImageShape: { items: 30, maxDepth: 5 },
				};
			},
			creatorOrdinaryFutureNativeResourceForSizing: () => ({
				rows: { byteLength: 5000, items: 50, maxDepth: 5 },
				unionRows: { byteLength: 4000, items: 40, maxDepth: 5 },
				futureLeaf: 9000,
			}),
			creatorOrdinaryFinishingLifetimeMaterialForSizing: () => ({
				currentTurnover: 20000,
				closeAdopt: 30000,
				successorJob: 20000,
				serial: 20000,
				cold: 20000,
			}),
		}
	);
	return {
		run: (): SuffixResult | undefined => {
			// Controlled acquisition premise: each call has its own freshly captured
			// native correspondence; the numerical owner must not decode it again.
			facts.proofFacts.capture.journalFrames = facts.proofFacts.capture.journal.canonicalRows.map((raw: Uint8Array) => {
				const frame = decodeCanonical(raw) as Frame;
				return { raw, frame, key: frame[1], row: frame[2] };
			});
			return preflight(facts, proof, preimage, result, suffix, options);
		},
		facts,
		source,
		suffix,
		result,
		calls,
		evaluated,
		proof,
		excess: (): void => {
			excessM = true;
		},
	};
}

describe("same-proof first-genuine-join resource preflight", () => {
	it("reuses source-bound pool geometry only under exact source identity and retains dynamic exhaustion", () => {
		const f = fixture();
		Object.defineProperty(f.source, "inventoryBytes", {
			get() {
				throw Error("boundary-owned inventory must not be reparsed");
			},
		});
		expect(f.run()).toBeDefined();
		f.source.identity = {};
		expect(f.run()).toBeUndefined();
		const exhausted = fixture();
		exhausted.source.capacity.template.ordinary.sourceBasis.maxRecoveryContentBytes = 1;
		expect(exhausted.run()).toBeUndefined();
		expect(exhausted.proof.accounting.chargedBytes).toBe(10000);
	});
	it("covers the whole requested suffix without spending I or changing the real first candidate", () => {
		const f = fixture(),
			before = encodeCanonical(f.result.capacity),
			result = expectPresent(f.run());
		expect(result).toBeDefined();
		expect(f.proof.accounting.chargedBytes).toBe(10000);
		expect(result.capacity.unknownEncodedLengths).toBe(f.result.capacity.unknownEncodedLengths);
		expect(result.capacity.knownCarriers.at(-1)).toEqual(f.suffix.exactCanonicalApplicationOperationBytes);
		expect(result.capacity.knownCarriers.at(-1)).not.toBe(f.suffix.exactCanonicalApplicationOperationBytes);
		expect(encodeCanonical(f.result.capacity)).toEqual(before);
		expect(expectPresent(f.calls.find((call) => call[0] === "journal"))[1].maxAdditionalCurrentRows).toBe(4);
		expect(expectPresent(f.calls.find((call) => call[0] === "issuer"))[1].maxAdditionalCurrentIssued).toBe(4);
		expect(expectPresent(f.calls.find((call) => call[0] === "runtime"))[1].maxAdditionalCurrentJournalRows).toBe(4);
		const evaluated = expectPresent(f.evaluated.at(-1));
		expect(evaluated.get("witness.count")).toBe(5);
		expect(evaluated.get("graph.count")).toBe(5);
		expect(result.capacity.fullFutureProofEnvelopeByteLengths).toEqual([500000, 501000, 502000, 503000]);
	});
	it("uses the fresh heterogeneous accepted prefix and rectangularizes only the genuinely future suffix", () => {
		const f = fixture(),
			capture = f.facts.proofFacts.capture,
			state = expectPresent(f.source.capacity.readiness).geometry;
		const acceptedPreimage = encodeCanonical({ operation: { action: "small" } }),
			signature = new Uint8Array(64),
			issued = {
				...scope,
				authorSequence: 1,
				digest: new Uint8Array(32),
				canonicalPreimageBytes: acceptedPreimage,
				signature,
			};
		capture.nativeIssuance.rows.issued.push(issued);
		capture.nativeIssuance.rows.outbox.push({
			...scope,
			authorSequence: 1,
			digest: issued.digest,
			publishState: "pending",
		});
		for (let index = 1; index <= 3; index++)
			capture.journal.canonicalRows.push(
				encodeCanonical([
					"acceptedEntries",
					["room", 2, anchor, index],
					{
						objectId: "room",
						epoch: 2,
						anchorDigest: anchor,
						journalSequence: index,
						...(index === 1
							? { sourceKind: "local-issued", vertexDigest: digest, localAuthor: author, localAuthorSequence: 1 }
							: {
									sourceKind: "received",
									vertexDigest: String(index).repeat(64),
									exactCanonicalPreimageBytes: acceptedPreimage,
									detachedSignature: signature,
								}),
					},
				])
			);
		capture.journal.image.rowCount = 4;
		state.acceptedCount = 3;
		state.localIssuedCount = 1;
		state.graphVersion = 6;
		state.acceptedWitnessPayloadBytes = 3 * canonicalBytesResourceForSizing(acceptedPreimage.byteLength).byteLength;
		f.facts.current.runtime.graphVersion = 6;
		f.suffix.graphVersion = 6;
		f.facts.current.currentEpochVertexCount = 5;
		f.facts.current.nativeCounts.currentJournalRows = 4;
		f.facts.current.currentSignedPreimageByteLengths.push(...Array(3).fill(acceptedPreimage.byteLength));
		state.runtimeWidths.project = (): never => {
			throw Error("obsolete boundary geometry must not be used");
		};
		const exactBefore = capture.journal.canonicalRows.map((raw: Uint8Array) => raw.slice()),
			result = expectPresent(f.run());
		expect(result).toBeDefined();
		expect(f.proof.accounting.chargedBytes).toBe(10000);
		const runtime = expectPresent(f.calls.find((call) => call[0] === "runtime"))[1],
			issuer = expectPresent(f.calls.find((call) => call[0] === "issuer"))[1],
			journal = expectPresent(f.calls.find((call) => call[0] === "journal"))[1];
		expect(runtime.maxCurrentJournalRows).toBe(4);
		expect(runtime.maxAdditionalCurrentJournalRows).toBe(4);
		expect(runtime.maxIssuerDescriptors).toBe(4); // One actual outbox plus N-1; wrapper contributes its final descriptor.
		expect(runtime.canonicalPreimageByteLength).toBe(2048); // NEW join/APP rectangle, not the retained 8334-byte historical PRE.
		expect(runtime.canonicalEpochVertexByteLength).toBe(1912);
		expect(runtime.successorFencePreimageByteLength).toBe(1900); // Separate genuine producer fact, not a historical floor.
		expect(issuer.maxCanonicalPreimageByteLength).toBe(2048);
		expect(journal.canonicalPreimageByteLength).toBe(2048);
		expect(journal.futureRows).toEqual({ localCount: 4, receivedCount: 0, receivedPreimageBytes: 0 });
		expect(issuer.rows).toBe(capture.nativeIssuance.rows);
		expect(issuer.rows.issued).toEqual([issued]);
		expect(issuer.maxAdditionalCurrentIssued).toBe(4);
		expect(journal.actualCanonicalRows).toBe(capture.journal.canonicalRows);
		expect(journal.maxAdditionalCurrentRows).toBe(4);
		expect(journal.actualCanonicalRows).toEqual(exactBefore);
		expect(f.source.journal.canonicalRows).toHaveLength(2);
		// One actual local + four future + successor fence, plus (974f78d0/3a28ab80)
		// the one retained-fence reserve protection beyond that fence.
		const evaluated = expectPresent(f.evaluated.at(-1));
		expect(evaluated.get("issued.count")).toBe(7);
		expect(evaluated.get("witness.payloadSum")).toBe(
			state.baseWitnessPayloadBytes +
				state.acceptedWitnessPayloadBytes +
				4 * canonicalBytesResourceForSizing(2048).byteLength
		);
		expect(evaluated.get("journal.group.0.receivedPayloadSum")).toBe(
			exactBefore
				.slice(1)
				.filter((raw: Uint8Array) => (decodeCanonical(raw) as Frame)[2].sourceKind === "received")
				.reduce((sum: number, raw: Uint8Array) => sum + canonicalBytesResourceForSizing(raw.byteLength).byteLength, 0)
		);
		expect(evaluated.get("journal.group.0.receivedCount")).toBe(3); // Existing received frames remain; this suffix is wholly owner-local.
		expect(evaluated.get("journal.group.0.count")).toBe(8); // Four actual rows plus every future local row.
		expect(evaluated.get("journal.group.0.pageCount")).toBe(0); // Actual mixed prefix, not the future maximum, excludes paging.
		expect(result.capacity.unknownEncodedLengths).toBe(f.result.capacity.unknownEncodedLengths);
	});
	it("retains the all-local paging branch and full suffix obligations without inventing received frames", () => {
		const f = fixture();
		const frame = decodeCanonical(f.facts.proofFacts.capture.journal.canonicalRows[1]) as Frame;
		frame[2] = {
			objectId: "room",
			epoch: 2,
			anchorDigest: anchor,
			journalSequence: 0,
			sourceKind: "local-issued",
			vertexDigest: digest,
			localAuthor: author,
			localAuthorSequence: 1,
		};
		const raw = encodeCanonical(frame);
		f.facts.proofFacts.capture.journal.canonicalRows[1] = raw;
		f.source.journal.canonicalRows[1] = raw.slice();
		const result = expectPresent(f.run());
		expect(result).toBeDefined();
		const evaluated = expectPresent(f.evaluated.at(-1));
		expect(evaluated.get("journal.group.0.count")).toBe(5);
		expect(evaluated.get("journal.group.0.receivedCount")).toBe(0);
		expect(evaluated.get("journal.group.0.receivedPayloadSum")).toBe(0);
		expect(evaluated.get("journal.group.0.pageCount")).toBe(5);
		expect(evaluated.get("witness.count")).toBe(5);
		// Four local rows plus the separate successor fence, plus the one
		// retained-fence reserve protection (974f78d0/3a28ab80).
		expect(evaluated.get("issued.count")).toBe(6);
		expect(result.capacity.unknownEncodedLengths).toBe(f.result.capacity.unknownEncodedLengths);
		expect(f.proof.accounting.chargedBytes).toBe(10000);
	});
	it("retains a larger genuine fence bound and refuses missing settlement DATA without spending I", () => {
		const f = fixture();
		expectPresent(f.facts.settlementCapacity).canonicalSuccessorFencePreimageByteLength = 8192;
		expect(f.run()).toBeDefined();
		const runtime = expectPresent(f.calls.find((call) => call[0] === "runtime"))[1],
			issuer = expectPresent(f.calls.find((call) => call[0] === "issuer"))[1];
		expect(runtime.successorFencePreimageByteLength).toBe(8192);
		expect(runtime.canonicalPreimageByteLength).toBe(8192);
		expect(issuer.maxCanonicalPreimageByteLength).toBe(8192);
		expect(f.proof.accounting.chargedBytes).toBe(10000);
		const absent = fixture();
		absent.facts.settlementCapacity = undefined;
		expect(absent.run()).toBeUndefined();
		expect(absent.calls).toEqual([]);
		expect(absent.proof.accounting.chargedBytes).toBe(10000);
	});
	it("refuses stale/unqualified/unseen native work before a suffix can receive a resource result", () => {
		for (const change of [
			(f: ReturnType<typeof fixture>): void => {
				f.source.capacity.readiness = undefined;
			},
			(f: ReturnType<typeof fixture>): void => {
				f.facts.current.runtime.kind = "received-append";
			},
			(f: ReturnType<typeof fixture>): void => {
				f.suffix.graphVersion++;
			},
			(f: ReturnType<typeof fixture>): void => {
				f.facts.current.candidate.control = false;
			},
			(f: ReturnType<typeof fixture>): void => {
				f.facts.current.currentEpochVertexCount++;
			},
			(f: ReturnType<typeof fixture>): void => {
				f.facts.proofFacts.capture.nativeIssuance.rows.issued.push({ unseen: true });
			},
			(f: ReturnType<typeof fixture>): void => {
				f.facts.proofFacts.capture.journal.image.rowCount++;
			},
			(f: ReturnType<typeof fixture>): void => {
				f.facts.proofFacts.runtime.readCapacityWidths = (): never => {
					throw Error("fresh geometry unavailable");
				};
			},
			(f: ReturnType<typeof fixture>): void => {
				f.suffix.additionalLocalVertices = 0;
			},
		]) {
			const f = fixture();
			change(f);
			expect(f.run()).toBeUndefined();
			expect(f.proof.accounting.chargedBytes).toBe(10000);
		}
	});
	it("preserves future-M, current/prior UNKNOWN, original clock/header counters and operation codec refusals", () => {
		const m = fixture();
		m.excess();
		expect(m.run()).toBeUndefined();
		const unknown = fixture();
		unknown.facts.knownResourceTotals.unknownEncodedBytes = 1310720;
		expect(unknown.run()).toBeUndefined();
		const counter = fixture();
		counter.facts.proofFacts.capture.journal.control = { revision: Number.MAX_SAFE_INTEGER - 1 };
		expect(counter.run()).toBeUndefined();
		for (const operation of [
			new Uint8Array([255]),
			encodeCanonical({ payload: "x".repeat(65537) }),
			encodeCanonical(Array.from({ length: 1025 }, () => 0)),
		]) {
			const f = fixture();
			f.suffix.exactCanonicalApplicationOperationBytes = operation;
			expect(f.run()).toBeUndefined();
		}
	});
	it("charges observedNativeCensusBytes + nativeUnknown instead of double-charging post-close custody plans", () => {
		// Simulate 64-writer causalJoin suffix where nativeUnknown includes ~133 KB of hypothetical
		// post-close sourceCustody plan growth that cannot appear in live SQLite rows.plans during
		// the same-epoch suffix: observedNativeCensusBytes + nativeUnknown fits 1.25 MiB while
		// 2 * nativeUnknown would falsely reject.
		const observed = 50_000,
			fullWithCustody = 200_000;
		const make = (
			observedNativeCensusBytes: number
		): { res: SuffixResult | undefined; evaluated: ReadonlyMap<string, number>[] } => {
			const f = fixture();
			f.facts.knownResourceTotals.unknownEncodedBytes = 1_310_720 - (observed + fullWithCustody + 90_000);
			const preflight = actual<(...args: unknown[]) => SuffixResult | undefined>(
				[
					"creatorOrdinaryJournalDescriptorGroupsForSizing",
					"creatorOrdinaryJournalScopeCollectibleForSizing",
					"creatorOrdinaryResourceNativeCapacityForSizing",
					"creatorOrdinaryJournalRawSupplementForSizing",
					"creatorOrdinarySuffixCapacityForSizing",
					"settlementAdoptionReserveFences",
					"settlementAdoptionReserveProtections",
				],
				"creatorOrdinarySuffixCapacityForSizing",
				{
					CREATOR_SETTLEMENT_RETAINED_FENCE_RESERVE,
					creatorSourceCustodyGeometryForSizing: () => undefined,
					prepareJournalOrdinaryFinishingCapacityProjection,
					decodeCanonical,
					compareBytes,
					canonicalBytesResourceForSizing,
					canonicalPrimitiveResourceForSizing,
					canonicalRecordResourceForSizing,
					creatorOrdinarySizingRecord: (value: unknown) =>
						value !== null && typeof value === "object" && !Array.isArray(value),
					creatorOrdinarySizingRecordValue: decodeCanonical,
					closedRetirementEqual: equal,
					record: decodeCanonical,
					settlementProfileFor: () => "v1",
					CREATOR_MAINTENANCE_PROOF_MAX_BYTES: 4194304,
					CREATOR_ORDINARY_PROOF_MAX_BYTES: 1310720,
					LARGE_ROOM_MAINTENANCE_PROOF_BYTES,
					maintenanceProofLimit: (): number => 4194304,
					LIVE_JOURNAL_RETIREMENT_LIMITS: { maxRows: 8192 },
					CLOSED_RETIREMENT_BYTES: { maxBytes: 786_432, maxItems: 65_536, maxDepth: 128 },
					maintenanceWidthSum: (parts: readonly number[]) => {
						const n = parts.reduce((a, b) => a + b, 0);
						if (n > 4194304) throw Error("finite arithmetic");
						return n;
					},
					creatorOrdinaryPreimageResourceGeometryForSizing: ({
						canonicalOperationByteLength: n,
					}: {
						canonicalOperationByteLength: number;
					}) => ({
						canonicalPreimageByteLength: Math.max(512, n) + 1536,
						canonicalEpochVertexByteLength: Math.max(512, n) + 1400,
					}),
					evaluateCreatorNoneResourceProgramForSizing: (_p: unknown, params: ReadonlyMap<string, number>) => {
						f.evaluated.push(new Map(params));
						return new Map([
							["artifacts.chunkCount", 1],
							["artifacts.payload.bytes", 4096],
							["artifacts.manifest.bytes", 256],
							["artifacts.anchor.bytes", 1024],
							["membership.bytes", 2048],
							...[0, 1, 2, 3].map((n) => [`envelope.${n}`, 500000] as [string, number]),
						]);
					},
					proofMaterialOwners: new WeakMap([
						[
							f.proof.accounting,
							{
								projectByteLengths: (known: readonly Uint8Array[]): { whole: number } => ({
									whole: 10000 + known.reduce((n, raw) => n + raw.byteLength, 0),
								}),
							},
						],
					]),
					creatorOrdinaryNativeJournalFrames: () => {
						throw Error("validated held frames must be reused");
					},
					creatorOrdinaryAssertCounterHorizon: () => undefined,
					snapshotQuarantineContract: { recoveryContentBytes: (a: number, b: number) => a + b },
					snapshotRetirementContract: { maxChunks: 256 },
					journalOrdinarySchemaFinishingCapacityWidths: () => ({
						additionalFrameByteLength: 9000,
						newHeaderFrame: { byteLength: 2000 },
						rowCount: 6,
						scopeCount: 2,
						canonicalRowByteLengthsTotal: 41000,
						canonicalRows: { byteLength: 41000, items: 18, maxDepth: 1 },
						successorFenceFrameByteLength: 9000,
					}),
					issuanceOrdinaryFinishingCapacityWidths: () => ({
						ordinaryPending: { nativeCensusBytes: fullWithCustody },
						ordinaryFinal: { nativeCensusBytes: fullWithCustody },
						observedNativeCensusBytes,
						nativeImageByteLength: 1000,
						nativeImageShape: { items: 30, maxDepth: 5 },
					}),
					creatorOrdinaryFutureNativeResourceForSizing: () => ({
						rows: { byteLength: 5000, items: 50, maxDepth: 5 },
						unionRows: { byteLength: 4000, items: 40, maxDepth: 5 },
						futureLeaf: 9000,
					}),
					creatorOrdinaryFinishingLifetimeMaterialForSizing: () => ({
						currentTurnover: 20000,
						closeAdopt: 30000,
						successorJob: 20000,
						serial: 20000,
						cold: 20000,
					}),
				}
			);
			f.facts.proofFacts.capture.journalFrames = f.facts.proofFacts.capture.journal.canonicalRows.map(
				(raw: Uint8Array) => {
					const frame = decodeCanonical(raw) as Frame;
					return { raw, frame, key: frame[1], row: frame[2] };
				}
			);
			return {
				res: preflight(f.facts, f.proof, preimage, f.result, f.suffix, {
					reader: expectPresent(f.source.capacity.readiness).reader,
				}),
				evaluated: f.evaluated,
			};
		};
		const tighter = make(observed);
		expect(tighter.res).toBeDefined();
		// Prospective ordinary.nativeUnknown still carries the full custody width.
		expect(expectPresent(tighter.evaluated.at(-1)).get("ordinary.nativeUnknown")).toBe(fullWithCustody);
		// If observed live rows actually equal fullWithCustody, projectedI exceeds 1.25 MiB and refuses.
		expect(make(fullWithCustody).res).toBeUndefined();
	});
});
