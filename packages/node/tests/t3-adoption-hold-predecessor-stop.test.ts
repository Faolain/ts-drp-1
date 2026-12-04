import { readFileSync } from "node:fs";
import * as ts from "typescript";
import { expect, it } from "vitest";

// Decision row 117 (lag loop T3, option A): the creator's adoption serves its successor at activation
// and holds the successor plane's ingress through the adoption tail. The tail ends with the
// predecessor close's stop, which releases that close's custody of its sources. Before row 117 no
// received row reached the successor before that stop (the offer came after the adoption), so the
// hold is released only after it. RED at 60b824f65: the hold was released when readiness completed,
// and a Writer's rows were admitted while the predecessor close still held its sources; in
// tests/app-observation-carrier-cap-native.test.ts the creator then met a journal carrier past the
// close's cap ("canonical value exceeds byte limit") and the room stopped.
// Model: packages/node/formal/successor-serving-tail-hold.qnt (noAdmissionInTail; the
// "releaseAtReadiness" mode violates it).

const roomSource = readFileSync(new URL("../src/v3-room.ts", import.meta.url), "utf8");
const roomTree = ts.createSourceFile("v3-room.ts", roomSource, ts.ScriptTarget.Latest, true);

/**
 * The single arrow function a `const <name> = async (...) => {...}` declares, at any depth.
 * @param name - The constant's name.
 * @returns Its function node.
 */
function arrowNamed(name: string): ts.ArrowFunction {
	const found: ts.ArrowFunction[] = [];
	const visit = (node: ts.Node): void => {
		if (
			ts.isVariableDeclaration(node) &&
			ts.isIdentifier(node.name) &&
			node.name.text === name &&
			node.initializer !== undefined &&
			ts.isArrowFunction(node.initializer)
		)
			found.push(node.initializer);
		ts.forEachChild(node, visit);
	};
	visit(roomTree);
	if (found.length !== 1) throw new Error(`missing actual declaration:${name}:${found.length}`);
	return found[0];
}

/**
 * The calls directly in a function's own success path: not inside a nested function (a cleanup
 * closure), a catch clause or a finally block.
 * @param body - The function.
 * @param matches - Which calls to collect.
 * @returns Their start positions, in source order.
 */
function successPathCalls(body: ts.ArrowFunction, matches: (call: ts.CallExpression) => boolean): number[] {
	const positions: number[] = [];
	const visit = (node: ts.Node, inFailurePath: boolean): void => {
		if (node !== body && ts.isFunctionLike(node)) return;
		if (ts.isCatchClause(node)) return;
		if (ts.isTryStatement(node)) {
			visit(node.tryBlock, inFailurePath);
			if (node.catchClause !== undefined) visit(node.catchClause, true);
			if (node.finallyBlock !== undefined) visit(node.finallyBlock, true);
			return;
		}
		if (!inFailurePath && ts.isCallExpression(node) && matches(node)) positions.push(node.getStart(roomTree));
		ts.forEachChild(node, (child) => visit(child, inFailurePath));
	};
	visit(body, false);
	return positions;
}

it("the creator's adoption releases its ingress hold only after the predecessor close has stopped (decision row 117)", () => {
	const adoption = arrowNamed("performCreatorSuccessorAdoption");
	const releases = successPathCalls(
		adoption,
		(call) => ts.isIdentifier(call.expression) && call.expression.text === "releaseV3AdoptionIngressHold"
	);
	const stops = successPathCalls(
		adoption,
		(call) =>
			ts.isPropertyAccessExpression(call.expression) &&
			call.expression.name.text === "stop" &&
			call.expression.expression.getText(roomTree) === "predecessorClose"
	);
	expect(releases, "the adoption releases its hold once, on its success path").toHaveLength(1);
	expect(stops.length, "the adoption's success path stops the predecessor close").toBeGreaterThan(0);
	expect(
		releases[0] > Math.max(...stops),
		"T3_RED: the adoption's ingress hold is released before the predecessor close's stop, so a Writer's rows are admitted while that close still holds its sources"
	).toBe(true);
});
