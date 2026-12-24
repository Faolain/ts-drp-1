import "./helpers/yield-between-tests.js";
import "fake-indexeddb/auto";
import { compareBytes, decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import type { DurableIssuanceStore } from "@ts-drp/issuance-store";
import type { DurableLiveJournalStore } from "@ts-drp/live-journal";
import { extractAdmittedReceivedVertex, prepareBlueprintAdmission } from "@ts-drp/protocol-v3";
import { copyCanonicalForAdmittedView } from "@ts-drp/protocol-v3/internal/received-vertex-authentication";
import { AHE_BOUNDED_READ_LIMITS } from "@ts-drp/storage";
import { createPrivateKey, createPublicKey, sign as nodeSign } from "node:crypto";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it, type Mock, vi } from "vitest";

import { expectPresent } from "./helpers/expect-present.js";
import admissionContract from "../../../tests/fixtures/phase-0i-v3/blueprint-admission-package.json" with { type: "json" };
import budgetContract from "../../../tests/fixtures/phase-0p2-v3/blueprint-operation-budget-contract.json" with { type: "json" };
import { prepareGenuineCreatorAdoptionFixture } from "../../../tests/fixtures/phase-6a-v3/creator-adoption-contract.js";
import { withExactStandIns } from "../../../tests/fixtures/shared/exact-stand-ins.js";
import { createBrowserDurableIssuanceStore } from "../../storage-browser/src/issuance.js";
import { AuthorSvMemo } from "../src/internal/author-sequence-vector.js";
import { createWorkCheckpoint } from "../src/internal/cooperative-work.js";
import { creatorIssuanceUnionBytes } from "../src/internal/creator-capacity.js";

const staticSourceTexts = new Map<string, string>();
const staticSourceTrees = new Map<string, ts.SourceFile>();
const staticFunctionDeclarations = new Map<string, Map<string, string>>();
const transpiledBodies = new Map<string, string>();
let sourceParseCount = 0;

function readStaticSource(relativePath: string): string {
	let text = staticSourceTexts.get(relativePath);
	if (text === undefined) {
		text = readFileSync(new URL(relativePath, import.meta.url), "utf8");
		staticSourceTexts.set(relativePath, text);
	}
	return text;
}

function staticSourceTree(relativePath: string): ts.SourceFile {
	let tree = staticSourceTrees.get(relativePath);
	if (tree === undefined) {
		tree = ts.createSourceFile(
			relativePath,
			readStaticSource(relativePath),
			ts.ScriptTarget.Latest,
			true,
			ts.ScriptKind.TS
		);
		staticSourceTrees.set(relativePath, tree);
		sourceParseCount += 1;
	}
	return tree;
}

