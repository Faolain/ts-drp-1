import { chromium, expect, type Page, test, webkit } from "@playwright/test";
import { build } from "esbuild";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import type { RichTextDebugApi, RichTextPageTelemetry } from "../examples/richtext-editor/src/richtext-page";
import type { RichTextRoomSnapshot } from "../examples/richtext-editor/src/richtext-room";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

interface HarnessServer {
	readonly origin: string;
	close(): Promise<void>;
}

async function startSmokeHarnessServer(): Promise<HarnessServer> {
	const storageBrowserDir = path.join(REPO_ROOT, "packages/storage-browser");
	const roomWorkerDir = path.join(REPO_ROOT, "packages/room-worker");
	const nodePaths = [
		path.join(REPO_ROOT, "node_modules"),
		path.join(storageBrowserDir, "node_modules"),
		path.join(roomWorkerDir, "node_modules"),
	];

	const storageWorkerSource = `
		import { encodeCanonical } from ${JSON.stringify(path.join(REPO_ROOT, "packages/canonical/dist/src/index.js"))};
		import {
			createBrowserRoomDurableIssuanceStore,
			createOpfsBrowserRoomDurableIssuanceStore,
			detectOpfsSahpoolSupport,
			opfsRoomDirectoryExists,
			prepareBrowserRoomDatabase,
			prepareOpfsBrowserRoomDatabase,
		} from ${JSON.stringify(path.join(storageBrowserDir, "src/maintenance.ts"))};
		import { isOpfsStorageAvailable } from ${JSON.stringify(path.join(storageBrowserDir, "src/opfs-sqlite/index.ts"))};

		const heldStores = new Map();

		function hexBytes(bytes) {
			return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
		}

		const SCOPE = { objectId: "webkit-smoke-obj", author: "author-webkit-smoke" };

		async function issueFirstRecord(store, tag) {
			const before = await store.readLineage(SCOPE);
			const commit = await store.transactIssue(SCOPE, (authorSequence) => {
				const envelope = {
					canonicalPreimageBytes: encodeCanonical({
						author: SCOPE.author,
						authorSequence,
						epoch: 0,
						kind: "drp-vertex",
						objectId: SCOPE.objectId,
						protocolMajor: 3,
					}),
					digest: Uint8Array.of(0xab, 0xcd, 0xef, tag & 0xff),
					signature: Uint8Array.of(0x11, 0x22, 0x33, tag & 0xff),
				};
				return Promise.resolve({
					authorSequence,
					envelope,
					issuedRecord: { authorSequence, envelope, scope: SCOPE },
					outboxEntry: { authorSequence, envelope, scope: SCOPE },
				});
			});
			const after = await store.readLineage(SCOPE);
			return {
				beforeNext: before.next,
				afterNext: after.next,
				issuedOk: commit.authorSequence === 0,
			};
		}

		async function readFirstRecord(store) {
			const lineage = await store.readLineage(SCOPE);
			const record0 = await store.readIssued(SCOPE, 0);
			return {
				nextAuthorSequence: lineage.next,
				hasRecord0: record0 !== null,
				digestHex: record0 ? hexBytes(record0.envelope.digest) : null,
			};
		}

		self.onmessage = async (event) => {
			const req = event.data;
			try {
				if (req.cmd === "probe") {
					const sahpoolFeature = detectOpfsSahpoolSupport();
					const opfsRootAvailable = await isOpfsStorageAvailable();
					const exists = await opfsRoomDirectoryExists(req.databaseName);
					const selectedBackend = sahpoolFeature && opfsRootAvailable ? "opfs-sqlite-strict" : "idb-strict";
					self.postMessage({
						id: req.id,
						ok: true,
						value: {
							crossOriginIsolated: Boolean(globalThis.crossOriginIsolated),
							sahpoolFeature,
							opfsRootAvailable,
							exists,
							selectedBackend,
						},
					});
					return;
				}
				if (req.cmd === "writeAuto") {
					const sahpoolFeature = detectOpfsSahpoolSupport();
					const opfsRootAvailable = await isOpfsStorageAvailable();
					const selectedBackend = sahpoolFeature && opfsRootAvailable ? "opfs-sqlite-strict" : "idb-strict";
					if (selectedBackend === "opfs-sqlite-strict") {
						await prepareOpfsBrowserRoomDatabase({ databaseName: req.databaseName });
						const store = await createOpfsBrowserRoomDurableIssuanceStore({ databaseName: req.databaseName });
						try {
							const res = await issueFirstRecord(store, req.tag);
							self.postMessage({
								id: req.id,
								ok: true,
								value: {
									selectedBackend,
									...res,
									existsAfter: await opfsRoomDirectoryExists(req.databaseName),
								},
							});
						} finally {
							await store.close();
						}
					} else {
						await prepareBrowserRoomDatabase({ databaseName: req.databaseName });
						const store = await createBrowserRoomDurableIssuanceStore({ databaseName: req.databaseName });
						try {
							const res = await issueFirstRecord(store, req.tag);
							self.postMessage({
								id: req.id,
								ok: true,
								value: {
									selectedBackend,
									...res,
									existsAfter: await opfsRoomDirectoryExists(req.databaseName),
								},
							});
						} finally {
							await store.close();
						}
					}
					return;
				}
				if (req.cmd === "readAuto") {
					const sahpoolFeature = detectOpfsSahpoolSupport();
					const opfsRootAvailable = await isOpfsStorageAvailable();
					const selectedBackend = sahpoolFeature && opfsRootAvailable ? "opfs-sqlite-strict" : "idb-strict";
					if (selectedBackend === "opfs-sqlite-strict") {
						const store = await createOpfsBrowserRoomDurableIssuanceStore({ databaseName: req.databaseName });
						try {
							const res = await readFirstRecord(store);
							self.postMessage({ id: req.id, ok: true, value: { selectedBackend, ...res } });
						} finally {
							await store.close();
						}
					} else {
						const store = await createBrowserRoomDurableIssuanceStore({ databaseName: req.databaseName });
						try {
							const res = await readFirstRecord(store);
							self.postMessage({ id: req.id, ok: true, value: { selectedBackend, ...res } });
						} finally {
							await store.close();
						}
					}
					return;
				}
				if (req.cmd === "holdOpfs") {
					const store = await createOpfsBrowserRoomDurableIssuanceStore({ databaseName: req.databaseName });
					heldStores.set(req.databaseName, store);
					self.postMessage({ id: req.id, ok: true, value: { held: true } });
					return;
				}
				if (req.cmd === "releaseOpfs") {
					const store = heldStores.get(req.databaseName);
					heldStores.delete(req.databaseName);
					if (store) await store.close();
					self.postMessage({ id: req.id, ok: true, value: { released: true } });
					return;
				}
				if (req.cmd === "cryptoProbe") {
					const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]);
					const msg = new TextEncoder().encode("webkit-worker-ed25519-smoke");
					const sig = await crypto.subtle.sign({ name: "Ed25519" }, pair.privateKey, msg);
					const valid = await crypto.subtle.verify({ name: "Ed25519" }, pair.publicKey, sig, msg);
					const tampered = new TextEncoder().encode("webkit-worker-ed25519-tampered");
					const invalid = await crypto.subtle.verify({ name: "Ed25519" }, pair.publicKey, sig, tampered);
					const rawPub = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
					const reimported = await crypto.subtle.importKey("raw", rawPub, { name: "Ed25519" }, true, ["verify"]);
					const validReimported = await crypto.subtle.verify({ name: "Ed25519" }, reimported, sig, msg);
					const sha = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("abc")));
					self.postMessage({
						id: req.id,
						ok: true,
						value: {
							isSecureContext: globalThis.isSecureContext,
							privateExtractable: pair.privateKey.extractable,
							publicKeyBytes: rawPub.byteLength,
							signatureBytes: sig.byteLength,
							valid,
							invalid,
							validReimported,
							sha256Abc: hexBytes(sha),
						},
					});
					return;
				}
				throw new Error("unknown cmd: " + String(req.cmd));
			} catch (error) {
				self.postMessage({
					id: req.id,
					ok: false,
					errorCode: error && typeof error === "object" && "code" in error ? error.code : null,
					errorName: error && typeof error === "object" && "name" in error ? error.name : null,
					message: error instanceof Error ? error.message : String(error),
				});
			}
		};
	`;

	const rtcPageSource = `
		import { createPageRtcHost } from ${JSON.stringify(path.join(roomWorkerDir, "src/rtc-page.ts"))};

		globalThis.runWebkitRtcWorkerSmoke = async function runWebkitRtcWorkerSmoke() {
			const worker = new Worker("/rtc-worker.js", { type: "module" });
			const host = createPageRtcHost((rtcMessage, transfer) => {
				if (transfer && transfer.length > 0) {
					worker.postMessage({ __rtc: true, payload: rtcMessage }, transfer);
				} else {
					worker.postMessage({ __rtc: true, payload: rtcMessage });
				}
			});
			try {
				const result = await new Promise((resolve, reject) => {
					const timer = setTimeout(() => reject(new Error("RTC worker smoke timeout")), 20_000);
					worker.onerror = (err) => {
						clearTimeout(timer);
						reject(new Error(err.message || "worker error"));
					};
					worker.onmessage = (event) => {
						const data = event.data;
						if (data && data.__rtc === true) {
							host.receive(data.payload);
							return;
						}
						if (data && data.__done === true) {
							clearTimeout(timer);
							if (data.ok) resolve(data.value);
							else reject(new Error(data.error || "worker failed"));
						}
					};
					worker.postMessage({ __start: true });
				});
				return result;
			} finally {
				host.close();
				worker.terminate();
			}
		};
		globalThis.rtcPageReady = true;
	`;

	const rtcWorkerSource = `
		import { installWorkerRtc, roomWorkerRtcStats } from ${JSON.stringify(path.join(roomWorkerDir, "src/rtc-worker.ts"))};

		const rtc = installWorkerRtc((msg, transfer) => {
			if (transfer && transfer.length > 0) {
				self.postMessage({ __rtc: true, payload: msg }, transfer);
			} else {
				self.postMessage({ __rtc: true, payload: msg });
			}
		});

		async function runRtcLoopbackInWorker() {
			const pc1 = new RTCPeerConnection();
			const pc2 = new RTCPeerConnection();
			try {
				const negA = pc1.createDataChannel("", { negotiated: true, id: 0 });
				const negB = pc2.createDataChannel("", { negotiated: true, id: 0 });
				const negEcho = new Promise((resolve, reject) => {
					const timer = setTimeout(() => reject(new Error("negotiated channel timeout")), 15_000);
					negB.onmessage = (ev) => {
						const incoming = new Uint8Array(ev.data);
						negB.send(new Uint8Array([...incoming, 0x99]));
					};
					negA.onmessage = (ev) => {
						clearTimeout(timer);
						resolve(Array.from(new Uint8Array(ev.data)));
					};
					const sendNeg = () => negA.send(new Uint8Array([0x10, 0x20, 0x30]));
					if (negA.readyState === "open") sendNeg();
					else negA.onopen = sendNeg;
				});

				const dynEcho = new Promise((resolve, reject) => {
					const timer = setTimeout(() => reject(new Error("dynamic channel timeout")), 15_000);
					pc2.ondatachannel = (ev) => {
						const ch = ev.channel;
						ch.onmessage = (m) => {
							const incoming = new Uint8Array(m.data);
							ch.send(new Uint8Array([...incoming, 0x77]));
						};
					};
					pc1.onconnectionstatechange = () => {
						if (pc1.connectionState === "connected") {
							const dynA = pc1.createDataChannel("webkit-smoke-stream");
							dynA.onmessage = (m) => {
								clearTimeout(timer);
								resolve({ label: dynA.label, bytes: Array.from(new Uint8Array(m.data)) });
							};
							const sendDyn = () => dynA.send(new Uint8Array([0x55, 0x66]));
							if (dynA.readyState === "open") sendDyn();
							else dynA.onopen = sendDyn;
						}
					};
				});

				pc1.onicecandidate = (ev) => {
					if (ev.candidate) void pc2.addIceCandidate(ev.candidate);
				};
				pc2.onicecandidate = (ev) => {
					if (ev.candidate) void pc1.addIceCandidate(ev.candidate);
				};

				const offer = await pc1.createOffer();
				await pc1.setLocalDescription(offer);
				await pc2.setRemoteDescription(offer);
				const answer = await pc2.createAnswer();
				await pc2.setLocalDescription(answer);
				await pc1.setRemoteDescription(answer);

				const [negBytes, dynResult] = await Promise.all([negEcho, dynEcho]);
				return {
					pc1State: pc1.connectionState,
					pc2State: pc2.connectionState,
					negBytes,
					dynResult,
					stats: roomWorkerRtcStats(),
				};
			} finally {
				pc1.close();
				pc2.close();
			}
		}

		self.onmessage = (event) => {
			const data = event.data;
			if (data && data.__rtc === true) {
				rtc.receive(data.payload);
				return;
			}
			if (data && data.__start === true) {
				runRtcLoopbackInWorker().then(
					(value) => self.postMessage({ __done: true, ok: true, value }),
					(error) => self.postMessage({ __done: true, ok: false, error: error instanceof Error ? error.message : String(error) })
				);
			}
		};
	`;

	const [builtStorageWorker, builtRtcPage, builtRtcWorker] = await Promise.all([
		build({
			bundle: true,
			format: "esm",
			nodePaths,
			platform: "browser",
			stdin: { contents: storageWorkerSource, loader: "ts", resolveDir: storageBrowserDir },
			target: "es2022",
			write: false,
		}),
		build({
			bundle: true,
			format: "esm",
			nodePaths,
			platform: "browser",
			stdin: { contents: rtcPageSource, loader: "ts", resolveDir: roomWorkerDir },
			target: "es2022",
			write: false,
		}),
		build({
			bundle: true,
			format: "esm",
			nodePaths,
			platform: "browser",
			stdin: { contents: rtcWorkerSource, loader: "ts", resolveDir: roomWorkerDir },
			target: "es2022",
			write: false,
		}),
	]);

	const req = createRequire(path.join(storageBrowserDir, "package.json"));
	const sqlitePkgDir = path.dirname(req.resolve("@sqlite.org/sqlite-wasm/package.json"));
	const wasmBytes = readFileSync(path.join(sqlitePkgDir, "dist/sqlite3.wasm"));

	const storageWorkerJs = builtStorageWorker.outputFiles[0]?.contents;
	const rtcPageJs = builtRtcPage.outputFiles[0]?.contents;
	const rtcWorkerJs = builtRtcWorker.outputFiles[0]?.contents;
	if (!storageWorkerJs || !rtcPageJs || !rtcWorkerJs) {
		throw new Error("Failed to bundle WebKit smoke harness assets");
	}

	const html = `<!doctype html>
<meta charset="utf-8">
<title>WebKit Smoke Harness</title>
<script type="module" src="/rtc-page.js"></script>`;

	const server: Server = createServer((request, response) => {
		const url = (request.url ?? "/").split("?")[0];
		if (url === "/storage-worker.js") {
			response.writeHead(200, { "content-type": "text/javascript" });
			response.end(Buffer.from(storageWorkerJs));
		} else if (url === "/rtc-page.js") {
			response.writeHead(200, { "content-type": "text/javascript" });
			response.end(Buffer.from(rtcPageJs));
		} else if (url === "/rtc-worker.js") {
			response.writeHead(200, { "content-type": "text/javascript" });
			response.end(Buffer.from(rtcWorkerJs));
		} else if (url === "/sqlite3.wasm") {
			response.writeHead(200, { "content-type": "application/wasm" });
			response.end(wasmBytes);
		} else {
			response.writeHead(200, { "content-type": "text/html" });
			response.end(html);
		}
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	return {
		origin,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

async function runStorageWorkerCmd<T>(page: Page, payload: Record<string, unknown>): Promise<T> {
	return page.evaluate(async (req) => {
		const w = new Worker("/storage-worker.js", { type: "module" });
		try {
			const res = await new Promise<{
				ok: boolean;
				value?: unknown;
				errorCode?: string | null;
				errorName?: string | null;
				message?: string;
			}>((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error("storage worker cmd timeout")), 25_000);
				w.onerror = (err): void => {
					clearTimeout(timer);
					reject(new Error(err.message || "storage worker error"));
				};
				w.onmessage = (ev): void => {
					clearTimeout(timer);
					resolve(ev.data);
				};
				w.postMessage({ id: 1, ...req });
			});
			if (!res.ok) {
				const err = new Error(res.message ?? "worker command failed") as Error & { code?: string | null };
				err.code = res.errorCode ?? null;
				throw err;
			}
			return res.value;
		} finally {
			w.terminate();
		}
	}, payload) as Promise<T>;
}

async function openEditorPage(page: Page, errors: string[], query = ""): Promise<void> {
	page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
	page.on("console", (msg) => {
		if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
	});
	await page.goto(`http://127.0.0.1:4183/${query}`);
	await page.waitForFunction(
		() => Boolean((window as typeof window & { __richtextDebug?: RichTextDebugApi }).__richtextDebug),
		undefined,
		{ timeout: 30_000 }
	);
}

async function readTelemetry(page: Page): Promise<RichTextPageTelemetry> {
	return page.evaluate(() => {
		const api = window.__richtextDebug;
		if (api === undefined) throw new Error("__richtextDebug missing");
		return api.telemetry();
	});
}

async function readSnapshot(page: Page, refresh = false): Promise<RichTextRoomSnapshot> {
	return page.evaluate((shouldRefresh) => {
		const api = window.__richtextDebug;
		if (api === undefined) throw new Error("__richtextDebug missing");
		return shouldRefresh ? api.refresh() : Promise.resolve(api.snapshot());
	}, refresh);
}

async function waitForPeerReady(page: Page): Promise<void> {
	await expect.poll(async () => (await readTelemetry(page)).dialable, { timeout: 30_000 }).toBe(true);
	await expect
		.poll(
			async () =>
				page.evaluate(async () => {
					const session = (await window.__richtextDebug?.session()) as
						| {
								readonly controlPlaneEvents?: readonly { readonly kind?: string; readonly outcome?: string }[];
								readonly relayReservations?: readonly unknown[];
						  }
						| undefined;
					const reservations = session?.relayReservations ?? [];
					const events = session?.controlPlaneEvents ?? [];
					return (
						reservations.length >= 1 &&
						events.some((event) => event.kind === "rendezvous-registration" && event.outcome === "accepted")
					);
				}),
			{ timeout: 25_000 }
		)
		.toBe(true);
	await expect
		.poll(async () => (await readTelemetry(page)).networkPeers.length, { timeout: 25_000 })
		.toBeGreaterThanOrEqual(1);
}

let harness: HarnessServer;

test.beforeAll(async () => {
	harness = await startSmokeHarnessServer();
});

test.afterAll(async () => {
	if (harness !== undefined) await harness.close();
});

test.beforeEach(async ({ request }) => {
	await request.post("http://127.0.0.1:4175/grid-control/registry/reset");
	await Promise.all([request.post("http://127.0.0.1:26000/start"), request.post("http://127.0.0.1:26002/start")]);
});

test("1. WebKit WebCrypto: Ed25519 keygen/sign/verify + SHA-256 on main thread and DedicatedWorker", async ({
	browser,
	page,
}) => {
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));
	await page.goto(`${harness.origin}/`, { waitUntil: "load" });

	const mainResult = await page.evaluate(async () => {
		const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"])) as CryptoKeyPair;
		const msg = new TextEncoder().encode("webkit-main-ed25519-smoke");
		const sig = await crypto.subtle.sign({ name: "Ed25519" }, pair.privateKey, msg);
		const valid = await crypto.subtle.verify({ name: "Ed25519" }, pair.publicKey, sig, msg);
		const tampered = new TextEncoder().encode("webkit-main-ed25519-tampered");
		const invalid = await crypto.subtle.verify({ name: "Ed25519" }, pair.publicKey, sig, tampered);
		const rawPub = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
		const reimported = await crypto.subtle.importKey("raw", rawPub, { name: "Ed25519" }, true, ["verify"]);
		const validReimported = await crypto.subtle.verify({ name: "Ed25519" }, reimported, sig, msg);
		const sha = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("abc")));
		const sha256Abc = Array.from(sha, (b) => b.toString(16).padStart(2, "0")).join("");
		return {
			isSecureContext: globalThis.isSecureContext,
			privateExtractable: pair.privateKey.extractable,
			publicKeyBytes: rawPub.byteLength,
			signatureBytes: sig.byteLength,
			valid,
			invalid,
			validReimported,
			sha256Abc,
			userAgent: navigator.userAgent,
		};
	});

	const workerResult = await runStorageWorkerCmd<{
		isSecureContext: boolean;
		privateExtractable: boolean;
		publicKeyBytes: number;
		signatureBytes: number;
		valid: boolean;
		invalid: boolean;
		validReimported: boolean;
		sha256Abc: string;
	}>(page, { cmd: "cryptoProbe" });

	const expectedSha256Abc = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
	console.log(`[webkit-smoke WebCrypto ${browser.version()}]`, JSON.stringify({ mainResult, workerResult }));

	for (const result of [mainResult, workerResult]) {
		expect(result.isSecureContext).toBe(true);
		expect(result.privateExtractable).toBe(false);
		expect(result.publicKeyBytes).toBe(32);
		expect(result.signatureBytes).toBe(64);
		expect(result.valid).toBe(true);
		expect(result.invalid).toBe(false);
		expect(result.validReimported).toBe(true);
		expect(result.sha256Abc).toBe(expectedSha256Abc);
	}
	expect(errors).toEqual([]);
});

