import { readFileSync } from "node:fs";
import * as ts from "typescript";
import { expect, it } from "vitest";

// Guard for decision row 117 (t3-release-order analysis): row 117 releases the creator adoption's ingress hold
// when readiness ends, before the predecessor close's stop. That is safe only because the predecessor close no
// longer holds its sources, and its plane no longer takes rows, by the time any held row can be admitted:
// - activateCreatorSuccessorLive joins the predecessor close's source custody before it activates the successor
//   plane and takes the hold, and terminalizes the predecessor close (releaseDependencies, lifecycle
//   "successor-adopted") before it returns;
// - performCreatorSuccessorAdoption deactivates the predecessor plane, and only then (after the activation
//   returned) releases the hold.
// If a refactor moves the custody release out of the activation, this guard fails: that is the point where the
// hold would have to be released after the predecessor's stop instead.
// Model: packages/node/formal/successor-serving-tail-hold.qnt (noAdmissionUnderPredecessorCustody, mutant
// "custodyAtStop"; noAdmissionBeforeReady, mutant "releaseAtFence").

const source = (path: string): ts.SourceFile =>
	ts.createSourceFile(path, readFileSync(new URL(path, import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);

/**
 * The text of the single function (declaration or `const name = async (...) => {}`) with this name.
 * @param file - The parsed source file.
 * @param name - The function's name.
 * @returns The function's source text.
 */
function functionText(file: ts.SourceFile, name: string): string {
	const found: string[] = [];
	const visit = (node: ts.Node): void => {
		if (ts.isFunctionDeclaration(node) && node.name?.text === name) found.push(node.getText(file));
		if (
			ts.isVariableDeclaration(node) &&
			ts.isIdentifier(node.name) &&
			node.name.text === name &&
			node.initializer !== undefined &&
			ts.isArrowFunction(node.initializer)
		)
			found.push(node.initializer.getText(file));
		ts.forEachChild(node, visit);
	};
	visit(file);
	if (found.length !== 1) throw new Error(`missing function ${name}: ${found.length}`);
	return found[0];
}

/**
 * Position of the one occurrence of `needle` in `text`.
 * @param text - The text searched.
 * @param needle - The exact substring, which must occur exactly once.
 * @returns Its index in `text`.
 */
function at(text: string, needle: string): number {
	const first = text.indexOf(needle);
	if (first < 0 || text.indexOf(needle, first + 1) >= 0) throw new Error(`expected one occurrence of ${needle}`);
	return first;
}

it("the predecessor close's custody ends inside the successor's activation, before any held row can be admitted", () => {
	const live = functionText(source("../src/v3-live.ts"), "activateCreatorSuccessorLive");
	const custody = at(live, "await releaseCreatorCloseHeaderCustody(headerSource)");
	const activation = live.indexOf("replacement = activated.handle;");
	const hold = at(live, "holdV3IngressThroughAdoption(activatedRegistration)");
	const terminalize = at(live, "await material.terminalizeSource()");
	const success = at(live, "return ObjectFreeze({ handle: activated.handle, ok: true as const });");
	expect(custody, "source custody is joined before the successor plane is activated").toBeLessThan(activation);
	expect(activation).toBeLessThan(hold);
	expect(terminalize, "the predecessor close is terminalized before the activation returns").toBeLessThan(success);

	const close = readFileSync(new URL("../src/creator-close.ts", import.meta.url), "utf8");
	const terminalizeSource = close.slice(close.indexOf("terminalizeSource: async (): Promise<boolean> => {"));
	expect(terminalizeSource.indexOf("await releaseDependencies();")).toBeGreaterThan(0);
	expect(terminalizeSource.indexOf("await releaseDependencies();")).toBeLessThan(
		terminalizeSource.indexOf('lifecycle = "successor-adopted";')
	);

	const adoption = functionText(source("../src/v3-room.ts"), "performCreatorSuccessorAdoption");
	const activate = at(adoption, "await activateCreatorSuccessorAdoption(");
	const deactivate = at(adoption, "await Promise.resolve(predecessor.deactivate());");
	const release = at(adoption, "releaseV3AdoptionIngressHold(replacement);");
	expect(activate).toBeLessThan(release);
	expect(deactivate, "the predecessor plane is revoked before the hold is released").toBeLessThan(release);
});