function staticFunctionDeclaration(relativePath: string, name: string, missingError: string): string {
	let byName = staticFunctionDeclarations.get(relativePath);
	if (byName === undefined) {
		byName = new Map();
		staticFunctionDeclarations.set(relativePath, byName);
	}
	const cached = byName.get(name);
	if (cached !== undefined) return cached;
	const tree = staticSourceTree(relativePath);
	const found = tree.statements.find(
		(node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === name
	);
	if (found === undefined) throw Error(missingError);
	const text = found.getText(tree);
	byName.set(name, text);
	return text;
}

function transpileBody(body: string, moduleKind?: ts.ModuleKind): string {
	const key = `${moduleKind ?? "default"}\0${body}`;
	let js = transpiledBodies.get(key);
	if (js === undefined) {
		js = ts.transpileModule(body, {
			compilerOptions:
				moduleKind === undefined
					? { target: ts.ScriptTarget.ES2022 }
					: { target: ts.ScriptTarget.ES2022, module: moduleKind },
		}).outputText;
		transpiledBodies.set(key, js);
	}
	return js;
}

// The existing extraction machinery checks private syntax/crypto reuse only.
// Stubbed kernels below are not signature/native acceptance evidence; original
// native corruption-and-continuation scenarios remain mandatory.
// The owner below is v3-live's private declaration transpiled at runtime, so its shape is untyped by
// construction; the existing tests reach deep into its answers, and no declared type describes them.
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- untyped runtime owner
function heldFactsFixture(
	bounds: { maxUnionBytes: number } = AHE_BOUNDED_READ_LIMITS,
	maximumFacts = 24576,
	options: {
		kernel?(input: { receivedCanonicalPreimageBytes: Uint8Array }): unknown;
		fingerprint?(bytes: Uint8Array): string;
		debug?(): boolean;
	} = {}
) {
	const source = readStaticSource("../src/v3-live.ts");
	const declaration = (name: string): string =>
		staticFunctionDeclaration("../src/v3-live.ts", name, `HELD_CENSUS_FACTS_OWNER_MISSING:${name}`);
	const kernel =
		options.kernel ??
		((input: { receivedCanonicalPreimageBytes: Uint8Array }): unknown => ({
			ok: true,
			vertex: {
				...(copyCanonicalForAdmittedView(decodeCanonical(input.receivedCanonicalPreimageBytes)) as object),
				digest: new Uint8Array(32).fill(7),
			},
		}));
	const extract = vi.fn(kernel);
	const verify = vi.fn((): { accepted: boolean; digest?: Uint8Array } => ({
		accepted: true,
		digest: new Uint8Array(32).fill(8),
	}));
	// The owner's own bucket function (row 156); a pre-row-156 source has none, and these bindings go unused.
	const hasFingerprint = source.includes("function vertexFactFingerprint(");
	const realFingerprint = hasFingerprint
		? (new Function(
				"MathImul",
				transpileBody(declaration("vertexFactFingerprint"), ts.ModuleKind.ESNext) + "\nreturn vertexFactFingerprint;"
			)(Math.imul) as (bytes: Uint8Array) => string)
		: (bytes: Uint8Array): string => String(bytes.byteLength);
	const fingerprint = vi.fn(options.fingerprint ?? realFingerprint);
	const bindings = {
		IntrinsicMap: Map,
		MapPrototypeGet: Map.prototype.get,
		MapPrototypeSet: Map.prototype.set,
		MapPrototypeClear: Map.prototype.clear,
		MapPrototypeEntries: Map.prototype.entries,
		Uint8ArrayConstructor: Uint8Array,
		IntrinsicSet: Set,
		SetPrototypeAdd: Set.prototype.add,
		SetPrototypeHas: Set.prototype.has,
		SetPrototypeClear: Set.prototype.clear,
		SetPrototypeValues: Set.prototype.values,
		ObjectGetPrototypeOf: Object.getPrototypeOf,
		ObjectPrototype: Object.prototype,
		ReflectOwnKeys: Reflect.ownKeys,
		ObjectGetOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
		ObjectHasOwn: Object.hasOwn,
		ReflectApply: Reflect.apply,
		ObjectFreeze: Object.freeze,
		V3_VERTEX_DOMAIN: "ts-drp/vertex/v3",
		ISSUANCE_RETIREMENT_LIMITS: { maxRows: maximumFacts },
		AHE_BOUNDED_READ_LIMITS: bounds,
		hashDomain,
		decodeCanonical,
		encodeCanonical,
		copyCanonicalForAdmittedView,
		bytesToLowerHex: (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex"),
		sameBytes: (left: Uint8Array, right: Uint8Array): boolean => compareBytes(left, right) === 0,
		copyDetachedBytes: (bytes: Uint8Array): Uint8Array<ArrayBuffer> => Uint8Array.from(bytes),
		isObject: (value: unknown): boolean => value !== null && typeof value === "object" && !Array.isArray(value),
		vertexFactFingerprint: fingerprint,
		vertexCarryDebug: options.debug ?? ((): boolean => false),
		VERTEX_NOT_AUTHENTICATED: Object.freeze({ ok: false, reason: "not-authenticated" }),
		VERTEX_EXTRACT_INPUT_KEYS: [
			"domain",
			"expectedAnchor",
			"preparedBlueprintAdmission",
			"receivedCanonicalPreimageBytes",
			"resolveAuthorPublicKey",
			"signature",
			"suiteId",
		],
		extractAdmittedReceivedVertex: extract,
		verifyReceivedVertex: verify,
	};
	const code = transpileBody(declaration("createCreatorCensusVertexFacts"), ts.ModuleKind.ESNext);
	const create = new Function(
		...Object.keys(withExactStandIns(bindings)),
		code + "\nreturn createCreatorCensusVertexFacts;"
	)(...Object.values(withExactStandIns(bindings)));
	const facts = create();
	let key: Uint8Array = new Uint8Array(32).fill(1);
	const input = {
		domain: "ts-drp/vertex/v3",
		expectedAnchor: "anchor",
		suiteId: "suite",
		preparedBlueprintAdmission: {},
		receivedCanonicalPreimageBytes: encodeCanonical({
			author: "alice",
			operation: {
				bytes: Uint8Array.of(2),
				text: "\ufeff\ufeffkept",
				map: new Map([["nested", new Set([3])]]),
				typed: new Float32Array([-0, 1]),
			},
		}),
		signature: new Uint8Array(64).fill(4),
		resolveAuthorPublicKey: (): { bytes: Uint8Array; format: string } => ({ bytes: key, format: "raw" }),
	};
	return {
		facts,
		create,
		input,
		extract,
		verify,
		fingerprint,
		setKey: (bytes: Uint8Array): void => {
			key = bytes;
		},
	};
}

describe("held census exact syntax and crypto facts", () => {
	it("shares only the live owner's bounded byte facts with replay seals while still reading every native tuple freshly", async () => {
		const f = heldFactsFixture(),
			fallback = heldFactsFixture();
		f.facts.extract(f.input);
		const declaration = (name: string): string =>
			staticFunctionDeclaration("../src/v3-live.ts", name, `REPLAY_OWNER_MISSING:${name}`);
		const rows = [
			{
				sourceKind: "received",
				journalSequence: 0,
				byteCharge: f.input.receivedCanonicalPreimageBytes.byteLength + 64,
				digest: "original",
				exactCanonicalPreimageBytes: f.input.receivedCanonicalPreimageBytes.slice(),
				detachedSignature: f.input.signature.slice(),
				exactCanonicalVertexBytes: encodeCanonical({ kind: "drp-vertex" }),
			},
		];
		const copyRows = (): {
			exactCanonicalPreimageBytes: Uint8Array<ArrayBuffer>;
			detachedSignature: Uint8Array<ArrayBuffer>;
			exactCanonicalVertexBytes: Uint8Array<ArrayBuffer>;
			sourceKind: string;
			journalSequence: number;
			byteCharge: number;
			digest: string;
		}[] =>
			rows.map((row) => ({
				...row,
				exactCanonicalPreimageBytes: row.exactCanonicalPreimageBytes.slice(),
				detachedSignature: row.detachedSignature.slice(),
				exactCanonicalVertexBytes: row.exactCanonicalVertexBytes.slice(),
			}));
		const read = vi.fn(() => Promise.resolve(copyRows())),
			create = vi.fn(() => fallback.facts),
			registry = new WeakMap();
		const bindings = {
			ObjectFreeze: Object.freeze,
			creatorReplayReads: registry,
			readCreatorReplayRows: read,
			createCreatorCensusVertexFacts: create,
			creatorReplayCommitment: (): { digest: string; rowCount: number; byteCharge: number } => ({
				digest: "commitment",
				rowCount: 1,
				byteCharge: rows[0].byteCharge,
			}),
			sameBytes: (a: Uint8Array, b: Uint8Array): boolean => compareBytes(a, b) === 0,
		};
		const js = transpileBody(
			`${declaration("sealCreatorReplay")}\n${declaration("sealCreatorDurableReplay")}\nreturn sealCreatorDurableReplay;`,
			ts.ModuleKind.ESNext
		);
		const seal = new Function(
			"bindings",
			`const {${Object.keys(withExactStandIns(bindings)).join(",")}}=bindings;${js}`
		)(withExactStandIns(bindings));
		const registration = { payload: {}, authorization: {}, vertexFacts: f.facts };
		const first = await seal(registration),
			second = await seal(registration);
		expect(registry.get(first).vertexFacts).toBe(f.facts);
		expect(registry.get(second).vertexFacts).toBe(f.facts);
		expect(create).not.toHaveBeenCalled();
		expect(registry.get(first).vertexFacts.verify(f.input).digest[0]).toBe(7);
		expect(f.verify).not.toHaveBeenCalled();
		const before = read.mock.calls.length;
		expect(await first.verify()).toBe(true);
		expect(await second.verify()).toBe(true);
		expect(read.mock.calls.length - before).toBe(2);
		rows[0].detachedSignature[0] ^= 1;
		expect(await first.verify()).toBe(false);
		rows[0].detachedSignature[0] ^= 1;
		f.facts.release();
		expect(registry.get(first).vertexFacts.verify(f.input).digest[0]).toBe(8);
		expect(f.verify).toHaveBeenCalledTimes(1);
		const fresh = await seal({ payload: {}, authorization: {} });
		expect(registry.get(fresh).vertexFacts).toBe(fallback.facts);
		expect(create).toHaveBeenCalledTimes(1);
	});
	it("reuses unchanged owned bytes but returns detached nested admission values", () => {
		const { facts, input, extract } = heldFactsFixture();
		const first = facts.extract(input);
		const second = facts.extract({
			...input,
			receivedCanonicalPreimageBytes: Uint8Array.from(input.receivedCanonicalPreimageBytes),
		});
		expect(extract).toHaveBeenCalledTimes(1);
		first.vertex.digest[0] = 99;
		first.vertex.operation.bytes[0] = 99;
		second.vertex.operation.map.get("nested").add(99);
		const third = facts.extract(input);
		expect(third.vertex.digest[0]).toBe(7);
		expect(third.vertex.operation.bytes[0]).toBe(2);
		expect([...third.vertex.operation.map.get("nested")]).toEqual([3]);
		expect(third.vertex.operation.text).toBe("\ufeffkept");
		const original = decodeCanonical(input.receivedCanonicalPreimageBytes) as { operation: { typed: Float32Array } };
		expect(Object.is(third.vertex.operation.typed[0], -0)).toBe(Object.is(original.operation.typed[0], -0));
		const negativeZero = copyCanonicalForAdmittedView(new Float32Array([-0])) as Float32Array;
		expect(Object.is(negativeZero[0], -0)).toBe(true);
	});
	it("does not cross signature, key, suite, anchor, domain or ABI boundaries", () => {
		const { facts, input, extract, setKey } = heldFactsFixture();
		facts.extract(input);
		for (const altered of [
			{ ...input, signature: new Uint8Array(64).fill(5) },
			{ ...input, expectedAnchor: "other" },
			{ ...input, domain: "other" },
			{ ...input, suiteId: "other" },
			{ ...input, preparedBlueprintAdmission: {} },
		])
			facts.extract(altered);
		setKey(new Uint8Array(32).fill(6));
		facts.extract(input);
		expect(extract).toHaveBeenCalledTimes(7);
	});
	it("derives only pure verification from successful extraction and detaches digest bytes", () => {
		const { facts, input, extract, verify } = heldFactsFixture();
		facts.extract(input);
		const first = facts.verify(input);
		first.digest[0] = 99;
		// The ORIGINAL extraction's digest is 7; the independent kernel's is 8.
		// Reuse means implication, not a weakened comparison between the two.
		expect(facts.verify({ ...input, preparedBlueprintAdmission: { differentAbi: true } }).digest[0]).toBe(7);
		expect(extract).toHaveBeenCalledTimes(1);
		expect(verify).not.toHaveBeenCalled();
	});
	it("forks only detached signature facts, never admission or the old owner's lifetime", () => {
		const f = heldFactsFixture();
		const originalBytes = f.input.receivedCanonicalPreimageBytes.slice();
		f.facts.extract(f.input);
		// Even the ORIGINAL private caller cannot mutate the owner or a handoff.
		f.input.receivedCanonicalPreimageBytes.fill(0);
		const next = f.facts.forkVerification();
		f.facts.release();
		const input = { ...f.input, receivedCanonicalPreimageBytes: originalBytes };
		expect(next.verify(input).digest[0]).toBe(7);
		expect(f.verify).not.toHaveBeenCalled();
		// Same ABI is not enough: the handoff contains no admitted view at all.
		next.extract(input);
		expect(f.extract).toHaveBeenCalledTimes(2);
		const successor = next.forkVerification();
		next.release();
		expect(successor.verify(input).digest[0]).toBe(7);
		successor.release();
		expect(successor.verify(input).digest[0]).toBe(8);
		expect(f.verify).toHaveBeenCalledTimes(1);
	});
	it("resolves keys freshly after fork and misses altered bytes, context, signature and revoked admission", () => {
		const f = heldFactsFixture();
		f.facts.extract(f.input);
		const next = f.facts.forkVerification();
		const resolve = vi.fn(f.input.resolveAuthorPublicKey);
		expect(next.verify({ ...f.input, resolveAuthorPublicKey: resolve }).digest[0]).toBe(7);
		expect(resolve).toHaveBeenCalledTimes(1);
		for (const altered of [
			{ signature: new Uint8Array(64).fill(9) },
			{ expectedAnchor: "foreign" },
			{ domain: "foreign" },
			{ suiteId: "foreign" },
			{ receivedCanonicalPreimageBytes: encodeCanonical({ author: "alice", objectId: "foreign" }) },
		])
			expect(next.verify({ ...f.input, ...altered }).digest[0]).toBe(8);
		f.setKey(new Uint8Array(32).fill(6));
		expect(next.verify(f.input).digest[0]).toBe(8);
		f.verify.mockReturnValueOnce({ accepted: false });
		expect(next.verify({ ...f.input, resolveAuthorPublicKey: () => undefined })).toEqual({ accepted: false });
		expect(f.verify).toHaveBeenCalledTimes(7);
	});
	it("does not carry failed results, unverified syntax, saturated or released facts", () => {
		const failed = heldFactsFixture();
		failed.extract.mockReturnValueOnce({ ok: false });
		failed.facts.extract(failed.input);
		failed.verify.mockReturnValueOnce({ accepted: false });
		failed.facts.verify(failed.input);
		expect(failed.facts.forkVerification().verify(failed.input).digest[0]).toBe(8);
		expect(failed.verify).toHaveBeenCalledTimes(2);
		for (const f of [heldFactsFixture(), heldFactsFixture({ maxUnionBytes: 1 })]) {
			f.facts.decode(f.input.receivedCanonicalPreimageBytes);
			expect(f.facts.forkVerification().verify(f.input).digest[0]).toBe(8);
			f.facts.extract(f.input);
			f.facts.release();
			expect(f.facts.forkVerification().verify(f.input).digest[0]).toBe(8);
		}
	});
	it("does not reuse a fact if key resolution mutates the requested bytes", () => {
		const f = heldFactsFixture();
		f.facts.extract(f.input);
		const next = f.facts.forkVerification();
		const changed = encodeCanonical({ author: "alice", operation: "altered" });
		expect(
			next.verify({
				...f.input,
				resolveAuthorPublicKey: () => {
					f.input.receivedCanonicalPreimageBytes.set(
						changed.subarray(0, f.input.receivedCanonicalPreimageBytes.length)
					);
					return f.input.resolveAuthorPublicKey();
				},
			}).digest[0]
		).toBe(8);
		expect(f.verify).toHaveBeenCalledTimes(1);
	});
	it("does not multiply identical signature facts from different ABIs across nested handoffs", () => {
		const f = heldFactsFixture(AHE_BOUNDED_READ_LIMITS, 3);
		f.facts.extract(f.input);
		f.facts.extract({ ...f.input, preparedBlueprintAdmission: { other: true } });
		const next = f.facts.forkVerification().forkVerification();
		next.extract(f.input);
		next.extract(f.input);
		// Three slots: one exact source, one pure signature fact, one fresh ABI
		// extraction. Duplicate carried signature facts must not exhaust them.
		expect(f.extract).toHaveBeenCalledTimes(3);
	});
	it("records the original admission's pure tuple without retaining or re-encoding its admitted graph", () => {
		const f = heldFactsFixture();
		const original = f.extract(f.input) as { vertex: { digest: Uint8Array } };
		f.facts.retainVerification({
			preimage: f.input.receivedCanonicalPreimageBytes,
			signature: f.input.signature,
			key: new Uint8Array(32).fill(1),
			format: "raw",
			domain: f.input.domain,
			suite: f.input.suiteId,
			payload: { provenance: { anchorDigest: f.input.expectedAnchor } },
			originalAdmitted: original.vertex,
		});
		expect(f.facts.verify(f.input).digest[0]).toBe(7);
		expect(f.verify).not.toHaveBeenCalled();
		expect(f.facts.forkVerification().verify(f.input).digest[0]).toBe(7);
		f.facts.extract(f.input);
		expect(f.extract).toHaveBeenCalledTimes(2);
	});
	it("never derives extraction from verification or admits through another prepared ABI", () => {
		const f = heldFactsFixture();
		f.facts.verify(f.input);
		f.facts.extract(f.input);
		f.facts.extract({ ...f.input, preparedBlueprintAdmission: { differentAbi: true } });
		expect(f.verify).toHaveBeenCalledTimes(1);
		expect(f.extract).toHaveBeenCalledTimes(2);
	});
	it("does not treat failed extraction as a signature fact", () => {
		const f = heldFactsFixture();
		f.extract.mockReturnValueOnce({ ok: false, reason: "admission-rejected" });
		expect(f.facts.extract(f.input).ok).toBe(false);
		expect(f.facts.verify(f.input).digest[0]).toBe(8);
		expect(f.verify).toHaveBeenCalledTimes(1);
	});
	it("runs the fresh resolver and refuses fact reuse for missing authorization, changed key or exact bytes", () => {
		const f = heldFactsFixture();
		f.facts.extract(f.input);
		const resolver = vi.fn(f.input.resolveAuthorPublicKey);
		expect(f.facts.verify({ ...f.input, resolveAuthorPublicKey: resolver }).digest[0]).toBe(7);
		expect(resolver).toHaveBeenCalledTimes(1);
		f.verify.mockReturnValueOnce({ accepted: false });
		expect(f.facts.verify({ ...f.input, resolveAuthorPublicKey: () => undefined })).toEqual({ accepted: false });
		f.setKey(new Uint8Array(32).fill(6));
		expect(f.facts.verify(f.input).digest[0]).toBe(8);
		expect(f.verify).toHaveBeenCalledTimes(2);
		f.setKey(new Uint8Array(32).fill(1));
		f.input.receivedCanonicalPreimageBytes[f.input.receivedCanonicalPreimageBytes.length - 1] ^= 1;
		f.facts.verify(f.input);
		expect(f.verify).toHaveBeenCalledTimes(3);
		f.input.signature[0] ^= 1;
		f.facts.verify(f.input);
		expect(f.verify).toHaveBeenCalledTimes(4);
	});
	it("permanently disables retention without disabling original verification or extraction", () => {
		const f = heldFactsFixture();
		f.facts.extract(f.input);
		f.facts.release();
		f.facts.release();
		expect(f.facts.verify(f.input).digest[0]).toBe(8);
		f.facts.extract(f.input);
		f.facts.extract(f.input);
		expect(f.verify).toHaveBeenCalledTimes(1);
		expect(f.extract).toHaveBeenCalledTimes(3);
	});
	it("detaches returned syntax and validates normally after private retention saturates", () => {
		const { facts, input, extract } = heldFactsFixture({ ...AHE_BOUNDED_READ_LIMITS, maxUnionBytes: 1 });
		facts.extract(input);
		facts.extract(input);
		expect(extract).toHaveBeenCalledTimes(2);
		const regular = heldFactsFixture();
		const parsed = regular.facts.decode(regular.input.receivedCanonicalPreimageBytes);
		expect(Object.getPrototypeOf(parsed)).toBeNull();
		expect(Object.getPrototypeOf(parsed.operation)).toBeNull();
		parsed.operation.bytes[0] = 99;
		expect(regular.facts.decode(regular.input.receivedCanonicalPreimageBytes).operation.bytes[0]).toBe(2);
	});
	it("preserves null prototypes and own __proto__ keys without inheriting ambient record properties", () => {
		const regular = heldFactsFixture();
		const prototypeKey = Object.create(null) as Record<string, unknown>;
		prototypeKey["__proto__"] = Uint8Array.of(9);
		const prototypeBytes = encodeCanonical({ nested: prototypeKey });
		const copied = regular.facts.decode(prototypeBytes);
		expect(Object.getPrototypeOf(copied.nested)).toBeNull();
		expect(Object.hasOwn(copied.nested, "__proto__")).toBe(true);
		copied.nested["__proto__"][0] = 99;
		expect(regular.facts.decode(prototypeBytes).nested["__proto__"][0]).toBe(9);
		Object.defineProperty(Object.prototype, "__r10HeldCensusInherited", { value: 7, configurable: true });
		try {
			expect(regular.facts.decode(prototypeBytes).__r10HeldCensusInherited).toBeUndefined();
			expect(regular.facts.decode(prototypeBytes).nested.__r10HeldCensusInherited).toBeUndefined();
		} finally {
			Reflect.deleteProperty(Object.prototype, "__r10HeldCensusInherited");
		}
	});
	it("keeps per-epoch kernel work constant across successive handoffs: history never saturates the owner", () => {
		// Each epoch forks the live owner into its successor, retires the old
		// owner, and runs a census over a bounded retention window (the newest
		// WINDOW epochs of vertices). Work per epoch must depend on the window,
		// not on how many epochs ever handed facts forward.
		const CAP = 256,
			NEW_PER_EPOCH = 4,
			WINDOW = 3,
			EPOCHS = 120;
		const f = heldFactsFixture(AHE_BOUNDED_READ_LIMITS, CAP);
		const vertex = (
			epoch: number,
			ordinal: number
		): {
			preparedBlueprintAdmission: unknown;
			receivedCanonicalPreimageBytes: Uint8Array;
			domain: string;
			expectedAnchor: string;
			suiteId: string;
			signature: Uint8Array<ArrayBuffer>;
			resolveAuthorPublicKey(): { bytes: Uint8Array; format: string };
		} => ({
			...f.input,
			preparedBlueprintAdmission: undefined as unknown,
			receivedCanonicalPreimageBytes: encodeCanonical({ author: "alice", operation: { epoch, ordinal } }),
		});
		let owner = f.facts;
		const work: number[] = [];
		for (let epoch = 1; epoch <= EPOCHS; epoch++) {
			const successor = owner.forkVerification();
			owner.release();
			owner = successor;
			const abi = { epoch }; // Every generation prepares its own blueprint admission.
			const before = f.extract.mock.calls.length + f.verify.mock.calls.length;
			for (let census = 0; census < 2; census++)
				for (let back = WINDOW - 1; back >= 0; back--)
					for (let ordinal = 0; ordinal < NEW_PER_EPOCH && epoch - back >= 1; ordinal++) {
						const input = { ...vertex(epoch - back, ordinal), preparedBlueprintAdmission: abi };
						expect(owner.extract(input).ok).toBe(true);
						expect(owner.verify(input).accepted).toBe(true);
					}
			work.push(f.extract.mock.calls.length + f.verify.mock.calls.length - before);
		}
		// Steady state: one extraction per window vertex per generation, all
		// repeats and verifications reused. Identical early and late.
		const steady = WINDOW * NEW_PER_EPOCH;
		expect({
			epoch10: work[9],
			epoch60: work[59],
			epoch120: work[EPOCHS - 1],
			max: Math.max(...work.slice(WINDOW)),
		}).toEqual({ epoch10: steady, epoch60: steady, epoch120: steady, max: steady });
	});

	// Decision row 156 (S9b, R3 + owner rule #28): one session carries extraction across its installs.
	const anchorHex = (n: number): string => n.toString(16).padStart(2, "0").repeat(32);
	const sessionKernel =
		(key: () => Uint8Array) =>
		(input: {
			receivedCanonicalPreimageBytes: Uint8Array;
			expectedAnchor: string;
			preparedBlueprintAdmission: unknown;
			resolveAuthorPublicKey(author: string): unknown;
		}): unknown => {
			const parsed = decodeCanonical(input.receivedCanonicalPreimageBytes) as { anchor?: unknown; author: string };
			if (parsed.anchor !== undefined && parsed.anchor !== input.expectedAnchor)
				return { ok: false, reason: "not-authenticated" };
			const resolved = input.resolveAuthorPublicKey(parsed.author) as { bytes: Uint8Array } | undefined;
			if (resolved === undefined || compareBytes(resolved.bytes, key()) !== 0)
				return { ok: false, reason: "not-authenticated" };
			const admission = input.preparedBlueprintAdmission as { blueprintDigest?: unknown; lookalike?: true } | undefined;
			if (admission?.lookalike === true) return { ok: false, reason: "admission-rejected" };
			return {
				ok: true,
				vertex: { ...(copyCanonicalForAdmittedView(parsed) as object), digest: new Uint8Array(32).fill(7) },
			};
		};
	it("row 156: carries extraction across a handoff under the same blueprint digest, only for an admission the session proved", () => {
		const key = new Uint8Array(32).fill(1);
		const f = heldFactsFixture(AHE_BOUNDED_READ_LIMITS, 24576, { kernel: sessionKernel(() => key) as never });
		const a1 = Object.freeze({ blueprintDigest: "d1" }),
			a2 = Object.freeze({ blueprintDigest: "d1" });
		const row = (n: number, admission: unknown): Record<string, unknown> => ({
			...f.input,
			preparedBlueprintAdmission: admission,
			receivedCanonicalPreimageBytes: encodeCanonical({ author: "alice", operation: { n } }),
		});
		f.facts.extract(row(1, a1));
		f.facts.extract(row(2, a1));
		expect(f.extract).toHaveBeenCalledTimes(2);
		const next = f.facts.forkVerification();
		f.facts.release();
		// The same proven admission object: carried.
		expect(next.extract(row(2, a1)).ok).toBe(true);
		expect(f.extract).toHaveBeenCalledTimes(2);
		// A digest-equal object the session never saw succeed is a lookalike: never carried.
		const lookalike = Object.freeze({ blueprintDigest: "d1", lookalike: true as const });
		expect(next.extract(row(2, lookalike))).toEqual({ ok: false, reason: "admission-rejected" });
		expect(f.extract).toHaveBeenCalledTimes(3);
		// A new genuine admission (the next install's) proves itself once, then carries.
		expect(next.extract(row(3, a2)).ok).toBe(true);
		expect(f.extract).toHaveBeenCalledTimes(4);
		expect(next.extract(row(2, a2)).ok).toBe(true);
		expect(next.extract(row(1, a2)).ok).toBe(true);
		expect(f.extract).toHaveBeenCalledTimes(4);
		// Another blueprint digest never shares a fact, even once proven.
		const b = Object.freeze({ blueprintDigest: "d2" });
		next.extract(row(4, b));
		next.extract(row(2, b));
		expect(f.extract).toHaveBeenCalledTimes(6);
		// A changed key still re-resolves and refuses the carry.
		f.setKey(new Uint8Array(32).fill(6));
		expect(next.extract(row(2, a2)).ok).toBe(false);
		expect(f.extract).toHaveBeenCalledTimes(7);
		f.setKey(key);
		// A reopen is a new owner: no facts, no proven admission.
		const reopened = f.create();
		reopened.extract(row(2, a1));
		expect(f.extract).toHaveBeenCalledTimes(8);
	});
	it("row 156 (RED): fresh kernel work and key resolutions per install stay flat as history grows", () => {
		const key = new Uint8Array(32).fill(1);
		const f = heldFactsFixture(AHE_BOUNDED_READ_LIMITS, 24576, { kernel: sessionKernel(() => key) as never });
		const NEW = 3,
			INSTALLS = 8;
		const resolver = vi.fn((author: string) =>
			author === "alice" ? { bytes: key, format: "raw" as const } : undefined
		);
		const install: { admission: object; anchor: string; acl: object }[] = [];
		const row = (epoch: number, ordinal: number): Uint8Array =>
			encodeCanonical({ author: "alice", anchor: anchorHex(epoch), operation: { epoch, ordinal } });
		const installAt = (at: number): (typeof install)[number] => {
			const entry = install[at - 1];
			if (entry === undefined) throw Error(`NO_INSTALL:${at}`);
			return entry;
		};
		const extract = (
			owner: typeof f.facts,
			bytes: Uint8Array,
			at: number,
			acl = installAt(at).acl,
			resolve: (author: string) => unknown = resolver
		): { ok: boolean; reason?: string } =>
			owner.extract(
				{
					...f.input,
					receivedCanonicalPreimageBytes: bytes,
					expectedAnchor: anchorHex(at),
					preparedBlueprintAdmission: installAt(at).admission,
					resolveAuthorPublicKey: resolve,
				},
				acl
			);
		let owner = f.facts;
		const kernel: number[] = [],
			resolutions: number[] = [];
		for (let epoch = 1; epoch <= INSTALLS; epoch++) {
			const successor = owner.forkVerification();
			owner.release();
			owner = successor;
			install.push({
				admission: Object.freeze({ blueprintDigest: "d" }),
				anchor: anchorHex(epoch),
				acl: Object.freeze({ epoch }),
			});
			const k0 = f.extract.mock.calls.length,
				r0 = resolver.mock.calls.length;
			for (let census = 0; census < 2; census++)
				for (let back = epoch; back >= 1; back--)
					for (let ordinal = 0; ordinal < NEW; ordinal++) {
						const bytes = row(back, ordinal);
						// The classifier tries the current plane first, then the row's own epoch.
						const current = extract(owner, bytes, epoch);
						if (back === epoch) expect(current.ok).toBe(true);
						else {
							expect(current).toEqual({ ok: false, reason: "not-authenticated" });
							expect(extract(owner, bytes, back).ok).toBe(true);
						}
					}
			kernel.push(f.extract.mock.calls.length - k0);
			resolutions.push(resolver.mock.calls.length - r0);
			if (epoch === 4) {
				// A key revoked within the epoch is a new ACL snapshot: never carried, always resolved.
				const revoked = vi.fn((): undefined => undefined);
				expect(extract(owner, row(epoch, 0), epoch, Object.freeze({ epoch, revoked: true }), revoked)).toEqual({
					ok: false,
					reason: "not-authenticated",
				});
				expect(revoked).toHaveBeenCalled();
			}
		}
		// Only each install's NEW rows reach the kernel (the first also proves that install's admission);
		// each resolves its key three times (the owner before, the kernel, the owner after). Carried rows and
		// other-anchor rows do neither.
		expect({ kernel, resolutions }).toEqual({
			kernel: Array(INSTALLS).fill(NEW),
			resolutions: Array(INSTALLS).fill(3 * NEW),
		});
	});
	it("row 156: a fingerprint narrows candidates only; a forced collision still decides by the exact bytes", () => {
		const f = heldFactsFixture(AHE_BOUNDED_READ_LIMITS, 24576, { fingerprint: () => "collide" });
		const other = {
			...f.input,
			receivedCanonicalPreimageBytes: encodeCanonical({ author: "alice", operation: "other" }),
		};
		const first = f.facts.extract(f.input),
			second = f.facts.extract(other);
		expect(f.extract).toHaveBeenCalledTimes(2);
		expect(f.facts.extract(f.input).vertex.operation).toEqual(first.vertex.operation);
		expect(f.facts.extract(other).vertex.operation).toBe("other");
		expect(second.vertex.operation).toBe("other");
		expect(f.extract).toHaveBeenCalledTimes(2);
		expect(f.facts.decode(other.receivedCanonicalPreimageBytes).operation).toBe("other");
		expect(f.fingerprint).toHaveBeenCalled();
	});
	it("row 156: the anchor short-circuit answers exactly what the original kernel answers over a corpus of mismatching rows", () => {
		const VERTEX_DOMAIN = "ts-drp/vertex/v3",
			SUITE = "ed25519-sha256-v3";
		const seed = Buffer.from(admissionContract.privateKeySeedHex, "hex");
		const privateKey = createPrivateKey({
			key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]),
			format: "der",
			type: "pkcs8",
		});
		const publicKey = new Uint8Array(createPublicKey(privateKey).export({ format: "der", type: "spki" })).slice(12);
		const packageBytes = encodeCanonical(budgetContract.budgetedPackage);
		const admission = prepareBlueprintAdmission({
			canonicalBlueprintPackageBytes: packageBytes,
			expectedBlueprintDigest: Buffer.from(hashDomain(budgetContract.blueprintDigestDomain, packageBytes)).toString(
				"hex"
			),
		});
		const resolver = vi.fn((author: string) =>
			author === admissionContract.vertex.author ? { bytes: publicKey, format: "raw" as const } : undefined
		);
		const anchors = [1, 2, 3].map(anchorHex);
		const corpus: { name: string; anchor: string; bytes: Uint8Array; signature: Uint8Array }[] = [];
		const add = (name: string, anchor: string, fields: Record<string, unknown>, tamper = false): void => {
			const bytes = encodeCanonical({
				kind: "drp-vertex",
				protocolMajor: 3,
				objectId: admissionContract.vertex.objectId,
				epoch: admissionContract.vertex.epoch,
				anchor,
				author: admissionContract.vertex.author,
				authorSequence: admissionContract.vertex.authorSequence,
				logicalTime: admissionContract.vertex.logicalTime,
				dependencies: admissionContract.vertex.dependencies,
				operation: { action: "append", value: name },
				...fields,
			});
			const signature = new Uint8Array(nodeSign(null, Buffer.from(hashDomain(VERTEX_DOMAIN, bytes)), privateKey));
			if (tamper) signature[0] = (signature[0] ?? 0) ^ 1;
			corpus.push({ name, anchor, bytes, signature });
		};
		for (const [index, anchor] of anchors.entries()) {
			add(`valid-${index}`, anchor, {});
			add(`ordinal-${index}`, anchor, { operation: { action: "append", requestOrdinal: index } });
			add(`sequence-${index}`, anchor, { authorSequence: 100 + index, logicalTime: 200 + index });
			add(`bad-signature-${index}`, anchor, {}, true);
			add(`over-budget-${index}`, anchor, { operation: { action: "append", value: "x".repeat(200) } });
			add(`unregistered-field-${index}`, anchor, { extra: index });
			add(`foreign-author-${index}`, anchor, { author: "mallory" });
		}
		add("non-hex-anchor", "zz", {});
		const input = (
			row: (typeof corpus)[number],
			expectedAnchor: string
		): Parameters<typeof extractAdmittedReceivedVertex>[0] => ({
			domain: VERTEX_DOMAIN,
			expectedAnchor,
			preparedBlueprintAdmission: admission,
			receivedCanonicalPreimageBytes: row.bytes.slice(),
			resolveAuthorPublicKey: resolver,
			signature: row.signature.slice(),
			suiteId: SUITE,
		});
		// Control: the well-formed rows are genuinely valid under their own anchor.
		for (const row of corpus.filter((row) => /^(valid|ordinal|sequence)-/u.test(row.name)))
			expect(extractAdmittedReceivedVertex(input(row, row.anchor)).ok, row.name).toBe(true);
		const f = heldFactsFixture(AHE_BOUNDED_READ_LIMITS, 24576, { kernel: extractAdmittedReceivedVertex as never });
		let compared = 0;
		for (const row of corpus)
			for (const expected of anchors.filter((anchor) => anchor !== row.anchor)) {
				resolver.mockClear();
				const original = extractAdmittedReceivedVertex(input(row, expected));
				const originalResolutions = resolver.mock.calls.length;
				const kernelCalls = f.extract.mock.calls.length;
				const carried = f.facts.extract(input(row, expected));
				expect(carried, `${row.name} @ ${expected}`).toEqual(original);
				expect(compareBytes(encodeCanonical(carried), encodeCanonical(original)), row.name).toBe(0);
				expect(Object.isFrozen(carried)).toBe(Object.isFrozen(original));
				expect({
					kernel: f.extract.mock.calls.length - kernelCalls,
					resolutions: resolver.mock.calls.length - originalResolutions,
				}).toEqual({ kernel: 0, resolutions: 0 });
				compared++;
			}
		expect(compared).toBe(corpus.length * anchors.length - (corpus.length - 1));
	});
	it("row 156: debug mode recomputes every carried answer and throws on divergence", () => {
		let diverge = false;
		const key = new Uint8Array(32).fill(1),
			kernel = sessionKernel(() => key);
		const f = heldFactsFixture(AHE_BOUNDED_READ_LIMITS, 24576, {
			debug: () => true,
			kernel: ((input: Parameters<typeof kernel>[0]) =>
				diverge ? { ok: false, reason: "admission-rejected" } : kernel(input)) as never,
		});
		const a1 = Object.freeze({ blueprintDigest: "d1" }),
			a2 = Object.freeze({ blueprintDigest: "d1" });
		const acl = Object.freeze({});
		const row = (n: number, admission: unknown, anchor?: string): Record<string, unknown> => ({
			...f.input,
			preparedBlueprintAdmission: admission,
			expectedAnchor: anchorHex(1),
			receivedCanonicalPreimageBytes: encodeCanonical({
				author: "alice",
				anchor: anchor ?? anchorHex(1),
				operation: { n },
			}),
		});
		f.facts.extract(row(1, a1), acl);
		f.facts.extract(row(2, a2), acl);
		const before = f.extract.mock.calls.length;
		expect(f.facts.extract(row(1, a2), acl).ok).toBe(true); // carried by digest + ACL snapshot, recomputed
		expect(f.facts.extract(row(3, a1, anchorHex(2)))).toEqual({ ok: false, reason: "not-authenticated" }); // short-circuit, recomputed
		expect(f.extract.mock.calls.length - before).toBe(2);
		diverge = true;
		expect(() => f.facts.extract(row(1, a2), acl)).toThrow(
			"creator vertex fact carry diverged from the original kernel"
		);
	});
});