test("2a. WebKit persistent context: storageBackend=auto selects opfs-sqlite-strict, persists across reload, enforces G12 lock", async () => {
	const userDataDir = mkdtempSync(path.join(tmpdir(), "ts-drp-webkit-opfs-"));
	const errors: string[] = [];
	const context = await webkit.launchPersistentContext(userDataDir);
	try {
		const page = context.pages()[0] ?? (await context.newPage());
		page.on("pageerror", (error) => errors.push(error.message));
		await page.goto(`${harness.origin}/`, { waitUntil: "load" });

		const dbName = `webkit-opfs-smoke-${Date.now()}`;
		const probe = await runStorageWorkerCmd<{
			crossOriginIsolated: boolean;
			sahpoolFeature: boolean;
			opfsRootAvailable: boolean;
			exists: boolean;
			selectedBackend: string;
		}>(page, { cmd: "probe", databaseName: dbName });
		expect(probe.crossOriginIsolated).toBe(false);
		expect(probe.sahpoolFeature).toBe(true);
		expect(probe.opfsRootAvailable).toBe(true);
		expect(probe.exists).toBe(false);
		expect(probe.selectedBackend).toBe("opfs-sqlite-strict");

		const write = await runStorageWorkerCmd<{
			selectedBackend: string;
			beforeNext: number;
			afterNext: number;
			issuedOk: boolean;
			existsAfter: boolean;
		}>(page, { cmd: "writeAuto", databaseName: dbName, tag: 7 });
		expect(write).toEqual({
			selectedBackend: "opfs-sqlite-strict",
			beforeNext: 0,
			afterNext: 1,
			issuedOk: true,
			existsAfter: true,
		});

		// Real page reload: verify OPFS-SQLite durability survives full page + worker teardown!
		await page.reload({ waitUntil: "load" });
		const afterReload = await runStorageWorkerCmd<{
			selectedBackend: string;
			nextAuthorSequence: number;
			hasRecord0: boolean;
			digestHex: string | null;
			durableHash: string | null;
		}>(page, { cmd: "readAuto", databaseName: dbName });
		expect(afterReload).toEqual({
			selectedBackend: "opfs-sqlite-strict",
			nextAuthorSequence: 1,
			hasRecord0: true,
			digestHex: "abcdef07",
		});

		// Verify G12 OS-level exclusive FileSystemSyncAccessHandle lock contention in WebKit!
		const contention = await page.evaluate(async (roomDb) => {
			const w1 = new Worker("/storage-worker.js", { type: "module" });
			const w2 = new Worker("/storage-worker.js", { type: "module" });
			const send = (w: Worker, payload: Record<string, unknown>): Promise<Record<string, unknown>> =>
				new Promise<Record<string, unknown>>((resolve, reject) => {
					const timer = setTimeout(() => reject(new Error("timeout")), 20_000);
					w.onmessage = (ev): void => {
						clearTimeout(timer);
						resolve(ev.data as Record<string, unknown>);
					};
					w.postMessage({ id: 1, ...payload });
				});
			try {
				const hold = await send(w1, { cmd: "holdOpfs", databaseName: roomDb });
				const second = await send(w2, { cmd: "readAuto", databaseName: roomDb });
				await send(w1, { cmd: "releaseOpfs", databaseName: roomDb });
				return { hold, second };
			} finally {
				w1.terminate();
				w2.terminate();
			}
		}, dbName);

		expect(contention.hold.ok).toBe(true);
		expect(contention.second.ok).toBe(false);
		expect(contention.second.errorCode).toBe("OPFS_LOCK_CONTENTION");
		expect(errors).toEqual([]);
	} finally {
		await context.close();
		rmSync(userDataDir, { recursive: true, force: true });
	}
});

