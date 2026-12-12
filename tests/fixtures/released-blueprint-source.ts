import ts from "typescript";

// These catalogs predate the explicit return types. Their persisted room projections
// bind the catalog digest, which in turn binds the exact source via lint evidence.
const untypedReleases = new Set([
	"examples/chat/capacity-blueprint",
	"examples/chat/shares-blueprint",
	"examples/chat/shares-v6-blueprint",
	"examples/chat/window-blueprint",
	"examples/grid/blueprint",
	"examples/v3-chat/blueprint",
	"packages/blueprints/blueprint/canvas",
	"tests/fixtures/r11-native-games/chess",
	"tests/fixtures/r11-native-games/fps",
]);

/**
 * Recover the historical source for a second, independent toolchain build.
 * Keep every original token, comment and whitespace byte outside the new types.
 * The catalog's lint evidence authenticates the result.
 * @param directory - Repository-relative authoring directory.
 * @param source - Current blueprint.ts text.
 * @returns Historical source for a typed release, otherwise undefined.
 */
export function releasedBlueprintSource(directory: string, source: string): string | undefined {
	if (!untypedReleases.has(directory)) return undefined;
	const file = ts.createSourceFile("blueprint.ts", source, ts.ScriptTarget.Latest);
	const spans: [number, number][] = [];
	let preambleEnd = 0;
	function collect(node: ts.Node): void {
		if (ts.isTypeAliasDeclaration(node)) {
			preambleEnd = node.end;
			return;
		}
		if (ts.isTypeNode(node)) return;
		if (ts.isFunctionDeclaration(node) || ts.isArrowFunction(node)) {
			if (node.typeParameters) spans.push([node.typeParameters.pos - 1, node.typeParameters.end + 1]);
			if (node.type) spans.push([node.type.pos - 1, node.type.end]);
		}
		if ((ts.isVariableDeclaration(node) || ts.isParameter(node)) && node.type) {
			spans.push([node.name.end, node.type.end]);
		}
		ts.forEachChild(node, collect);
	}
	collect(file);
	let result = source;
	for (const [start, end] of spans.sort(([left], [right]) => right - left)) {
		result = result.slice(0, start) + result.slice(end);
	}
	return result.slice(preambleEnd + 2);
}