// Exercise the ORIGINAL private owner declarations at deterministic seams.
// This proves dispatch/lifetime behavior, not native or cryptographic acceptance.
function executeLiveOwner<T>(names: readonly string[], expression: string, bindings: Record<string, unknown>): T {
	const declarations = names
		.map((name) => staticFunctionDeclaration("../src/v3-live.ts", name, `LIVE_OWNER_MISSING:${name}`))
		.join("\n");
	const code = transpileBody(declarations + "\nreturn " + expression + ";", ts.ModuleKind.ESNext);
	return new Function(...Object.keys(withExactStandIns(bindings)), code)(
		...Object.values(withExactStandIns(bindings))
	) as T;
}

describe("same-owner explicit readiness refresh custody", () => {
	function fixture(): {
		calls: string[];
		hold: object;
		prior: object;
		replacement: object;
		registration: { store: object; liveJournalStore: object; currentTrust: object };
		input: {
			promotionContext: object;
			readOrdinaryApplicationResourceBound(): void;
			snapshotStore: object;
			ordinaryFinishingWindow: object;
			prospectiveSettlementPreview(): void;
		};
		runtime: { release: Mock<() => Promise<void>> };
		proof: { release: Mock<() => Promise<void>> };
		acquire: Mock<() => Promise<{ release: Mock<() => Promise<void>> } | undefined>>;
		prepare: Mock<() => Promise<object | undefined>>;
		resolver: Mock<() => { release: Mock<() => Promise<void>> } | undefined>;
		releaseHold: Mock<() => Promise<void>>;
		capacityRefusal: object;
		run(): Promise<object | undefined>;
	} {
		const fnText = staticFunctionDeclaration(
			"../src/creator-close.ts",
			"refreshCreatorOrdinarySourceReadiness",
			"READINESS_REFRESH_OWNER_MISSING"
		);
		const hold = {},
			prior = {},
			replacement = {},
			calls: string[] = [];
		const runtime = {
			release: vi.fn(() => {
				calls.push("release-runtime");
				return Promise.resolve();
			}),
		};
		const proof = {
			release: vi.fn(() => {
				calls.push("release-proof");
				return Promise.resolve();
			}),
		};
		const registration = {
			store: {},
			liveJournalStore: {},
			currentTrust: {},
			objectId: "room",
			sealOrdinaryIssuanceMaintenanceRuntime: vi.fn(() => {
				calls.push("seal-runtime");
				return Promise.resolve(hold as object | undefined);
			}),
		};
		const input = {
			promotionContext: { catalog: {} },
			readOrdinaryApplicationResourceBound: (): void => {},
			storageIncarnation: "incarnation",
			snapshotStore: {},
			ordinaryFinishingWindow: { maxAdditionalLocalRows: 5 },
			prospectiveSettlementPreview: (): void => {},
		};
		const acquire = vi.fn(() => {
			calls.push("fresh-proof");
			return Promise.resolve(proof as typeof proof | undefined);
		});
		const prepare = vi.fn(() => {
			calls.push("prepare");
			return Promise.resolve(replacement as object | undefined);
		});
		const resolver = vi.fn(() => runtime as typeof runtime | undefined),
			releaseHold = vi.fn(() => {
				calls.push("release-hold");
				return Promise.resolve();
			});
		const capacityRefusal = {};
		const bindings = {
			resolveCreatorOrdinaryIssuanceRuntimeHold: resolver,
			releaseCreatorOrdinaryIssuanceRuntimeHold: releaseHold,
			isCreatorOrdinarySourceCapacityRefusal: (value: unknown): boolean => value === capacityRefusal,
			acquireCreatorOrdinaryIssuanceMaintenanceProof: acquire,
			prepareCreatorOrdinaryIssuanceProofSourceReadiness: prepare,
		};
		const js = transpileBody(fnText + "\nreturn refreshCreatorOrdinarySourceReadiness;");
		const refresh = new Function(...Object.keys(withExactStandIns(bindings)), js)(
			...Object.values(withExactStandIns(bindings))
		);
		return {
			calls,
			hold,
			prior,
			replacement,
			registration,
			input,
			runtime,
			proof,
			acquire,
			prepare,
			resolver,
			releaseHold,
			capacityRefusal,
			run: (): Promise<object | undefined> => refresh(registration, input, prior),
		};
	}
	it("reopens a new complete proof for the exact hint and joins it before delivering a replacement", async () => {
		const f = fixture();
		let finish!: () => void;
		f.proof.release.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					f.calls.push("release-proof");
					finish = resolve;
				})
		);
		let delivered = false;
		const task = f.run().then((value: unknown) => {
			delivered = true;
			return value;
		});
		while (finish === undefined) await Promise.resolve();
		expect(delivered).toBe(false);
		expect(f.calls).toEqual(["seal-runtime", "fresh-proof", "prepare", "release-proof"]);
		finish();
		expect(await task).toBe(f.replacement);
		expect(f.acquire.mock.calls[0]).toEqual([
			{
				...f.input.promotionContext,
				objectId: "room",
				store: f.registration.store,
				snapshotStore: f.input.snapshotStore,
				liveJournalStore: f.registration.liveJournalStore,
			},
			f.hold,
			f.registration.currentTrust,
			f.prior,
		]);
		expect(f.prepare.mock.calls[0]).toEqual([
			f.proof,
			{
				reader: f.input.readOrdinaryApplicationResourceBound,
				storageIncarnation: "incarnation",
				actualProducerChunkBytes: 131072,
				window: f.input.ordinaryFinishingWindow,
				settlementPreview: f.input.prospectiveSettlementPreview,
			},
		]);
	});
	it("treats only unsupported correspondence as a miss and still joins the actual admitted owner", async () => {
		const noProof = fixture();
		noProof.acquire.mockResolvedValueOnce(undefined);
		expect(await noProof.run()).toBeUndefined();
		expect(noProof.runtime.release).toHaveBeenCalledTimes(1);
		expect(noProof.prepare).not.toHaveBeenCalled();
		const unprepared = fixture();
		unprepared.prepare.mockResolvedValueOnce(undefined);
		expect(await unprepared.run()).toBeUndefined();
		expect(unprepared.proof.release).toHaveBeenCalledTimes(1);
		const noRuntime = fixture();
		noRuntime.resolver.mockReturnValueOnce(undefined);
		expect(await noRuntime.run()).toBeUndefined();
		expect(noRuntime.releaseHold).toHaveBeenCalledExactlyOnceWith(noRuntime.hold);
		expect(noRuntime.acquire).not.toHaveBeenCalled();
	});
	it("preserves authentication, stale-storage, accounting and cleanup failures instead of silently falling back", async () => {
		for (const owner of ["acquire", "prepare"] as const) {
			const f = fixture(),
				failure = Error(`${owner} actual safety refusal`);
			f[owner].mockRejectedValueOnce(failure);
			await expect(f.run()).rejects.toBe(failure);
			expect(owner === "acquire" ? f.runtime.release : f.proof.release).toHaveBeenCalledTimes(1);
		}
		const capacity = fixture();
		capacity.prepare.mockRejectedValueOnce(capacity.capacityRefusal);
		expect(await capacity.run()).toBeUndefined();
		expect(capacity.proof.release).toHaveBeenCalledTimes(1);
		const f = fixture(),
			failure = Error("original authentication failure"),
			cleanup = Error("join failed");
		f.prepare.mockRejectedValueOnce(failure);
		f.proof.release.mockRejectedValueOnce(cleanup);
		try {
			await f.run();
			throw Error("must refuse");
		} catch (error) {
			expect(error).toBeInstanceOf(AggregateError);
			expect((error as AggregateError).errors).toEqual([failure, cleanup]);
		}
		const badJoin = fixture();
		badJoin.prepare.mockRejectedValueOnce(badJoin.capacityRefusal);
		badJoin.proof.release.mockRejectedValueOnce(cleanup);
		await expect(badJoin.run()).rejects.toBeInstanceOf(AggregateError);
	});
});