test("2b. WebKit ephemeral context (Safari Private Browsing): storageBackend=auto falls back cleanly to idb-strict and persists across reload", async ({
	page,
}) => {
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));
	await page.goto(`${harness.origin}/`, { waitUntil: "load" });

	const dbName = `webkit-idb-smoke-${Date.now()}`;
	const probe = await runStorageWorkerCmd<{
		crossOriginIsolated: boolean;
		sahpoolFeature: boolean;
		opfsRootAvailable: boolean;
		exists: boolean;
		selectedBackend: string;
	}>(page, { cmd: "probe", databaseName: dbName });
	expect(probe.sahpoolFeature).toBe(true);
	expect(probe.opfsRootAvailable).toBe(false);
	expect(probe.exists).toBe(false);
	expect(probe.selectedBackend).toBe("idb-strict");

	const write = await runStorageWorkerCmd<{
		selectedBackend: string;
		beforeNext: number;
		afterNext: number;
		issuedOk: boolean;
		existsAfter: boolean;
	}>(page, { cmd: "writeAuto", databaseName: dbName, tag: 9 });
	expect(write).toEqual({
		selectedBackend: "idb-strict",
		beforeNext: 0,
		afterNext: 1,
		issuedOk: true,
		existsAfter: false,
	});

	await page.reload({ waitUntil: "load" });
	const afterReload = await runStorageWorkerCmd<{
		selectedBackend: string;
		nextAuthorSequence: number;
		hasRecord0: boolean;
		digestHex: string | null;
		durableHash: string | null;
	}>(page, { cmd: "readAuto", databaseName: dbName });
	expect(afterReload).toEqual({
		selectedBackend: "idb-strict",
		nextAuthorSequence: 1,
		hasRecord0: true,
		digestHex: "abcdef09",
	});
	expect(errors).toEqual([]);
});

