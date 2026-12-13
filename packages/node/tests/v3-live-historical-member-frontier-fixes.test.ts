import { decodeCanonical, encodeCanonical } from "@ts-drp/canonical";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

interface HistoricalIdentityFixture {
	readonly admissionEpoch?: number;
	readonly admittedAuthorSequence: number | null;
	readonly author: string;
	readonly closedAnchorDigest: string;
	readonly closedEpoch: number;
	readonly objectId: string;
	readonly successorAnchorDigest: string;
	readonly successorEpoch: number;
}

interface HistoricalContextFixture {
	readonly capability: object;
	readonly memberFrontier?: object;
	readonly countedSequences: Set<number>;
	count: number;
	readonly maxEpochVertices: number;
	readonly scopeAuthorMatches: boolean;
}

function loadV3LiveFunctionSource(name: string): string {
	const source = readFileSync(new URL("../src/v3-live.ts", import.meta.url), "utf8");
	const tree = ts.createSourceFile("v3-live.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
	const found = tree.statements.find(
		(node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === name
	);
	if (found === undefined) {
		throw new Error(`MISSING_V3_LIVE_FUNCTION:${name}`);
	}
	return found.getText(tree);
}

function compileCountHistoricalIssuanceRow(bindings: {
	resolveVerifiedCreatorHistoricalIssuance(capability: object): HistoricalIdentityFixture | undefined;
	resolveCreatorMemberFrontier(frontier: object): HistoricalIdentityFixture | undefined;
}): (context: HistoricalContextFixture | undefined, authorSequence: number) => boolean {
	const declaration = loadV3LiveFunctionSource("countHistoricalIssuanceRow");
	const output = ts.transpileModule(`${declaration}\nreturn countHistoricalIssuanceRow;`, {
		compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
	}).outputText;
	const factory = new Function(
		"ReflectApply",
		"SetPrototypeHas",
		"SetPrototypeAdd",
		"resolveVerifiedCreatorHistoricalIssuance",
		"resolveCreatorMemberFrontier",
		output
	) as (
		reflectApply: typeof Reflect.apply,
		setHas: typeof Set.prototype.has,
		setAdd: typeof Set.prototype.add,
		resolveHistorical: typeof bindings.resolveVerifiedCreatorHistoricalIssuance,
		resolveMemberFrontier: typeof bindings.resolveCreatorMemberFrontier
	) => (context: HistoricalContextFixture | undefined, authorSequence: number) => boolean;
	return factory(
		Reflect.apply,
		Set.prototype.has,
		Set.prototype.add,
		bindings.resolveVerifiedCreatorHistoricalIssuance,
		bindings.resolveCreatorMemberFrontier
	);
}

interface AuthenticatedOutboxRowFixture {
	readonly authorSequence: number;
	readonly canonicalPreimageBytes: Uint8Array;
	readonly digest: Uint8Array;
	readonly signature: Uint8Array;
}

interface ExtractedVertexFixture {
	readonly anchor: string;
	readonly author: string;
	readonly authorSequence: number;
	readonly digest: string;
	readonly epoch: number;
	readonly objectId: string;
}

function compileAuthenticatedCoveredHistoricalOutboxRow(bindings: {
	resolveVerifiedCreatorHistoricalIssuance(capability: object): HistoricalIdentityFixture | undefined;
	resolveCreatorMemberFrontier(frontier: object): HistoricalIdentityFixture | undefined;
	extractAdmittedReceivedVertex(input: {
		readonly expectedAnchor: string;
		readonly receivedCanonicalPreimageBytes: Uint8Array;
	}): Readonly<{ ok: true; vertex: ExtractedVertexFixture } | { ok: false }>;
}): (
	row: AuthenticatedOutboxRowFixture,
	issuanceScope: Readonly<{ objectId: string; author: string }>,
	filterPayload: Readonly<{
		admission: object;
		trust: { trust: { profileId: string; currentEpoch: number; currentAnchorDigest: string } };
	}>,
	historicalIssuance: HistoricalContextFixture | undefined,
	coverage?: "historical" | "closed" | "member-frontier"
) => Readonly<{ vertex: ExtractedVertexFixture; canonicalPreimageByteLength: number }> | undefined {
	const declaration = loadV3LiveFunctionSource("authenticatedCoveredHistoricalOutboxRow");
	const output = ts.transpileModule(`${declaration}\nreturn authenticatedCoveredHistoricalOutboxRow;`, {
		compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
	}).outputText;
	const sameBytes = (left: Uint8Array, right: Uint8Array): boolean => {
		if (left.byteLength !== right.byteLength) return false;
		for (let index = 0; index < left.byteLength; index += 1) {
			if (left[index] !== right[index]) return false;
		}
		return true;
	};
	const lowerHexDigest = (value: string | Uint8Array): string =>
		typeof value === "string" ? value.toLowerCase() : Buffer.from(value).toString("hex");
	const isDigestHex = (value: unknown): value is string =>
		typeof value === "string" && value.length === 64 && /^[0-9a-f]{64}$/u.test(value);
	const isObject = (value: unknown): value is Record<string, unknown> =>
		typeof value === "object" && value !== null && !Array.isArray(value);
	const factory = new Function(
		"V3_VERTEX_DOMAIN",
		"vertexRegistry",
		"V3_VERTEX_SUITE_ID",
		"resolveCreatorMemberFrontier",
		"resolveVerifiedCreatorHistoricalIssuance",
		"decodeCanonical",
		"encodeCanonical",
		"isObject",
		"sameBytes",
		"isDigestHex",
		"NumberIsSafeInteger",
		"extractAdmittedReceivedVertex",
		"publicKeyBytes",
		"ObjectFreeze",
		"lowerHexDigest",
		"authenticatedRecoveryVertex",
		output
	) as (...args: unknown[]) => (
		row: AuthenticatedOutboxRowFixture,
		issuanceScope: Readonly<{ objectId: string; author: string }>,
		filterPayload: Readonly<{
			admission: object;
			trust: { trust: { profileId: string; currentEpoch: number; currentAnchorDigest: string } };
		}>,
		historicalIssuance: HistoricalContextFixture | undefined,
		coverage?: "historical" | "closed" | "member-frontier"
	) => Readonly<{ vertex: ExtractedVertexFixture; canonicalPreimageByteLength: number }> | undefined;
	return factory(
		"ts-drp/v3-vertex/v1",
		{ domain: "ts-drp/v3-vertex/v1" },
		"ed25519-v1",
		bindings.resolveCreatorMemberFrontier,
		bindings.resolveVerifiedCreatorHistoricalIssuance,
		decodeCanonical,
		encodeCanonical,
		isObject,
		sameBytes,
		isDigestHex,
		Number.isSafeInteger,
		bindings.extractAdmittedReceivedVertex,
		(): Uint8Array => new Uint8Array(32).fill(1),
		Object.freeze,
		lowerHexDigest,
		(vertex: ExtractedVertexFixture, canonicalPreimageByteLength: number) =>
			Object.freeze({ vertex, canonicalPreimageByteLength })
	);
}

describe("v3-live historical issuance & member-frontier fixes", () => {
	const digestA = "a".repeat(64);
	const digestB = "b".repeat(64);
	const digestWrong = "f".repeat(64);
	const digestEarlier = "1".repeat(64);
	const digestVertex = new Uint8Array(32).fill(0x22);
	const digestVertexHex = Buffer.from(digestVertex).toString("hex");

	describe("countHistoricalIssuanceRow budget after author removal (Bug 2)", () => {
		it("preserves the 3x maxEpochVertices budget for a removed writer using memberFrontier.admissionEpoch", () => {
			const capability = {};
			const memberFrontier = {};
			const countHistoricalIssuanceRow = compileCountHistoricalIssuanceRow({
				resolveVerifiedCreatorHistoricalIssuance: (cap) =>
					cap === capability
						? {
								// Removed author capability has no admissionEpoch and null admittedAuthorSequence.
								admittedAuthorSequence: null,
								author: "writer-1",
								closedAnchorDigest: digestA,
								closedEpoch: 2,
								objectId: "room-1",
								successorAnchorDigest: digestB,
								successorEpoch: 3,
							}
						: undefined,
				resolveCreatorMemberFrontier: (frontier) =>
					frontier === memberFrontier
						? {
								admissionEpoch: 0,
								admittedAuthorSequence: 20,
								author: "writer-1",
								closedAnchorDigest: digestA,
								closedEpoch: 1,
								objectId: "room-1",
								successorAnchorDigest: digestB,
								successorEpoch: 2,
							}
						: undefined,
			});

			const context: HistoricalContextFixture = {
				capability,
				memberFrontier,
				countedSequences: new Set<number>(),
				count: 0,
				maxEpochVertices: 4,
				scopeAuthorMatches: true,
			};

			// Must accept maxEpochVertices + 1 (5th row) through 3 * maxEpochVertices (12th row).
			for (let seq = 1; seq <= 12; seq += 1) {
				expect(countHistoricalIssuanceRow(context, seq)).toBe(true);
			}
			// Re-counting an already-counted sequence does not consume extra budget.
			expect(countHistoricalIssuanceRow(context, 5)).toBe(true);
			expect(context.count).toBe(12);
			// The (3 * maxEpochVertices + 1)th distinct sequence exceeds capacity.
			expect(countHistoricalIssuanceRow(context, 13)).toBe(false);
		});

		it("retains the 1x maxEpochVertices budget when neither capability nor memberFrontier has admissionEpoch", () => {
			const capability = {};
			const foreignFrontier = {};
			const countHistoricalIssuanceRow = compileCountHistoricalIssuanceRow({
				resolveVerifiedCreatorHistoricalIssuance: (cap) =>
					cap === capability
						? {
								admittedAuthorSequence: null,
								author: "writer-1",
								closedAnchorDigest: digestA,
								closedEpoch: 2,
								objectId: "room-1",
								successorAnchorDigest: digestB,
								successorEpoch: 3,
							}
						: undefined,
				resolveCreatorMemberFrontier: () => undefined,
			});

			const context: HistoricalContextFixture = {
				capability,
				memberFrontier: foreignFrontier,
				countedSequences: new Set<number>(),
				count: 0,
				maxEpochVertices: 4,
				scopeAuthorMatches: true,
			};

			for (let seq = 1; seq <= 4; seq += 1) {
				expect(countHistoricalIssuanceRow(context, seq)).toBe(true);
			}
			expect(countHistoricalIssuanceRow(context, 5)).toBe(false);
		});
	});

	describe("authenticatedCoveredHistoricalOutboxRow member-frontier closedEpoch anchor binding (Bug 5)", () => {
		const buildFixture = (): {
			readonly authenticate: ReturnType<typeof compileAuthenticatedCoveredHistoricalOutboxRow>;
			readonly extract: ReturnType<typeof vi.fn>;
			readonly scope: Readonly<{ objectId: string; author: string }>;
			readonly payload: Readonly<{
				admission: object;
				trust: { trust: { profileId: string; currentEpoch: number; currentAnchorDigest: string } };
			}>;
			readonly historical: HistoricalContextFixture;
		} => {
			const capability = {};
			const memberFrontier = {};
			const extract = vi.fn(
				(input: {
					readonly expectedAnchor: string;
					readonly receivedCanonicalPreimageBytes: Uint8Array;
				}): Readonly<{ ok: true; vertex: ExtractedVertexFixture }> => {
					const decoded = decodeCanonical(input.receivedCanonicalPreimageBytes) as {
						readonly anchor: string;
						readonly epoch: number;
						readonly authorSequence: number;
					};
					return {
						ok: true as const,
						vertex: {
							anchor: decoded.anchor,
							author: "writer-1",
							authorSequence: decoded.authorSequence,
							digest: digestVertexHex,
							epoch: decoded.epoch,
							objectId: "room-1",
						},
					};
				}
			);
			const authenticate = compileAuthenticatedCoveredHistoricalOutboxRow({
				resolveVerifiedCreatorHistoricalIssuance: () => undefined,
				resolveCreatorMemberFrontier: (frontier) =>
					frontier === memberFrontier
						? {
								admissionEpoch: 0,
								admittedAuthorSequence: 10,
								author: "writer-1",
								closedAnchorDigest: digestA,
								closedEpoch: 2,
								objectId: "room-1",
								successorAnchorDigest: digestB,
								successorEpoch: 3,
							}
						: undefined,
				extractAdmittedReceivedVertex: extract,
			});
			return {
				authenticate,
				extract,
				scope: { objectId: "room-1", author: "writer-1" },
				payload: {
					admission: {},
					trust: {
						trust: {
							profileId: "creator-trusted-v1",
							currentEpoch: 3,
							currentAnchorDigest: digestB,
						},
					},
				},
				historical: {
					capability,
					memberFrontier,
					countedSequences: new Set<number>(),
					count: 0,
					maxEpochVertices: 4,
					scopeAuthorMatches: false,
				},
			};
		};

		const makeRow = (epoch: number, anchor: string, authorSequence = 3): AuthenticatedOutboxRowFixture => ({
			authorSequence,
			canonicalPreimageBytes: encodeCanonical({ anchor, authorSequence, epoch }),
			digest: digestVertex,
			signature: new Uint8Array(64).fill(0x33),
		});

		it("rejects a member-frontier row at closedEpoch whose anchor does not match closedAnchorDigest", () => {
			const fixture = buildFixture();
			const result = fixture.authenticate(
				makeRow(2, digestWrong),
				fixture.scope,
				fixture.payload,
				fixture.historical,
				"member-frontier"
			);
			expect(result).toBeUndefined();
			expect(fixture.extract).not.toHaveBeenCalled();
		});

		it("accepts a member-frontier row at closedEpoch when anchor matches closedAnchorDigest", () => {
			const fixture = buildFixture();
			const result = fixture.authenticate(
				makeRow(2, digestA),
				fixture.scope,
				fixture.payload,
				fixture.historical,
				"member-frontier"
			);
			expect(result?.vertex.epoch).toBe(2);
			expect(result?.vertex.anchor).toBe(digestA);
			expect(fixture.extract).toHaveBeenCalledTimes(1);
		});

		it("accepts an earlier-epoch member-frontier row (< closedEpoch) and rejects > closedEpoch", () => {
			const fixture = buildFixture();
			const earlier = fixture.authenticate(
				makeRow(1, digestEarlier, 2),
				fixture.scope,
				fixture.payload,
				fixture.historical,
				"member-frontier"
			);
			expect(earlier?.vertex.epoch).toBe(1);
			expect(earlier?.vertex.anchor).toBe(digestEarlier);

			const future = fixture.authenticate(
				makeRow(3, digestB, 4),
				fixture.scope,
				fixture.payload,
				fixture.historical,
				"member-frontier"
			);
			expect(future).toBeUndefined();
		});
	});
});
