import { expect, test } from "@playwright/test";

import { drainProbe, installRealtimeProbe } from "../../../tests/fixtures/realtime-probe/page-probe";
import type { ChatPage, ChatPageRoom } from "../src/chat-page";
import type { ChatSendOutcome, ChatView } from "../src/chat-room";

const origin = "http://127.0.0.1:4181";
const author = "a".repeat(64);
const message = (index: number): ChatView["messages"][number] => ({
	author,
	clientOperationId: String(index),
	displayTimeMs: 1680000000000 + index,
	text: "message " + index,
	inWindow: true,
});
const room: ChatView = {
	roomId: "room",
	invite: "invite",
	author,
	observer: false,
	epoch: 1,
	messages: [],
	sendBlocked: undefined,
	storageNotice: undefined,
	admin: true,
	shareHoldersCount: 1,
	maxShareHolders: 2,
	unsharedWriters: [],
	overflowWriters: [],
	shareCapReached: false,
};

test.beforeEach(async ({ page, context }) => {
	// Render deterministic worker-style snapshots through the actual page without starting a node.
	await installRealtimeProbe(context, { app: "chat", autoStart: true, injectBlockMs: 0, injectEveryFrames: 0 });
	await page.route(origin + "/src/index.ts*", (route) =>
		route.fulfill({
			contentType: "text/javascript",
			body: 'import {createChatPage, status} from "/src/chat-page.ts"; window.chatTestStatus = status; window.chatTestPage = createChatPage();',
		})
	);
	await page.goto(origin);
});

test("a full sliding archive preserves unchanged rows and scroll position", async ({ page }) => {
	const messages = Array.from({ length: 2000 }, (_, index) => message(index));
	const result = await page.evaluate(
		({ view, added }) => {
			const ui = Reflect.get(window, "chatTestPage") as ChatPage;
			const chat = document.getElementById("chat") as HTMLElement;
			ui.view(view);
			const first = chat.firstElementChild;
			const second = first?.nextElementSibling;
			const last = chat.lastElementChild;
			const mutations = new MutationObserver(() => {});
			mutations.observe(chat, { childList: true, subtree: true });
			ui.view(structuredClone(view));
			const unchanged = mutations.takeRecords().length;
			chat.scrollTop -= 400;
			const offset = chat.scrollHeight - chat.scrollTop;
			ui.view({ ...view, messages: [...view.messages.slice(1), added] });
			const changes = mutations.takeRecords();
			mutations.disconnect();
			return {
				unchanged,
				count: chat.children.length,
				insertions: changes.reduce((sum, record) => sum + record.addedNodes.length, 0),
				removals: changes.reduce((sum, record) => sum + record.removedNodes.length, 0),
				survivors: second === chat.firstElementChild && last === chat.lastElementChild?.previousElementSibling,
				offsetChange: chat.scrollHeight - chat.scrollTop - offset,
			};
		},
		{ view: { ...room, messages }, added: message(2000) }
	);
	expect(result).toEqual({ unchanged: 0, count: 2000, insertions: 1, removals: 1, survivors: true, offsetChange: 0 });
	const probe = await drainProbe(page);
	expect(probe.observations).toHaveLength(2001);
	expect(probe.dropped.observations).toBe(0);
});

test("message identities are author scoped and changed rows reflect the latest view", async ({ page }) => {
	const draw = (view: ChatView): Promise<void> =>
		page.evaluate((next) => (Reflect.get(window, "chatTestPage") as ChatPage).view(next), view);
	const a = message(0);
	const b = { ...a, author: "b".repeat(64), text: "peer" };
	await draw({ ...room, messages: [a, b] });
	expect((await drainProbe(page)).observations.map((row) => row[2])).toEqual([a.text, b.text]);
	const verified = { ...a, text: "decrypted", displayTimeMs: a.displayTimeMs + 1, inWindow: false, verifiedEpoch: 7 };
	await draw({ ...room, messages: [b, verified] });
	await expect(page.locator(".message-content")).toHaveText(["peer", "decrypted"]);
	await expect(page.locator(".self.archived small")).toContainText("epoch 7");
	await expect(page.locator(".self")).toHaveAttribute("data-display-time-ms", String(verified.displayTimeMs));
	await draw({ ...room, messages: [b, b] });
	await expect(page.locator(".message-content")).toHaveText(["peer", "peer"]);
	await draw({ ...room, author: b.author, messages: [b] });
	await expect(page.locator(".message.self")).toHaveCount(1);
	await draw(room);
	await expect(page.locator(".no-messages")).toHaveText("No messages yet");
});