test("3. WebKit @ts-drp/room-worker RTC split: RTCPeerConnection + transferred RTCDataChannel (negotiated + dynamic) round-trip", async ({
	page,
}) => {
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
	page.on("console", (msg) => {
		if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
	});

	await page.goto(`${harness.origin}/`, { waitUntil: "load" });
	await page.waitForFunction(() => Reflect.get(globalThis, "rtcPageReady") === true);

	const result = (await page.evaluate(() =>
		(Reflect.get(globalThis, "runWebkitRtcWorkerSmoke") as () => Promise<unknown>)()
	)) as {
		pc1State: string;
		pc2State: string;
		negBytes: number[];
		dynResult: { label: string; bytes: number[] };
		stats: {
			peerConnections: number;
			channelsCreated: number;
			channelsAttached: number;
			channelsReceived: number;
			channelsBridged: number;
		};
	};

	console.log("[webkit-smoke RTC worker split]", JSON.stringify(result));
	expect(result.pc1State).toBe("connected");
	expect(result.pc2State).toBe("connected");
	expect(result.negBytes).toEqual([0x10, 0x20, 0x30, 0x99]);
	expect(result.dynResult).toEqual({ label: "webkit-smoke-stream", bytes: [0x55, 0x66, 0x77] });
	expect(result.stats.peerConnections).toBeGreaterThanOrEqual(2);
	expect(result.stats.channelsCreated).toBeGreaterThanOrEqual(3);
	expect(result.stats.channelsAttached).toBeGreaterThanOrEqual(3);
	expect(result.stats.channelsReceived).toBeGreaterThanOrEqual(1);
	expect(errors).toEqual([]);
});