describe("ordinary runtime candidate-free readiness producer", () => {
	it("uses only its own admitted native capture and refuses commit after context change, interruption or release", async () => {
		const tree = staticSourceTree("../src/v3-live.ts"),
			matches: ts.FunctionExpression[] = [];
		const visit = (node: ts.Node): void => {
			if (
				ts.isPropertyAssignment(node) &&
				node.name.getText(tree) === "captureReadinessPreparation" &&
				ts.isFunctionExpression(node.initializer)
			)
				matches.push(node.initializer);
			ts.forEachChild(node, visit);
		};
		visit(tree);
		expect(matches).toHaveLength(1);
		type Commit = ReturnType<typeof vi.fn<() => boolean>>;
		type Staged = { preparation: object; commit(): boolean };
		const make = (): {
			method(this: object, accounting: object): Promise<Staged | undefined>;
			replaceNative(): void;
			state: { alive: boolean; identity: object; native: { rows: object; control: null }; available: boolean };
			child: object;
			lifetime: object;
			nativeChildren: Set<object>;
			registration: object;
			facts: { check(): void };
			commit: Commit;
			capture: ReturnType<typeof vi.fn<() => Promise<{ preparation: object; commit: Commit }>>>;
			preparation: object;
		} => {
			const state = { alive: true, identity: {}, native: { rows: {}, control: null }, available: true };
			const child = {},
				lifetime = {},
				nativeChildren = new Set([child]),
				registration = {};
			const facts = {
				check: (): void => {
					if (!state.alive) throw Error("runtime revoked");
				},
			};
			const commit = vi.fn(() => true),
				preparation = {},
				capture = vi.fn(() => Promise.resolve({ preparation, commit }));
			const bindings = {
				state,
				lifetime,
				nativeChildren,
				issuanceChild: child,
				registration,
				facts,
				ObjectFreeze: Object.freeze,
				creatorOrdinaryIssuanceSourceIdentity: (): typeof state.identity => state.identity,
				captureOrdinaryReadinessPreparationForSizing: capture,
				admit: (job: () => Promise<unknown>): Promise<unknown> => job(),
			};
			const js = transpileBody(
				`let nativeIssuanceCapture=state.native,issuanceBorrowAvailable=state.available;
			 const method=${matches[0].getText(tree)};return {method,replaceNative:()=>{nativeIssuanceCapture={rows:{},control:null};}};`
			);
			return {
				...new Function(...Object.keys(withExactStandIns(bindings)), js)(...Object.values(withExactStandIns(bindings))),
				state,
				child,
				lifetime,
				nativeChildren,
				registration,
				facts,
				commit,
				capture,
				preparation,
			};
		};
		const f = make(),
			accounting = {},
			staged = expectPresent(await f.method.call(f.lifetime, accounting));
		expect(staged.preparation).toBe(f.preparation);
		// ea4eb158: the capture's control parameter is DurableIssuanceRetirementControl | undefined;
		// the producer normalizes an absent native control (null) to undefined.
		expect(f.capture).toHaveBeenCalledExactlyOnceWith(
			f.facts,
			f.registration,
			f.state.identity,
			f.state.native.rows,
			undefined,
			accounting
		);
		expect(staged.commit()).toBe(true);
		f.state.identity = {};
		expect(staged.commit()).toBe(false);
		const changed = make(),
			pending = expectPresent(await changed.method.call(changed.lifetime, accounting));
		changed.replaceNative();
		expect(pending.commit()).toBe(false);
		const released = make(),
			captured = expectPresent(await released.method.call(released.lifetime, accounting));
		released.state.alive = false;
		expect(captured.commit()).toBe(false);
		const missing = make();
		missing.nativeChildren.delete(missing.child);
		expect(await missing.method.call(missing.lifetime, accounting)).toBeUndefined();
		expect(missing.capture).not.toHaveBeenCalled();
		await expect(missing.method.call({}, accounting)).rejects.toThrow("foreign");
		const interrupted = make();
		interrupted.capture.mockImplementationOnce(() => {
			interrupted.state.alive = false;
			return Promise.resolve({ preparation: {}, commit: interrupted.commit });
		});
		await expect(interrupted.method.call(interrupted.lifetime, accounting)).rejects.toThrow("runtime revoked");
		expect(interrupted.commit).not.toHaveBeenCalled();
	});
});

