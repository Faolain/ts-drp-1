import { decodeCanonical, encodeCanonical } from "@ts-drp/canonical";
import { canonicalDomainHashHex, signDomainPayload, verifyDomainPayload } from "@ts-drp/sharding";

import { type Action, type Checkpoint, Inventories, type TradeEvent } from "./guild-trade-inventory";
import { keys, type Player, World, type WorldEvent, type WorldState } from "./guild-trade-world";

type Payload = TradeEvent | WorldEvent;
interface Sync {
	seen: number;
	hello: boolean;
	worldDigest: string;
	conservation: string;
	repair?: { through: number; state: WorldState };
}
type Message = { seq: number; event: Payload; actor: Player } | Sync;
interface Body {
	room: string;
	from: Player;
	sessionId: string;
	message: Message;
}
interface Snapshot extends WorldState {
	revision: number;
	sessionId: string;
	peerSessionId: string | null;
	checkpoint: Checkpoint;
	seen: number;
	outbox: Uint8Array[];
}

function authenticated(bytes: ArrayBuffer, room: string, peer: Player): Body | undefined {
	try {
		const { body, signature } = decodeCanonical(new Uint8Array(bytes)) as { body: Body; signature: Uint8Array };
		if (body.from !== peer || body.room !== room || typeof body.sessionId !== "string" || !body.sessionId) return;
		const msg = body.message;
		if ("seen" in msg) {
			if (
				!Number.isSafeInteger(msg.seen) ||
				msg.seen < 0 ||
				typeof msg.hello !== "boolean" ||
				typeof msg.worldDigest !== "string" ||
				typeof msg.conservation !== "string"
			)
				return;
		} else if (
			!Number.isSafeInteger(msg.seq) ||
			msg.seq < 1 ||
			typeof msg.event.kind !== "string" ||
			(msg.actor !== "Alice" && msg.actor !== "Bob") ||
			(peer === "Bob" && msg.actor !== peer)
		)
			return;
		if (verifyDomainPayload("grid/relay/v1", body, signature, keys[peer].publicKey)) return body;
	} catch {
		// The relay carries arbitrary bytes. Malformed envelopes have no authority.
	}
}

export async function openSession(room: string, me: Player): Promise<Session> {
	const db = await new Promise<IDBDatabase>((resolve, reject) => {
		const request = indexedDB.open("grid-guild-" + room + "-" + me, 1);
		request.onupgradeneeded = (): void => {
			request.result.createObjectStore("replica");
		};
		request.onerror = (): void => reject(request.error);
		request.onsuccess = (): void => resolve(request.result);
	});
	db.onversionchange = (): void => db.close();
	try {
		const saved = await new Promise<Snapshot | undefined>((resolve, reject) => {
			const request = db.transaction("replica").objectStore("replica").get("state");
			request.onsuccess = (): void => resolve(request.result as Snapshot | undefined);
			request.onerror = (): void => reject(request.error);
		});
		return new Session(room, me, db, saved);
	} catch (error) {
		db.close();
		throw error;
	}
}

class StaleTab extends Error {}

export class Session {
	readonly world: World;
	bags: Inventories;
	readonly restored: boolean;
	readonly peer: Player;
	partition: boolean;
	online = false;
	unavailable = false;
	halt = "";
	rejection = "";
	private retries = 0;
	private socket?: WebSocket;
	private revision: number;
	private readonly sessionId: string;
	private peerSessionId: string | null;
	private peerDigest?: string;
	private seen: number;
	private outbox: Uint8Array[];
	private queue = Promise.resolve();
	render = (): void => {};

