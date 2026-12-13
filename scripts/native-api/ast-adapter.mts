import * as ast from "typescript/ast";
import { afterAll, expect } from "vitest";

import { openParser } from "./ast-parser.mts";

const parser = openParser();
let parsed = 0;
afterAll(() => {
	parser.close();
	expect(parsed, "the guard must exercise the RC parser").toBeGreaterThan(0);
});
/**
 * Count successful native parses in each isolated test file.
 * @param args - Arguments from the unmodified guard.
 * @returns The local syntax tree.
 */
export function createSourceFile(...args: Parameters<typeof parser.createSourceFile>): ast.SourceFile {
	const file = parser.createSourceFile(...args);
	parsed++;
	return file;
}
/**
 * Delegate child iteration to the native tree.
 * @param node - Parent to traverse.
 * @param visit - Child visitor.
 * @returns No result for the guards’ void visitors.
 */
export const forEachChild = (node: ast.Node, visit: (child: ast.Node) => void): void => node.forEachChild(visit);
// The custody guard uses a namespace import. Keep its API surface explicit.
export { ScriptTarget } from "typescript/ast";
export { isArrowFunction, isFunctionDeclaration, isIdentifier, isVariableDeclaration } from "typescript/ast/is";
export default { ...ast, createSourceFile, forEachChild };