describe("mandatory fence immutable source handoff", () => {
	it("captures exact local-fence DATA before UNKNOWN charging without feeding it to the ordinary compiler", async () => {
		const tree = staticSourceTree("../src/creator-close.ts"),
			matches: ts.Block[] = [];
		const visit = (node: ts.Node): void => {
			if (
				ts.isIfStatement(node) &&
				node.expression.getText(tree) === "quote === undefined" &&
				ts.isBlock(node.thenStatement) &&
				node.thenStatement.statements.some(
					(statement) =>
						ts.isVariableStatement(statement) &&
						statement.declarationList.declarations.some((value) => value.name.getText(tree) === "cold")
				)
			)
				matches.push(node.thenStatement);
			ts.forEachChild(node, visit);
		};
		visit(tree);
		expect(matches).toHaveLength(1);
		const make = (): {
			events: string[];
			hint: object;
			proof: object;
			unsignedBytes: Uint8Array;
			state: {
				planEffect: { kind: string };
				receivedReceipt?: object;
				input: { archive?: object; readOrdinaryApplicationResourceBound?(): void };
			};
			capture: ReturnType<typeof vi.fn<() => Promise<object | undefined>>>;
			charge: ReturnType<typeof vi.fn<(...args: readonly unknown[]) => Promise<boolean>>>;
			run(): Promise<{ ordinaryProofSource?: object; ordinaryTemplateReady: boolean }>;
		} => {
			const events: string[] = [],
				hint = {},
				proof = {},
				unsignedBytes = Uint8Array.of(1, 2),
				registration = {};
			const state: {
				planEffect: { kind: string };
				receivedReceipt?: object;
				input: { archive?: object; readOrdinaryApplicationResourceBound?(): void };
			} = {
				planEffect: { kind: "fence" },
				receivedReceipt: undefined,
				input: { readOrdinaryApplicationResourceBound: () => {} },
			};
			const capture = vi.fn(() => {
				events.push("capture-hint");
				return Promise.resolve(hint as object | undefined);
			});
			const charge = vi.fn<(...args: readonly unknown[]) => Promise<boolean>>(() => {
				events.push("charge-UNKNOWN");
				return Promise.resolve(false);
			});
			const bindings = {
				state,
				registration,
				unsignedBytes,
				prepareCreatorIssuanceMaintenanceQuote: (): Promise<{ proof: object }> => {
					events.push("cold-proof");
					return Promise.resolve({ proof });
				},
				captureCreatorOrdinaryIssuanceProofSourceForFence: capture,
				captureCreatorOrdinaryIssuanceProofSource: (): never => {
					throw Error("not ordinary operation authority");
				},
				chargeCreatorIssuanceMaintenanceQuote: charge,
				report: (): void => {
					events.push("observe");
				},
				// The job's host checkpoint between cold quote spans; its budget never expires here.
				cooperate: (): Promise<undefined> => Promise.resolve(undefined),
			};
			const js = transpileBody(
				`return (async()=>{let quote,ordinaryProofSource,ordinaryTemplateReady=false;
			 const ordinaryDomain=false,{input,planEffect,receivedReceipt}=state;
			 ${matches[0].getText(tree)}
			 return {quote,ordinaryProofSource,ordinaryTemplateReady};})();`
			);
			return {
				events,
				hint,
				proof,
				unsignedBytes,
				state,
				capture,
				charge,
				run: (): Promise<{ ordinaryProofSource?: object; ordinaryTemplateReady: boolean }> =>
					new Function(...Object.keys(withExactStandIns(bindings)), js)(...Object.values(withExactStandIns(bindings))),
			};
		};
		const f = make(),
			result = await f.run();
		expect(f.events.slice(0, 3)).toEqual(["cold-proof", "capture-hint", "charge-UNKNOWN"]);
		expect(f.capture).toHaveBeenCalledExactlyOnceWith(f.proof, f.unsignedBytes);
		// No ordinary source reaches the compiler on the fence path (the source argument), and the
		// fence capture is not the retained source, so no first compile is deferred.
		expect(f.charge.mock.calls[0][3]).toBeUndefined();
		expect(f.charge.mock.calls[0][4]).toBe(false);
		expect(result.ordinaryProofSource).toBe(f.hint);
		expect(result.ordinaryTemplateReady).toBe(false);
		// A live archive changes nothing here: the captured DATA holds no archive fact. The fast proof that uses it
		// sizes the archive itself, from a status it reads when it is prepared and again for each message.
		const archived = make();
		archived.state.input.archive = {};
		const archivedResult = await archived.run();
		expect(archived.events.slice(0, 3)).toEqual(["cold-proof", "capture-hint", "charge-UNKNOWN"]);
		expect(archived.capture).toHaveBeenCalledExactlyOnceWith(archived.proof, archived.unsignedBytes);
		expect(archived.charge.mock.calls[0][3]).toBeUndefined();
		expect(archivedResult.ordinaryProofSource).toBe(archived.hint);
		expect(archivedResult.ordinaryTemplateReady).toBe(false);
		for (const unsupported of ["replacement", "received", "no-bound"] as const) {
			const g = make();
			if (unsupported === "replacement") g.state.planEffect = { kind: "replacement" };
			if (unsupported === "received") g.state.receivedReceipt = {};
			if (unsupported === "no-bound") delete g.state.input.readOrdinaryApplicationResourceBound;
			expect((await g.run()).ordinaryProofSource).toBeUndefined();
			expect(g.capture).not.toHaveBeenCalled();
			expect(g.charge).toHaveBeenCalledTimes(1);
		}
		const noHint = make();
		noHint.capture.mockResolvedValueOnce(undefined);
		expect((await noHint.run()).ordinaryProofSource).toBeUndefined();
		expect(noHint.charge).toHaveBeenCalledTimes(1);
		const corrupt = make(),
			error = Error("original source authentication failed");
		corrupt.capture.mockRejectedValueOnce(error);
		await expect(corrupt.run()).rejects.toBe(error);
		expect(corrupt.charge).not.toHaveBeenCalled();
	});
});

