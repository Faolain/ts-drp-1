import "./helpers/yield-between-tests.js";
import { compareBytes, decodeCanonical, encodeCanonical } from "@ts-drp/canonical";
import type { DurableIssueScope } from "@ts-drp/issuance-store";
import { settlementProfileFor } from "@ts-drp/protocol-v3/settlement-profile";
import { readFileSync } from "node:fs";
import * as ts from "typescript";
import { describe, expect, it } from "vitest";

import { expectPresent } from "./helpers/expect-present.js";
import { withExactStandIns } from "../../../tests/fixtures/shared/exact-stand-ins.js";

// Execute the changed original bodies, with explicitly controlled authenticated
// membership/native verifier boundaries. These tests do not mint capabilities or
// claim cryptographic/native evidence; the original prefix/factory tests do so.
const rollback = readFileSync(new URL("../src/internal/creator-closed-rollback-data.ts", import.meta.url), "utf8");
const live = readFileSync(new URL("../src/v3-live.ts", import.meta.url), "utf8");
const runtime = readFileSync(new URL("../src/internal/runtime-reclamation.ts", import.meta.url), "utf8");
const sourceTrees = new Map<string, ts.SourceFile>();
const declarationCache = new Map<string, Map<string, string>>();
const transpiledBodies = new Map<string, string>();
let sourceParseCount = 0;
function sourceTree(source: string): ts.SourceFile {
	let tree = sourceTrees.get(source);
	if (tree === undefined) {
		tree = ts.createSourceFile("original.ts", source, ts.ScriptTarget.Latest, true);
		sourceTrees.set(source, tree);
		sourceParseCount += 1;
	}
	return tree;
}
function declaration(source: string, name: string): string {
	let byName = declarationCache.get(source);
	if (byName === undefined) {
		byName = new Map();
		declarationCache.set(source, byName);
	}
	const cached = byName.get(name);
	if (cached !== undefined) return cached;
	const tree = sourceTree(source);
	const node = tree.statements.find(
		(item): item is ts.FunctionDeclaration => ts.isFunctionDeclaration(item) && item.name?.text === name
	);
	if (!node) throw new Error(`missing original body: ${name}`);
	const text = node.getText(tree).replace(/^export /, "");
	byName.set(name, text);
	return text;
}
function execute<T>(body: string, bindings: Record<string, unknown>): T {
	let js = transpiledBodies.get(body);
	if (js === undefined) {
		js = ts.transpileModule(body, {
			compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
		}).outputText;
		transpiledBodies.set(body, js);
	}
	return new Function("bindings", `const {${Object.keys(withExactStandIns(bindings)).join(",")}}=bindings;\n${js}`)(
		withExactStandIns(bindings)
	) as T;
}
type Effect = { exactCanonicalEpochVertexBytes: Uint8Array; exactCanonicalPreimageBytes: Uint8Array };
type Preimage = Record<string, unknown> & {
	author: string;
	authorSequence: number;
	settlementSource: { sourceSignature: Uint8Array; fromIntent: number };
};
type Application = {
	material: {
		currentOperations: unknown[];
		protectedOperations: unknown[];
		recoveryOperations: { bytes: Uint8Array }[];
	};
};
type Capture = {
	currentSignedPreimagesHaveSettlementSource: boolean;
	currentJournalMaximumAuthorByteLength: number;
	effects: Effect[];
	completedNative: { preimage: Uint8Array }[];
};
const record = (bytes: Uint8Array): Preimage => decodeCanonical(bytes) as Preimage;
const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => compareBytes(a, b) === 0;
const hex = (value: string): Uint8Array<ArrayBuffer> => Uint8Array.from(Buffer.from(value, "hex"));
const equal = (a: unknown, b: unknown): boolean => sameBytes(encodeCanonical(a), encodeCanonical(b));
const fields = execute<(input: object) => object>(
	`${declaration(runtime, "creatorAuthenticatedEpochVertexFields")}\nreturn creatorAuthenticatedEpochVertexFields;`,
	{}
);
const effect = execute<(value: ReturnType<typeof row>) => Effect | undefined>(
	`${declaration(rollback, "creatorOrdinaryClosedApplicationEffectForSizing")}\nreturn creatorOrdinaryClosedApplicationEffectForSizing;`,
	{
		record,
		settlementProfileFor,
		encodeCanonical,
		creatorAuthenticatedEpochVertexFields: fields,
	}
);
function row(
	sequence = 3,
	source = true
): {
	scope: { objectId: string; epoch: number; anchorDigest: string };
	sourceKind: string;
	vertexData: Preimage;
	journalSequence: number;
	vertexDigest: string;
	author: string;
	authorSequence: number;
	profileId: string;
	exactCanonicalNativeFrameBytes: Uint8Array;
	exactCanonicalPreimageBytes: Uint8Array;
	detachedSignature: Uint8Array<ArrayBuffer>;
} {
	const scope = { objectId: "room", epoch: 2, anchorDigest: "a".repeat(64) },
		author = "b".repeat(64),
		digest = String(sequence).repeat(64);
	const preimage = encodeCanonical({
		kind: "drp-vertex",
		protocolMajor: 3,
		objectId: scope.objectId,
		epoch: scope.epoch,
		anchor: scope.anchorDigest,
		author,
		authorSequence: sequence,
		logicalTime: sequence + 1,
		dependencies: [scope.anchorDigest],
		operation: { action: "placeBlock", bytes: Uint8Array.of(sequence) },
		...(source
			? {
					settlementSource: {
						sourceObjectId: "room",
						sourceAuthor: author,
						sourceSequence: 2,
						sourcePreimage: Uint8Array.of(1),
						sourceSignature: new Uint8Array(64),
					},
				}
			: {}),
	});
	const signature = new Uint8Array(64).fill(sequence);
	const nativeFrame = encodeCanonical([
		"acceptedEntries",
		[scope.objectId, scope.epoch, scope.anchorDigest, 0],
		{ sourceKind: "local-issued", vertexDigest: digest, localAuthor: author, localAuthorSequence: sequence },
	]);
	return {
		scope,
		sourceKind: "local-issued",
		vertexData: record(preimage),
		journalSequence: 0,
		vertexDigest: digest,
		author,
		authorSequence: sequence,
		profileId: "creator-trusted-settlement-v1",
		exactCanonicalNativeFrameBytes: nativeFrame,
		exactCanonicalPreimageBytes: preimage,
		detachedSignature: signature,
	};
}
type ApplicationFacts = {
	frame: { accounting: object; input: { capturedCatalog: object } };
	sourceFacts: {
		catalogDigest: string;
		blobs: never[];
		applicationControls: never[];
		applicationJournalRows: ReturnType<typeof row>[];
		sourceLinkedApplicationEffects: Effect[];
	};
	current: {
		runtime: { objectId: string };
		blueprint: {
			blueprintDigest: string;
			catalog: {
				artifactId: string;
				artifactDigest: string;
				catalogDigest: string;
				runtimeProfile: string;
				exactArtifactBytes: Uint8Array;
				canonicalBlueprintPackageBytes: Uint8Array;
			};
			exactCanonicalBaseStateBytes: Uint8Array;
			maxApplicationStateBytes: number;
			maxDepth: number;
			maxItems: number;
		};
		applicationControls: never[];
		sourceLinkedApplicationEffects: Effect[];
		currentApplicationPreimageBytes: Uint8Array[];
		currentSignedPreimagesHaveSettlementSource: boolean;
		pendingIngress: { roots: never[] };
		candidate: { exactCanonicalOperationBytes: Uint8Array };
	};
	proofFacts: {
		capture: {
			nativeIssuance: { rows: { issued: never[]; outbox: never[]; lineages: never[] } };
			journal: { canonicalRows: Uint8Array[] };
		};
	};
};
function materialFixture(): {
	captured: ReturnType<typeof row>;
	facts: ApplicationFacts;
	protectedMaterial: Uint8Array[];
	input(value: ApplicationFacts): Application | undefined;
} {
	const captured = row(),
		accounting = {},
		protectedMaterial: Uint8Array[] = [],
		catalog = {
			artifactId: "artifact",
			artifactDigest: "digest",
			catalogDigest: "catalog",
			runtimeProfile: "runtime",
			exactArtifactBytes: Uint8Array.of(1),
			canonicalBlueprintPackageBytes: Uint8Array.of(2),
		};
	const facts = {
		frame: { accounting, input: { capturedCatalog: {} } },
		sourceFacts: {
			catalogDigest: "catalog",
			blobs: [],
			applicationControls: [],
			applicationJournalRows: [captured],
			sourceLinkedApplicationEffects: [] as Effect[],
		},
		current: {
			runtime: { objectId: "room" },
			blueprint: {
				blueprintDigest: "blueprint",
				catalog,
				exactCanonicalBaseStateBytes: encodeCanonical({ base: true }),
				maxApplicationStateBytes: 65536,
				maxDepth: 32,
				maxItems: 2048,
			},
			applicationControls: [],
			sourceLinkedApplicationEffects: [] as Effect[],
			currentApplicationPreimageBytes: [] as Uint8Array[],
			currentSignedPreimagesHaveSettlementSource: true,
			pendingIngress: { roots: [] },
			candidate: { exactCanonicalOperationBytes: encodeCanonical({ action: "placeBlock" }) },
		},
		proofFacts: {
			capture: {
				nativeIssuance: { rows: { issued: [], outbox: [], lineages: [] } },
				journal: { canonicalRows: [captured.exactCanonicalNativeFrameBytes] },
			},
		},
	};
	const input = execute<(value: typeof facts) => Application | undefined>(
		`${declaration(rollback, "creatorOrdinaryClosedJournalApplicationRowForSizing")}
		${declaration(rollback, "creatorOrdinaryApplicationResourceMaterialForSizing")}
		${declaration(rollback, "creatorOrdinaryApplicationResourceInput")}\nreturn creatorOrdinaryApplicationResourceInput;`,
		{
			decodeCanonical,
			encodeCanonical,
			compareBytes,
			record,
			closedRetirementBytes: encodeCanonical,
			closedRetirementEqual: equal,
			closedRetirementHex: hex,
			verifiedCreatorSnapshotCatalog: () => catalog,
			creatorOrdinaryIssuanceApplicationSources: () => [],
			proofMaterialOwners: new Map([
				[accounting, { captureKnownProtectedMaterial: (): Uint8Array<ArrayBufferLike>[] => protectedMaterial }],
			]),
		}
	);
	return { captured, facts, protectedMaterial, input };
}
describe("original-owner source-linked APP-effect data", () => {
	it("preserves current, protected and pruned historical operations without granting source authority", () => {
		const f = materialFixture(),
			owned = expectPresent(effect(f.captured)),
			preimage = f.captured.exactCanonicalPreimageBytes.slice();
		f.facts.sourceFacts.sourceLinkedApplicationEffects = [owned];
		f.facts.current.sourceLinkedApplicationEffects = [expectPresent(effect(f.captured))];
		f.facts.current.currentApplicationPreimageBytes = [preimage];
		f.protectedMaterial.push(preimage, owned.exactCanonicalEpochVertexBytes);
		const result = expectPresent(f.input(f.facts));
		expect(result.material.currentOperations).toEqual([{ action: "placeBlock", bytes: Uint8Array.of(3) }]);
		expect(result.material.protectedOperations).toHaveLength(2);
		expect(result.material.recoveryOperations).toEqual([{ action: "placeBlock", bytes: Uint8Array.of(3) }]);
		result.material.recoveryOperations[0].bytes[0] = 255;
		expect(expectPresent(f.input(f.facts)).material.recoveryOperations[0].bytes).toEqual(Uint8Array.of(3));
		expect(f.captured.exactCanonicalPreimageBytes).toEqual(preimage);
		expect(record(preimage).settlementSource).toBeDefined(); // Full source proof is not stripped.
	}, 60_000);
	it("requires exact owned correspondence; neither eleven keys nor a source/control action confers authority", () => {
		for (const change of ["missing", "altered", "conflicting", "frame", "scope", "profile"] as const) {
			const f = materialFixture(),
				owned = expectPresent(effect(f.captured));
			f.facts.sourceFacts.sourceLinkedApplicationEffects = [owned];
			if (change === "missing") f.facts.sourceFacts.sourceLinkedApplicationEffects = [];
			if (change === "altered") owned.exactCanonicalPreimageBytes[0] ^= 1;
			if (change === "conflicting")
				f.facts.sourceFacts.sourceLinkedApplicationEffects.push({
					...owned,
					exactCanonicalEpochVertexBytes: encodeCanonical({
						...record(owned.exactCanonicalEpochVertexBytes),
						operation: { action: "other" },
					}),
				});
			if (change === "frame")
				f.captured.exactCanonicalNativeFrameBytes = encodeCanonical([
					"acceptedEntries",
					["other", 2, f.captured.scope.anchorDigest, 0],
					{},
				]);
			if (change === "scope") f.captured.scope = { ...f.captured.scope, epoch: 3 };
			if (change === "profile") {
				f.captured.profileId = "creator-trusted-v1";
				f.facts.sourceFacts.sourceLinkedApplicationEffects = [effect(f.captured)].filter((value): value is Effect =>
					Boolean(value)
				);
			}
			expect(f.input(f.facts), change).toBeUndefined();
		}
		const unqualified = row();
		unqualified.profileId = "creator-trusted-v1";
		expect(effect(unqualified)).toBeUndefined();
		const changed = row();
		changed.exactCanonicalPreimageBytes = encodeCanonical({ ...record(changed.exactCanonicalPreimageBytes), epoch: 3 });
		changed.vertexData = record(changed.exactCanonicalPreimageBytes);
		expect(effect(changed)).toBeUndefined();
	}, 60_000);
});

