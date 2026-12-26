import { encodeCanonical } from "@ts-drp/canonical";
import { canonicalValuesEqual } from "@ts-drp/canonical/exact";
import { normalizeSettlementSourceAuthorities, settlementSourceContextsForEntries } from "@ts-drp/issuance-store";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { V3RoomNotYetCurrent } from "../src/v3-room.js";

const roomPath = new URL("../src/v3-room.ts", import.meta.url);
const roomSource = readFileSync(roomPath, "utf8");
const roomAst = ts.createSourceFile(roomPath.pathname, roomSource, ts.ScriptTarget.Latest, true);

function findCreateV3RoomSessionOwned(): ts.FunctionDeclaration {
	let found: ts.FunctionDeclaration | undefined;
	roomAst.forEachChild((node) => {
		if (ts.isFunctionDeclaration(node) && node.name?.text === "createV3RoomSessionOwned") found = node;
	});
	if (found === undefined || found.body === undefined) {
		throw new Error("createV3RoomSessionOwned not found in v3-room.ts");
	}
	return found;
}

function extractUniqueVarStatement(name: string): string {
	const found: ts.VariableStatement[] = [];
	const visit = (node: ts.Node): void => {
		if (ts.isVariableStatement(node)) {
			for (const decl of node.declarationList.declarations) {
				if (ts.isIdentifier(decl.name) && decl.name.text === name) found.push(node);
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(findCreateV3RoomSessionOwned().body as ts.Block);
	if (found.length !== 1) throw new Error(`VARIABLE_STATEMENT_NOT_UNIQUE:${name}:${found.length}`);
	return found[0].getText(roomAst);
}

function extractUniqueFunctionDeclaration(name: string): string {
	const found: ts.FunctionDeclaration[] = [];
	const visit = (node: ts.Node): void => {
		if (ts.isFunctionDeclaration(node) && node.name?.text === name) found.push(node);
		ts.forEachChild(node, visit);
	};
	visit(findCreateV3RoomSessionOwned().body as ts.Block);
	if (found.length !== 1) throw new Error(`FUNCTION_DECL_NOT_UNIQUE:${name}:${found.length}`);
	return found[0].getText(roomAst);
}

function transpileTs(code: string): string {
	return ts.transpileModule(code, {
		compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
	}).outputText;
}

function collectPatternBindings(pattern: ts.BindingName, out: Set<string>): void {
	if (ts.isIdentifier(pattern)) {
		out.add(pattern.text);
		return;
	}
	for (const element of pattern.elements) {
		if (ts.isBindingElement(element)) collectPatternBindings(element.name, out);
	}
}

describe("PR #15 Slice 15A — v3-room.ts review fixes", () => {
	describe("Bug 1: startup callbacks in createV3RoomSessionOwned have no TDZ forward references", () => {
		it("declares all startup-referenced bindings and transitive dependencies before startup awaits", () => {
			const fn = findCreateV3RoomSessionOwned();
			const body = fn.body as ts.Block;

			interface TopDecl {
				readonly kind: "const" | "let" | "var" | "function";
				readonly line: number;
				readonly pos: number;
				readonly node: ts.Node | undefined;
			}
			const topDecls = new Map<string, TopDecl>();
			const lineOf = (pos: number): number => roomAst.getLineAndCharacterOfPosition(pos).line + 1;

			for (const stmt of body.statements) {
				if (ts.isVariableStatement(stmt)) {
					const flags = stmt.declarationList.flags;
					const kind: TopDecl["kind"] =
						(flags & ts.NodeFlags.Const) !== 0 ? "const" : (flags & ts.NodeFlags.Let) !== 0 ? "let" : "var";
					for (const decl of stmt.declarationList.declarations) {
						if (ts.isIdentifier(decl.name)) {
							topDecls.set(decl.name.text, {
								kind,
								line: lineOf(decl.getStart(roomAst)),
								pos: decl.getStart(roomAst),
								node: decl.initializer,
							});
						}
					}
				} else if (ts.isFunctionDeclaration(stmt) && stmt.name !== undefined) {
					topDecls.set(stmt.name.text, {
						kind: "function",
						line: lineOf(stmt.getStart(roomAst)),
						pos: stmt.getStart(roomAst),
						node: stmt,
					});
				}
			}

			const topAwaits: { line: number; pos: number }[] = [];
			const findAwaits = (node: ts.Node): void => {
				if (ts.isFunctionLike(node) && node !== fn) return;
				if (ts.isAwaitExpression(node)) {
					topAwaits.push({ line: lineOf(node.getStart(roomAst)), pos: node.getStart(roomAst) });
				}
				ts.forEachChild(node, findAwaits);
			};
			findAwaits(body);

			// Locate the startup try block containing openedTransport.setIngressHandler.
			const startupTry = body.statements.find(
				(stmt): stmt is ts.TryStatement =>
					ts.isTryStatement(stmt) && stmt.getText(roomAst).includes("openedTransport.setIngressHandler")
			);
			expect(startupTry).toBeDefined();
			const startupStart = (startupTry as ts.TryStatement).getStart(roomAst);
			const startupEnd = (startupTry as ts.TryStatement).getEnd();

			// All three previously TDZ-broken bindings and their dependencies must be declared before startup try.
			for (const requiredBeforeStartup of [
				"onSupersededVertex",
				"currentEpoch",
				"mergedSettlementPlan",
				"settlementScope",
				"supersession",
				"localIssueCurrent",
				"localIssueRefusal",
				"heldUntilCurrent",
				"refuseHeldUntilCurrent",
				"enterSupersession",
				"reissueSuperseded",
				"ownOperationsFrom",
				"isDisplacedAcl",
				"sameReplacementProgress",
				"sameSettlementEntry",
				"settlementDisposition",
			]) {
				const decl = topDecls.get(requiredBeforeStartup);
				expect(decl, `expected declaration for ${requiredBeforeStartup}`).toBeDefined();
				expect(
					(decl as TopDecl).pos,
					`expected ${requiredBeforeStartup} to be declared before startup try block`
				).toBeLessThan(startupStart);
			}

			const refsIn = (root: ts.Node | undefined): Set<string> => {
				const refs = new Set<string>();
				if (root === undefined) return refs;
				const walk = (node: ts.Node, shadowed: ReadonlySet<string>): void => {
					if (ts.isPropertyAccessExpression(node)) {
						walk(node.expression, shadowed);
						return;
					}
					if (ts.isPropertyAssignment(node)) {
						walk(node.initializer, shadowed);
						return;
					}
					if (ts.isTypeNode(node) || ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) return;
					if (ts.isFunctionLike(node) && node !== root) {
						const next = new Set(shadowed);
						for (const param of node.parameters) collectPatternBindings(param.name, next);
						if ("body" in node && node.body !== undefined) walk(node.body, next);
						return;
					}
					if (ts.isBlock(node) && node !== root) {
						const next = new Set(shadowed);
						for (const s of node.statements) {
							if (ts.isVariableStatement(s)) {
								for (const d of s.declarationList.declarations) collectPatternBindings(d.name, next);
							}
						}
						for (const s of node.statements) walk(s, next);
						return;
					}
					if (ts.isIdentifier(node)) {
						if (!shadowed.has(node.text) && topDecls.has(node.text)) refs.add(node.text);
					}
					ts.forEachChild(node, (child) => walk(child, shadowed));
				};
				walk(root, new Set());
				return refs;
			};

			const declRefs = new Map<string, Set<string>>();
			for (const [name, info] of topDecls) declRefs.set(name, refsIn(info.node));

			// Verify ZERO closures inside the startup try block can transitively reach any const/let declared
			// after an intervening top-level await.
			const violations: string[] = [];
			const scanStartupClosures = (node: ts.Node): void => {
				if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
					const direct = refsIn(node);
					const visited = new Map<string, readonly string[]>();
					const queue: string[] = [];
					for (const name of direct) {
						visited.set(name, [name]);
						queue.push(name);
					}
					while (queue.length > 0) {
						const cur = queue.shift() as string;
						const path = visited.get(cur) as readonly string[];
						for (const nxt of declRefs.get(cur) ?? []) {
							if (!visited.has(nxt)) {
								visited.set(nxt, [...path, nxt]);
								queue.push(nxt);
							}
						}
					}
					for (const [name, path] of visited) {
						const info = topDecls.get(name);
						if (info === undefined || (info.kind !== "const" && info.kind !== "let")) continue;
						if (info.pos <= node.getEnd()) continue;
						const awaitsBetween = topAwaits.filter((a) => a.pos > node.getStart(roomAst) && a.pos < info.pos);
						if (awaitsBetween.length > 0) {
							violations.push(
								`L${lineOf(node.getStart(roomAst))} -> ${info.kind} ${name} (L${info.line}) via ${path.join(" -> ")}`
							);
						}
					}
				}
				ts.forEachChild(node, scanStartupClosures);
			};
			scanStartupClosures(startupTry as ts.TryStatement);
			expect(startupEnd).toBeGreaterThan(startupStart);
			expect(violations).toEqual([]);
		});

		it("executes hoisted onSupersededVertex, currentEpoch, and mergedSettlementPlan safely during startup awaits", async () => {
			const hoistedSnippets = [
				extractUniqueVarStatement("settlementScope"),
				extractUniqueVarStatement("currentEpoch"),
				extractUniqueVarStatement("localIssueCurrent"),
				extractUniqueVarStatement("localIssueRefusal"),
				extractUniqueVarStatement("heldUntilCurrent"),
				extractUniqueVarStatement("refuseHeldUntilCurrent"),
				extractUniqueVarStatement("supersession"),
				extractUniqueVarStatement("supersessionReissue"),
				extractUniqueVarStatement("reissueOperation"),
				extractUniqueFunctionDeclaration("supersessionRefusal"),
				extractUniqueVarStatement("supersessionView"),
				extractUniqueFunctionDeclaration("enterSupersession"),
				extractUniqueVarStatement("ownOperationsFrom"),
				extractUniqueVarStatement("reissueSuperseded"),
				extractUniqueVarStatement("onSupersededVertex"),
				extractUniqueVarStatement("isDisplacedAcl"),
				extractUniqueVarStatement("sameReplacementProgress"),
				extractUniqueVarStatement("sameSettlementEntry"),
				extractUniqueVarStatement("settlementDisposition"),
				extractUniqueVarStatement("mergedSettlementPlan"),
			].join("\n");

			const harnessJs = transpileTs(`
				${hoistedSnippets}
				return (async () => {
					const supersededMessages = [];
					const readEpoch = () => currentEpoch();
					const previewPlan = () => mergedSettlementPlan([], null)(undefined, 1);

					// Simulate an active startup await (e.g. ownCreatorSigningStores / bindCurrentCreatorClose).
					await Promise.resolve();
					const epochDuringStartup = readEpoch();
					onSupersededVertex({
						authorSequence: 3,
						epoch: 0,
						dependenciesKnown: true,
						operation: { action: "chat", text: "from-other-device" },
					});
					const previewDuringStartup = previewPlan();

					// Simulate post-try initialization of localIssueCurrent preserving early supersession.
					localIssueRefusal ??= creatorRestoreGate?.refusal();
					localIssueCurrent =
						localIssueRefusal === undefined &&
						supersession === undefined &&
						true;

					return {
						epochDuringStartup,
						localIssueCurrent,
						refusalCode: localIssueRefusal?.code,
						refusalReason: localIssueRefusal?.reason,
						supersession: supersessionView(),
						previewRevision: previewDuringStartup.revision,
						previewEntries: previewDuringStartup.entries.length,
						supersededMessages,
					};
				})();
			`);

			const supersededCalls: string[] = [];
			const run = new Function(
				"input",
				"successorProjectionAuthority",
				"closed",
				"V3RoomNotYetCurrent",
				"creatorRestoreGate",
				"readDurableIssuedLineage",
				"issuanceStore",
				"evidenceRecord",
				"hex",
				"encodeCanonical",
				"canonicalValuesEqual",
				"sameBytes",
				"ownedSettlementPolicy",
				"bytes",
				"sourceMaterial",
				"migrationInviteAuthority",
				"settlementSourceContextsForEntries",
				"normalizeSettlementSourceAuthorities",
				`"use strict";\n${harnessJs}`
			) as (...args: unknown[]) => Promise<{
				epochDuringStartup: number;
				localIssueCurrent: boolean;
				refusalCode: string | undefined;
				refusalReason: string | undefined;
				supersession: { state: string; highestSequence: number; epoch: number; staged: number } | undefined;
				previewRevision: number;
				previewEntries: number;
			}>;

			const result = await run(
				{ author: "aa".repeat(32), objectId: "room-startup-tdz" },
				null,
				false,
				V3RoomNotYetCurrent,
				{
					supersede: (message: string): void => {
						supersededCalls.push(message);
					},
					refusal: (): undefined => undefined,
				},
				() => Promise.resolve({ exhausted: false, next: 0 }),
				{ readIssued: () => Promise.resolve(null) },
				() => undefined,
				(value: Uint8Array) => Buffer.from(value).toString("hex"),
				encodeCanonical,
				canonicalValuesEqual,
				(left: Uint8Array, right: Uint8Array) => Buffer.compare(left, right) === 0,
				{ derive: () => ({ disposition: "rebase" }) },
				(value: Uint8Array) => value,
				undefined,
				() => {
					throw new Error("unexpected migration");
				},
				settlementSourceContextsForEntries,
				normalizeSettlementSourceAuthorities
			);

			expect(result.epochDuringStartup).toBe(0);
			expect(result.localIssueCurrent).toBe(false);
			expect(result.refusalCode).toBe("V3_ROOM_NOT_YET_CURRENT");
			expect(result.refusalReason).toBe("creator-superseded");
			expect(result.supersession).toEqual({
				state: "awaiting-resume",
				highestSequence: 3,
				epoch: 0,
				staged: 1,
			});
			expect(result.previewRevision).toBe(0);
			expect(result.previewEntries).toBe(0);
			expect(supersededCalls).toHaveLength(1);
			expect(supersededCalls[0]).toContain("sequence 3");
		});
	});

	describe("Bug 3: issueOwned isolates malformed-input operations by exact v3-live index without falsely rejecting valid operations", () => {
		const malformedIndexSymbol = Symbol.for("ts-drp.node.v3LocalIssueMalformedIndex.v1");

		interface TestResolution {
			readonly row: string;
			readonly epoch: number;
		}
		interface TestBatchRun {
			readonly outcomes: readonly (
				| Readonly<{ id: string; status: "resolved"; resolution: TestResolution | undefined }>
				| Readonly<{ id: string; status: "rejected"; message: string }>
			)[];
			readonly issuedOrder: readonly string[];
			readonly planeCalls: readonly (readonly string[])[];
		}

		async function runIssueOwnedBatch(
			ops: readonly Readonly<{ id: string; malformed?: boolean }>[],
			planeEpoch = 0,
			reportFailedIndex = true
		): Promise<TestBatchRun> {
			const snippets = [extractUniqueVarStatement("rejectOwned"), extractUniqueVarStatement("issueOwned")].join("\n");
			const js = transpileTs(`
				${snippets}
				return issueOwned;
			`);

			const issuedOrder: string[] = [];
			const planeCalls: (readonly string[])[] = [];
			let digestCounter = 0;

			const plane = {
				epoch: planeEpoch,
				issueLocal: async ({
					operations,
				}: {
					operations: readonly { logicalTime: number; operation: { id: string; malformed?: boolean } }[];
				}): Promise<{ ok: true; digest: string } | { ok: false; kind: "malformed-input"; detail: string }> => {
					const ids = operations.map((entry) => entry.operation.id);
					planeCalls.push(ids);
					await Promise.resolve();
					const badIndex = operations.findIndex((entry) => entry.operation.malformed === true);
					if (badIndex !== -1) {
						const failure = {
							ok: false as const,
							kind: "malformed-input" as const,
							detail: "batch contains malformed operation",
						};
						if (reportFailedIndex) {
							Object.defineProperty(failure, malformedIndexSymbol, {
								configurable: false,
								enumerable: false,
								value: badIndex,
								writable: false,
							});
						}
						return Object.freeze(failure);
					}
					digestCounter += 1;
					issuedOrder.push(...ids);
					return { ok: true, digest: `row-${planeEpoch}-${digestCounter}` };
				},
			};

			const buildIssueOwned = new Function(
				"terminalFailure",
				"activeHandle",
				"issuesHeld",
				"installPreDrain",
				"holdIssue",
				"authorFenceAwaited",
				"V3RoomAwaitingAuthorFence",
				"adoptionHoldsIssues",
				"authorizeV3NewLocalOperation",
				"traceMark",
				"input",
				"activeMoveTrace",
				"localMoveKey",
				"V3RoomStateLimitRefused",
				"roomStateLimitBytes",
				"V3RoomHandBackRefused",
				"acceptedOperationRows",
				"PROJECTION_REFUSED_ISSUE",
				"V3_LOCAL_ISSUE_MALFORMED_INDEX_SYMBOL",
				"refreshHandBackListing",
				"handBackSupersession",
				"consumeV3WriteBehindPublished",
				"publishAccepted",
				"assertIssueCurrent",
				"saving",
				"SAVE_REFUSALS",
				"rejectUnsaved",
				`"use strict";\n${js}`
			) as (...args: unknown[]) => (owned: readonly unknown[]) => Promise<void>;

			const issueOwned = buildIssueOwned(
				undefined,
				plane,
				() => false,
				false,
				() => undefined,
				() => false,
				class V3RoomAwaitingAuthorFence extends Error {},
				() => false,
				() => ({ ok: true }),
				() => undefined,
				{ author: "bb".repeat(32), signRegisteredVertexDigest: () => Promise.resolve(new Uint8Array(64)) },
				undefined,
				() => "k",
				class V3RoomStateLimitRefused extends Error {},
				1024,
				class V3RoomHandBackRefused extends Error {},
				new Map(),
				"projection-refused",
				malformedIndexSymbol,
				() => Promise.resolve(),
				undefined,
				() => true,
				() => Promise.resolve(),
				() => undefined,
				{ refusal: () => undefined },
				new Set(),
				() => false
			);

			const outcomes: (
				| Readonly<{ id: string; status: "resolved"; resolution: TestResolution | undefined }>
				| Readonly<{ id: string; status: "rejected"; message: string }>
			)[] = new Array(ops.length);

			const pending = ops.map((op, index) => ({
				source: "public-new" as const,
				logicalTime: (index + 1) * 2,
				operation: op,
				resolve: (resolution?: TestResolution): void => {
					outcomes[index] = Object.freeze({ id: op.id, status: "resolved" as const, resolution });
				},
				reject: (reason: unknown): void => {
					outcomes[index] = Object.freeze({
						id: op.id,
						status: "rejected" as const,
						message: reason instanceof Error ? reason.message : String(reason),
					});
				},
			}));

			await issueOwned(pending);
			return { outcomes, issuedOrder, planeCalls };
		}

		it("resolves [validOp1, validOp2, validOp3] in FIFO order and rejects ONLY malformedOp in [validOp1, validOp2, malformedOp, validOp3] without re-submitting malformedOp", async () => {
			const run = await runIssueOwnedBatch(
				[{ id: "validOp1" }, { id: "validOp2" }, { id: "malformedOp", malformed: true }, { id: "validOp3" }],
				2
			);

			expect(run.issuedOrder).toEqual(["validOp1", "validOp2", "validOp3"]);
			expect(run.outcomes).toEqual([
				{ id: "validOp1", status: "resolved", resolution: { row: "row-2-1", epoch: 2 } },
				{ id: "validOp2", status: "resolved", resolution: { row: "row-2-1", epoch: 2 } },
				{
					id: "malformedOp",
					status: "rejected",
					message: "v3 room issue failed: malformed-input: batch contains malformed operation",
				},
				{ id: "validOp3", status: "resolved", resolution: { row: "row-2-2", epoch: 2 } },
			]);
			// Confirm exact-index isolation: valid prefix issues in one batch, malformedOp rejects directly, suffix issues directly.
			expect(run.planeCalls).toEqual([
				["validOp1", "validOp2", "malformedOp", "validOp3"],
				["validOp1", "validOp2"],
				["validOp3"],
			]);
		});

		it("rejects head malformed op without re-submitting it (both with exact failedIndex and legacy unindexed contract) and preserves untouched suffix", async () => {
			for (const reportFailedIndex of [true, false]) {
				const headMalformed = await runIssueOwnedBatch(
					[{ id: "oversized", malformed: true }, { id: "survives-a" }, { id: "survives-b" }],
					0,
					reportFailedIndex
				);
				expect(headMalformed.issuedOrder).toEqual(["survives-a", "survives-b"]);
				expect(headMalformed.outcomes.map((o) => o.status)).toEqual(["rejected", "resolved", "resolved"]);
				expect(headMalformed.planeCalls).toEqual([
					["oversized", "survives-a", "survives-b"],
					["survives-a", "survives-b"],
				]);
			}

			const alternating = await runIssueOwnedBatch([
				{ id: "ok1" },
				{ id: "bad1", malformed: true },
				{ id: "ok2" },
				{ id: "bad2", malformed: true },
			]);
			expect(alternating.issuedOrder).toEqual(["ok1", "ok2"]);
			expect(alternating.outcomes.map((o) => o.status)).toEqual(["resolved", "rejected", "resolved", "rejected"]);

			const allBad = await runIssueOwnedBatch([
				{ id: "bad1", malformed: true },
				{ id: "bad2", malformed: true },
				{ id: "bad3", malformed: true },
			]);
			expect(allBad.issuedOrder).toEqual([]);
			expect(allBad.outcomes.map((o) => o.status)).toEqual(["rejected", "rejected", "rejected"]);
		});

		it("v3-live localIssueFailure attaches non-enumerable failedIndex without altering V3LocalIssueResult observable shape", () => {
			const livePath = new URL("../src/v3-live.ts", import.meta.url);
			const liveSource = readFileSync(livePath, "utf8");
			const liveAst = ts.createSourceFile(livePath.pathname, liveSource, ts.ScriptTarget.Latest, true);
			let symbolDecl = "";
			let fnDecl = "";
			liveAst.forEachChild((node) => {
				if (ts.isVariableStatement(node)) {
					for (const decl of node.declarationList.declarations) {
						if (ts.isIdentifier(decl.name) && decl.name.text === "LOCAL_ISSUE_MALFORMED_INDEX_SYMBOL") {
							symbolDecl = node.getText(liveAst);
						}
					}
				} else if (ts.isFunctionDeclaration(node) && node.name?.text === "localIssueFailure") {
					fnDecl = node.getText(liveAst);
				}
			});
			expect(symbolDecl).not.toBe("");
			expect(fnDecl).not.toBe("");
			const js = transpileTs(`
				${symbolDecl}
				${fnDecl}
				return localIssueFailure;
			`);
			const localIssueFailure = (
				new Function("ObjectDefineProperty", "ObjectFreeze", `"use strict";\n${js}`) as (
					defineProp: typeof Object.defineProperty,
					freeze: typeof Object.freeze
				) => (kind: string, detail: string, failedIndex?: number) => Record<PropertyKey, unknown>
			)(Object.defineProperty, Object.freeze);

			const indexed = localIssueFailure("malformed-input", "v3 local issue operation is unknown", 2);
			expect(indexed).toEqual({ ok: false, kind: "malformed-input", detail: "v3 local issue operation is unknown" });
			expect(Object.keys(indexed)).toEqual(["detail", "kind", "ok"]);
			expect(Object.isFrozen(indexed)).toBe(true);
			expect(Reflect.get(indexed, malformedIndexSymbol)).toBe(2);

			const unindexed = localIssueFailure("malformed-input", "v3 local issue input is invalid");
			expect(unindexed).toEqual({ ok: false, kind: "malformed-input", detail: "v3 local issue input is invalid" });
			expect(Reflect.get(unindexed, malformedIndexSymbol)).toBeUndefined();
		});
	});

	describe("Bug 7: uncountedLocalMoves is stamped with issuance plane.epoch and never double-counted across rollover", () => {
		interface BacklogHarness {
			setActiveEpoch(epoch: number): void;
			startInFlight(): (accepted: boolean, resolution?: Readonly<{ row: string; epoch: number }>) => void;
			localMovesCountedFrom(epoch: number): void;
			noteCreatorReachedOwnRow(row: string): void;
			undeliveredLocalMoves(): number;
			snapshot(): {
				inFlight: number;
				countedBelow: number;
				moves: ReadonlyArray<readonly [number, number]>;
				rows: ReadonlyArray<readonly [string, Readonly<{ epoch: number; moves: number }>]>;
			};
		}

		function createBacklogHarness(): BacklogHarness {
			const backlogCode = [
				extractUniqueVarStatement("uncountedLocalMoves"),
				extractUniqueVarStatement("uncountedLocalRows"),
				extractUniqueVarStatement("uncountedLocalMovesInFlight"),
				extractUniqueVarStatement("localMovesCountedBelow"),
				extractUniqueVarStatement("undeliveredLocalMoves"),
				extractUniqueVarStatement("localMovesCountedFrom"),
				extractUniqueVarStatement("noteCreatorReachedOwnRow"),
			].join("\n");
			const settleStmt = extractUniqueVarStatement("settleBacklogCount");

			const js = transpileTs(`
				let activeHandle = { epoch: 0 };
				const input = { author: "member-author" };
				const roomCreatorAuthor = "creator-author";
				const creatorReachedRows = new Set();
				${backlogCode}
				return {
					setActiveEpoch: (epoch) => { activeHandle = { epoch }; },
					startInFlight: () => {
						const countsAgainstBacklog = true;
						let countedAccepted = false;
						uncountedLocalMovesInFlight += 1;
						${settleStmt}
						return settleBacklogCount;
					},
					localMovesCountedFrom,
					noteCreatorReachedOwnRow,
					undeliveredLocalMoves,
					snapshot: () => ({
						inFlight: uncountedLocalMovesInFlight,
						countedBelow: localMovesCountedBelow,
						moves: [...uncountedLocalMoves.entries()],
						rows: [...uncountedLocalRows.entries()],
					}),
				};
			`);

			return (new Function(`"use strict";\n${js}`) as () => BacklogHarness)();
		}

		it("drops a move issued in epoch E whose continuation resumes after localMovesCountedFrom(E + 1)", () => {
			const harness = createBacklogHarness();
			const settle = harness.startInFlight();
			expect(harness.undeliveredLocalMoves()).toBe(1);

			// Rollover installs epoch 1 and records epoch 0's moves in the settlement plan before continuation resumes.
			harness.setActiveEpoch(1);
			harness.localMovesCountedFrom(1);

			// Continuation resumes with the resolution captured at issuance time on plane.epoch === 0.
			settle(true, Object.freeze({ row: "row-e0", epoch: 0 }));

			expect(harness.undeliveredLocalMoves()).toBe(0);
			expect(harness.snapshot()).toEqual({
				inFlight: 0,
				countedBelow: 1,
				moves: [],
				rows: [],
			});
		});

		it("stamps epoch E even if activeHandle.epoch already advanced to E + 1 before localMovesCountedFrom(E + 1)", () => {
			const harness = createBacklogHarness();
			const settle = harness.startInFlight();

			// Successor plane activated for epoch 1, but settlement plan write hasn't called localMovesCountedFrom(1) yet.
			harness.setActiveEpoch(1);
			settle(true, Object.freeze({ row: "row-e0", epoch: 0 }));

			expect(harness.snapshot().moves).toEqual([[0, 1]]);
			expect(harness.snapshot().rows).toEqual([["row-e0", { epoch: 0, moves: 1 }]]);

			// Once the epoch 1 plan write runs localMovesCountedFrom(1), epoch 0 is cleanly evicted.
			harness.localMovesCountedFrom(1);
			expect(harness.undeliveredLocalMoves()).toBe(0);
			expect(harness.snapshot()).toEqual({
				inFlight: 0,
				countedBelow: 1,
				moves: [],
				rows: [],
			});
		});

		it("never double-counts the second move of an epoch E batch whose continuation runs after rollover", () => {
			const harness = createBacklogHarness();
			const settle1 = harness.startInFlight();
			const settle2 = harness.startInFlight();
			const resolution = Object.freeze({ row: "row-batch-e0", epoch: 0 });

			settle1(true, resolution);
			expect(harness.undeliveredLocalMoves()).toBe(2);

			harness.setActiveEpoch(1);
			harness.localMovesCountedFrom(1);
			settle2(true, resolution);

			expect(harness.undeliveredLocalMoves()).toBe(0);
			expect(harness.snapshot()).toEqual({
				inFlight: 0,
				countedBelow: 1,
				moves: [],
				rows: [],
			});
		});

		it("continues to count current-epoch moves and clears them when reached by a creator row", () => {
			const harness = createBacklogHarness();
			harness.setActiveEpoch(1);
			harness.localMovesCountedFrom(1);

			const settle = harness.startInFlight();
			settle(true, Object.freeze({ row: "row-e1", epoch: 1 }));
			expect(harness.undeliveredLocalMoves()).toBe(1);
			expect(harness.snapshot().moves).toEqual([[1, 1]]);

			harness.noteCreatorReachedOwnRow("row-e1");
			expect(harness.undeliveredLocalMoves()).toBe(0);
			expect(harness.snapshot().moves).toEqual([]);
			expect(harness.snapshot().rows).toEqual([]);
		});
	});
});