test("4a. Flagship app boot smoke (examples/richtext-editor) in persistent WebKit: worker mode + opfs-sqlite-strict + edit", async () => {
	const userDataDir = mkdtempSync(path.join(tmpdir(), "ts-drp-webkit-richtext-"));
	const errors: string[] = [];
	const context = await webkit.launchPersistentContext(userDataDir, { viewport: { width: 1366, height: 860 } });
	try {
		const page = context.pages()[0] ?? (await context.newPage());
		await openEditorPage(page, errors);
		await waitForPeerReady(page);

		const tel = await readTelemetry(page);
		expect(tel.mode).toBe("worker");
		expect(tel.storageBackend).toBe("opfs-sqlite-strict");
		expect(tel.crossOriginIsolated).toBe(false);
		expect(tel.dialable).toBe(true);
		expect(tel.networkPeers.length).toBeGreaterThanOrEqual(1);

		const created = await page.evaluate(() => window.__richtextDebug?.create());
		expect(created?.ready).toBe(true);
		expect(created?.role).toBe("creator");
		expect(created?.storageBackend).toBe("opfs-sqlite-strict");

		await page.evaluate(async () => {
			await window.__richtextDebug?.applyEdit({ kind: "insert", offset: 0, text: "Hello Safari WebKit!" });
			await window.__richtextDebug?.applyEdit({ kind: "addMark", start: 0, end: 5, markType: "bold" });
		});

		await expect.poll(async () => (await readSnapshot(page, true)).visibleText).toBe("Hello Safari WebKit!");
		const snap = await readSnapshot(page, true);
		expect(snap.marks.some((m) => m.markType === "bold")).toBe(true);
		expect(snap.durableVertexCount).toBeGreaterThanOrEqual(2);
		expect(errors).toEqual([]);
	} finally {
		await context.close();
		rmSync(userDataDir, { recursive: true, force: true });
	}
});

