// Mirror resolvedExportNames in phase-3a1b-p4-live-journal-parity-governance-red.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { SourceFile } from "typescript/ast";
import * as native from "typescript/sync";

import legacy from "../../node_modules/typescript/lib/typescript.js";

const pairs = ["live-journal/src/index", "storage-node/src/live-journal", "storage-browser/src/live-journal"].map(
	(entry) => [
		resolve(import.meta.dirname, "../../packages", entry + ".ts"),
		resolve(import.meta.dirname, "../../packages", entry.replace("/src/", "/dist/src/") + ".d.ts"),
	]
);

const options = {
	allowJs: true,
	types: ["node"],
	noEmit: true,
	skipLibCheck: true,
};
type Issue = { code: number; category: number; start?: number; length?: number; message: string };
type Result = { filename: string; names: string[]; diagnostics: Issue[] };

function inspect<Source, SymbolType>(
	rootFiles: string[],
	program: { getSourceFile(filename: string): Source | undefined },
	checker: {
		getSymbolAtLocation(source: Source): SymbolType | undefined;
		getExportsOfModule(symbol: SymbolType): readonly { name: string }[];
	},
	diagnostics: (source: Source) => Issue[]
): Result[] {
	return rootFiles.map((filename) => {
		const source = program.getSourceFile(filename);
		assert.ok(source, `Missing ${filename}. Run pnpm build:packages first.`);
		const symbol = checker.getSymbolAtLocation(source);
		assert.ok(symbol, `No module symbol in ${filename}`);
		const names = checker
			.getExportsOfModule(symbol)
			.map(({ name }) => name)
			.sort();
		assert.ok(names.length, `No exports in ${filename}`);
		return { filename, names, diagnostics: diagnostics(source) };
	});
}

function inspectLegacy(rootFiles: string[]): Result[] {
	const program = legacy.createProgram(rootFiles, {
		...options,
		module: legacy.ModuleKind.NodeNext,
		moduleResolution: legacy.ModuleResolutionKind.NodeNext,
		target: legacy.ScriptTarget.ES2022,
	});
	return inspect<legacy.SourceFile, legacy.Symbol>(rootFiles, program, program.getTypeChecker(), (source) =>
		program.getSemanticDiagnostics(source).map(({ code, category, start, length, messageText }) => ({
			code,
			category,
			start,
			length,
			message: legacy.flattenDiagnosticMessageText(messageText, "\n"),
		}))
	);
}

function inspectNative(rootFiles: string[]): Result[] {
	const api = new native.API();
	try {
		const snapshot = api.createSnapshot({
			createPrograms: [
				{
					rootFiles,
					compilerOptions: {
						...options,
						module: native.ModuleKind.NodeNext,
						moduleResolution: native.ModuleResolutionKind.NodeNext,
						target: native.ScriptTarget.ES2022,
					},
				},
			],
		});
		try {
			const [program] = snapshot.operation.createdPrograms;
			const project = snapshot.getProject(program.id);
			assert.ok(project);
			const { checker } = project;
			return inspect<SourceFile, native.Symbol>(rootFiles, program, checker, (source) =>
				program.getSemanticDiagnostics(source.fileName).map(({ code, category, pos, end, text }) => ({
					code,
					category,
					start: pos,
					length: end - pos,
					message: text,
				}))
			);
		} finally {
			snapshot.dispose();
		}
	} finally {
		api.close();
	}
}

const directory = mkdtempSync(join(tmpdir(), "drp-semantic-"));
try {
	const invalid = join(directory, "invalid.mts");
	writeFileSync(invalid, 'export const value: number = "wrong";\n');
	const files = [...pairs.flat(), invalid];
	const start = performance.now();
	const expected = inspectLegacy(files);
	const split = performance.now();
	const actual = inspectNative(files);
	const end = performance.now();
	assert.deepEqual(actual, expected);
	assert.deepEqual(
		actual[actual.length - 1].diagnostics.map(({ code }) => code),
		[2322]
	);
	for (let i = 0; i < actual.length - 1; i += 2) {
		const source = actual[i];
		const declaration = actual[i + 1];
		assert.deepEqual(source.names, declaration.names);
		assert.deepEqual(source.diagnostics, []);
		assert.deepEqual(declaration.diagnostics, []);
		console.log(source.filename, source.names.length, "matching source and declaration exports");
	}
	console.log("Single-run elapsed ms (includes native startup)", {
		legacy: Math.round(split - start),
		native: Math.round(end - split),
	});
	console.log("Semantic diagnostics match, including TS2322 on the invalid assignment.");
} finally {
	rmSync(directory, { recursive: true });
}
