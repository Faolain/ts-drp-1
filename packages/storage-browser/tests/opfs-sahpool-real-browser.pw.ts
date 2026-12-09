import { expect, test } from "@playwright/test";
import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import path from "node:path";

let server: Server;
let origin: string;

test.beforeAll(async () => {
	const entry = path.join(import.meta.dirname, "assets/opfs-sahpool-real-browser-entry.ts");
	const workerEntry = path.join(import.meta.dirname, "assets/opfs-sahpool-real-browser-worker.ts");
	const nodePaths = [path.join(import.meta.dirname, "../node_modules")];

	const [bundledEntry, bundledWorker] = await Promise.all([
		build({
			bundle: true,
			entryPoints: [entry],
			format: "esm",
			platform: "browser",
			target: "es2022",
			write: false,
			nodePaths,
		}),
		build({
			bundle: true,
			entryPoints: [workerEntry],
			format: "esm",
			platform: "browser",
			target: "es2022",
			write: false,
			nodePaths,
		}),
	]);

	const req = createRequire(import.meta.url);
	const sqlitePkgDir = path.dirname(req.resolve("@sqlite.org/sqlite-wasm/package.json"));
	const wasmBytes = readFileSync(path.join(sqlitePkgDir, "dist/sqlite3.wasm"));

	const entryJs = bundledEntry.outputFiles[0]!.contents;
	const workerJs = bundledWorker.outputFiles[0]!.contents;
	const html = '<!doctype html><meta charset="utf-8"><script type="module" src="/entry.js"></script>';

	// Intentionally serve WITHOUT COOP/COEP headers to prove zero SharedArrayBuffer / crossOriginIsolated requirement!
	server = createServer((request, response) => {
		const url = (request.url ?? "/").split("?")[0];
		if (url === "/entry.js") {
			response.writeHead(200, { "content-type": "text/javascript" });
			response.end(Buffer.from(entryJs));
		} else if (url === "/worker.js") {
			response.writeHead(200, { "content-type": "text/javascript" });
			response.end(Buffer.from(workerJs));
		} else if (url === "/sqlite3.wasm") {
			response.writeHead(200, { "content-type": "application/wasm" });
			response.end(wasmBytes);
		} else {
			response.writeHead(200, { "content-type": "text/html" });
			response.end(html);
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

test.afterAll(async () => {
	if (server !== undefined) {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

test("real browser opfs-sahpool DedicatedWorker: zero COOP/COEP, worker restart persistence, G12 lock contention, distinct-room concurrency", async ({
	page,
	browserName,
}) => {
	const consoleErrors: string[] = [];
	page.on("pageerror", (err) => consoleErrors.push(String(err)));

	await page.goto(`${origin}/`, { waitUntil: "load" });
	await page.waitForFunction(() => Reflect.get(globalThis, "opfsE2eReady") === true);

	const runId = `${browserName}-${Date.now()}`;
	const result = (await page.evaluate(
		async (id) => (Reflect.get(globalThis, "opfsE2eRunSuite") as (r: string) => Promise<unknown>)(id),
		runId
	)) as {
		mainThread: { crossOriginIsolated: boolean; supported: boolean };
		workerDetect: { crossOriginIsolated: boolean; supported: boolean };
		writeResult: {
			backend: string;
			version: number;
			beforeNext: number;
			afterNext: number;
			issuedOk: boolean;
			headKind: string;
			exists: boolean;
		};
		persistResult: {
			exists: boolean;
			next: number;
			hasRecord0: boolean;
			digestHex: string | null;
			headKind: string;
		};
		contentionResult: {
			contended: boolean;
			errorCode: string | null;
		};
		distinctRoomResult: {
			backend: string;
			afterNext: number;
			exists: boolean;
		};
		reopenAfterRelease: {
			exists: boolean;
			next: number;
			hasRecord0: boolean;
		};
	};

	const version = page.context().browser()?.version();
	console.log(`[opfs-sahpool E2E ${browserName} ${version}]`, JSON.stringify(result));

	expect(consoleErrors).toEqual([]);

	// 1. ZERO COOP/COEP required on main thread or worker!
	expect(result.mainThread.crossOriginIsolated).toBe(false);
	expect(result.mainThread.supported).toBe(false);
	expect(result.workerDetect.crossOriginIsolated).toBe(false);
	expect(result.workerDetect.supported).toBe(true);

	// 2. Worker A initialized 24-table DB and committed issuance record 0.
	expect(result.writeResult).toEqual({
		backend: "opfs-sqlite-strict",
		version: 1,
		beforeNext: 0,
		afterNext: 1,
		issuedOk: true,
		headKind: "none",
		exists: true,
	});

	// 3. Fresh Worker B reopened after Worker A terminated -> data persisted durably in OPFS!
	expect(result.persistResult).toEqual({
		exists: true,
		next: 1,
		hasRecord0: true,
		digestHex: "aabbcc01",
		headKind: "none",
	});

	// 4. G12 OS-level exclusive SyncAccessHandle lock refused second concurrent worker fail-closed!
	expect(result.contentionResult.contended).toBe(true);
	expect(result.contentionResult.errorCode).toBe("OPFS_LOCK_CONTENTION");

	// 5. Distinct room on same origin succeeded concurrently with zero contention!
	expect(result.distinctRoomResult.backend).toBe("opfs-sqlite-strict");
	expect(result.distinctRoomResult.afterNext).toBe(1);
	expect(result.distinctRoomResult.exists).toBe(true);

	// 6. Clean release allowed fresh Worker E to reopen room1 cleanly!
	expect(result.reopenAfterRelease).toEqual({
		exists: true,
		next: 1,
		hasRecord0: true,
		digestHex: "aabbcc01",
		headKind: "none",
	});
});