function captureFixture(): {
	state: {
		portable: boolean;
		complete: boolean;
		classify: boolean;
		budget: boolean;
		nativeMismatch: boolean;
		nativeError: boolean;
		completions: number;
		reads: number[];
		charges: Uint8Array[];
	};
	native: { issued: object[]; plans: Array<{ entries: object[] }> };
	source: {
		scope: { anchorDigest: string };
		vertexData: Preimage;
		vertexDigest: string;
		author: string;
		profileId: string;
		exactCanonicalNativeFrameBytes: Uint8Array;
		exactCanonicalPreimageBytes: Uint8Array;
		detachedSignature: Uint8Array;
	};
	target: {
		scope: { anchorDigest: string };
		vertexData: Preimage;
		vertexDigest: string;
		author: string;
		profileId: string;
		exactCanonicalNativeFrameBytes: Uint8Array;
		exactCanonicalPreimageBytes: Uint8Array;
		detachedSignature: Uint8Array;
	};
	registration: { closeAuthors: Map<string, { author: string; authorSequence: number; sourceAuthorized: boolean }> };
	journal: object[];
	replayCapture: { value: { rows: object[]; vertices: object[] } };
	run(): Promise<Capture | undefined>;
} {
	const source = row(2, false),
		target = row(3),
		second = row(4),
		own = { objectId: "room", author: source.author };
	for (const targetRow of [target, second])
		targetRow.exactCanonicalPreimageBytes = encodeCanonical({
			...record(targetRow.exactCanonicalPreimageBytes),
			settlementSource: {
				...record(targetRow.exactCanonicalPreimageBytes).settlementSource,
				sourcePreimage: source.exactCanonicalPreimageBytes.slice(),
				sourceSignature: source.detachedSignature.slice(),
			},
		});
	const issued = (
		value: ReturnType<typeof row>
	): {
		objectId: string;
		author: string;
		authorSequence: number;
		digest: Uint8Array<ArrayBuffer>;
		canonicalPreimageBytes: Uint8Array<ArrayBuffer>;
		signature: Uint8Array<ArrayBuffer>;
	} => ({
		objectId: "room",
		author: value.author,
		authorSequence: value.authorSequence,
		digest: hex(value.vertexDigest),
		canonicalPreimageBytes: value.exactCanonicalPreimageBytes.slice(),
		signature: value.detachedSignature.slice(),
	});
	const native = {
		issued: [issued(source), issued(target), issued(second)],
		plans: [
			{
				scope: own,
				entries: [
					{
						sourceSequence: 2,
						replacementSequence: 4,
						replacementProgress: { chunks: [{ replacementSequence: 3 }, { replacementSequence: 4 }] },
					},
				],
			},
		],
	};
	const state = {
		portable: true,
		local: true,
		complete: true,
		classify: true,
		budget: true,
		nativeMismatch: false,
		nativeError: false,
		completions: 0,
		localChecks: 0,
		reads: [] as number[],
		charges: [] as Uint8Array[],
	};
	const auth = (
		preimage: Uint8Array
	): { digest: string; author: string; authorSequence: number; admitted: Preimage; vertex: object } => {
		const pre = record(preimage),
			owned = expectPresent([source, target, second].find((value) => value.authorSequence === pre.authorSequence));
		return {
			digest: owned.vertexDigest,
			author: pre.author,
			authorSequence: pre.authorSequence,
			admitted: pre,
			vertex: fields({
				anchor: pre.anchor,
				dependencies: pre.dependencies,
				epoch: pre.epoch,
				hash: owned.vertexDigest,
				kind: pre.kind,
				objectId: pre.objectId,
				operation: pre.operation,
			}),
		};
	};
	const store = {
		readIssued: (
			_scope: unknown,
			sequence: number
		): Promise<{
			envelope: {
				canonicalPreimageBytes: Uint8Array<ArrayBuffer>;
				objectId: string;
				author: string;
				authorSequence: number;
				digest: Uint8Array<ArrayBuffer>;
				signature: Uint8Array<ArrayBuffer>;
			};
			issuedRecord: { sequence: number };
			outboxEntry: { sequence: number };
		}> => {
			state.reads.push(sequence);
			if (state.nativeError) return Promise.reject(new Error("original-native-failure"));
			const found = expectPresent(native.issued.find((value) => value.authorSequence === sequence));
			return Promise.resolve({
				envelope: {
					...found,
					canonicalPreimageBytes: state.nativeMismatch ? Uint8Array.of(0) : found.canonicalPreimageBytes,
				},
				issuedRecord: { sequence },
				outboxEntry: { sequence },
			});
		},
	};
	const registration = {
		payload: {},
		authorization: {},
		issuanceScope: own,
		closeVertices: new Map<string, object>(),
		closeAuthors: new Map([
			[target.vertexDigest, { author: target.author, authorSequence: 3, sourceAuthorized: true }],
		]),
	};
	const accounting = {
		charge: (bytes: Uint8Array): boolean => {
			state.charges.push(bytes.slice());
			return state.budget;
		},
	};
	const capture = execute<
		(
			owner: typeof registration,
			rows: typeof journal,
			image: typeof native,
			book: typeof accounting,
			parsed: typeof replayCapture
		) => Promise<Capture | undefined>
	>(
		`${declaration(live, "captureCreatorOrdinarySourceLinkedApplicationEffects")}\nreturn captureCreatorOrdinarySourceLinkedApplicationEffects;`,
		{
			ObjectGetOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
			decodeCanonical,
			encodeCanonical,
			sameBytes,
			ObjectFreeze: Object.freeze,
			Uint8ArrayConstructor: Uint8Array,
			authenticateRecoveryVertex: (_payload: unknown, _auth: unknown, pre: Uint8Array) => auth(pre),
			verifyPortableSettlementSource: () => state.portable,
			verifyLocalNativeSettlementSource: () => {
				state.localChecks++;
				return Promise.resolve(state.local);
			},
			creatorOriginalIssuanceStore: () => store,
			sameScope: (a: DurableIssueScope, b: DurableIssueScope): boolean =>
				a.objectId === b.objectId && a.author === b.author,
			outboxRowSnapshot: (
				{ commit }: { commit: Awaited<ReturnType<typeof store.readIssued>> | null },
				scope: DurableIssueScope
			) => (commit === null ? undefined : { ...commit.envelope, scope }),
			classifyRebaseRow: (_registration: unknown, snapshot: { canonicalPreimageBytes: Uint8Array }) =>
				state.classify ? { row: snapshot, authenticated: auth(snapshot.canonicalPreimageBytes) } : undefined,
			validRebaseRow: () => state.classify,
			createCreatorCensusVertexFacts: () => ({}),
			createOwnEpochFenceReader: (): (() => Promise<Map<string, unknown>>) => (): Promise<Map<string, unknown>> =>
				Promise.resolve(new Map<string, unknown>()),
			ownSourceSettlementIsComplete: () => {
				state.completions++;
				return Promise.resolve(state.complete);
			},
		}
	);
	const journal = [
		{
			journalSequence: 0,
			sourceKind: "received",
			digest: target.vertexDigest,
			byteCharge: target.exactCanonicalPreimageBytes.byteLength,
			exactCanonicalPreimageBytes: target.exactCanonicalPreimageBytes.slice(),
			detachedSignature: target.detachedSignature.slice(),
			exactCanonicalVertexBytes: encodeCanonical(auth(target.exactCanonicalPreimageBytes).vertex),
		},
	];
	// Controlled original replay metadata; this fixture does not authenticate it.
	// The retained-close fixture below the actual replay owner proves delivery.
	const replayCapture = { value: { rows: journal, vertices: [{ author: target.author, hasSettlementSource: true }] } };
	return {
		state,
		native,
		source,
		target,
		registration,
		journal,
		replayCapture,
		run: (): Promise<Capture | undefined> => capture(registration, journal, native, accounting, replayCapture),
	};
}
describe("same held invocation source/completion capture", () => {
	it("requires exact complete replay identity before using primitive presence/author metadata", async () => {
		const f = captureFixture();
		f.replayCapture.value.rows = [...f.journal];
		expect(await f.run()).toBeUndefined();
		expect(f.state.charges).toHaveLength(0);
		expect(f.state.completions).toBe(0);
		f.replayCapture.value.rows = f.journal;
		f.replayCapture.value.vertices = [];
		expect(await f.run()).toBeUndefined();
		expect(f.state.charges).toHaveLength(0);
	});
	it("uses original source and complete-chunk verifiers, charges full leaves and isolates returned bytes", async () => {
		const f = captureFixture(),
			result = expectPresent(await f.run());
		expect(result.currentSignedPreimagesHaveSettlementSource).toBe(true);
		expect(result.currentJournalMaximumAuthorByteLength).toBe(encodeCanonical(f.target.author).byteLength);
		expect(result.effects).toHaveLength(2);
		expect(result.completedNative).toHaveLength(2);
		expect(f.state.completions).toBe(1); // Both chunks share one whole-source proof.
		expect(f.state.reads).toEqual([3, 2, 4]);
		expect(f.state.charges.some((bytes) => sameBytes(bytes, f.source.exactCanonicalPreimageBytes))).toBe(true);
		expect(f.state.charges.some((bytes) => sameBytes(bytes, f.target.detachedSignature))).toBe(true);
		expect(
			f.state.charges.some((bytes) => {
				try {
					return record(bytes)?.issuedRecord !== undefined;
				} catch {
					return false;
				}
			})
		).toBe(true);
		result.completedNative[0].preimage[0] ^= 1;
		result.effects[0].exactCanonicalPreimageBytes[0] ^= 1;
		expect(expectPresent(await f.run()).completedNative[0].preimage).toEqual(f.target.exactCanonicalPreimageBytes);
	});
	it("refuses missing authority, incomplete chunks, mismatches and unpaid material; native failures remain fatal", async () => {
		for (const change of [
			"authority",
			"portable",
			"complete",
			"classify",
			"budget",
			"nativeMismatch",
			"source",
			"duplicate-source",
			"plan",
		] as const) {
			const f = captureFixture();
			if (change === "authority") f.registration.closeAuthors.clear();
			if (change === "portable") f.state.portable = false; // Received rows cannot borrow local selection authority.
			if (change === "complete") f.state.complete = false;
			if (change === "classify") f.state.classify = false;
			if (change === "budget") f.state.budget = false;
			if (change === "nativeMismatch") f.state.nativeMismatch = true;
			if (change === "source") f.native.issued.shift();
			if (change === "duplicate-source") f.native.issued.push({ ...f.native.issued[0] });
			if (change === "plan") f.native.plans[0].entries = [];
			expect(await f.run(), change).toBeUndefined();
		}
		const fatal = captureFixture();
		fatal.state.nativeError = true;
		await expect(fatal.run()).rejects.toThrow("original-native-failure");
	}, 60_000);
});

