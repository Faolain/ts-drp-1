import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { REPOSITORY_ROOT } from "./fixtures/phase-6a-v3/creator-successor-activation-contract.js";

const guidance = [
	"Authenticated replayable notification attempt, not an exactly-once external commit.",
	"Persistent consumers deduplicate side effects by authenticated vertex digest.",
];
const roomRejectionGuidance =
	"Rejection fails the current session closed; failure, crash or cold reopen may replay notifications.";
const nodeRejectionGuidance = [
	"Successor-recovery callback rejection rejects and deactivates activation.",
	"Ordinary authenticated ingress and local issue retain legacy log-and-continue behavior on rejection.",
	"Failure, crash or cold reopen may replay notifications.",
];

function productionFiles(directory: string): string[] {
	return readdirSync(resolve(REPOSITORY_ROOT, directory), { withFileTypes: true }).flatMap((entry) => {
		if (["node_modules", "dist", "tests", "test", ".logs", ".git"].includes(entry.name)) return [];
		const path = `${directory}/${entry.name}`;
		if (entry.isDirectory()) return productionFiles(path);
		return path.includes("/src/") && /\.[cm]?tsx?$/.test(path) && !/\.(test|spec)\./.test(path) ? [path] : [];
	});
}

function parse(path: string): ts.SourceFile {
	return ts.createSourceFile(path, readFileSync(resolve(REPOSITORY_ROOT, path), "utf8"), ts.ScriptTarget.Latest, true);
}

function normalized(source: string): string {
	return source.replace(/\s+/g, " ").trim();
}