test("a held send shows immediate progress without claiming a message or clearing a newer draft", async ({ page }) => {
	await page.evaluate((view) => {
		const ui = Reflect.get(window, "chatTestPage") as ChatPage;
		const sends: string[] = [];
		Reflect.set(window, "chatSends", sends);
		const session: ChatPageRoom = {
			presence: { sendEphemeral() {}, subscribeEphemeral: () => () => {} },
			open: () => Promise.resolve({ view, role: "writer" }),
			loadOlderArchivePage: () => Promise.resolve(""),
			privacy: () => Promise.resolve(""),
			changeWriter: () => Promise.resolve(false),
			send: (text) =>
				new Promise((resolve) => {
					sends.push(text);
					Reflect.set(window, "finishSend", resolve);
				}),
		};
		ui.bind(session);
		ui.view(view);
	}, room);
	const input = page.locator("#messageInput");
	const send = page.locator("#sendMessage");
	const status = page.locator("#chatStatus");
	const finish = (outcome: ChatSendOutcome): Promise<void> =>
		page.evaluate((result) => (Reflect.get(window, "finishSend") as (value: ChatSendOutcome) => void)(result), outcome);
	await input.fill("first draft");
	await input.press("Enter");
	await expect(status).toHaveText("Sending… Waiting for local acceptance.");
	await expect(input).toHaveValue("first draft");
	await expect(send).toBeDisabled();
	// The worker reports a successful Writer reopen before the send is accepted.
	await page.evaluate(() => {
		const report = Reflect.get(window, "chatTestStatus") as (message: string, state: "joining" | "ready") => void;
		report("Opening this device as a Writer…", "joining");
		report("Connected as a Writer.", "ready");
	});
	await expect(status).toHaveText("Connected as a Writer.");
	await expect(send).toHaveText("Sending…");
	await input.fill("second draft");
	await input.press("Enter");
	expect(await page.evaluate(() => Reflect.get(window, "chatSends"))).toEqual(["first draft"]);
	await expect(page.locator(".message")).toHaveCount(0);
	expect((await drainProbe(page)).observations).toHaveLength(0);

	// A remote message can arrive while our own send waits for the new epoch.
	const peer = { ...message(1), author: "b".repeat(64) };
	await page.evaluate((next) => (Reflect.get(window, "chatTestPage") as ChatPage).view(next), {
		...room,
		messages: [peer],
	});
	await expect(page.locator(".message-content")).toHaveText([peer.text]);
	await expect(send).toBeDisabled();
	await finish("sent");
	await expect(status).toContainText("accepted locally");
	await expect(send).toBeEnabled();
	await expect(send).toHaveText("Send");
	await expect(input).toHaveValue("second draft");
	// The worker's view, not a command result or progress text, publishes the row.
	await expect(page.locator(".message-content")).toHaveText([peer.text]);
	await page.evaluate((next) => (Reflect.get(window, "chatTestPage") as ChatPage).view(next), {
		...room,
		messages: [peer, { ...message(2), text: "first draft" }],
	});
	expect((await drainProbe(page)).observations.map((row) => row[2])).toEqual([peer.text, "first draft"]);

	await send.click();
	await finish("skipped");
	await expect(status).toHaveText("Message not sent.");
	await expect(input).toHaveValue("second draft");
	await expect(send).toBeEnabled();
	await expect(send).toHaveText("Send");
});
