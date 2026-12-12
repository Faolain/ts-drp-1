import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const path = new URL("../src/internal/creator-closed-rollback-data.ts", import.meta.url);
const source = readFileSync(path, "utf8"),
	ast = ts.createSourceFile(path.pathname, source, ts.ScriptTarget.Latest, true);
function declaration(name: string): ts.FunctionDeclaration {
	const found = ast.statements.find(
		(node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === name
	);
	if (!found) throw Error("SNAPSHOT_SOURCE_OWNER_MISSING:" + name);
	return found;
}
// Execute the actual acquisition wrapper and snapshot-opening owner. Native
// storage, signed Cut/catalog and quarantine-state premises are controlled here;
// genuine native acceptance and the full snapshot predicate have separate tests.
type HeldTarget = { check?: unknown; release?: unknown };
type Parsing = { release(): void };
function fixture(): {
	events: string[];
	calls: { owner: number; fresh: number; args: Array<unknown[]>; factories: number };
	parsing: Parsing;
	held: HeldTarget[];
	target: { cut: { stateDigest: string }; successorTrust: { profileId: string } };
	input: object;
	payload: Uint8Array;
	manifest: Uint8Array;
	check(value: HeldTarget): Promise<void>;
	release(value: HeldTarget): Promise<void>;
	read(owner?: Parsing, targets?: HeldTarget[] | undefined): Promise<unknown>;
	readFresh(): Promise<unknown>;
	revoke(): void;
	corrupt(): void;
	refuse(): void;
	failReaderRelease(error: Error): void;
} {
	const events: string[] = [],
		payload = Uint8Array.of(1, 2, 3),
		manifest = Uint8Array.of(4, 5);
	let current = true,
		corrupt = false,
		accept = true,
		readerFailure: Error | undefined;
	const result = {
		payload: { kind: "payload" },
		manifest: { payloadDigest: "payload" },
		successorAclBytes: Uint8Array.of(6),
	};
	const calls: { owner: number; fresh: number; args: unknown[][]; factories: number } = {
		owner: 0,
		fresh: 0,
		args: [],
		factories: 0,
	};
	const snapshot = (...args: unknown[]): typeof result | undefined => {
		calls.owner++;
		calls.args.push(args);
		events.push("same-syntax");
		return accept ? result : undefined;
	};
	const reader = {
		read: (): Promise<Uint8Array<ArrayBuffer>> => {
			events.push("native-read");
			return Promise.resolve(corrupt ? Uint8Array.of(9, 9, 9) : payload.slice());
		},
		release: (): Promise<void> => {
			events.push("reader-release");
			if (readerFailure) return Promise.reject(readerFailure);
			return Promise.resolve();
		},
	};
	const protection = {
		check: (): Promise<void> => {
			events.push("native-check");
			if (!current) return Promise.reject(Error("NATIVE_REVOKED"));
			return Promise.resolve();
		},
		release: (): Promise<void> => {
			events.push("protection-release");
			return Promise.resolve();
		},
	};
	const descriptor = { index: 0, byteLength: payload.byteLength, digest: "chunk" };
	const stored = { exactCanonicalManifestBytes: manifest, totalBytes: payload.length, chunks: [descriptor] };
	const input = {
		objectId: "room",
		signal: undefined,
		snapshotProtection: (): Promise<{ kind: string; protection: typeof protection }> =>
			Promise.resolve({ kind: "held", protection }),
		lookup: (): Promise<{ kind: string; state: string; retention: object; declaration: typeof stored }> => {
			events.push("native-lookup");
			return Promise.resolve({ kind: "present", state: "verified", retention: {}, declaration: stored });
		},
		snapshotAcquire: (): Promise<{
			kind: string;
			state: string;
			retention: object;
			declaration: typeof stored;
			reader: typeof reader;
		}> => {
			events.push("native-acquire");
			return Promise.resolve({ kind: "present", state: "verified", retention: {}, declaration: stored, reader });
		},
		capturedCatalog: {},
	};
	const target = {
		cut: {
			epoch: 0,
			previousAnchor: "old",
			snapshotManifestDigest: "manifest",
			stateDigest: "state",
			aclDigest: "acl",
			blueprintDigest: "blueprint",
		},
		successorTrust: { currentAnchorDigest: "next", profileId: "profile" },
		successorAnchor: {},
		projection: {},
		closedAclDigest: "closed-acl",
		evidence: { cut: { ref: { digest: "cut" } }, qc: { ref: { digest: "qc" } }, representation: "closed" },
	};
	class Refusal extends Error {
		constructor(readonly result: { kind: string }) {
			super(result.kind);
		}
	}
	const context = {
		heldTargetLifetimes: new WeakMap(),
		heldTargetReleases: new WeakMap(),
		heldTargetPreparations: new WeakMap(),
		createCreatorCanonicalSyntaxReader: (): { snapshot: typeof snapshot; record(): undefined } => {
			calls.factories++;
			return { snapshot, record: (): undefined => undefined };
		},
		createCreatorSnapshotRecoveryEvidenceJob: (): {
			syntax: { snapshot: typeof snapshot; record(): undefined };
			sourceTrust(): undefined;
			readback(): undefined;
			release(): void;
		} => ({
			syntax: context.createCreatorCanonicalSyntaxReader(),
			sourceTrust: (): undefined => undefined,
			readback: (): undefined => undefined,
			release: (): void => {},
		}),
		record: (): undefined => undefined,
		anchorOf: (): undefined => undefined,
		unique: (): undefined => undefined,
		uniqueCreatorTransitionCandidate: (): undefined => undefined,
		canonicalCreatorDataRecord: (): undefined => undefined,
		validateCreatorSnapshotData: (...args: unknown[]): typeof result | undefined => {
			calls.fresh++;
			calls.args.push(args);
			events.push("fresh-syntax");
			return accept ? result : undefined;
		},
		checkAbort: (): void => {},
		bindMethod: (
			owner: Record<string, (...args: unknown[]) => unknown>,
			key: string
		): ((...args: unknown[]) => unknown) => owner[key].bind(owner),
		snapshotCall: <T>(call: () => Promise<T>): Promise<T> => call(),
		snapshotRoleReadable: (): boolean => true,
		decodeSnapshotManifest: (): {
			manifest: { totalBytes: number };
			chunks: { index: number; byteLength: number; digest: string }[];
		} => ({ manifest: { totalBytes: payload.length }, chunks: [descriptor] }),
		snapshotQuarantineContract: { limits: {} },
		snapshotChunkDigest: (_index: number, bytes: Uint8Array): "chunk" | "altered" => {
			events.push("chunk-hash");
			return bytes[0] === payload[0] ? "chunk" : "altered";
		},
		creatorSnapshotCatalogIdentity: (): object => ({}),
		verifiedCreatorSnapshotCatalog: (): object => ({}),
		creatorSnapshotProjectionMatches: (): boolean => true,
		requireLaw: (condition: unknown, kind = "chain-invalid"): void => {
			if (!condition) throw new Refusal({ kind });
		},
		Refusal,
		failure: (kind: string): { kind: string } => ({ kind }),
	};
	const js = ts.transpile(
		[
			"createCreatorClosedAcquisitionSyntax",
			"prepareCreatorClosedSnapshotEvidence",
			"readTarget",
			"checkHeldTarget",
			"releaseHeldTarget",
		]
			.map((name) => declaration(name).getText(ast))
			.concat(
				"({create:createCreatorClosedAcquisitionSyntax,read:readTarget,check:checkHeldTarget,release:releaseHeldTarget});"
			)
			.join("\n"),
		{ target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
	);
	const actual: {
		create(): Parsing;
		read(source: typeof input, selected: typeof target, held?: HeldTarget[], owner?: Parsing): Promise<unknown>;
		check(value: HeldTarget): Promise<void>;
		release(value: HeldTarget): Promise<void>;
	} = new Function(...Object.keys(context), `return eval(${JSON.stringify(js)});`)(...Object.values(context));
	const parsing = actual.create(),
		held: HeldTarget[] = [];
	return {
		events,
		calls,
		parsing,
		held,
		target,
		input,
		payload,
		manifest,
		check: actual.check,
		release: actual.release,
		read: (owner = parsing, targets: HeldTarget[] | undefined = held): Promise<unknown> =>
			actual.read(input, target, targets, owner),
		readFresh: (): Promise<unknown> => actual.read(input, target, held),
		revoke: (): void => {
			current = false;
		},
		corrupt: (): void => {
			corrupt = true;
		},
		refuse: (): void => {
			accept = false;
		},
		failReaderRelease: (error: Error): void => {
			readerFailure = error;
		},
	};
}

describe("recovery source snapshot syntax ownership", () => {
	it("reuses the same bounded syntax owner while independently acquiring, reading and hashing every snapshot", async () => {
		const f = fixture();
		await f.read();
		await f.read();
		expect(f.calls.factories).toBe(1);
		expect(f.calls.owner).toBe(2);
		expect(f.calls.fresh).toBe(0);
		for (const event of ["native-lookup", "native-acquire", "native-read", "native-check", "chunk-hash"])
			expect(f.events.filter((value) => value === event)).toHaveLength(2);
		expect(f.held).toHaveLength(2);
		expect(f.held[0].check).toBeUndefined();
		expect(f.held[0].release).toBeUndefined();
		await Promise.all(f.held.map((target) => f.release(target)));
	});
	it("takes the original fresh validator after the acquisition syntax lifetime is released", async () => {
		const f = fixture();
		await f.read();
		f.parsing.release();
		await f.read();
		expect(f.calls.owner).toBe(1);
		expect(f.calls.fresh).toBe(1);
		expect(f.calls.factories).toBe(1);
		await Promise.all(f.held.map((target) => f.release(target)));
	});
	it("keeps callers without the private acquisition owner on the original full boundary", async () => {
		const f = fixture();
		await f.readFresh();
		expect(f.calls.owner).toBe(0);
		expect(f.calls.fresh).toBe(1);
		await f.release(f.held[0]);
	});
	it("does not turn a reusable syntax fact into native currency authority", async () => {
		const f = fixture();
		await f.read();
		f.revoke();
		await expect(f.read()).rejects.toThrow("NATIVE_REVOKED");
		expect(f.calls.owner).toBe(1);
		expect(f.events.slice(-2)).toEqual(["reader-release", "protection-release"]);
		await f.release(f.held[0]);
	});
	it("refuses changed native bytes before consulting retained syntax", async () => {
		const f = fixture();
		await f.read();
		f.corrupt();
		await expect(f.read()).rejects.toThrow("snapshot-invalid");
		expect(f.calls.owner).toBe(1);
		expect(f.held).toHaveLength(1);
		await f.release(f.held[0]);
	});
	it("forwards the exact fresh cut/profile and preserves full predicate refusal", async () => {
		const f = fixture();
		await f.read();
		f.target.cut.stateDigest = "changed";
		f.target.successorTrust.profileId = "foreign";
		f.refuse();
		await expect(f.read()).rejects.toThrow("snapshot-invalid");
		expect(f.calls.owner).toBe(2);
		expect(f.calls.args[1]?.[2]).toBe(f.target.cut);
		expect(f.calls.args[1]?.[3]).toBe("foreign");
		await f.release(f.held[0]);
	});
	it("keeps the admitted snapshot reader and protection until joined release, including failure", async () => {
		const f = fixture();
		await f.read();
		expect(f.events).not.toContain("reader-release");
		f.parsing.release();
		await f.check(f.held[0]);
		expect(f.events.filter((value) => value === "native-read")).toHaveLength(2);
		const error = Error("READER_RELEASE_FAILED");
		f.failReaderRelease(error);
		await expect(f.release(f.held[0])).rejects.toBe(error);
		expect(f.events.slice(-2)).toEqual(["reader-release", "protection-release"]);
	});
	it("threads the original owner through certificate, authenticated, installed and pending source paths only", () => {
		let total = 0;
		for (const name of [
			"acquireRecoveryRoleCertificate",
			"acquireInstalledPromotion",
			"authenticate",
			"authenticateHeldPendingRole",
		]) {
			const calls: ts.CallExpression[] = [];
			const visit = (node: ts.Node): void => {
				if (ts.isCallExpression(node) && node.expression.getText(ast) === "readTarget") calls.push(node);
				ts.forEachChild(node, visit);
			};
			visit(declaration(name));
			for (const call of calls) {
				expect(call.arguments).toHaveLength(5);
				expect(call.arguments[3]?.getText(ast)).toBe("parsing");
				expect(call.arguments[4]?.getText(ast)).toBe(
					name === "authenticateHeldPendingRole" ? "frame.accounting" : "accounting"
				);
				total++;
			}
		}
		// 1515daab added three genuine source reads, each threading the same owner:
		// the native-source snapshot in certificate acquisition, and the native
		// checkpoint role's current and prior cuts in authenticate.
		expect(total).toBe(8);
	});
});
