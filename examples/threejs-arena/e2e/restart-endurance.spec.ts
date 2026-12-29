import { expect, type Page, test } from "@playwright/test";

import { connectCreatorAndMember, openArenaPage, readSnapshot, readTelemetry } from "./arena-peers";
import type { ArenaCellInput } from "../src/arena-blocks";

const epochs = Number(process.env.ARENA_ENDURANCE_EPOCHS ?? 6);
const peerTimeout = 60_000;

async function restartMember(page: Page, crash: boolean, errors: string[]): Promise<Page> {
	if (!crash) {
		await page.reload();
		await page.waitForFunction(() => window.__TS_DRP_ARENA__ !== undefined);
		return page;
	}
	// Keep the browser context (including OPFS and identity) but discard the renderer and room worker.
	const context = page.context();
	const session = await context.newCDPSession(page);
	const crashed = page.waitForEvent("crash", { timeout: peerTimeout });
	// The renderer can disappear before the command responds. Require the actual crash event.
	void session.send("Page.crash").catch(() => undefined);
	await crashed;
	await page.close();
	const replacement = await context.newPage();
	await openArenaPage(replacement, errors);
	return replacement;
}

async function expectProjection(
	page: Page,
	peerId: string,
	epoch: number,
	cells: ReadonlyMap<string, string>
): Promise<void> {
	await expect
		.poll(
			async () => {
				const snap = await readSnapshot(page, true);
				return {
					epoch: snap.epoch,
					connected: snap.connectedRoomPeers.includes(peerId),
					count: snap.blocks.length,
					cells: Object.fromEntries(snap.blocks.map((block) => [block.id, block.kind])),
				};
			},
			{ timeout: peerTimeout, message: "Expected both writers' cells and room subscription at epoch " + epoch }
		)
		.toEqual({ epoch, connected: true, count: cells.size, cells: Object.fromEntries(cells) });
}

test("Arena keeps both writers in sync after reload and four renderer crashes", async ({ browser }) => {
	if (!Number.isSafeInteger(epochs) || epochs < 6) throw new Error("ARENA_ENDURANCE_EPOCHS must be an integer >= 6");
	test.setTimeout(300_000 + epochs * 10_000);
	const errors: string[] = [];
	const options = { viewport: { width: 360, height: 260 }, deviceScaleFactor: 0.6 };
	const creatorContext = await browser.newContext(options);
	const memberContext = await browser.newContext(options);
	try {
		const creator = await creatorContext.newPage();
		let member = await memberContext.newPage();
		await Promise.all([openArenaPage(creator, errors), openArenaPage(member, errors)]);
		const { creatorPeerId, memberPeerId } = await connectCreatorAndMember(creator, member);
		const { invite } = await readSnapshot(creator, true);
		const cells = new Map<string, string>();
		const verify = async (epoch: number): Promise<void> => {
			await Promise.all([
				expectProjection(creator, memberPeerId, epoch, cells),
				expectProjection(member, creatorPeerId, epoch, cells),
			]);
		};
		const place = async (page: Page, cell: ArenaCellInput): Promise<void> => {
			await page.evaluate(async (input) => {
				const api = window.__TS_DRP_ARENA__;
				if (api === undefined) throw new Error("arena API missing");
				await api.placeCell(input);
			}, cell);
			cells.set(`cell:${cell.x}:${cell.z}`, `${cell.style}:${cell.height}`);
		};
		await verify(0);
		for (let epoch = 1; epoch <= epochs; epoch++) {
			// Distinct rows make concurrent placements independently observable. Cycle heights on overwrites.
			const x = epoch % 7;
			const height = 1 + (epoch % 4);
			await Promise.all([
				place(creator, { x, z: 0, style: "cyan", height }),
				place(member, { x, z: 1, style: "beacon", height }),
			]);
			await verify(epoch - 1);
			const seal = await creator.evaluate(() => window.__TS_DRP_ARENA__?.triggerRollover());
			expect(seal?.epoch).toBe(epoch);
			await verify(epoch);
			if (epoch <= 5) {
				member = await restartMember(member, epoch > 1, errors);
				await expect.poll(async () => (await readTelemetry(member)).dialable, { timeout: peerTimeout }).toBe(true);
				const joined = await member.evaluate((inv) => window.__TS_DRP_ARENA__?.join(inv), invite);
				expect(joined).toMatchObject({ localPeerId: memberPeerId, role: "member", ready: true, epoch });
				await verify(epoch);
				// Never retry a rejected write. A restored projection alone does not prove issuance recovered.
				await Promise.all([
					place(creator, { x: epoch, z: 10, style: "magenta", height }),
					place(member, { x: epoch, z: 11, style: "amber", height }),
				]);
				await verify(epoch);
			}
			if (epoch <= 5 || epoch % 25 === 0 || epoch === epochs) {
				const usage = await Promise.all(
					[creator, member].map((page) =>
						page.evaluate(async () => {
							const telemetry = window.__TS_DRP_ARENA__?.telemetry();
							return {
								mode: telemetry?.mode,
								webgl: telemetry?.webglReady,
								frames: telemetry?.renderFrames,
								bytes: (await navigator.storage.estimate()).usage,
							};
						})
					)
				);
				for (const stats of usage) {
					expect(stats).toMatchObject({ mode: "worker", webgl: true });
					expect(stats.frames).toBeGreaterThan(0);
				}
				console.log("[ARENA-RESTART]", JSON.stringify({ epoch, blocks: cells.size, usage }));
			}
			expect(errors).toEqual([]);
		}
	} finally {
		await Promise.all([creatorContext.close(), memberContext.close()]);
	}
});
