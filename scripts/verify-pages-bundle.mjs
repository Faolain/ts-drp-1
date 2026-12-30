#!/usr/bin/env node
/* eslint-disable @typescript-eslint/explicit-function-return-type -- Plain Node .mjs pre-deploy Pages smoke script. */
/* global document, window */
/**
 * Serves a built GitHub Pages artifact directory over plain local HTTP (no COOP/COEP headers,
 * matching GitHub Pages where `crossOriginIsolated === false`) under the exact repository subpath
 * (e.g. `/ts-drp-1`) and verifies all 5 demos + TypeDoc root in real Headless Chromium before deploy.
 *
 * Usage:
 *   node scripts/verify-pages-bundle.mjs [pagesDir=./pages] [basePath=/ts-drp-1]
 */
import { createReadStream, existsSync, statSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const PAGES_DIR = path.resolve(process.argv[2] ?? "./pages");
const RAW_BASE = process.argv[3] ?? "/ts-drp-1";
const BASE_PATH = RAW_BASE === "/" ? "" : `/${RAW_BASE.replace(/^\/+|\/+$/gu, "")}`;

const MIME_TYPES = Object.freeze({
	".css": "text/css; charset=utf-8",
	".html": "text/html; charset=utf-8",
	".ico": "image/x-icon",
	".js": "application/javascript; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".mjs": "application/javascript; charset=utf-8",
	".png": "image/png",
	".svg": "image/svg+xml",
	".txt": "text/plain; charset=utf-8",
	".wasm": "application/wasm",
	".woff": "font/woff",
	".woff2": "font/woff2",
});

function assert(condition, message) {
	if (!condition) throw new Error(`PAGES_SMOKE_ASSERTION_FAILED: ${message}`);
}

function startStaticPagesServer(rootDir, basePath) {
	const resolvedRoot = path.resolve(rootDir);
	const server = http.createServer((req, res) => {
		const rawUrl = req.url ?? "/";
		const pathname = decodeURIComponent(rawUrl.split("?")[0] ?? "/");
		if (basePath.length > 0 && pathname !== basePath && !pathname.startsWith(`${basePath}/`)) {
			res.writeHead(404);
			res.end("Not Found");
			return;
		}
		const relPath = basePath.length > 0 ? pathname.slice(basePath.length) || "/" : pathname;
		const normalized = path.normalize(relPath).replace(/^(\.\.(\/|\\|$))+/u, "");
		let filePath = path.join(resolvedRoot, normalized);
		if (!filePath.startsWith(resolvedRoot)) {
			res.writeHead(403);
			res.end("Forbidden");
			return;
		}
		if (existsSync(filePath) && statSync(filePath).isDirectory()) {
			filePath = path.join(filePath, "index.html");
		}
		if (!existsSync(filePath) || !statSync(filePath).isFile()) {
			res.writeHead(404);
			res.end("Not Found");
			return;
		}
		const ext = path.extname(filePath).toLowerCase();
		res.writeHead(200, { "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream" });
		createReadStream(filePath).pipe(res);
	});

	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			if (address === null || typeof address === "string") {
				reject(new Error("Failed to bind ephemeral HTTP port"));
				return;
			}
			resolve({
				origin: `http://127.0.0.1:${address.port}`,
				close: () =>
					new Promise((done) => {
						server.close(() => done());
					}),
			});
		});
	});
}

function attachTrackers(page, origin) {
	const sameOriginBad = [];
	const sameOriginOk = [];
	const pageErrors = [];
	page.on("response", (res) => {
		const url = res.url();
		if (url.startsWith(origin)) {
			if (res.status() >= 400) sameOriginBad.push(`${res.status()} ${url}`);
			else sameOriginOk.push(`${res.status()} ${url}`);
		}
	});
	page.on("requestfailed", (req) => {
		const url = req.url();
		if (url.startsWith(origin)) {
			sameOriginBad.push(`FAILED(${req.failure()?.errorText ?? "unknown"}) ${url}`);
		}
	});
	page.on("pageerror", (err) => pageErrors.push(String(err)));
	return { sameOriginBad, sameOriginOk, pageErrors };
}