type SettlementRegistration = {
	payload: {
		parameters: { maxEpochVertices: number; maxEpochBytes: number };
		provenance: { blueprintDigest: string };
		input: { settlementPolicy: { blueprintDigest: string; derive(): { disposition: string; operations: unknown[] } } };
	};
	issuanceScope: { objectId: string; author: string };
	issuanceStore: {
		readSettlementPlan(): Promise<SettlementPlanFixture>;
		readIssued(scope: unknown, sequence: number): Promise<SettlementCommit | null>;
	};
};
type SettlementCommit = { envelope: SourceRow; issuedRecord: { sequence: number } };
type SettlementSelection = {
	row: SourceRow;
	authenticated: {
		digest: string;
		author: string;
		authorSequence: number;
		admitted: { epoch: number };
		vertex: { operation: unknown };
	};
};
type SettlementPlanFixture = {
	entries: {
		sourceSequence: number;
		sourceDigest: Uint8Array;
		replacementSequence: number;
		disposition: string;
		replacementProgress: {
			chunks: { replacementSequence: number; throughIntent: number }[];
			intentDigest: Uint8Array;
			intentCount: number;
		};
	}[];
};
type SourceRow = {
	scope: { objectId: string; author: string };
	authorSequence: number;
	digest: Uint8Array;
	canonicalPreimageBytes: Uint8Array;
	signature: Uint8Array;
};
function completedFixture(): {
	api(
		owner: SettlementRegistration,
		selection: SettlementSelection,
		current: SettlementPlanFixture,
		vertexFacts?: unknown,
		accounting?: { charge(bytes: Uint8Array): boolean }
	): Promise<boolean>;
	registration: SettlementRegistration;
	selected: SettlementSelection;
	plan: SettlementPlanFixture;
	state: { budget: boolean; fail: boolean; charges: Uint8Array[]; reads: number[] };
	book: { charge(bytes: Uint8Array): boolean };
	sourceRow: SourceRow;
	targets: SourceRow[];
	commits: Map<number, SettlementCommit>;
} {
	const source = row(2, false),
		scope = { objectId: "room", author: source.author },
		intentDigest = "f".repeat(64);
	const sourceRow = {
		scope,
		authorSequence: 2,
		digest: hex(source.vertexDigest),
		canonicalPreimageBytes: source.exactCanonicalPreimageBytes,
		signature: source.detachedSignature,
	};
	const chunks = [3, 4].map((sequence, index) => ({ replacementSequence: sequence, throughIntent: index + 1 }));
	const plan = {
		entries: [
			{
				sourceSequence: 2,
				sourceDigest: sourceRow.digest,
				replacementSequence: 4,
				disposition: "rebase",
				replacementProgress: { chunks, intentDigest: hex(intentDigest), intentCount: 2 },
			},
		],
	};
	const targets = chunks.map((chunk, index) => {
		const value = row(chunk.replacementSequence),
			original = record(value.exactCanonicalPreimageBytes);
		const proof = {
			version: 1,
			sourceObjectId: "room",
			sourceAuthor: source.author,
			sourceEpoch: 1,
			sourceAnchor: "e".repeat(64),
			sourceSequence: 2,
			sourceDigest: source.vertexDigest,
			sourcePreimage: source.exactCanonicalPreimageBytes,
			sourceSignature: source.detachedSignature,
			sourceAnchorPreimage: Uint8Array.of(1),
			sourceAnchorSignature: new Uint8Array(64),
			sourceAclBytes: Uint8Array.of(2),
			dependencyVertices: [],
			transformRefusal: null,
			targetObjectId: "room",
			targetEpoch: 2,
			targetAnchor: value.scope.anchorDigest,
			targetBlueprintDigest: "blueprint",
			targetAclDigest: "acl",
			fromIntent: index,
			throughIntent: index + 1,
			intentDigest,
			creatorSelectionSignature: null,
		};
		return {
			scope,
			authorSequence: chunk.replacementSequence,
			digest: hex(value.vertexDigest),
			signature: value.detachedSignature,
			canonicalPreimageBytes: encodeCanonical({ ...original, settlementSource: proof }),
		};
	});
	const state = { budget: true, fail: false, charges: [] as Uint8Array[], reads: [] as number[] };
	const commits = new Map(
		[sourceRow, ...targets].map((value) => [
			value.authorSequence,
			{ envelope: value, issuedRecord: { sequence: value.authorSequence } },
		])
	);
	const store = {
		readSettlementPlan: (): Promise<typeof plan> => Promise.resolve(plan),
		readIssued: (
			_scope: unknown,
			sequence: number
		): Promise<{
			envelope: {
				scope: { objectId: string; author: string };
				authorSequence: number;
				digest: Uint8Array<ArrayBuffer>;
				canonicalPreimageBytes: Uint8Array;
				signature: Uint8Array<ArrayBuffer>;
			};
			issuedRecord: { sequence: number };
		} | null> => {
			state.reads.push(sequence);
			if (state.fail) return Promise.reject(new Error("original-native-failure"));
			return Promise.resolve(commits.get(sequence) ?? null);
		},
	};
	const registration = {
		payload: {
			parameters: { maxEpochVertices: 16, maxEpochBytes: 65536 },
			provenance: { blueprintDigest: "blueprint" },
			input: {
				settlementPolicy: {
					blueprintDigest: "blueprint",
					derive: (): { disposition: string; operations: unknown[] } => ({
						disposition: "rebase",
						operations: targets.map((target) => record(target.canonicalPreimageBytes).operation),
					}),
				},
			},
		},
		issuanceScope: scope,
		issuanceStore: store,
	};
	const sourceKeysNode = expectPresent(
		sourceTree(live)
			.statements.filter(ts.isVariableStatement)
			.flatMap((value) => [...value.declarationList.declarations])
			.find((value) => ts.isIdentifier(value.name) && value.name.text === "PORTABLE_SETTLEMENT_SOURCE_KEYS")
	);
	const sourceKeys = execute<readonly string[]>(`return ${expectPresent(sourceKeysNode.initializer).getText()};`, {});
	const api = execute<
		(
			owner: typeof registration,
			selection: typeof selected,
			current: typeof plan,
			vertexFacts?: unknown,
			accounting?: typeof book
		) => Promise<boolean>
	>(
		`
		${declaration(live, "verifyNestedNativeSource")}
		${declaration(live, "ownSourceSettlementIsComplete")}\nreturn ownSourceSettlementIsComplete;`,
		{
			encodeCanonical,
			decodeCanonical,
			sameBytes,
			NumberIsSafeInteger: Number.isSafeInteger,
			sameScope: (a: DurableIssueScope, b: DurableIssueScope): boolean =>
				a.objectId === b.objectId && a.author === b.author,
			AUTHOR_FENCE_ACTION: "$drp.author-fence.v1",
			settlementSourceOperations: (_payload: unknown, operation: unknown) => [operation],
			derivePolicySettlement: (policy: { derive(input: unknown): unknown }, operations: unknown) =>
				policy.derive(operations),
			creatorOriginalIssuanceStore: () => store,
			isObject: (value: unknown) => value !== null && typeof value === "object",
			PORTABLE_SETTLEMENT_SOURCE_KEYS: sourceKeys,
			snapshotClosedRecord: (value: object, keys: readonly string[]) =>
				Reflect.ownKeys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
					? { ...value }
					: undefined,
			outboxRowSnapshot: ({ commit }: { commit: Awaited<ReturnType<typeof store.readIssued>> }) =>
				commit === null ? undefined : commit.envelope,
			classifyRebaseRow: (_registration: unknown, value: typeof sourceRow) => ({
				row: value,
				authenticated: {
					author: scope.author,
					authorSequence: value.authorSequence,
					admitted: record(value.canonicalPreimageBytes),
					vertex: { operation: record(value.canonicalPreimageBytes).operation },
				},
			}),
			validRebaseRow: () => true,
			lowerHexDigest: (bytes: Uint8Array) => Buffer.from(bytes).toString("hex"),
			verifyCreatorSettlementSourceSelection: () => false,
			creatorSettlementSelectionBytes: encodeCanonical,
		}
	);
	const selected = {
		row: sourceRow,
		authenticated: {
			digest: source.vertexDigest,
			author: scope.author,
			authorSequence: sourceRow.authorSequence,
			admitted: { epoch: 1 },
			vertex: { operation: record(sourceRow.canonicalPreimageBytes).operation },
		},
	};
	const book = {
		charge: (bytes: Uint8Array): boolean => {
			state.charges.push(bytes.slice());
			return state.budget;
		},
	};
	return { api, registration, selected, plan, state, book, sourceRow, targets, commits };
}
describe("original completed-link verifier accounting", () => {
	it("retains the original whole-chunk law while charging every actual commit, plan, PRE and signature", async () => {
		const f = completedFixture();
		expect(await f.api(f.registration, f.selected, f.plan)).toBe(true);
		expect(f.state.charges).toHaveLength(0); // Unchanged original callers.
		f.state.reads.length = 0;
		expect(await f.api(f.registration, f.selected, f.plan, undefined, f.book)).toBe(true);
		expect(f.state.reads).toEqual([3, 2, 4, 2]);
		for (const value of [f.plan, ...f.commits.values()])
			expect(f.state.charges.some((bytes) => sameBytes(bytes, encodeCanonical(value)))).toBe(true);
		for (const value of [f.sourceRow, ...f.targets]) {
			expect(f.state.charges.some((bytes) => sameBytes(bytes, value.canonicalPreimageBytes))).toBe(true);
			expect(f.state.charges.some((bytes) => sameBytes(bytes, value.signature))).toBe(true);
		}
	});
	it("does not treat incomplete or conflicting chunks, exhausted accounting or native failures as completion", async () => {
		for (const change of ["incomplete", "signature", "fromIntent", "budget"] as const) {
			const f = completedFixture();
			if (change === "incomplete") f.plan.entries[0].replacementProgress.intentCount = 3;
			if (change === "signature" || change === "fromIntent") {
				const target = f.targets[0],
					value = record(target.canonicalPreimageBytes);
				if (change === "signature") value.settlementSource.sourceSignature[0] ^= 1;
				else value.settlementSource.fromIntent = 1;
				target.canonicalPreimageBytes = encodeCanonical(value);
			}
			if (change === "budget") f.state.budget = false;
			expect(await f.api(f.registration, f.selected, f.plan, undefined, f.book), change).toBe(false);
		}
		const fatal = completedFixture();
		fatal.state.fail = true;
		await expect(fatal.api(fatal.registration, fatal.selected, fatal.plan, undefined, fatal.book)).rejects.toThrow(
			"original-native-failure"
		);
	}, 60_000);
});

