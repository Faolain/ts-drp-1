import { generateSegmentDek, unwrapSegmentDek, type WrappedSegmentDek, wrapSegmentDek } from "@ts-drp/compaction";

import { pack, unpack } from "./chat-bytes";
import { chatArchiveMessageKey, type ShippingChatMessage } from "./v3-chat-message";

export type PrivacyAction =
	| { kind: "hide"; key: string }
	| { kind: "erase"; epoch: number }
	| { kind: "rotate" | "request" }
	| { kind: "grant" | "import"; token: string; epoch: number };
interface State {
	kek: Uint8Array;
	keys: Map<number, WrappedSegmentDek>;
	erased: Set<number>;
	hidden: Set<string>;
	recipient?: CryptoKeyPair;
}
const rsa = { name: "RSA-OAEP", hash: "SHA-256" };
const utf8 = new TextEncoder();
const prefix = "drp-sealed:1:";
const aad = (room: string, epoch: number, m: ShippingChatMessage): Uint8Array<ArrayBuffer> =>
	utf8.encode(JSON.stringify([prefix, room, epoch, m.author, m.clientOperationId, m.displayTimeMs]));
const aes = (dek: Uint8Array): Promise<CryptoKey> =>
	crypto.subtle.importKey("raw", dek.slice(), "AES-GCM", false, ["encrypt", "decrypt"]);
interface Identity {
	room: string;
	author: string;
	sign(digest: Uint8Array): Promise<Uint8Array>;
	writer(author: string): boolean;
	admin(author: string): boolean;
}
interface Transfer {
	kind: "request" | "grant";
	room: string;
	author: string;
	payload: string;
	recipient?: string;
	epoch?: number;
	iv?: string;
	wrapped?: string;
}
const digest = async (body: string): Promise<Uint8Array<ArrayBuffer>> =>
	new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode("chat-key-v1/" + body)));