async function main() {
	assert(existsSync(PAGES_DIR), `Pages directory does not exist: ${PAGES_DIR}`);
	const server = await startStaticPagesServer(PAGES_DIR, BASE_PATH);
	const baseUrl = `${server.origin}${BASE_PATH}`;
	const browser = await chromium.launch({
		headless: true,
		args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
	});
	const results = {};

	try {
		// 1. TypeDoc root
		{
			const ctx = await browser.newContext();
			const page = await ctx.newPage();
			const t = attachTrackers(page, server.origin);
			const res = await page.goto(`${baseUrl}/`, { waitUntil: "domcontentloaded", timeout: 30_000 });
			assert(res?.status() === 200, `TypeDoc root status ${res?.status()}`);
			assert(t.sameOriginBad.length === 0, `TypeDoc bad responses: ${t.sameOriginBad.join(", ")}`);
			assert(t.pageErrors.length === 0, `TypeDoc pageErrors: ${t.pageErrors.join(", ")}`);
			results.typedoc = { status: res.status(), title: await page.title(), requests: t.sameOriginOk.length };
			await ctx.close();
		}

		// 2. Examples launcher (all 5 cards)
		{
			const ctx = await browser.newContext();
			const page = await ctx.newPage();
			const t = attachTrackers(page, server.origin);
			const res = await page.goto(`${baseUrl}/examples/`, { waitUntil: "domcontentloaded", timeout: 30_000 });
			assert(res?.status() === 200, `Launcher status ${res?.status()}`);
			await page.waitForSelector(".example-card", { timeout: 15_000 });
			const cards = await page.locator(".example-card").evaluateAll((els) =>
				els.map((el) => ({
					title: el.querySelector("h2")?.textContent?.trim(),
					href: el.querySelector("a")?.getAttribute("href"),
				}))
			);
			assert(cards.length === 5, `Expected 5 example cards, got ${cards.length}`);
			for (const href of ["./grid/", "./canvas/", "./chat/", "./richtext-editor/", "./threejs-arena/"]) {
				assert(
					cards.some((c) => c.href === href),
					`Missing launcher link ${href}`
				);
			}
			assert(t.sameOriginBad.length === 0, `Launcher bad responses: ${t.sameOriginBad.join(", ")}`);
			assert(t.pageErrors.length === 0, `Launcher pageErrors: ${t.pageErrors.join(", ")}`);
			results.launcher = { status: res.status(), cardCount: cards.length, requests: t.sameOriginOk.length };
			await ctx.close();
		}

		// 3. Rich-Text Editor: opfs-sqlite-strict + immediate-reload Bold durability + 50 edits across >= 4 epochs
		{
			const ctx = await browser.newContext();
			const page = await ctx.newPage();
			const t = attachTrackers(page, server.origin);
			const res = await page.goto(`${baseUrl}/examples/richtext-editor/`, {
				waitUntil: "domcontentloaded",
				timeout: 30_000,
			});
			assert(res?.status() === 200, `RichText status ${res?.status()}`);
			await page.waitForFunction(
				() => {
					const peer = document.getElementById("peerIdValue")?.textContent?.trim();
					return Boolean(peer && peer !== "—");
				},
				undefined,
				{ timeout: 60_000 }
			);
			const crossOriginIsolated = await page.evaluate(() => window.crossOriginIsolated);
			assert(crossOriginIsolated === false, `Expected crossOriginIsolated=false, got ${crossOriginIsolated}`);

			await page.locator('[data-testid="btn-create-room"]').click();
			await page.waitForFunction(
				() => {
					const el = document.querySelector('[data-testid="editor-surface"]');
					return Boolean(el && !el.classList.contains("disabled") && el.getAttribute("contenteditable") === "true");
				},
				undefined,
				{ timeout: 60_000 }
			);

			await page.locator('[data-testid="editor-surface"]').click();
			await page.keyboard.type("Hello static Pages");
			await page.evaluate(() => {
				const surface = document.querySelector('[data-testid="editor-surface"]');
				const walker = document.createTreeWalker(surface, NodeFilter.SHOW_TEXT);
				let node = walker.nextNode();
				while (node !== null) {
					const idx = node.textContent?.indexOf("static") ?? -1;
					if (idx >= 0) {
						const range = document.createRange();
						range.setStart(node, idx);
						range.setEnd(node, idx + 6);
						const sel = window.getSelection();
						sel?.removeAllRanges();
						sel?.addRange(range);
						return;
					}
					node = walker.nextNode();
				}
			});
			await page.locator('[data-testid="mark-bold"]').click();
			await page.waitForFunction(
				() => {
					const surface = document.querySelector('[data-testid="editor-surface"]');
					const snap = window.__richtextDebug?.snapshot();
					return Boolean(
						surface?.textContent?.includes("Hello static Pages") &&
							surface.querySelector("strong")?.textContent?.includes("static") &&
							snap?.visibleText?.includes("Hello static Pages") &&
							(snap?.marks?.length ?? 0) > 0
					);
				},
				undefined,
				{ timeout: 30_000 }
			);

			const savedInvite = await page.locator("#inviteText").inputValue();
			assert(savedInvite.length > 20, "Expected non-empty #inviteText");
			const wasmLoaded = t.sameOriginOk.some((entry) => entry.includes(".wasm"));
			assert(wasmLoaded, "Expected sqlite3 .wasm asset to load 200 OK");

			// Immediate reload (no sleep) -> reopen via invite -> verify Bold persisted in OPFS SQLite
			await page.reload({ waitUntil: "domcontentloaded", timeout: 30_000 });
			await page.waitForFunction(
				() => {
					const peer = document.getElementById("peerIdValue")?.textContent?.trim();
					return Boolean(peer && peer !== "—");
				},
				undefined,
				{ timeout: 60_000 }
			);
			await page.locator("#joinInviteInput").fill(savedInvite);
			await page.locator('[data-testid="btn-join-room"]').click();
			await page.waitForFunction(
				() => {
					const surface = document.querySelector('[data-testid="editor-surface"]');
					const snap = window.__richtextDebug?.snapshot();
					return Boolean(
						snap?.ready &&
							surface?.textContent?.includes("Hello static Pages") &&
							surface.querySelector("strong")?.textContent?.includes("static")
					);
				},
				undefined,
				{ timeout: 60_000 }
			);

			// 50 additional edits across >= 4 auto-rollover epochs (past Edit #33 & Epoch 4)
			const editLatencies = [];
			for (let i = 0; i < 50; i += 1) {
				const ch = String.fromCharCode(97 + (i % 26));
				const t0 = Date.now();
				await page.evaluate(async (char) => {
					const api = window.__richtextDebug;
					const pos = api.snapshot().visibleText.length;
					await api.applyEdit({ kind: "insert", offset: pos, text: char });
				}, ch);
				editLatencies.push(Date.now() - t0);
			}
			const rtSnap = await page.evaluate(() => {
				const s = window.__richtextDebug.snapshot();
				return {
					storageBackend: s.storageBackend,
					epoch: s.epoch,
					rollovers: s.rollovers,
					tombstones: s.tombstones,
					canonicalStateBytes: s.canonicalStateBytes,
					statusBanner: document.getElementById("statusBanner")?.textContent?.trim(),
				};
			});
			assert(
				rtSnap.storageBackend === "opfs-sqlite-strict",
				`Expected opfs-sqlite-strict, got ${rtSnap.storageBackend}`
			);
			assert(rtSnap.epoch >= 4, `Expected RichText epoch >= 4, got ${rtSnap.epoch}`);
			assert(!rtSnap.statusBanner?.includes("failed"), `Unexpected RichText error banner: ${rtSnap.statusBanner}`);
			assert(
				rtSnap.canonicalStateBytes < 16_384,
				`Expected moderate RichText state, got ${rtSnap.canonicalStateBytes}`
			);
			assert(t.sameOriginBad.length === 0, `RichText bad responses: ${t.sameOriginBad.join(", ")}`);
			assert(t.pageErrors.length === 0, `RichText pageErrors: ${t.pageErrors.join(", ")}`);
			const sortedRt = [...editLatencies].sort((a, b) => a - b);
			results.richtext = {
				status: res.status(),
				...rtSnap,
				medianEditMs: sortedRt[Math.floor(sortedRt.length / 2)],
				requests: t.sameOriginOk.length,
			};
			await ctx.close();
		}

		// 4. Three.js 3D Arena: WebGL + immediate solo Create + 105 blocks across >= 5 epochs + WASD
		{
			const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
			const page = await ctx.newPage();
			const t = attachTrackers(page, server.origin);
			const res = await page.goto(`${baseUrl}/examples/threejs-arena/`, {
				waitUntil: "domcontentloaded",
				timeout: 30_000,
			});
			assert(res?.status() === 200, `Arena status ${res?.status()}`);
			await page.waitForFunction(
				() => {
					const btn = document.getElementById("createArenaBtn");
					return Boolean(btn && !btn.disabled && window.__TS_DRP_ARENA__);
				},
				undefined,
				{ timeout: 60_000 }
			);
			const crossOriginIsolated = await page.evaluate(() => window.crossOriginIsolated);
			assert(crossOriginIsolated === false, `Expected crossOriginIsolated=false, got ${crossOriginIsolated}`);

			await page.locator("#createArenaBtn").click();
			await page.waitForFunction(
				() => {
					const snap = window.__TS_DRP_ARENA__?.snapshot();
					return Boolean(snap?.ready && snap.arenaId);
				},
				undefined,
				{ timeout: 60_000 }
			);

			const styles = ["cyan", "amber", "magenta", "emerald", "beacon"];
			const blockLatencies = [];
			for (let i = 0; i < 105; i += 1) {
				const cell = { x: i % 24, z: Math.floor(i / 24), style: styles[i % styles.length], height: (i % 3) + 1 };
				const resIssue = await page.evaluate((c) => window.__TS_DRP_ARENA__.placeCell(c), cell);
				blockLatencies.push(resIssue.issueMs);
			}
			const sortedBlocks = [...blockLatencies].sort((a, b) => a - b);
			const medianBlockMs = sortedBlocks[Math.floor(sortedBlocks.length / 2)] ?? 0;
			const arenaSnap = await page.evaluate(() => {
				const s = window.__TS_DRP_ARENA__.snapshot();
				return { epoch: s.epoch, rollovers: s.rollovers, blocksCount: s.blocks.length };
			});
			assert(arenaSnap.epoch >= 5, `Expected Arena epoch >= 5, got ${arenaSnap.epoch}`);
			assert(arenaSnap.blocksCount === 105, `Expected 105 blocks, got ${arenaSnap.blocksCount}`);
			assert(medianBlockMs < 150, `Expected fast solo median block latency (<150ms), got ${medianBlockMs}ms`);

			const beforePose = await page.evaluate(() => window.__TS_DRP_ARENA__.telemetry().localPose);
			await page.locator("#arenaCanvas").click({ position: { x: 640, y: 400 } });
			// The avatar moves on the page's next simulation tick. On a busy runner, the first WebRTC connection or a
			// software-rendered frame can block every tick for longer than a fixed hold, so hold until it has moved.
			await page.keyboard.down("KeyW");
			await page
				.waitForFunction(
					({ x, z }) => {
						const pose = window.__TS_DRP_ARENA__.telemetry().localPose;
						return Math.hypot(pose.x - x, pose.z - z) > 0.2;
					},
					beforePose,
					{ polling: 50, timeout: 10_000 }
				)
				.catch(() => undefined);
			await page.keyboard.up("KeyW");
			const afterPose = await page.evaluate(() => window.__TS_DRP_ARENA__.telemetry().localPose);
			const movedUnits = Math.hypot(afterPose.x - beforePose.x, afterPose.z - beforePose.z);
			assert(movedUnits > 0.2, `Expected WASD movement > 0.2, got ${movedUnits}`);

			const telemetry = await page.evaluate(() => {
				const canvas = document.getElementById("arenaCanvas");
				return {
					renderFrames: window.__TS_DRP_ARENA__.telemetry().renderFrames,
					canvasWidth: canvas?.width ?? 0,
					canvasHeight: canvas?.height ?? 0,
					aoiVisible: Boolean(document.getElementById("aoiPanel")?.offsetParent),
				};
			});
			assert(telemetry.renderFrames > 0, "Expected WebGL renderFrames > 0");
			assert(telemetry.canvasWidth > 0 && telemetry.canvasHeight > 0, "Expected non-zero WebGL canvas");
			assert(telemetry.aoiVisible, "Expected 3D Spatial AOI HUD visible");
			assert(t.sameOriginBad.length === 0, `Arena bad responses: ${t.sameOriginBad.join(", ")}`);
			assert(t.pageErrors.length === 0, `Arena pageErrors: ${t.pageErrors.join(", ")}`);

			results.arena = {
				status: res.status(),
				...arenaSnap,
				medianBlockMs,
				movedUnits: Math.round(movedUnits * 1000) / 1000,
				...telemetry,
				requests: t.sameOriginOk.length,
			};
			await ctx.close();
		}

		// 5. Grid, Canvas, Chat spot-checks
		for (const slug of ["grid", "canvas", "chat"]) {
			const ctx = await browser.newContext();
			const page = await ctx.newPage();
			const t = attachTrackers(page, server.origin);
			const res = await page.goto(`${baseUrl}/examples/${slug}/`, {
				waitUntil: "domcontentloaded",
				timeout: 30_000,
			});
			assert(res?.status() === 200, `${slug} status ${res?.status()}`);
			await page.waitForTimeout(1_500);
			assert(t.sameOriginBad.length === 0, `${slug} bad responses: ${t.sameOriginBad.join(", ")}`);
			assert(t.pageErrors.length === 0, `${slug} pageErrors: ${t.pageErrors.join(", ")}`);
			results[slug] = { status: res.status(), title: await page.title(), requests: t.sameOriginOk.length };
			await ctx.close();
		}

		console.log("[PAGES_SMOKE_OK]", JSON.stringify(results));
	} finally {
		await browser.close();
		await server.close();
	}
}

await main();