// Isolate the ORIGINAL hidden-native loop and its original replay-owned facts
// capture. Callback stubs observe dispatch only, not native/crypto acceptance.
describe("same-held census immutable input reuse", () => {
	it("keeps the real browser issuance facade immutable like the SQLite facade", async () => {
		// Fake IndexedDB checks the facade contract only; the matched healthy
		// browser fixture separately checks genuine native lifetime behavior.
		const primaryDatabaseName = "held-census-frozen-browser-facade";
		const store = await createBrowserDurableIssuanceStore({ primaryDatabaseName });
		try {
			expect(Object.isFrozen(store)).toBe(true);
			const read = store.readIssued;
			expect(Reflect.set(store, "readIssued", () => Promise.resolve(null))).toBe(false);
			expect(store.readIssued).toBe(read);
			expect(await store.readLineage({ objectId: "room", author: "writer" })).toEqual({ next: 0, exhausted: false });
		} finally {
			await store.close();
			await new Promise<void>((resolve, reject) => {
				const request = indexedDB.deleteDatabase(`${primaryDatabaseName}--drp-issuance-v1`);
				request.onsuccess = (): void => resolve();
				request.onerror = (): void => reject(request.error);
				request.onblocked = (): void => reject(Error("frozen browser facade cleanup blocked"));
			});
		}
	});
	type Check = (held: object) => Promise<boolean | undefined>;
	type NativeImage = {
		rows: {
			issued: { preimage: Uint8Array; signature: Uint8Array }[];
			lineages: never[];
			plans: never[];
			outbox: never[];
		};
		image: { digest: string };
		control: { revision: number } | null;
	};
	function fixture(): {
		state: {
			alive: boolean;
			live: boolean;
			identity: object;
			key: { format: string; bytes: Uint8Array };
			native: NativeImage;
			pages: unknown[];
			replay: boolean;
		};
		read: Mock<() => Promise<NativeImage>>;
		page: Mock<() => Promise<unknown[]>>;
		replay: Mock<() => Promise<boolean>>;
		registration: {
			issuanceStore: Readonly<{ readOutboxPage: Mock<() => Promise<unknown[]>> }>;
			liveJournalStore: Readonly<{ readiness(): void; readPage(): void }>;
			closeVertices: Map<string, { kind?: string; hash?: string; operation?: { bytes: Uint8Array } }>;
			closeCharges: Map<string, number>;
			closeAuthors: Map<string, { author: string; authorSequence: number }>;
			pendingIngress: Map<unknown, unknown>;
			pendingIngressBytes: number;
			payload: {
				trust: { trust: { objectId: string; currentEpoch: number } };
				provenance: { epoch: number };
				parameters: { maxEpochVertices: number };
				exactProjectionBytes: Uint8Array;
				catalog: { canonicalBlueprintPackageBytes: Uint8Array; exactArtifactBytes: Uint8Array };
			};
			authorization: { kind: string; value: { writers: string[]; nonCanonical?(): number } };
			issuanceScope: { objectId: string; author: string };
			historicalIssuance: {
				capability: object;
				originalIssuanceStore: Readonly<{ readOutboxPage: Mock<() => Promise<unknown[]>> }>;
				count: number;
				countedSequences: Set<number>;
				maxEpochVertices: number;
				scopeAuthorMatches: boolean;
			};
		};
		runtime: {
			currentTrust: { objectId: string; currentEpoch: number };
			sourceBound: boolean;
			pendingIngress: never[];
			pendingIngressBytes: number;
		};
		held: Readonly<{
			store: Readonly<{ readOutboxPage: Mock<() => Promise<unknown[]>> }>;
			objectId: "room";
			available(): boolean;
		}>;
		captured: {
			pages: { afterKey: null; bytes: Uint8Array }[];
			applicationPolicyRead: boolean;
			retainedBytes: number;
			overCapacity: boolean;
			nativeCurrent?: { checkCurrent(): Promise<boolean> };
		};
		floors: WeakMap<object, unknown>;
		counted: Set<number>;
		make(journalCurrent?: (held: unknown) => Promise<boolean | undefined>): Check | undefined;
	} {
		const state = {
			alive: true,
			live: true,
			identity: {},
			key: { format: "raw", bytes: new Uint8Array(32).fill(4) },
			native: {
				rows: {
					issued: [{ preimage: Uint8Array.of(7), signature: new Uint8Array(64) }],
					lineages: [],
					plans: [],
					outbox: [],
				},
				image: { digest: "actual" },
				control: null as { revision: number } | null,
			},
			pages: [] as unknown[],
			replay: true,
		};
		const copy = <T>(value: T): T => decodeCanonical(encodeCanonical(value)) as T;
		const read = vi.fn(() => Promise.resolve(copy(state.native))),
			page = vi.fn(() => Promise.resolve(copy(state.pages))),
			replay = vi.fn(() => Promise.resolve(state.replay));
		const store = Object.freeze({ readOutboxPage: page }),
			maintenance = Object.freeze({ readBoundedRecoveryCensus: read });
		const floors = new WeakMap(),
			trust = { objectId: "room", currentEpoch: 3 },
			counted = new Set([1]);
		const historicalIdentity = Object.freeze({ closedEpoch: 2, author: "writer" });
		const registration = {
			issuanceStore: store,
			liveJournalStore: Object.freeze({ readiness: () => {}, readPage: () => {} }),
			closeVertices: new Map<string, { kind?: string; hash?: string; operation?: { bytes: Uint8Array } }>([
				["vertex", { kind: "drp-vertex", hash: "vertex", operation: { bytes: Uint8Array.of(3) } }],
			]),
			closeCharges: new Map([["vertex", 80]]),
			closeAuthors: new Map([["vertex", { author: "writer", authorSequence: 1 }]]),
			pendingIngress: new Map(),
			pendingIngressBytes: 0,
			payload: {
				trust: { trust },
				provenance: { epoch: 3 },
				parameters: { maxEpochVertices: 64 },
				exactProjectionBytes: Uint8Array.of(1),
				catalog: { canonicalBlueprintPackageBytes: Uint8Array.of(2), exactArtifactBytes: Uint8Array.of(3) },
			},
			authorization: {
				kind: "latched-acl",
				value: { writers: ["writer"] } as { writers: string[]; nonCanonical?(): number },
			},
			issuanceScope: { objectId: "room", author: "writer" },
			historicalIssuance: {
				capability: {},
				originalIssuanceStore: store,
				count: 1,
				countedSequences: counted,
				maxEpochVertices: 64,
				scopeAuthorMatches: true,
			},
		};
		// captureCreatorRecoveryRuntime's shape: the pending ingress it captured (none here).
		const runtime = { currentTrust: trust, sourceBound: true, pendingIngress: [], pendingIngressBytes: 0 },
			held = Object.freeze({ store, objectId: "room", available: () => state.alive });
		const captured: {
			pages: { afterKey: null; bytes: Uint8Array }[];
			applicationPolicyRead: boolean;
			retainedBytes: number;
			overCapacity: boolean;
			nativeCurrent?: { checkCurrent(): Promise<boolean> };
		} = {
			pages: [{ afterKey: null, bytes: encodeCanonical(state.pages) }],
			applicationPolicyRead: false,
			retainedBytes: 1,
			overCapacity: false,
		};
		const prepare = executeLiveOwner<
			(
				owner: typeof registration,
				current: typeof runtime,
				replay: { verify(): Promise<boolean> },
				bytes: Uint8Array,
				available: () => boolean,
				inputs: typeof captured,
				hold: typeof held,
				journalCurrent?: (held: unknown) => Promise<boolean | undefined>
			) => Check | undefined
		>(
			[
				"captureCreatorOrdinaryPreparedVertex",
				"creatorOrdinaryPreparedVertexCurrent",
				"creatorOrdinaryPreparedVerticesCurrent",
				"prepareCreatorUnchangedHeldCensusRead",
			],
			"prepareCreatorUnchangedHeldCensusRead",
			{
				ObjectIsFrozen: Object.isFrozen,
				ObjectFreeze: Object.freeze,
				Uint8ArrayConstructor: Uint8Array,
				ReflectApply: Reflect.apply,
				SetPrototypeValues: Set.prototype.values,
				SetIteratorNext: Object.getPrototypeOf(new Set().values()).next,
				ISSUANCE_RETIREMENT_LIMITS: { maxRows: 4096 },
				AHE_BOUNDED_READ_LIMITS,
				creatorIssuanceUnionBytes,
				preparedMigrationTargetFloors: floors,
				creatorOriginalIssuanceStore: () => store,
				durableIssuancePruningMaintenanceForStore: (value: unknown) => (value === store ? maintenance : undefined),
				creatorOrdinaryIssuanceSourceIdentity: () => state.identity,
				resolveVerifiedCreatorHistoricalIssuance: () => Object.freeze({ ...historicalIdentity }),
				resolveV3AuthorizedAuthor: () => state.key,
				captureCreatorOrdinaryDimensionIntegrity: (value: unknown) => {
					const bytes = encodeCanonical(value);
					return (): boolean => {
						try {
							return compareBytes(encodeCanonical(value), bytes) === 0;
						} catch {
							return false;
						}
					};
				},
				encodeCanonical,
				decodeCanonical,
				sameBytes: (a: Uint8Array, b: Uint8Array) => compareBytes(a, b) === 0,
			}
		);
		const make = (journalCurrent?: (held: unknown) => Promise<boolean | undefined>): Check | undefined =>
			prepare(
				registration,
				runtime,
				{ verify: replay },
				encodeCanonical({ nativeIssuance: state.native }),
				() => state.live,
				captured,
				held,
				journalCurrent
			);
		return { state, read, page, replay, registration, runtime, held, captured, floors, counted, make };
	}
	it("reads complete native inputs and replay freshly on every call, owning isolated page bytes", async () => {
		const f = fixture(),
			check = expectPresent(f.make());
		expect(check).toBeTypeOf("function");
		f.captured.pages[0].bytes.fill(255);
		f.captured.pages.length = 0;
		expect(await check(f.held)).toBe(true);
		expect(await check(f.held)).toBe(true);
		expect(f.read).toHaveBeenCalledTimes(2);
		expect(f.page).toHaveBeenCalledTimes(2);
		expect(f.replay).toHaveBeenCalledTimes(2);
		expect(await check({ ...f.held })).toBeUndefined(); // No new lease/reopen borrowing.
	});
	it("uses an original held-native probe without recopying rows, but checks replay, context and revocation freshly", async () => {
		const f = fixture(),
			current = vi.fn(() => Promise.resolve(true));
		f.captured.nativeCurrent = Object.freeze({ checkCurrent: current });
		const check = expectPresent(f.make());
		expect(await check(f.held)).toBe(true);
		expect(await check(f.held)).toBe(true);
		expect(current).toHaveBeenCalledTimes(2);
		expect(f.replay).toHaveBeenCalledTimes(2);
		expect(f.read).not.toHaveBeenCalled();
		expect(f.page).not.toHaveBeenCalled();
		current.mockResolvedValueOnce(false);
		expect(await check(f.held)).toBeUndefined();
		f.state.replay = false;
		expect(await check(f.held)).toBe(false);
		f.state.replay = true;
		current.mockImplementationOnce(() => {
			f.registration.authorization.value.writers.push("foreign");
			return Promise.resolve(true);
		});
		expect(await check(f.held)).toBeUndefined();
		f.registration.authorization.value.writers.pop();
		f.state.alive = false;
		const calls = current.mock.calls.length;
		expect(await check(f.held)).toBeUndefined();
		expect(current).toHaveBeenCalledTimes(calls);
	});
	it("reuses only a verified same-held journal image, preserving fresh graph, charge, key and mutable-leaf checks", async () => {
		const f = fixture(),
			currency = vi.fn(() => Promise.resolve(true as boolean | undefined));
		f.captured.nativeCurrent = { checkCurrent: (): Promise<boolean> => Promise.resolve(true) };
		const check = expectPresent(f.make(currency));
		expect(await check(f.held)).toBe(true);
		expect(await check(f.held)).toBe(true);
		expect(currency).toHaveBeenCalledTimes(2);
		expect(f.replay).not.toHaveBeenCalled();
		currency.mockResolvedValueOnce(undefined);
		expect(await check(f.held)).toBe(true);
		expect(f.replay).toHaveBeenCalledTimes(1);
		for (const change of ["operation", "charge", "key", "identity", "map-row", "size"] as const) {
			const g = fixture(),
				current = expectPresent(g.make(() => Promise.resolve(true)));
			if (change === "operation") expectPresent(g.registration.closeVertices.get("vertex")?.operation).bytes[0] ^= 1;
			if (change === "charge") g.registration.closeCharges.set("vertex", 81);
			if (change === "key") g.state.key.bytes[0] ^= 1;
			if (change === "identity") g.registration.closeAuthors.set("vertex", { author: "writer", authorSequence: 2 });
			if (change === "map-row")
				g.registration.closeVertices.set("vertex", {
					kind: "drp-vertex",
					hash: "vertex",
					operation: { bytes: Uint8Array.of(3) },
				});
			if (change === "size") g.registration.closeVertices.set("other", {});
			expect(await current(g.held), change).toBe(false);
		}
	}, 60_000);
	it("keeps journal currency unarmed until full verification, and refuses to reuse released or changed native owners", async () => {
		const check = executeLiveOwner<
			(current: object, held: object, registration: object) => Promise<boolean | undefined>
		>(["checkCreatorHeldRecoveryJournal"], "checkCreatorHeldRecoveryJournal", {});
		const state = { alive: true },
			held = { available: (): boolean => state.alive },
			producer = (): void => {},
			owner = { readRetirementImage: producer };
		const native = vi.fn<() => Promise<{ ok: true; value: null } | { ok: false }>>(() =>
			Promise.resolve({ ok: true, value: null })
		);
		const current = { held, owner, producer, probe: { checkCurrent: native }, verified: false },
			registration = { liveJournalStore: owner };
		expect(await check(current, held, registration)).toBeUndefined();
		expect(native).not.toHaveBeenCalled();
		current.verified = true;
		expect(await check(current, held, registration)).toBe(true);
		expect(native).toHaveBeenCalledTimes(1);
		expect(await check(current, { ...held }, registration)).toBeUndefined();
		native.mockResolvedValueOnce({ ok: false });
		expect(await check(current, held, registration)).toBeUndefined();
		owner.readRetirementImage = (): void => {};
		expect(await check(current, held, registration)).toBeUndefined();
		owner.readRetirementImage = producer;
		let finish!: (value: { ok: true; value: null }) => void;
		native.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finish = resolve;
				})
		);
		const pending = check(current, held, registration);
		state.alive = false;
		finish({ ok: true, value: null });
		expect(await pending).toBeUndefined();
		expect(await check(current, held, registration)).toBeUndefined();
	});
	it("refuses changed complete PRE, signatures, controls or replay even with unchanged image metadata", async () => {
		for (const change of ["preimage", "signature", "control", "replay"] as const) {
			const f = fixture(),
				check = expectPresent(f.make());
			if (change === "replay") f.state.replay = false;
			else if (change === "control") f.state.native.control = { revision: 1 };
			else f.state.native.rows.issued[0][change][0] ^= 1;
			expect(await check(f.held), change).toBe(false);
		}
	});
	it("requests original validation for changed context, history counters, foreign view or prepared floor", async () => {
		for (const change of [
			"identity",
			"authorization",
			"history",
			"history-append",
			"metadata",
			"scope",
			"foreign",
			"floor",
			"carrier",
		] as const) {
			const f = fixture(),
				check = expectPresent(f.make());
			if (change === "identity") f.state.identity = {};
			if (change === "authorization") f.registration.authorization.value.writers.push("foreign");
			if (change === "history") {
				f.counted.clear();
				f.registration.historicalIssuance.count = 0;
			}
			if (change === "history-append") f.counted.add(2);
			if (change === "metadata") f.registration.payload.parameters = { maxEpochVertices: 63 };
			if (change === "scope") f.registration.issuanceScope = { objectId: "foreign", author: "writer" };
			if (change === "foreign") f.state.pages.push({ objectId: "other-room" });
			if (change === "floor") f.floors.set(f.registration, {});
			if (change === "carrier") f.registration.payload.catalog.exactArtifactBytes[0] ^= 1;
			expect(await check(f.held), change).toBeUndefined();
		}
	}, 60_000);
	it("joins a delayed native read without delivering reusable facts after revocation", async () => {
		const f = fixture(),
			check = expectPresent(f.make());
		let finish!: (value: typeof f.state.native) => void;
		f.read.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finish = resolve;
				})
		);
		const pending = check(f.held);
		f.state.alive = false;
		finish(f.state.native);
		expect(await pending).toBeUndefined();
		expect(f.replay).not.toHaveBeenCalled();
	});
	it("treats optional context/view encoding failures as misses but preserves native and replay errors", async () => {
		const malformed = fixture(),
			check = expectPresent(malformed.make());
		malformed.registration.authorization.value.nonCanonical = (): number => 1;
		expect(await check(malformed.held)).toBeUndefined();
		const view = fixture(),
			viewCheck = expectPresent(view.make());
		view.page.mockResolvedValueOnce([{ nonCanonical: (): number => 1 }]);
		expect(await viewCheck(view.held)).toBeUndefined();
		for (const port of ["read", "page", "replay"] as const) {
			const f = fixture(),
				current = expectPresent(f.make()),
				error = Error(`original ${port} failure`);
			f[port].mockRejectedValueOnce(error);
			await expect(current(f.held)).rejects.toBe(error);
		}
	}, 60_000);
	it("keeps callback-bearing and over-capacity work on the complete original path", () => {
		for (const flag of ["applicationPolicyRead", "overCapacity"] as const) {
			const f = fixture();
			f.captured[flag] = true;
			expect(f.make()).toBeUndefined();
		}
		const f = fixture();
		f.runtime.sourceBound = false;
		expect(f.make()).toBeUndefined();
	});
});

