import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
	attach,
	createManifest,
	encodeManifest,
	readAttachment,
	verifyManifest,
} from "../examples/chat/src/attachment";
import { ChatKeys } from "../examples/chat/src/chat-keys";

afterEach(() => vi.unstubAllGlobals());

describe("Chat private scrollback", () => {
	it("binds canonical metadata, chunk order and every file byte", async () => {
		const data = new Uint8Array(262145);
		data[0] = 1;
		const m = await createManifest(data, "image/png", "key-1");
		expect(m.chunks).toHaveLength(2);
		const bytes = encodeManifest(m);
		expect(readAttachment(attach("caption", m))).toEqual({ text: "caption", manifest: m, bytes });
		expect(await verifyManifest(bytes, data, "image/png")).toBe(true);
		expect(await verifyManifest(bytes, data, "image/jpeg")).toBe(false);
		expect(await verifyManifest(encodeManifest({ ...m, chunks: [...m.chunks].reverse() }), data, "image/png")).toBe(
			false
		);
		expect(await verifyManifest(new Uint8Array([...bytes, 0]), data, "image/png")).toBe(false);
		data[262144] = 1;
		expect(await verifyManifest(bytes, data, "image/png")).toBe(false);
		expect(() => encodeManifest({ ...m, size: -1 })).toThrow();
	});
	it("authenticates grants, refuses revoked readers and prevents recovery after local erasure", async () => {
		vi.stubGlobal("navigator", { locks: { request: (_name: string, run: () => unknown) => run() } });
		const keys = new Map<string, Uint8Array>();
		let authorized = true;
		const identity = async (author: string): Promise<ChatKeys> => {
			const pair = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
			keys.set(author, new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
			return new ChatKeys(
				{
					room: "test",
					author,
					writer: (id): boolean => authorized && id === "member",
					admin: (id): boolean => id === "creator",
					sign: async (data): Promise<Uint8Array> =>
						new Uint8Array(await crypto.subtle.sign("Ed25519", pair.privateKey, data.slice())),
				},
				(id) => keys.get(id) ?? new Uint8Array()
			);
		};
		const creator = await identity("creator");
		const member = await identity("member");
		const msg = { author: "creator", clientOperationId: "one", displayTimeMs: 1, text: "secret" };
		const visible = [msg];
		const displayed = await creator.display(visible);
		expect(displayed).toEqual(visible);
		expect(displayed).not.toBe(visible);
		const sealed = { ...msg, text: await creator.seal(0, msg) };
		const second = { ...msg, text: await creator.seal(1, msg) };
		const read = async (vault: ChatKeys, m = sealed): Promise<string | undefined> =>
			(await vault.display([m]))[0]?.text;
		expect(await read(member)).toContain("unavailable");
		const token = await member.act({ kind: "request" }, 1);
		authorized = false;
		await expect(creator.act({ kind: "grant", epoch: 0, token }, 1)).rejects.toThrow();
		authorized = true;
		await creator.act({ kind: "rotate" }, 1);
		const grant = await creator.act({ kind: "grant", epoch: 0, token }, 1);
		await member.act({ kind: "import", token: grant, epoch: 0 }, 1);
		expect(await read(member)).toBe("secret");
		expect(await read(member, { ...sealed, clientOperationId: "two" })).toContain("failed");
		await member.act({ kind: "erase", epoch: 0 }, 1);
		await expect(member.act({ kind: "import", token: grant, epoch: 0 }, 1)).rejects.toThrow();
		await creator.act({ kind: "erase", epoch: 0 }, 1);
		expect(await read(creator)).toContain("Erased");
		expect(await read(creator, second)).toBe("secret");
		await creator.act({ kind: "hide", key: "creator/one" }, 1);
		expect(await read(creator, second)).toBeUndefined();
		expect(await creator.display(visible)).toEqual([]);
		await expect(creator.seal(0, msg)).rejects.toThrow();
	});
});
