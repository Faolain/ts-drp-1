import { type Browser, type BrowserContext, chromium, expect, type Page, test } from "@playwright/test";
import { fileURLToPath } from "node:url";

import { installGridRoomHeadAuthority } from "./fixtures/phase-3a1b/grid-room-head-authority";

/**
 * What a player sees when no direct (WebRTC) connection to the other players can be made, in all five
 * apps, and that the page says nothing of the kind in ordinary cases.
 *
 * With a TURN server the same strict network works. That part runs only when VITE_ICE_SERVERS is set
 * (docs/DEPLOYING.md, "When a TURN server is needed"), and then the other tests are skipped.
 */

/**
 * Chromium's own policy for strict networks: WebRTC may not send UDP, so it finds no direct address.
 * TURN over TCP stays allowed.
 */
const STRICT_NETWORK = "--force-webrtc-ip-handling-policy=disable_non_proxied_udp";
const NOTICE = /no direct connection to the other players is possible/iu;
const HOST_GONE = /the host has left/iu;
const DIRECT_CONNECTION_MODULE = `/@fs${fileURLToPath(
	new URL("../examples/v3-room/src/direct-connection.ts", import.meta.url)
)}`;
const TURN = (process.env.VITE_ICE_SERVERS ?? "") !== "";

interface Zone {
	create(members: readonly string[]): Promise<unknown>;
	join(invite: string): Promise<unknown>;
	placeBlock(block: Readonly<{ id: string; kind: string; x: number; y: number }>): Promise<unknown>;
	snapshot(): Readonly<{ enrollment: string; invite: string }>;
}

interface App {
	readonly name: string;
	readonly url: string;
	readonly headFactory?: string;
	ready(page: Page): Promise<void>;
	/** Creates a room that lets the member write, and returns its invite. */
	create(page: Page, member: Page): Promise<string>;
	/** Starts joining; it need not finish. */
	join(page: Page, invite: string): Promise<void>;
	/** The creator changes something. */
	change(page: Page): Promise<void>;
	/** Whether the change arrived. */
	arrived(page: Page): Promise<boolean>;
}

const zoneReady = async (page: Page): Promise<void> => {
	await page.waitForFunction(() => Reflect.get(window, "__TS_DRP_V3_ZONE__") !== undefined);
	await expect(page.locator("#loadingMessage")).toBeHidden();
};