	constructor(
		readonly room: string,
		readonly me: Player,
		private db: IDBDatabase,
		saved?: Snapshot
	) {
		this.restored = !!saved;
		this.peer = me === "Alice" ? "Bob" : "Alice";
		this.bags = new Inventories(me, saved?.checkpoint);
		this.world = new World([this.bags.Alice.inventoryObjectId, this.bags.Bob.inventoryObjectId], saved);
		if (saved && (!Number.isSafeInteger(saved.revision) || saved.revision < 1 || !saved.sessionId))
			throw new Error("Unsupported checkpoint · start a fresh room");
		this.revision = saved?.revision ?? 0;
		this.sessionId = saved?.sessionId ?? crypto.randomUUID();
		this.peerSessionId = saved?.peerSessionId ?? null;
		// Network isolation belongs to this tab. Toggling it must not claim a new DB revision.
		this.partition = sessionStorage.getItem(db.name) === "partition";
		this.seen = saved?.seen ?? 0;
		this.outbox = saved?.outbox ?? [];
	}

	private async commit(): Promise<void> {
		this.world.audit();
		this.bags.counts();
		const state: Snapshot = {
			...this.world.snapshot(),
			revision: this.revision + 1,
			sessionId: this.sessionId,
			peerSessionId: this.peerSessionId,
			checkpoint: this.bags.checkpoint(),
			seen: this.seen,
			outbox: this.outbox,
		};
		await new Promise<void>((resolve, reject) => {
			const tx = this.db.transaction("replica", "readwrite", { durability: "strict" });
			tx.oncomplete = (): void => resolve();
			tx.onabort = (): void => reject(tx.error ?? new StaleTab());
			const store = tx.objectStore("replica");
			const request = store.get("state");
			request.onsuccess = (): void => {
				const saved = request.result as Snapshot | undefined;
				if (saved ? saved.revision !== this.revision || saved.sessionId !== this.sessionId : this.revision !== 0) {
					tx.abort();
					return;
				}
				store.put(state, "state");
			};
		});
		this.revision = state.revision;
		this.render();
	}

	private stop(reason: string): void {
		this.halt = reason;
		this.online = false;
		this.socket?.close();
		this.db.close();
		this.render();
	}

	run(job: () => Promise<void>): void {
		this.queue = this.queue
			.then(async () => {
				if (this.halt) return;
				await job();
				if (this.halt) return;
				const reply = this.bags.reply();
				if (reply) await this.act(reply);
			})
			.catch((error: unknown) => {
				if (error instanceof StaleTab) return this.stop("stale-tab · Reload required");
				document.body.dataset.failed = "true";
				console.error(error);
				this.stop("Session stopped");
			});
	}

	private pack(message: Message): Uint8Array {
		const body = { room: this.room, from: this.me, sessionId: this.sessionId, message };
		return encodeCanonical({ body, signature: signDomainPayload("grid/relay/v1", body, keys[this.me].secretKey) });
	}

	private send(frame: Uint8Array): void {
		if (!this.partition && this.socket?.readyState === WebSocket.OPEN) this.socket.send(Uint8Array.from(frame));
	}

	private conservation(): string {
		return canonicalDomainHashHex("grid/conservation/v1", {
			pair: this.bags.checkpoint().pair,
			zoneAssets: this.world.audit(),
		});
	}

	comparison(): string {
		if (!this.online || !this.peerDigest) return "Peer digest pending";
		return this.peerDigest === this.conservation() ? "Peer digest matches" : "Peer digest differs";
	}

	private sync(hello = false, repair = false): void {
		const message: Sync = {
			seen: this.seen,
			hello,
			worldDigest: this.world.digest(),
			conservation: this.conservation(),
		};
		if (repair) message.repair = { through: this.outbox.length, state: this.world.snapshot() };
		this.send(this.pack(message));
	}

	private async publish(event: Payload, actor: Player): Promise<void> {
		const frame = this.pack({ seq: this.outbox.length + 1, event, actor });
		this.outbox.push(frame);
		await this.commit();
		this.send(frame);
	}