test("4b. Flagship app cross-engine WebRTC sync (Chromium Creator <-> WebKit Member): ephemeral fallback to idb-strict + worker-hosted v3-richtext sync", async ({
	browser,
}) => {
	const creatorErrors: string[] = [];
	const memberErrors: string[] = [];
	const creatorBrowser = await chromium.launch();
	const creatorContext = await creatorBrowser.newContext();
	const memberContext = await browser.newContext();

	try {
		const creatorPage = await creatorContext.newPage();
		const memberPage = await memberContext.newPage();

		await openEditorPage(creatorPage, creatorErrors);
		await waitForPeerReady(creatorPage);
		await openEditorPage(memberPage, memberErrors);
		await waitForPeerReady(memberPage);

		const [creatorInit, memberInit] = await Promise.all([readSnapshot(creatorPage), readSnapshot(memberPage)]);
		const created = await creatorPage.evaluate(
			(enrollment) => window.__richtextDebug?.create(enrollment),
			memberInit.enrollment
		);
		expect(created?.ready).toBe(true);
		expect(created?.storageBackend).toBe("opfs-sqlite-strict");

		const joined = await memberPage.evaluate((inv) => window.__richtextDebug?.join(inv), created?.invite ?? "");
		expect(joined?.ready).toBe(true);
		expect(joined?.storageBackend).toBe("idb-strict");

		const [cTel, mTel] = await Promise.all([readTelemetry(creatorPage), readTelemetry(memberPage)]);
		expect(cTel.mode).toBe("worker");
		expect(mTel.mode).toBe("worker");
		expect(cTel.storageBackend).toBe("opfs-sqlite-strict");
		expect(mTel.storageBackend).toBe("idb-strict");

		await expect
			.poll(async () => (await readSnapshot(creatorPage, true)).connectedRoomPeers.length, { timeout: 30_000 })
			.toBeGreaterThanOrEqual(1);
		await expect
			.poll(async () => (await readSnapshot(memberPage, true)).connectedRoomPeers.length, { timeout: 30_000 })
			.toBeGreaterThanOrEqual(1);

		// Creator inserts text -> WebKit member receives it over real WebRTC + @ts-drp/room-worker!
		await creatorPage.evaluate(() =>
			window.__richtextDebug?.applyEdit({ kind: "insert", offset: 0, text: "Cross-engine WebKit sync!" })
		);
		await expect
			.poll(async () => (await readSnapshot(memberPage, true)).visibleText, { timeout: 25_000 })
			.toBe("Cross-engine WebKit sync!");

		// WebKit member applies a Bold mark + appends text -> Chromium creator converges!
		await memberPage.evaluate(async () => {
			await window.__richtextDebug?.applyEdit({ kind: "addMark", start: 0, end: 12, markType: "bold" });
			await window.__richtextDebug?.applyEdit({ kind: "insert", offset: 25, text: " (from Safari/WebKit)" });
		});
		const expectedText = "Cross-engine WebKit sync! (from Safari/WebKit)";
		await expect
			.poll(async () => (await readSnapshot(creatorPage, true)).visibleText, { timeout: 25_000 })
			.toBe(expectedText);
		await expect
			.poll(async () => (await readSnapshot(creatorPage, true)).marks.some((m) => m.markType === "bold"), {
				timeout: 20_000,
			})
			.toBe(true);

		expect(creatorInit.localPeerId).not.toBe(memberInit.localPeerId);
		expect(creatorErrors).toEqual([]);
		expect(memberErrors).toEqual([]);
	} finally {
		await Promise.allSettled([creatorContext.close(), memberContext.close(), creatorBrowser.close()]);
	}
});