describe("D.110c-0c1f5b0v replayable callback contract", () => {
	it("documents both existing callback surfaces without changing their type shapes", () => {
		const room = parse("packages/node/src/v3-room.ts");
		const node = parse("packages/node/src/v3-live.ts");
		const roomInput = room.statements.find(
			(statement): statement is ts.InterfaceDeclaration =>
				ts.isInterfaceDeclaration(statement) && statement.name.text === "CreateV3RoomSessionInput"
		);
		const callback = roomInput?.members.find((member) => member.name?.getText(room) === "onAcceptedVertex");
		const sink = node.statements.find(
			(statement): statement is ts.TypeAliasDeclaration =>
				ts.isTypeAliasDeclaration(statement) && statement.name.text === "V3AdmittedVertexSink"
		);
		expect(callback).toBeDefined();
		expect(sink).toBeDefined();
		for (const [surface, source] of [
			[callback, room],
			[sink, node],
		] as const) {
			const comment = surface?.getFullText(source).slice(0, surface.getStart(source) - surface.pos) ?? "";
			for (const line of guidance) expect(comment).toContain(line);
			if (surface === callback)
				expect(comment, "ROOM_CALLBACK_REJECTION_CLOSES_ROOM_SESSION").toContain(roomRejectionGuidance);
			else
				expect
					.soft(
						{
							exactSurfaceGuidance: nodeRejectionGuidance.map((line) => comment.includes(line)),
							noBlanketSessionClosureClaim: !comment.includes(roomRejectionGuidance),
						},
						"NODE_CALLBACK_REJECTION_GUIDANCE_IS_SURFACE_SPECIFIC"
					)
					.toEqual({ exactSurfaceGuidance: [true, true, true], noBlanketSessionClosureClaim: true });
		}
		expect(normalized(callback?.getText(room) ?? "")).toBe(
			"onAcceptedVertex(vertex: AdmittedReceivedVertexView): void | Promise<void>;"
		);
		expect(sink?.type.kind).toBe(ts.SyntaxKind.FunctionType);
	});

	it("pins the complete production consumer inventory to no-op and in-memory reconstruction callbacks", () => {
		const inventory: { path: string; callbacks: string[] }[] = [];
		for (const path of [...productionFiles("examples"), ...productionFiles("packages")].sort()) {
			// Every name accepted by the AST check below contains this literal.
			const text = readFileSync(resolve(REPOSITORY_ROOT, path), "utf8");
			if (!text.includes("onAcceptedVertex")) continue;
			const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
			const callbacks: string[] = [];
			function visit(node: ts.Node): void {
				if (
					(ts.isPropertyAssignment(node) || ts.isMethodDeclaration(node) || ts.isShorthandPropertyAssignment(node)) &&
					["onAcceptedVertex", '"onAcceptedVertex"', "'onAcceptedVertex'"].includes(node.name.getText(source))
				)
					callbacks.push(normalized(node.getText(source)));
				ts.forEachChild(node, visit);
			}
			visit(source);
			if (callbacks.length > 0) inventory.push({ path, callbacks });
		}
		// The pages' rollover policies (examples/<app>/src/rollover.ts over the shared
		// createV3RoomRolloverPolicy) count each accepted vertex in memory, per author and epoch; they
		// reconstruct nothing, and a replayed vertex at most brings the next rollover forward.
		expect(inventory).toEqual([
			// Canvas's and Chat's rooms moved from their page entries into canvas-room.ts and chat-room.ts (run
			// by the main-thread page and the room worker alike); the callbacks are the same.
			{
				path: "examples/canvas/src/canvas-room.ts",
				callbacks: ["onAcceptedVertex: (vertex) => policy?.observe(vertex)"],
			},
			{ path: "examples/chat/src/chat-room.ts", callbacks: ["onAcceptedVertex: (vertex) => policy?.observe(vertex)"] },
			{ path: "examples/grid/src/v3-zone.ts", callbacks: ["onAcceptedVertex: (vertex) => rollover?.observe(vertex)"] },
			{
				path: "examples/richtext-editor/src/richtext-room.ts",
				callbacks: ["onAcceptedVertex: (vertex) => policy.observe(vertex)"],
			},
			{
				path: "examples/threejs-arena/src/arena-room.ts",
				callbacks: ["onAcceptedVertex: (vertex) => policy.observe(vertex)"],
			},
			{ path: "examples/v3-chat/src/index.ts", callbacks: ["onAcceptedVertex: (vertex) => policy?.observe(vertex)"] },
			{ path: "packages/cli/src/v3-canvas.ts", callbacks: ["onAcceptedVertex: () => undefined"] },
			{
				path: "packages/node/src/v3-room.ts",
				callbacks: [
					"onAcceptedVertex: (vertex): Promise<void> => { owner.assertCurrent(); return lease.admit(async () => { owner.assertCurrent(); await accept(vertex); owner.assertCurrent(); }); }",
					"onAcceptedVertex: (vertex: AdmittedReceivedVertexView): void | Promise<void> => { if (callbacksReady) return input.onAcceptedVertex(vertex); acceptedVertices.push(vertex); }",
					"onAcceptedVertex: acceptTarget",
					"onAcceptedVertex: (vertex: V3RoomAcceptedVertex): void => { for (const row of acceptedOperationsForVertex(targetApplication, vertex, targetRecordAuthority) ?? []) { reopenedAccepted.push(row); } }",
					'onAcceptedVertex: (vertex: V3RoomAcceptedVertex): void => { for (const row of acceptedOperationsForVertex(targetApplication, vertex, targetRecordAuthority) ?? []) { if (Reflect.get(row.operation, "action") === "migrationRecord") recoveredRecords.push(row); } }',
				],
			},
		]);
		const room = parse("packages/node/src/v3-room.ts");
		const collectors: string[] = [];
		function visit(node: ts.Node): void {
			if (ts.isVariableDeclaration(node) && node.name.getText(room) === "acceptTarget")
				collectors.push(normalized(node.initializer?.getText(room) ?? ""));
			ts.forEachChild(node, visit);
		}
		visit(room);
		expect(collectors).toEqual([
			'(vertex: V3RoomAcceptedVertex): void => { for (const row of acceptedOperationsForVertex(targetApplication, vertex, targetRecordAuthority) ?? []) { targetAccepted.push(row); if (Reflect.get(row.operation, "action") === "migrationRecord") recordVertexDigest = row.vertexDigest; } }',
		]);
		expect(room.text).toContain("const targetAccepted: V3RoomAcceptedOperation[] = [];");
		expect(room.text).toContain("const reopenedAccepted: V3RoomAcceptedOperation[] = [];");
		expect(room.text).toContain("const recoveredRecords: V3RoomAcceptedOperation[] = [];");
		expect(room.text).toContain("sameBytes(acceptedRowsEvidence(reopenedAccepted), completedTargetEvidence)");
		expect(room.text).toContain("sameBytes(exactReopenedState, firstProjection.exactCanonicalApplicationStateBytes)");
	});
});