const APPS: readonly App[] = [
	{
		name: "Chat",
		url: "http://127.0.0.1:4181/",
		headFactory: "__TS_DRP_CHAT_ROOM_HEAD_AUTHORITY_FOR_OPEN__",
		ready: (page) => expect(page.locator("#createRoom")).toBeEnabled(),
		async create(page): Promise<string> {
			await page.locator("#createRoom").click();
			await expect(page.locator("#chatInvite")).not.toHaveValue("");
			return page.locator("#chatInvite").inputValue();
		},
		async join(page, invite): Promise<void> {
			await page.locator("#roomInput").fill(invite);
			await page.locator("#joinRoom").click();
		},
		async change(page): Promise<void> {
			await page.locator("#messageInput").fill("hello");
			await page.locator("#sendMessage").click();
		},
		arrived: async (page) => (await page.locator(".message-content").count()) > 0,
	},
	{
		name: "Canvas",
		url: "http://127.0.0.1:4180/",
		headFactory: "__TS_DRP_CANVAS_ROOM_HEAD_AUTHORITY_FOR_OPEN__",
		ready: (page) => expect(page.locator("#create")).toBeEnabled(),
		async create(page): Promise<string> {
			await page.locator("#create").click();
			await expect(page.locator("#canvasInvite")).not.toHaveValue("");
			return page.locator("#canvasInvite").inputValue();
		},
		async join(page, invite): Promise<void> {
			await page.locator("#canvasIdInput").fill(invite);
			await page.locator("#connect").click();
		},
		change: (page) => page.locator('[id="9-9"]').click(),
		arrived: (page) =>
			page.evaluate(() => {
				const pixel = document.getElementById("9-9");
				return pixel !== null && getComputedStyle(pixel).backgroundColor !== "rgb(0, 0, 0)";
			}),
	},
	{
		name: "Grid",
		url: "http://127.0.0.1:4184/",
		headFactory: "__TS_DRP_GRID_ROOM_HEAD_AUTHORITY_FOR_OPEN__",
		ready: zoneReady,
		async create(page, member): Promise<string> {
			const read = (): Readonly<{ enrollment: string; invite: string }> =>
				(Reflect.get(window, "__TS_DRP_V3_ZONE__") as Zone).snapshot();
			const { enrollment } = await member.evaluate(read);
			await page.evaluate((one) => (Reflect.get(window, "__TS_DRP_V3_ZONE__") as Zone).create([one]), enrollment);
			return (await page.evaluate(read)).invite;
		},
		join: (page, invite) =>
			page.evaluate((value) => {
				void (Reflect.get(window, "__TS_DRP_V3_ZONE__") as Zone).join(value).catch(() => undefined);
			}, invite),
		async change(page): Promise<void> {
			await page.evaluate(() =>
				(Reflect.get(window, "__TS_DRP_V3_ZONE__") as Zone).placeBlock({ id: "one", kind: "stone", x: 3, y: 4 })
			);
		},
		arrived: async (page) => (await page.locator('[data-block-id="one"]').count()) > 0,
	},
	{
		name: "Arena",
		url: "http://127.0.0.1:4182/",
		async ready(page): Promise<void> {
			await page.waitForFunction(() => window.__TS_DRP_ARENA__?.telemetry().dialable === true);
		},
		async create(page, member): Promise<string> {
			const enrollment = await member.evaluate(() => window.__TS_DRP_ARENA__?.snapshot().enrollment ?? "");
			return page.evaluate(async (one) => (await window.__TS_DRP_ARENA__?.create(one))?.invite ?? "", enrollment);
		},
		join: (page, invite) =>
			page.evaluate((value) => {
				void window.__TS_DRP_ARENA__?.join(value).catch(() => undefined);
			}, invite),
		async change(page): Promise<void> {
			await page.evaluate(() => window.__TS_DRP_ARENA__?.placeCell({ x: 13, z: 12, style: "magenta", height: 3 }));
		},
		arrived: (page) =>
			page.evaluate(async () => {
				const blocks = (await window.__TS_DRP_ARENA__?.refresh())?.blocks ?? [];
				return blocks.some(({ x, z }) => x === 13 && z === 12);
			}),
	},
	{
		name: "Rich text",
		url: "http://127.0.0.1:4183/",
		async ready(page): Promise<void> {
			await page.waitForFunction(() => window.__richtextDebug?.telemetry().dialable === true);
		},
		async create(page, member): Promise<string> {
			const enrollment = await member.evaluate(() => window.__richtextDebug?.snapshot().enrollment ?? "");
			return page.evaluate(async (one) => (await window.__richtextDebug?.create(one))?.invite ?? "", enrollment);
		},
		join: (page, invite) =>
			page.evaluate((value) => {
				void window.__richtextDebug?.join(value).catch(() => undefined);
			}, invite),
		async change(page): Promise<void> {
			await page.evaluate(() => window.__richtextDebug?.applyEdit({ kind: "insert", offset: 0, text: "hello" }));
		},
		arrived: (page) =>
			page.evaluate(async () => (await window.__richtextDebug?.refresh())?.visibleText.includes("hello") === true),
	},
];
const [CHAT, , , ARENA] = APPS;

const notice = (page: Page): ReturnType<Page["getByTestId"]> => page.getByTestId("no-direct-connection");
const readOnly = (page: Page): ReturnType<Page["getByTestId"]> => page.getByTestId("read-only-notice");

interface Player {
	readonly context: BrowserContext;
	readonly page: Page;
	/** Every appearance of the notice, over reloads too. */
	readonly shown: string[];
}

async function openPlayer(browser: Browser, app: App, prepare?: () => void): Promise<Player> {
	const context = await browser.newContext();
	if (app.headFactory !== undefined)
		await installGridRoomHeadAuthority([context], app.headFactory, "create-then-reopen");
	await context.addInitScript(() => {
		new MutationObserver(() => {
			const text = document.getElementById("noDirectConnection")?.textContent;
			if (text) console.log(`NO-DIRECT ${text}`);
		}).observe(document, { childList: true, subtree: true });
	});
	if (prepare !== undefined) await context.addInitScript(prepare);
	const page = await context.newPage();
	const shown: string[] = [];
	page.on("console", (message) => {
		if (message.text().startsWith("NO-DIRECT")) shown.push(message.text());
	});
	await page.goto(app.url);
	await app.ready(page);
	return { context, page, shown };
}