/** Only wrapped DEKs are durable. Serialize changes across tabs and read the latest tombstones before mutation. */
export class ChatKeys {
	constructor(
		private identity: Identity,
		private publicKey: (author: string) => Uint8Array
	) {}
	private async access<T>(write: boolean, fn: (state: State) => Promise<T>): Promise<T> {
		const name = "chat-keys/" + this.identity.room + "/" + this.identity.author;
		return navigator.locks.request(name, async () => {
			const db = await new Promise<IDBDatabase>((resolve, reject) => {
				const req = indexedDB.open(name, 1);
				req.onupgradeneeded = (): void => {
					req.result.createObjectStore("keys");
				};
				req.onerror = (): void => reject(req.error);
				req.onsuccess = (): void => resolve(req.result);
			});
			try {
				const state = await new Promise<State>((resolve, reject) => {
					const req = db.transaction("keys").objectStore("keys").get(0);
					req.onerror = (): void => reject(req.error);
					req.onsuccess = (): void =>
						resolve(req.result ?? { kek: generateSegmentDek(), keys: new Map(), hidden: new Set(), erased: new Set() });
				});
				const value = await fn(state);
				if (write)
					await new Promise<void>((resolve, reject) => {
						const tx = db.transaction("keys", "readwrite", { durability: "strict" });
						tx.objectStore("keys").put(state, 0);
						tx.oncomplete = (): void => resolve();
						tx.onabort = (): void => reject(tx.error);
					});
				return value;
			} finally {
				db.close();
			}
		});
	}
	private async key(state: State, epoch: number, create = false): Promise<Uint8Array> {
		if (state.erased.has(epoch)) throw new Error("Epoch erased");
		const wrapped = state.keys.get(epoch);
		if (wrapped) {
			if (wrapped.roomId !== this.identity.room || wrapped.epoch !== epoch || wrapped.segmentIndex !== 0)
				throw new Error("Key coordinates disagree");
			return unwrapSegmentDek({ kek: state.kek, wrapped });
		}
		if (!create || !this.identity.admin(this.identity.author)) throw new Error("Request this epoch key from an admin");
		const dek = generateSegmentDek();
		state.keys.set(
			epoch,
			await wrapSegmentDek({ roomId: this.identity.room, epoch, segmentIndex: 0, kek: state.kek, dek })
		);
		return dek;
	}
	seal(epoch: number, message: ShippingChatMessage): Promise<string> {
		return this.access(true, async (state) => {
			const iv = crypto.getRandomValues(new Uint8Array(12));
			const ciphertext = await crypto.subtle.encrypt(
				{ name: "AES-GCM", iv, additionalData: aad(this.identity.room, epoch, message) },
				await aes(await this.key(state, epoch, true)),
				utf8.encode(message.text)
			);
			return prefix + epoch + ":" + pack(iv) + ":" + pack(new Uint8Array(ciphertext));
		});
	}
	display<T extends ShippingChatMessage>(messages: readonly T[]): Promise<T[]> {
		return this.access(false, async (state) => {
			// Still read this device's latest privacy state on every view, even for plain text.
			if (state.hidden.size === 0 && !messages.some((message) => message.text.startsWith(prefix)))
				return messages.slice();
			return Promise.all(
				messages
					.filter((m) => !state.hidden.has(chatArchiveMessageKey(m.author, m.clientOperationId)))
					.map(async (m) => {
						if (!m.text.startsWith(prefix)) return m;
						const [number, iv, cipher, extra] = m.text.slice(prefix.length).split(":");
						const epoch = Number(number);
						if (state.erased.has(epoch)) return { ...m, text: "Erased · epoch " + epoch };
						try {
							if (
								extra !== undefined ||
								!iv ||
								!cipher ||
								String(epoch) !== number ||
								!Number.isSafeInteger(epoch) ||
								epoch < 0
							)
								throw new Error("Invalid ciphertext");
							const plaintext = await crypto.subtle.decrypt(
								{ name: "AES-GCM", iv: unpack(iv), additionalData: aad(this.identity.room, epoch, m) },
								await aes(await this.key(state, epoch)),
								unpack(cipher)
							);
							return { ...m, text: new TextDecoder().decode(plaintext) };
						} catch {
							return { ...m, text: "Encrypted · key unavailable or authentication failed" };
						}
					})
			);
		});
	}
	private async signed(t: Transfer): Promise<string> {
		const body = JSON.stringify(t);
		return JSON.stringify([body, pack(await this.identity.sign(await digest(body)))]);
	}
	private async verify(token: string, kind: Transfer["kind"]): Promise<Transfer> {
		const [body, signature] = JSON.parse(token) as string[];
		if (typeof body !== "string" || typeof signature !== "string") throw new Error("Invalid transfer");
		const t = JSON.parse(body) as Transfer;
		const key = await crypto.subtle.importKey("raw", this.publicKey(t.author).slice(), "Ed25519", false, ["verify"]);
		if (
			t.kind !== kind ||
			t.room !== this.identity.room ||
			!(await crypto.subtle.verify("Ed25519", key, unpack(signature), await digest(body)))
		)
			throw new Error("Invalid signed key transfer");
		return t;
	}
	act(action: PrivacyAction, current: number): Promise<string> {
		const { room, author, admin, writer } = this.identity;
		return this.access(true, async (state) => {
			switch (action.kind) {
				case "hide":
					state.hidden.add(action.key);
					return "Hidden on this device";
				case "erase": {
					if (
						!Number.isSafeInteger(action.epoch) ||
						action.epoch < 0 ||
						action.epoch >= current ||
						!state.keys.delete(action.epoch)
					)
						throw new Error("Select a closed epoch with an available key");
					state.erased.add(action.epoch);
					return "Erased epoch " + action.epoch + " on this device";
				}
				case "rotate": {
					if (!admin(author)) throw new Error("Admin required");
					const kek = generateSegmentDek();
					for (const epoch of state.keys.keys()) {
						const dek = await this.key(state, epoch);
						state.keys.set(epoch, await wrapSegmentDek({ roomId: room, epoch, segmentIndex: 0, kek, dek }));
					}
					state.kek = kek;
					return "KEK rotated. Issue fresh grants to current Writers.";
				}
				case "request": {
					if (!writer(author)) throw new Error("Writer required");
					state.recipient = await crypto.subtle.generateKey(
						{ ...rsa, modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]) },
						false,
						["encrypt", "decrypt"]
					);
					return this.signed({
						kind: "request",
						room,
						author,
						payload: pack(new Uint8Array(await crypto.subtle.exportKey("spki", state.recipient.publicKey))),
					});
				}
				case "grant": {
					const request = await this.verify(action.token, "request");
					const epoch = action.epoch;
					if (!admin(author) || !writer(request.author) || !Number.isSafeInteger(epoch) || epoch < 0 || epoch > current)
						throw new Error("Only admins may grant existing epochs to current Writers");
					const key = await crypto.subtle.importKey("spki", unpack(request.payload), rsa, false, ["encrypt"]);
					await this.key(state, epoch, epoch === current);
					const wrapped = state.keys.get(epoch);
					if (!wrapped) throw new Error("Key unavailable");
					const payload = pack(new Uint8Array(await crypto.subtle.encrypt(rsa, key, state.kek.slice())));
					return this.signed({
						room,
						author,
						kind: "grant",
						recipient: request.author,
						epoch,
						payload,
						iv: pack(wrapped.iv),
						wrapped: pack(wrapped.wrappedDek),
					});
				}
				case "import": {
					const grant = await this.verify(action.token, "grant");
					const epoch = grant.epoch;
					if (epoch === undefined || !Number.isSafeInteger(epoch) || epoch < 0 || !grant.iv || !grant.wrapped)
						throw new Error("Invalid grant");
					if (
						!writer(author) ||
						!admin(grant.author) ||
						grant.recipient !== author ||
						!state.recipient ||
						state.erased.has(epoch)
					)
						throw new Error("Unauthorized or erased epoch");
					const kek = new Uint8Array(
						await crypto.subtle.decrypt(rsa, state.recipient.privateKey, unpack(grant.payload))
					);
					const dek = await unwrapSegmentDek({
						kek,
						wrapped: {
							roomId: room,
							epoch,
							segmentIndex: 0,
							iv: unpack(grant.iv),
							wrappedDek: unpack(grant.wrapped),
						},
					});
					state.keys.set(epoch, await wrapSegmentDek({ roomId: room, epoch, segmentIndex: 0, kek: state.kek, dek }));
					delete state.recipient;
					return "Imported epoch " + epoch;
				}
			}
		});
	}
}
