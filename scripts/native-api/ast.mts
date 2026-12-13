import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import * as ast from "typescript/ast";
import { isCallExpression, isFunctionDeclaration, isIdentifier } from "typescript/ast/is";

import { openParser } from "./ast-parser.mts";
import classic from "../../node_modules/typescript/lib/typescript.js";

const root = resolve(import.meta.dirname, "../..");
const fromRoot = createRequire(resolve(root, "package.json"));
const { version } = createRequire(import.meta.url)("typescript/package.json") as { version: string };
console.log(`Node ${process.version}, classic ${classic.version}, native ${version}`);

execFileSync(
	process.execPath,
	[fromRoot.resolve("vitest/vitest.mjs"), "run", "--config", "scripts/native-api/ast.config.mts"],
	{
		cwd: root,
		stdio: "inherit",
	}
);

const inputs = ["packages/node/src/v3-room.ts", "packages/node/src/v3-live.ts"].map((path) => ({
	path,
	text: readFileSync(resolve(root, path), "utf8"),
}));

type Match = [path: string, name: string, start: number, end: number];
interface SyntaxNode<T> {
	getStart(): number;
	readonly end: number;
	forEachChild(visit: (child: T) => void): void;
}

// Compare positions and spelling, not enum values (which change between versions).
function scan<T extends SyntaxNode<T>>(
	files: typeof inputs,
	parse: (path: string, text: string) => T,
	nameOf: (node: T) => string | undefined
): Match[] {
	const matches: Match[] = [];
	for (const { path, text } of files) {
		function visit(node: T): void {
			const name = nameOf(node);
			if (name !== undefined) matches.push([path, name, node.getStart(), node.end]);
			node.forEachChild(visit);
		}
		visit(parse(path, text));
	}
	return matches;
}

const native = openParser();
try {
	const scans = {
		classic: (files = inputs): Match[] =>
			scan<classic.Node>(
				files,
				(path, text) => classic.createSourceFile(path, text, classic.ScriptTarget.Latest, true, classic.ScriptKind.TS),
				(node) => {
					if (classic.isFunctionDeclaration(node)) return node.name?.getText();
					if (classic.isCallExpression(node) && classic.isIdentifier(node.expression)) return node.expression.getText();
					return undefined;
				}
			),
		native: (files = inputs): Match[] =>
			scan<ast.Node>(
				files,
				(path, text) => native.createSourceFile(path, text, ast.ScriptTarget.Latest, true, ast.ScriptKind.TS),
				(node) => {
					if (isFunctionDeclaration(node)) return node.name?.getText();
					if (isCallExpression(node) && isIdentifier(node.expression)) return node.expression.getText();
					return undefined;
				}
			),
	};
	const expected = scans.classic();
	assert.ok(expected.length > 0);
	assert.deepEqual(scans.native(), expected);
	const times: Record<keyof typeof scans, number[]> = { classic: [], native: [] };
	for (let round = 0; round < 6; round++) {
		const order: (keyof typeof scans)[] = round % 2 ? ["native", "classic"] : ["classic", "native"];
		for (const key of order) {
			const start = performance.now();
			const result = scans[key]();
			times[key].push(performance.now() - start);
			assert.deepEqual(result, expected);
		}
	}
	console.log(
		`${inputs.reduce((size, file) => size + Buffer.byteLength(file.text), 0)} bytes, ${expected.length} matching declarations and direct calls`
	);
	for (const [name, samples] of Object.entries(times)) {
		const sorted = [...samples].sort((a, b) => a - b);
		console.log(
			`${name} parse + walk median ${((sorted[2] + sorted[3]) / 2).toFixed(1)} ms (${samples.map(Math.round).join(", ")})`
		);
	}
	// Parse the compiler consumers themselves, including fixtures outside the paired Vitest projects.
	const consumers = execFileSync(
		"git",
		[
			"grep",
			"-lzE",
			"from [\"']typescript[\"']|(require|import)\\([\"']typescript[\"']\\)",
			"--",
			"packages/**/*.ts",
			"tests/*.ts",
		],
		{ cwd: root, encoding: "utf8" }
	)
		.split("\0")
		.filter(Boolean);
	assert.ok(consumers.length > 0);
	let matched = 0;
	for (const path of consumers) {
		const files = [{ path, text: readFileSync(resolve(root, path), "utf8") }];
		const reference = scans.classic(files);
		assert.deepEqual(scans.native(files), reference, path);
		matched += reference.length;
	}
	console.log(
		`Syntax parity: ${consumers.length} compiler consumer files, ${matched} matching declarations and direct calls`
	);
} finally {
	native.close();
}
