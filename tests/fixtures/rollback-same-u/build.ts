import { build } from "esbuild";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { rollbackOwner } from "../rollback-data-observation/owner.js";

const destination = process.argv[2];
if (!destination) throw new Error("FRESH_OUTPUT_REQUIRED");
mkdirSync(destination);
const root = resolve(import.meta.dirname, "../../.."),
	product = join(root, "packages/node/src/internal/creator-closed-rollback-data.ts"),
	hooks = join(root, "tests/fixtures/rollback-same-u/hooks.ts"),
	available = existsSync(product),
	hash = (bytes: Uint8Array | string): string => createHash("sha256").update(bytes).digest("hex");
const entries = [];
for (const name of ["setup", "composition"]) {
	const result = await build({
		entryPoints: [
			join(
				root,
				"tests/fixtures",
				name === "setup" ? "rollback-data-observation/node-entry.ts" : "rollback-same-u/composition.ts"
			),
		],
		bundle: true,
		format: "esm",
		platform: "node",
		target: "es2022",
		write: false,
		metafile: true,
		alias: {
			"@ts-drp/seal/internal/storage-port": join(root, "packages/seal/dist/src/storage-port.js"),
			"same-u-observer-under-test": available ? product : join(root, "tests/fixtures/rollback-same-u/missing-api.ts"),
		},
		banner: {
			js: 'import { createRequire as __fixtureCreateRequire } from "node:module"; const require = __fixtureCreateRequire(import.meta.url);',
		},
		plugins: [
			rollbackOwner(root),
			{
				name: "same-u-real-owner-call-observation",
				setup(context): void {
					context.onLoad({ filter: /live-journal\.js$/ }, ({ path }) => {
						if (
							resolve(path) !== join(root, "packages/storage-node/dist/src/live-journal.js") ||
							name !== "composition"
						)
							return undefined;
						const raw = readFileSync(path, "utf8"),
							start = raw.indexOf("const readAnchorPreimage ="),
							end = raw.indexOf("const readSignedAnchorEnvelope =", start);
						if (start < 0 || end < start) throw new Error("EXACT_NATIVE_JOURNAL_OWNER_CHANGED");
						const body = raw.slice(start, end),
							insertions: { offset: number; text: string }[] = [];
						for (const [needle, text] of [
							["const selected = captured.value;", "\n__sameUJournalDispatch(input);"],
							["return result;", "__sameUJournalResult(result);\n"],
						] as const) {
							const at = body.indexOf(needle);
							if (at < 0 || body.indexOf(needle, at + 1) >= 0)
								throw new Error("EXACT_NATIVE_JOURNAL_SITE_CHANGED:" + needle);
							insertions.push({ offset: start + at + (needle.startsWith("const") ? needle.length : 0), text });
						}
						let observed = raw;
						for (const edit of [...insertions].sort((a, b) => b.offset - a.offset))
							observed = observed.slice(0, edit.offset) + edit.text + observed.slice(edit.offset);
						observed =
							"import {journalDispatch as __sameUJournalDispatch,journalResult as __sameUJournalResult} from " +
							JSON.stringify(hooks) +
							";\n" +
							observed;
						writeFileSync(join(destination, "journal-raw.js"), raw, { flag: "wx" });
						writeFileSync(join(destination, "journal-observed.js"), observed, { flag: "wx" });
						writeFileSync(
							join(destination, "journal-insertions.json"),
							JSON.stringify({ rawSha256: hash(raw), observedSha256: hash(observed), insertions }, null, 2),
							{ flag: "wx" }
						);
						return { contents: observed, loader: "js", resolveDir: dirname(path) };
					});
					context.onLoad({ filter: /creator-closed-rollback-data\.ts$/ }, ({ path }) => {
						if (resolve(path) !== product || name !== "composition") return undefined;
						const raw = readFileSync(path, "utf8");
						// The observer now creates an empty operation book, then enrolls the
						// actual native union. Observe that book only after its real charges.
						const seed =
							"const accounting = sharedAccounting ?? createCreatorClosedRollbackProofAccounting([], maintenance);\n\tchargeNativeReaderBlobs(accounting, reader.blobs);";
						const bill = 'if (!accounting.charge(bytes)) throw new Refusal(failure("proof-budget-exceeded"));';
						const edits = [
							{
								needle: seed,
								replacement: seed + "\n__sameUCreated(accounting, reader.blobs);",
								kind: "actual-owner-after-native-union",
							},
							{
								needle: bill,
								replacement: bill.replace("accounting.charge(bytes)", "__sameUCharged(accounting, bytes)"),
								kind: "actual-observer-anchor-charge",
							},
						].map(({ needle, replacement, kind }) => {
							const start = raw.indexOf(needle);
							if (start === -1 || raw.indexOf(needle, start + 1) !== -1)
								throw new Error("ACTUAL_OBSERVER_OWNER_WIRING_MISSING:" + kind);
							return { start, end: start + needle.length, replacement, kind };
						});
						let observed = raw;
						for (const edit of [...edits].sort((a, b) => b.start - a.start))
							observed = observed.slice(0, edit.start) + edit.replacement + observed.slice(edit.end);
						observed =
							"import {created as __sameUCreated, charged as __sameUCharged} from " +
							JSON.stringify(hooks) +
							";\n" +
							observed;
						writeFileSync(join(destination, "owner-raw.ts"), raw, { flag: "wx" });
						writeFileSync(join(destination, "owner-observed.ts"), observed, { flag: "wx" });
						writeFileSync(
							join(destination, "owner-call-edits.json"),
							JSON.stringify({ rawSha256: hash(raw), observedSha256: hash(observed), edits }, null, 2),
							{ flag: "wx" }
						);
						return { contents: observed, loader: "ts", resolveDir: dirname(path) };
					});
				},
			},
		],
	});
	const bytes = result.outputFiles[0]?.contents;
	if (!bytes) throw new Error("BUNDLE_MISSING");
	writeFileSync(join(destination, name + ".mjs"), bytes, { flag: "wx" });
	writeFileSync(join(destination, name + ".metafile.json"), JSON.stringify(result.metafile), { flag: "wx" });
	entries.push({
		name,
		outputSha256: hash(bytes),
		available,
		inputs: Object.fromEntries(Object.keys(result.metafile.inputs).map((path) => [path, hash(readFileSync(path))])),
	});
}
writeFileSync(join(destination, "artifacts.json"), JSON.stringify({ entries }, null, 2), { flag: "wx" });
console.log(JSON.stringify({ available, entries: entries.map(({ name, outputSha256 }) => ({ name, outputSha256 })) }));