/** Opens a creator and a member, and lets the member join. */
async function openRoom(
	browser: Browser,
	app: App,
	prepare?: () => void
): Promise<Readonly<{ creator: Player; member: Player; invite: string }>> {
	const [creator, member] = await Promise.all([openPlayer(browser, app, prepare), openPlayer(browser, app, prepare)]);
	const invite = await app.create(creator.page, member.page);
	await app.join(member.page, invite);
	return { creator, member, invite };
}

/**
 * Until allowDirect: no RTCPeerConnection finds an address, as on a strict network. Unlike the browser
 * flag, a test can lift it.
 */
const blockDirect = (): void => {
	const Native = window.RTCPeerConnection;
	Reflect.set(window, "__BLOCK_DIRECT__", true);
	window.RTCPeerConnection = class extends Native {
		constructor(configuration?: RTCConfiguration) {
			super(
				Reflect.get(window, "__BLOCK_DIRECT__") === true
					? { iceServers: [], iceTransportPolicy: "relay" }
					: configuration
			);
		}
	};
};
const allowDirect = (page: Page): Promise<void> =>
	page.evaluate(() => {
		Reflect.set(window, "__BLOCK_DIRECT__", false);
	});

const arrives = (app: App, page: Page, timeout = 90_000): Promise<void> =>
	expect.poll(() => app.arrived(page), { timeout }).toBe(true);

test.beforeEach(async ({ request }) => {
	await request.post("http://127.0.0.1:4175/grid-control/registry/reset");
	await Promise.all([request.post("http://127.0.0.1:26000/start"), request.post("http://127.0.0.1:26002/start")]);
});

test.describe("on a strict network", () => {
	for (const app of APPS) {
		test(`${app.name} says that no direct connection is possible`, async () => {
			test.skip(TURN, "needs a run without a TURN server");
			const browser = await chromium.launch({ args: [STRICT_NETWORK] });
			try {
				const { creator, member } = await openRoom(browser, app);
				await expect(notice(member.page)).toContainText(NOTICE, { timeout: 90_000 });
				await expect(notice(creator.page)).toContainText(NOTICE);
				await app.change(creator.page);
				await member.page.waitForTimeout(10_000);
				expect(await app.arrived(member.page)).toBe(false);
				await expect(notice(member.page)).toBeVisible();
			} finally {
				await browser.close();
			}
		});

		test(`${app.name} works through a TURN server`, async () => {
			test.skip(!TURN, "needs VITE_ICE_SERVERS with a TURN server reachable over TCP");
			const browser = await chromium.launch({ args: [STRICT_NETWORK] });
			try {
				const { creator, member } = await openRoom(browser, app);
				await app.change(creator.page);
				await arrives(app, member.page);
				await member.page.waitForTimeout(30_000);
				expect([...creator.shown, ...member.shown]).toEqual([]);
			} finally {
				await browser.close();
			}
		});
	}
});