describe("original V1 producer completed-native gates", () => {
	it("keeps exact digest, full signed bytes and terminal classification gates after source verification", () => {
		const tree = sourceTree(live),
			loops: ts.ForOfStatement[] = [];
		let method: ts.FunctionExpression | undefined;
		const visit = (node: ts.Node): void => {
			if (
				ts.isPropertyAssignment(node) &&
				node.name.getText(tree) === "readOrdinarySettlementCapacity" &&
				ts.isFunctionExpression(node.initializer)
			)
				method = node.initializer;
			ts.forEachChild(node, visit);
		};
		visit(tree);
		if (!method) throw new Error("missing original V1 producer");
		const collect = (node: ts.Node): void => {
			if (ts.isForOfStatement(node)) loops.push(node);
			ts.forEachChild(node, collect);
		};
		collect(method);
		const slots = expectPresent(
			loops.find((node) => node.expression.getText(tree) === "registration.closeAuthors")
		).getText(tree);
		const issued = expectPresent(loops.find((node) => node.expression.getText(tree) === "rows.issued")).getText(tree);
		const state = { terminal: true };
		const api = execute<{
			slots(
				owner: typeof registration,
				values: typeof vertices,
				sourceLinkedApplicationCapture: typeof correspondence,
				current: typeof scope
			): true | undefined;
			issued(
				rows: { issued: (typeof native)[] },
				sourceLinkedApplicationCapture: typeof correspondence,
				current: typeof scope,
				epoch: number
			): true | undefined;
		}>(
			`
			return {
			 slots(registration,vertices,sourceLinkedApplicationCapture,scope) {const slots=new Map();let duplicate=false;${slots};return true;},
			 issued(rows,sourceLinkedApplicationCapture,scope,epoch) {const issued=new Map();const frontier=[scope.author,0,10];${issued};return true;}
			};`,
			{
				decodeCanonical,
				sameBytes,
				NumberIsSafeInteger: Number.isSafeInteger,
				ObjectFreeze: Object.freeze,
				prospectiveCensusRecord: (value: unknown) =>
					value !== null && typeof value === "object" && !Array.isArray(value),
				isDigestHex: (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value),
				sameScope: (a: DurableIssueScope, b: DurableIssueScope): boolean =>
					a.objectId === b.objectId && a.author === b.author,
				settlementOwnRowClass: () => (state.terminal ? "terminal" : "unresolved"),
				AUTHOR_FENCE_ACTION: "$drp.author-fence.v1",
			}
		);
		const value = row(),
			scope = { objectId: "room", author: value.author },
			identity = { author: value.author, authorSequence: 3, sourceAuthorized: true };
		const native: typeof scope & Pick<SourceRow, "authorSequence" | "canonicalPreimageBytes" | "signature"> = {
			objectId: "room",
			author: value.author,
			authorSequence: 3,
			canonicalPreimageBytes: value.exactCanonicalPreimageBytes.slice(),
			signature: value.detachedSignature.slice(),
		};
		const correspondence = {
			completedNative: [
				{
					authorSequence: 3,
					digest: value.vertexDigest,
					preimage: value.exactCanonicalPreimageBytes.slice(),
					signature: value.detachedSignature.slice(),
				},
			],
		};
		const registration = { closeAuthors: new Map([[value.vertexDigest, identity]]) },
			vertices = new Map([[value.vertexDigest, {}]]);
		expect(api.slots(registration, vertices, correspondence, scope)).toBe(true);
		expect(api.issued({ issued: [native] }, correspondence, scope, 2)).toBe(true);
		for (const change of ["missing", "digest", "sequence"] as const) {
			const changed = decodeCanonical(encodeCanonical(correspondence)) as typeof correspondence;
			if (change === "missing") changed.completedNative = [];
			if (change === "digest") changed.completedNative[0].digest = "d".repeat(64);
			if (change === "sequence") changed.completedNative[0].authorSequence = 4;
			expect(api.slots(registration, vertices, changed, scope), change).toBeUndefined();
		}
		for (const change of ["missing", "signature", "preimage", "duplicate", "nonterminal"] as const) {
			const changed: typeof native = {
				...native,
				canonicalPreimageBytes: native.canonicalPreimageBytes.slice(),
				signature: native.signature.slice(),
			};
			if (change === "signature") changed.signature[0] ^= 1;
			if (change === "preimage")
				changed.canonicalPreimageBytes = encodeCanonical({ ...record(changed.canonicalPreimageBytes), logicalTime: 5 });
			if (change === "nonterminal") state.terminal = false;
			expect(
				api.issued(
					{ issued: change === "duplicate" ? [changed, changed] : [changed] },
					change === "missing" ? { completedNative: [] } : correspondence,
					scope,
					2
				),
				change
			).toBeUndefined();
		}
	});
	it("parses each static source file once and keeps cached transpilations isolated per fixture bindings", () => {
		const parsesBefore = sourceParseCount;
		const first = declaration(rollback, "creatorOrdinaryClosedApplicationEffectForSizing");
		const second = declaration(rollback, "creatorOrdinaryClosedApplicationEffectForSizing");
		expect(second).toBe(first);
		expect(sourceParseCount).toBe(parsesBefore);
		expect(sourceParseCount).toBe(sourceTrees.size);
		const probeBody = "return () => { state.count += 1; return state.count; };";
		const leftState = { count: 0 };
		const rightState = { count: 10 };
		const left = execute<() => number>(probeBody, { state: leftState });
		const right = execute<() => number>(probeBody, { state: rightState });
		expect(left()).toBe(1);
		expect(right()).toBe(11);
		expect(leftState.count).toBe(1);
		expect(rightState.count).toBe(11);
	});
});