function hiddenNativeOutboxFixture(kind: "pinned" | "covered" | "settled" | "member-frontier" = "pinned"): {
	run(): Promise<{ rows: unknown[]; scopes: Map<unknown, unknown> }>;
	vertexFacts: object;
	registration: { issuanceStore: object };
	historical: { capability: object };
	native: { authorSequence: number; digest: Uint8Array; publishState: string };
	nativeRows: { issued: object[] };
	current: { identity: { author: string; objectId: string } | undefined };
	pinned: Mock<(..._args: unknown[]) => { author: string; authorSequence: number; digest: string } | undefined>;
	covered: Mock<(...args: unknown[]) => { author: string; authorSequence: number; digest: string } | undefined>;
	settled: Mock<(..._args: unknown[]) => { author: string; authorSequence: number; digest: string } | undefined>;
	resolve: Mock<() => { author: string; objectId: string } | undefined>;
	count: Mock<() => boolean>;
	settlement: Mock<() => object | undefined>;
	frontier: object;
	fields: Mock<(...args: unknown[]) => unknown[]>;
	rows: unknown[];
} {
	const tree = staticSourceTree("../src/v3-live.ts");
	const owner = tree.statements.find(
		(node): node is ts.FunctionDeclaration =>
			ts.isFunctionDeclaration(node) && node.name?.text === "readCreatorRecoveryDependencyCensus"
	);
	if (owner?.body === undefined) throw Error("RECOVERY_CENSUS_OWNER_MISSING");
	const capture = owner.body.statements.find(
		(node) =>
			ts.isVariableStatement(node) &&
			node.declarationList.declarations.some((declaration) => declaration.name.getText(tree) === "vertexFacts")
	);
	const loop = owner.body.statements.filter(
		(node): node is ts.ForOfStatement =>
			ts.isForOfStatement(node) && node.expression.getText(tree) === "nativeRows.outbox"
	);
	if (capture === undefined || loop.length !== 1) throw Error("HIDDEN_NATIVE_OUTBOX_LOOP_MISSING");
	const vertexFacts = {},
		replay = {},
		issuanceStore = {},
		capability = {};
	const historical = {
		capability,
		filteredIssuanceStore: issuanceStore,
		memberFrontier: kind === "member-frontier" ? {} : undefined,
	};
	const registration = {
		issuanceStore,
		historicalIssuance: historical,
		payload: {},
		authorization: {},
		exactCanonicalPinnedGenesisBootstrapOperationBytes: Uint8Array.of(1),
	};
	const native = {
		author: "alice",
		authorSequence: 4,
		objectId: "object",
		digest: new Uint8Array(32).fill(7),
		publishState: "published",
	};
	const nativeRows = {
		outbox: [native],
		issued: [
			{
				author: native.author,
				authorSequence: native.authorSequence,
				canonicalPreimageBytes: Uint8Array.of(2),
				signature: new Uint8Array(64).fill(3),
				digest: native.digest,
			},
		],
	};
	const current = {
		identity: { author: native.author, objectId: native.objectId } as { author: string; objectId: string } | undefined,
	};
	const authenticated = {
		author: native.author,
		authorSequence: native.authorSequence,
		digest: Buffer.from(native.digest).toString("hex"),
	};
	const pinned = vi.fn((..._args: unknown[]) => (kind === "pinned" ? authenticated : undefined));
	const covered = vi.fn((...args: unknown[]) =>
		(kind === "covered" && args[4] === "historical") || (kind === "member-frontier" && args[4] === "member-frontier")
			? authenticated
			: undefined
	);
	const settled = vi.fn((..._args: unknown[]) => (kind === "settled" ? authenticated : undefined));
	const resolve = vi.fn(() => current.identity),
		count = vi.fn(() => true);
	const frontier = {},
		settlement = vi.fn(() => (kind === "member-frontier" ? undefined : frontier));
	const fields = vi.fn((...args: unknown[]) => args);
	const rows: unknown[] = [],
		scopes = new Map();
	const bindings = {
		checkpoint: createWorkCheckpoint(),
		live: (): boolean => true,
		registration,
		nativeRows,
		currentTrust: { genesisAnchorDigest: "genesis" },
		observation: { replay },
		creatorReplayReads: new WeakMap([[replay, { vertexFacts }]]),
		visibleNative: new Map(),
		rows,
		scopes,
		resolveVerifiedCreatorHistoricalIssuance: resolve,
		countHistoricalIssuanceRow: count,
		authenticatedPinnedGenesisOutboxRow: pinned,
		authenticatedCoveredHistoricalOutboxRow: covered,
		authenticatedSettlementSourceRow: settled,
		settlementFrontierFromHistory: settlement,
		creatorIssuanceCensusFields: fields,
		lowerHexDigest: (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex"),
	};
	const code = transpileBody(
		`${capture.getText(tree)}\n${loop[0].getText(tree)}\nreturn {rows, scopes};`,
		ts.ModuleKind.ESNext
	);
	const run = (): Promise<{ rows: typeof rows; scopes: typeof scopes }> =>
		new Function(...Object.keys(withExactStandIns(bindings)), `return (async () => {${code}})();`)(
			...Object.values(withExactStandIns(bindings))
		);
	return {
		run,
		vertexFacts,
		registration,
		historical,
		native,
		nativeRows,
		current,
		pinned,
		covered,
		settled,
		resolve,
		count,
		settlement,
		frontier,
		fields,
		rows,
	};
}

describe("hidden native outbox census verification facts", () => {
	it("passes the replay's exact owner to all three original authentication seams", async () => {
		for (const kind of ["pinned", "covered", "settled"] as const) {
			const f = hiddenNativeOutboxFixture(kind);
			expect((await f.run()).rows).toHaveLength(1);
			expect(f.resolve).toHaveBeenCalledExactlyOnceWith(f.historical.capability);
			expect(f.count).toHaveBeenCalledExactlyOnceWith(f.historical, f.native.authorSequence);
			for (const authenticate of [f.pinned, f.covered, f.settled]) {
				expect(authenticate).toHaveBeenCalledTimes(1);
				expect(authenticate.mock.calls[0].at(-1)).toBe(f.vertexFacts);
			}
			expect(f.covered.mock.calls[0][4]).toBe("historical");
			expect(f.settled.mock.calls[0][7]).toBe(f.frontier);
			expect(f.fields.mock.calls[0][4]).toBe(
				kind === "pinned" ? "pinned-genesis" : kind === "covered" ? "covered-historical" : "filtered-settlement-source"
			);
		}
	});
	it("checks the last member frontier for a hidden row after the author is removed", async () => {
		const f = hiddenNativeOutboxFixture("member-frontier");
		expect((await f.run()).rows).toHaveLength(1);
		expect(f.covered.mock.calls.map((call) => call[4])).toEqual(["historical", "member-frontier"]);
		expect(f.covered.mock.calls[1].at(-1)).toBe(f.vertexFacts);
		expect(f.fields.mock.calls[0][4]).toBe("covered-historical");
		expect(f.count).toHaveBeenCalledExactlyOnceWith(f.historical, f.native.authorSequence);
	});
	it("refuses an unverified member frontier or a hidden row with a different native digest", async () => {
		const unverified = hiddenNativeOutboxFixture("member-frontier");
		unverified.covered.mockReturnValue(undefined);
		expect(await unverified.run()).toBeUndefined();
		expect(unverified.count).not.toHaveBeenCalled();
		const changed = hiddenNativeOutboxFixture("member-frontier");
		changed.native.digest = new Uint8Array(32).fill(8);
		expect(await changed.run()).toBeUndefined();
		expect(changed.count).not.toHaveBeenCalled();
	});
	it("refuses unavailable or foreign current historical identity before authentication", async () => {
		for (const identity of [
			undefined,
			{ author: "foreign", objectId: "object" },
			{ author: "alice", objectId: "foreign" },
		]) {
			const f = hiddenNativeOutboxFixture();
			f.current.identity = identity;
			expect(await f.run()).toBeUndefined();
			expect(f.resolve).toHaveBeenCalledExactlyOnceWith(f.historical.capability);
			for (const authenticate of [f.pinned, f.covered, f.settled]) expect(authenticate).not.toHaveBeenCalled();
			expect(f.count).not.toHaveBeenCalled();
			expect(f.rows).toHaveLength(0);
		}
		const foreignFacade = hiddenNativeOutboxFixture();
		foreignFacade.registration.issuanceStore = {};
		expect(await foreignFacade.run()).toBeUndefined();
		expect(foreignFacade.resolve).not.toHaveBeenCalled();
		for (const authenticate of [foreignFacade.pinned, foreignFacade.covered, foreignFacade.settled])
			expect(authenticate).not.toHaveBeenCalled();
	}, 60_000);
	it("still freshly enforces native completeness, publication, and the historical count guard", async () => {
		for (const missing of ["issued", "publication"] as const) {
			const f = hiddenNativeOutboxFixture();
			if (missing === "issued") f.nativeRows.issued.length = 0;
			else f.native.publishState = "pending";
			expect(await f.run()).toBeUndefined();
			expect(f.resolve).toHaveBeenCalledTimes(1);
			for (const authenticate of [f.pinned, f.covered, f.settled]) expect(authenticate).not.toHaveBeenCalled();
			expect(f.count).not.toHaveBeenCalled();
		}
		const f = hiddenNativeOutboxFixture();
		f.count.mockReturnValueOnce(false);
		expect(await f.run()).toBeUndefined();
		expect(f.rows).toHaveLength(0);
		expect(f.count).toHaveBeenCalledExactlyOnceWith(f.historical, f.native.authorSequence);
		expect((await f.run()).rows).toHaveLength(1);
		expect(f.resolve).toHaveBeenCalledTimes(2);
		expect(f.count).toHaveBeenCalledTimes(2);
	});
});

describe("same adoption verification facts through original close custody", () => {
	it("rejects foreign/revoked lifetime calls immediately and joins admitted reads without clearing another child", async () => {
		const f = heldFactsFixture();
		f.facts.extract(f.input);
		const store = {},
			journal = {},
			trust = { objectId: "object", currentEpoch: 2, currentAnchorDigest: "anchor" };
		const registry = new WeakMap<object, unknown>();
		const make = (): {
			facts: { pending: Set<Promise<unknown>> };
			lifetime: { verifyVertex(input: unknown): { digest: Uint8Array }; release(): Promise<void> };
		} => {
			const hold = {},
				facts = {
					kind: "full-census",
					releasing: false,
					pending: new Set<Promise<unknown>>(),
					context: {
						payload: { input: { store }, trust: { trust } },
						liveJournalStore: journal,
						historicalIssuance: { vertexFacts: f.facts },
					},
					dependencyAnchors: [],
					sourceTrust: undefined,
				};
			registry.set(hold, facts);
			const lifetime = executeLiveOwner<{
				verifyVertex(input: unknown): { digest: Uint8Array };
				release(): Promise<void>;
			}>(["fullRecoveryCloseHoldFacts", "resolveRecoveryCloseHold"], "resolveRecoveryCloseHold(hold, owners)", {
				ObjectFreeze: Object.freeze,
				recoveryCloseHolds: registry,
				hold,
				owners: { store, liveJournalStore: journal, currentTrust: trust },
				verifyReceivedVertex: f.verify,
			});
			return { facts, lifetime };
		};
		const first = make(),
			second = make();
		expect(first.lifetime.verifyVertex(f.input).digest[0]).toBe(7);
		expect(() => first.lifetime.verifyVertex.call({ ...first.lifetime }, f.input)).toThrow("hold is unavailable");
		let resume!: () => void;
		first.facts.pending.add(
			new Promise<void>((resolve) => {
				resume = resolve;
			})
		);
		let joined = false;
		const released = first.lifetime.release().then(() => {
			joined = true;
		});
		expect(() => first.lifetime.verifyVertex(f.input)).toThrow("hold is unavailable");
		await Promise.resolve();
		expect(joined).toBe(false);
		expect(second.lifetime.verifyVertex(f.input).digest[0]).toBe(7);
		expect(f.verify).not.toHaveBeenCalled();
		resume();
		await released;
		expect(joined).toBe(true);
		await second.lifetime.release();
	});
	it("old predecessor deactivation cannot clear the new successor's shared historical facts", () => {
		const old = heldFactsFixture(),
			next = heldFactsFixture();
		old.facts.extract(old.input);
		next.facts.extract(next.input);
		const predecessorValidation = { vertexFacts: next.facts },
			successorRuntime = { vertexFacts: next.facts };
		const registration = (historicalIssuance: {
			vertexFacts: unknown;
		}): {
			active: boolean;
			historicalIssuance: { vertexFacts: unknown };
			vertexFacts: unknown;
			pendingIngress: Map<unknown, unknown>;
			pendingIngressBytes: number;
			networkNode: { unsubscribe(): void };
			messageQueueManager: { close(): void };
			queueId: string;
			topic: string;
		} => ({
			active: true,
			historicalIssuance,
			vertexFacts: historicalIssuance.vertexFacts,
			pendingIngress: new Map(),
			pendingIngressBytes: 0,
			networkNode: { unsubscribe(): void {} },
			messageQueueManager: { close(): void {} },
			queueId: "q",
			topic: "topic",
		});
		const deactivate = (value: unknown): boolean =>
			executeLiveOwner<boolean>(
				[
					"deactivateRegistration",
					"releaseIdleEgressAdmissionOwner",
					"retireRetainedReplay",
					"releaseRetainedReplayPrefix",
					"closePendingIngressCarriesTo",
				],
				"deactivateRegistration(registration)",
				{
					registration: value,
					AuthorSvMemo,
					ordinaryRuntimeCapacityGeometry: new WeakMap(),
					v3PlaneRegistrations: new WeakMap(),
					v3EgressAdmissionOwners: new WeakMap(),
					carriesForwardingTo: new WeakMap(),
					topicMembership: () => false,
					hasQueueGuarded: () => false,
				}
			);
		deactivate(registration({ vertexFacts: old.facts }));
		expect(predecessorValidation.vertexFacts).toBe(successorRuntime.vertexFacts);
		expect(next.facts.verify(next.input).digest[0]).toBe(7);
		expect(next.verify).not.toHaveBeenCalled();
		deactivate(registration(successorRuntime));
		expect(next.facts.verify(next.input).digest[0]).toBe(8);
		expect(next.verify).toHaveBeenCalledTimes(1);
		const source = readStaticSource("../src/v3-live.ts");
		expect(source).toContain("const successorHistoricalIssuance = receiveOnly ? undefined : openHistoricalIssuance()");
		expect(source).toContain("creatorHistoricalIssuanceHandoffs.set(successor, successorHistoricalIssuance)");
		expect(source).toContain("historicalIssuance: recovered.historicalIssuance");
		expect(source).toContain("context: registration");
	});
	it("clears failed activation's facts rather than retaining abandoned one-use handoffs", async () => {
		const release = vi.fn();
		const result = await executeLiveOwner<Promise<{ ok: boolean; kind: string }>>(
			["activateCreatorSuccessorLive"],
			"activateCreatorSuccessorLive(material, {})",
			{
				material: { predecessor: {}, successor: {} },
				ObjectFreeze: Object.freeze,
				createCreatorCensusVertexFacts: () => ({ release }),
				creatorSuccessorTransportHandoff: () => undefined,
				prepareExistingCreatorGeneration: () => Promise.resolve(undefined),
			}
		);
		expect(result).toMatchObject({ ok: false, kind: "preparation-rejected" });
		expect(release).toHaveBeenCalledTimes(1);
	});
	it("healthy transport replacement releases predecessor facts even when its inactive handle remains retained", () => {
		const old = heldFactsFixture(),
			next = heldFactsFixture();
		old.facts.extract(old.input);
		next.facts.extract(next.input);
		const existing = {
			active: true,
			vertexFacts: old.facts,
			historicalIssuance: { vertexFacts: old.facts },
			pendingIngress: new Map([["pending", {}]]),
			pendingIngressBytes: 7,
		};
		const registration = {
			historicalIssuance: { vertexFacts: next.facts },
			hotPredecessor: undefined as WeakRef<object> | undefined,
		};
		const parsed = staticSourceTree("../src/v3-live.ts");
		const owner = parsed.statements.find(
			(node): node is ts.FunctionDeclaration =>
				ts.isFunctionDeclaration(node) && node.name?.text === "activateV3LivePlane"
		);
		if (owner === undefined) throw Error("LIVE_ACTIVATION_OWNER_MISSING");
		const replacements: ts.IfStatement[] = [];
		const visit = (node: ts.Node): void => {
			if (ts.isIfStatement(node) && node.expression.getText(parsed) === "reusesTransport") replacements.push(node);
			ts.forEachChild(node, visit);
		};
		visit(owner);
		expect(replacements).toHaveLength(1);
		const code = transpileBody(replacements[0].getText(parsed), ts.ModuleKind.ESNext);
		const retire = executeLiveOwner<(registration: unknown) => void>(
			["retireRetainedReplay", "releaseRetainedReplayPrefix"],
			"retireRetainedReplay",
			{ AuthorSvMemo }
		);
		new Function("existing", "registration", "reusesTransport", "WeakRefConstructor", "retireRetainedReplay", code)(
			existing,
			registration,
			true,
			WeakRef,
			retire
		);
		expect(existing.active).toBe(false);
		expect(existing.pendingIngress.size).toBe(0);
		expect(existing.pendingIngressBytes).toBe(0);
		expect(expectPresent(registration.hotPredecessor).deref()).toBe(existing);
		// Deliberately keep existing and its facts reachable: release must be
		// explicit, not dependent on GC or a deactivate() that now early-returns.
		expect(old.facts.verify(old.input).digest[0]).toBe(8);
		expect(old.verify).toHaveBeenCalledTimes(1);
		expect(next.facts.verify(next.input).digest[0]).toBe(7);
		expect(next.verify).not.toHaveBeenCalled();
	}, 60_000);
});

describe("creator replay seal exact native readback", () => {
	for (const mutation of ["signature", "provenance"] as const) {
		it(`refuses post-seal ${mutation} changes and permits exact continuation`, async () => {
			let enabled = false,
				sealedPageRead = false,
				mutatedReads = 0;
			let issuance!: DurableIssuanceStore;
			let originalJournal!: DurableLiveJournalStore;
			const fixture = await prepareGenuineCreatorAdoptionFixture({
				nativeAheOwner: true,
				nativeStorageOwners: true,
				decorateIssuanceStore(store) {
					issuance = store;
					return store;
				},
				decorateLiveJournalStore(store) {
					originalJournal = store;
					return {
						...store,
						readPage: async (input): ReturnType<DurableLiveJournalStore["readPage"]> => {
							const stack = new Error().stack ?? "";
							const page = await store.readPage(input);
							if (!enabled || !page.ok || page.rows.length === 0) return page;
							if (!sealedPageRead) {
								if (stack.includes("sealCreatorDurableReplay") && page.nextSequence === null) sealedPageRead = true;
								return page; // Initial complete authentic page is unchanged.
							}
							const selected = page.rows.findIndex((row) => row.sourceKind === "local-issued");
							if (selected < 0) return page;
							const row = page.rows[selected];
							if (row.sourceKind !== "local-issued") throw new Error("native local provenance required");
							const issued = await issuance.readIssued(
								{ author: row.author, objectId: row.scope.objectId },
								row.authorSequence
							);
							if (issued === null) throw new Error("genuine native issued leaf required");
							const signature = Uint8Array.from(issued.envelope.signature);
							if (mutation === "signature") signature[0] ^= 1;
							const altered = {
								scope: row.scope,
								journalSequence: row.journalSequence,
								vertexDigest: row.vertexDigest,
								sourceKind: "received" as const,
								exactCanonicalPreimageBytes: Uint8Array.from(issued.envelope.canonicalPreimageBytes),
								detachedSignature: signature,
							};
							mutatedReads += 1;
							return { ...page, rows: page.rows.map((value, index) => (index === selected ? altered : value)) };
						},
					};
				},
			});
			try {
				const before = await fixture.handle.inspectDurableHead();
				if (!originalJournal.readRetirementImage) throw new Error("Missing native retirement image reader");
				const journalBefore = encodeCanonical(
					await originalJournal.readRetirementImage({ objectId: fixture.objectId })
				);
				enabled = true;
				await expect(fixture.handle.close()).rejects.toThrow();
				expect(sealedPageRead, "initial complete replay page was read before the fault").toBe(true);
				expect(mutatedReads, "a later genuine native page was altered only after sealing").toBeGreaterThan(0);
				expect(await fixture.handle.inspectDurableHead()).toEqual(before);
				expect(encodeCanonical(await originalJournal.readRetirementImage({ objectId: fixture.objectId }))).toEqual(
					journalBefore
				);
				enabled = false;
				const result = await fixture.handle.close();
				expect(result.successorEpoch).toBe(1);
				expect(result.epoch).toBe(0);
			} finally {
				await fixture.close();
			}
		}, 120_000);
	}
	it("parses each static source file once and keeps cached transpilations isolated per fixture bindings", () => {
		const parsesBefore = sourceParseCount;
		const first = staticFunctionDeclaration("../src/v3-live.ts", "createCreatorCensusVertexFacts", "MISSING");
		const second = staticFunctionDeclaration("../src/v3-live.ts", "createCreatorCensusVertexFacts", "MISSING");
		expect(second).toBe(first);
		expect(sourceParseCount).toBe(parsesBefore);
		expect(sourceParseCount).toBe(staticSourceTrees.size);
		const probeBody = "return () => { state.count += 1; return state.count; };";
		const js = transpileBody(probeBody, ts.ModuleKind.ESNext);
		expect(transpileBody(probeBody, ts.ModuleKind.ESNext)).toBe(js);
		const leftState = { count: 0 };
		const rightState = { count: 10 };
		const left = new Function("state", js)(leftState) as () => number;
		const right = new Function("state", js)(rightState) as () => number;
		expect(left()).toBe(1);
		expect(right()).toBe(11);
		expect(leftState.count).toBe(1);
		expect(rightState.count).toBe(11);
	});
});