test.describe("the notice", () => {
	test.skip(TURN, "needs a run without a TURN server");

	for (const app of APPS) {
		test(`leaves the notice that changes cannot be saved visible in ${app.name}`, async ({ browser }) => {
			const { context, page } = await openPlayer(browser, app);
			try {
				const boxes = await page.evaluate(async (module) => {
					const { showV3RoomNoDirectConnectionNotice } = (await import(module)) as {
						showV3RoomNoDirectConnectionNotice(notice: string | null): void;
					};
					const storage = document.getElementById("storageNotice");
					if (storage === null) throw new Error("no storage notice on this page");
					// Set and measured in one step: the page's own next update would clear both.
					document.getElementById("lobbyPanel")?.classList.add("collapsed");
					storage.textContent = "This device cannot save changes right now.";
					showV3RoomNoDirectConnectionNotice("No direct connection to the other players is possible.");
					const banner = document.getElementById("noDirectConnection")?.getBoundingClientRect();
					const { top, bottom, width } = storage.getBoundingClientRect();
					return { bannerBottom: banner?.bottom ?? 0, top, bottom, width, page: window.innerHeight };
				}, DIRECT_CONNECTION_MODULE);
				expect(boxes.bannerBottom).toBeGreaterThan(0);
				expect(boxes.width).toBeGreaterThan(0);
				expect(boxes.top).toBeGreaterThanOrEqual(boxes.bannerBottom);
				expect(boxes.bottom).toBeLessThanOrEqual(boxes.page);
			} finally {
				await context.close();
			}
		});
	}

	test("disappears once a direct connection works", async ({ browser }) => {
		const { creator, member } = await openRoom(browser, CHAT, blockDirect);
		try {
			await expect(notice(member.page)).toBeVisible({ timeout: 90_000 });
			await Promise.all([allowDirect(creator.page), allowDirect(member.page)]);
			await expect(notice(member.page)).toHaveCount(0, { timeout: 90_000 });
			await expect(notice(creator.page)).toHaveCount(0);
			await CHAT.change(creator.page);
			await arrives(CHAT, member.page);
		} finally {
			await Promise.allSettled([creator.context.close(), member.context.close()]);
		}
	});

	test("agrees with the notice about the host, and gives way to it when the host leaves", async ({ browser }) => {
		const { creator, member } = await openRoom(browser, ARENA, blockDirect);
		try {
			await expect(notice(member.page)).toBeVisible({ timeout: 90_000 });
			// The relayed connection to the host can end at any time: even then the page must not say that it left.
			for (let second = 0; second < 20; second++) {
				expect(await readOnly(member.page).textContent()).not.toMatch(HOST_GONE);
				await member.page.waitForTimeout(1_000);
			}
			await creator.context.close();
			await expect(notice(member.page)).toHaveCount(0, { timeout: 90_000 });
			await expect(readOnly(member.page)).toContainText(HOST_GONE);
		} finally {
			await Promise.allSettled([creator.context.close(), member.context.close()]);
		}
	});

	test("stays away in ordinary cases: joining, a reload, and a host that leaves", async ({ browser }) => {
		const { creator, member, invite } = await openRoom(browser, ARENA);
		try {
			await ARENA.change(creator.page);
			await arrives(ARENA, member.page);
			await member.page.reload();
			await ARENA.ready(member.page);
			await ARENA.join(member.page, invite);
			await arrives(ARENA, member.page);
			await creator.context.close();
			await expect(readOnly(member.page)).toContainText(HOST_GONE, { timeout: 90_000 });
			await member.page.waitForTimeout(60_000);
			await expect(readOnly(member.page)).toContainText(HOST_GONE);
			expect([...creator.shown, ...member.shown]).toEqual([]);
		} finally {
			await Promise.allSettled([creator.context.close(), member.context.close()]);
		}
	});

	test("stays away when the host was offline before the member joined", async ({ browser }) => {
		const [creator, member] = await Promise.all([openPlayer(browser, CHAT), openPlayer(browser, CHAT)]);
		try {
			const invite = await CHAT.create(creator.page, member.page);
			await creator.context.close();
			await CHAT.join(member.page, invite);
			await member.page.waitForTimeout(60_000);
			expect(member.shown).toEqual([]);
		} finally {
			await member.context.close();
		}
	});

	test("stays away when the first connection takes long, on a busy machine", async ({ browser }) => {
		const { creator, member } = await openRoom(browser, CHAT, blockDirect);
		try {
			for (const { context, page } of [creator, member]) {
				const devtools = await context.newCDPSession(page);
				await devtools.send("Emulation.setCPUThrottlingRate", { rate: 20 });
			}
			await member.page.waitForTimeout(10_000);
			await Promise.all([allowDirect(creator.page), allowDirect(member.page)]);
			await CHAT.change(creator.page);
			await arrives(CHAT, member.page, 120_000);
			expect([...creator.shown, ...member.shown]).toEqual([]);
		} finally {
			await Promise.allSettled([creator.context.close(), member.context.close()]);
		}
	});
});