	async act(input: Action | WorldEvent): Promise<void> {
		if (typeof input === "string") {
			await this.publish(await this.bags.transition(input, this.me), this.me);
			this.sync();
			return;
		}
		// Bob durably queues intents. Only Alice's sequence applies world changes,
		// including Bob's intents interleaved with guild changes during a partition.
		if (this.me === "Alice") this.world.apply(this.me, input);
		else this.world.status = input.kind + " · awaiting Alice";
		await this.publish(input, this.me);
	}

	private async reconcile(msg: Sync): Promise<void> {
		this.peerDigest = msg.conservation;
		for (const frame of this.outbox.slice(msg.seen)) this.send(frame);
		const differs = msg.worldDigest !== this.world.digest();
		// Never install a snapshot over a gap or roll back a newer ordered event.
		if (differs && this.me === "Bob" && msg.repair?.through === this.seen) {
			this.world.restore(msg.repair.state);
			this.world.status = "Synced with Alice";
			await this.commit();
		}
		const repair = differs && this.me === "Alice";
		if (msg.hello || repair) this.sync(false, repair);
		this.render();
	}

	private async receive(bytes: ArrayBuffer): Promise<void> {
		const body = authenticated(bytes, this.room, this.peer);
		if (!body) return;
		if (this.peerSessionId && body.sessionId !== this.peerSessionId)
			return this.stop("peer reset · Start a fresh room");
		if (!this.peerSessionId) {
			this.peerSessionId = body.sessionId;
			await this.commit();
		}
		const msg = body.message;
		if ("seen" in msg) return this.reconcile(msg);
		if (msg.seq <= this.seen) return;
		if (msg.seq !== this.seen + 1) return this.sync();
		const { event, actor } = msg;
		switch (event.kind) {
			case "guild":
			case "post":
			case "portal":
			case "move":
				this.world.apply(actor, event);
				this.seen = msg.seq;
				// Commit the consumed intent and its ordered echo atomically.
				if (this.me === "Alice") return this.publish(event, actor);
				await this.commit();
				return;
			default: {
				// Validation can mutate both inventories before the last proof check.
				// Discard the entire candidate on rejection, leaving seq available for replay.
				const candidate = new Inventories(this.me, structuredClone(this.bags.checkpoint()));
				try {
					await candidate.transition(event.kind, this.peer, event);
				} catch {
					this.rejection = "Rejected " + ("cert" in event ? "TransferCert" : "trade proof");
					this.render();
					return;
				}
				this.rejection = "";
				this.bags = candidate;
				this.seen = msg.seq;
				await this.commit();
				this.sync();
			}
		}
	}

	async toggle(): Promise<void> {
		this.partition = !this.partition;
		if (this.partition) {
			sessionStorage.setItem(this.db.name, "partition");
			this.online = false;
			this.socket?.close();
			this.socket = undefined;
		} else sessionStorage.removeItem(this.db.name);
		this.retries = 0;
		await this.start();
	}

	async start(): Promise<void> {
		if (!this.revision) await this.commit();
		this.peerDigest = undefined;
		this.unavailable = false;
		this.render();
		if (this.partition) return;
		const url = new URL("/guild-relay/" + this.room, location.href);
		const probe = await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(4000) }).catch(() => null);
		if (probe?.headers.get("X-Grid-Relay") !== "1") {
			this.unavailable = true;
			this.render();
			return;
		}
		url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
		const ws = new WebSocket(url);
		this.socket = ws;
		ws.binaryType = "arraybuffer";
		ws.onopen = (): void => {
			if (this.socket !== ws || this.halt) return;
			this.online = true;
			this.sync(true);
			this.render();
		};
		ws.onmessage = (e: MessageEvent<ArrayBuffer>): void => {
			this.run(async () => {
				if (this.socket === ws && !this.partition) await this.receive(e.data);
			});
		};
		ws.onclose = (): void => {
			if (this.socket !== ws || this.halt) return;
			this.online = false;
			this.unavailable = ++this.retries > 3;
			this.render();
			if (!this.unavailable)
				window.setTimeout(() => {
					if (this.socket === ws) this.run(() => this.start());
				}, 1000);
		};
	}
}
