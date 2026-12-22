import { decodeCanonical, encodeCanonical } from "@ts-drp/canonical";
import { type DelegatedChannelState, signDomainPayload, verifyDomainPayload } from "@ts-drp/sharding";

import { type Action, type Checkpoint, Inventories, type TradeEvent } from "./guild-trade-inventory";
import { keys, type Player, World, type WorldEvent } from "./guild-trade-world";

type Payload = TradeEvent | WorldEvent;
type Message = { seq: number; event: Payload } | { seen: number; hello: boolean };
interface Snapshot {
	channel: DelegatedChannelState;
	zones: Uint8Array[];
	checkpoint: Checkpoint;
	partition: boolean;
	seen: number;
	outbox: Uint8Array[];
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
	const saved = await new Promise<Snapshot | undefined>((resolve, reject) => {
		const request = db.transaction("replica").objectStore("replica").get("state");
		request.onsuccess = (): void => resolve(request.result as Snapshot | undefined);
		request.onerror = (): void => reject(request.error);
	});
	return new Session(room, me, db, saved);
}

export class Session {
	readonly world: World;
	readonly bags: Inventories;
	readonly restored: boolean;
	readonly peer: Player;
	partition: boolean;
	online = false;
	private socket?: WebSocket;
	private seen: number;
	private outbox: Uint8Array[];
	private queue = Promise.resolve();
	private stopped = false;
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
		this.partition = saved?.partition ?? false;
		this.seen = saved?.seen ?? 0;
		this.outbox = saved?.outbox ?? [];
	}

	private async commit(): Promise<void> {
		this.world.audit();
		this.bags.counts();
		const state: Snapshot = {
			channel: this.world.channel,
			zones: this.world.zones.map((z) => z.serialize()),
			checkpoint: this.bags.checkpoint(),
			partition: this.partition,
			seen: this.seen,
			outbox: this.outbox,
		};
		await new Promise<void>((resolve, reject) => {
			const tx = this.db.transaction("replica", "readwrite", { durability: "strict" });
			tx.oncomplete = (): void => resolve();
			tx.onabort = (): void => reject(tx.error);
			tx.objectStore("replica").put(state, "state");
		});
		this.render();
	}

	// Local clicks and wire frames pass through one serial commit queue. A
	// failed transition must never leak into a subsequent durable checkpoint.
	run(job: () => Promise<void>): void {
		this.queue = this.queue
			.then(async () => {
				if (this.stopped) return;
				await job();
				const reply = this.bags.reply();
				if (reply) await this.act(reply);
			})
			.catch((error: unknown) => {
				this.stopped = true;
				this.socket?.close();
				document.body.dataset.failed = "true";
				console.error(error);
			});
	}

	private pack(message: Message): Uint8Array {
		const body = { room: this.room, from: this.me, message };
		return encodeCanonical({ body, signature: signDomainPayload("grid/relay/v1", body, keys[this.me].secretKey) });
	}

	private send(frame: Uint8Array): void {
		if (!this.partition && this.socket?.readyState === WebSocket.OPEN) this.socket.send(Uint8Array.from(frame));
	}

	async act(input: Action | WorldEvent): Promise<void> {
		let event: Payload;
		if (typeof input === "string") event = await this.bags.transition(input, this.me);
		else {
			this.world.apply(this.me, input);
			event = input;
		}
		const frame = this.pack({ seq: this.outbox.length + 1, event });
		this.outbox.push(frame);
		await this.commit();
		this.send(frame);
	}

	private async receive(bytes: ArrayBuffer): Promise<void> {
		const { body, signature } = decodeCanonical(new Uint8Array(bytes)) as {
			body: { room: string; from: Player; message: Message };
			signature: Uint8Array;
		};
		if (
			body.from !== this.peer ||
			body.room !== this.room ||
			!verifyDomainPayload("grid/relay/v1", body, signature, keys[this.peer].publicKey)
		)
			return;
		const msg = body.message;
		if ("seen" in msg) {
			for (const frame of this.outbox.slice(msg.seen)) this.send(frame);
			if (msg.hello) this.send(this.pack({ seen: this.seen, hello: false }));
			return;
		}
		if (msg.seq <= this.seen) return;
		if (msg.seq !== this.seen + 1) {
			this.send(this.pack({ seen: this.seen, hello: false }));
			return;
		}
		const { event } = msg;
		switch (event.kind) {
			case "guild":
			case "post":
			case "portal":
			case "move":
				this.world.apply(this.peer, event);
				break;
			default:
				await this.bags.transition(event.kind, this.peer, event);
		}
		this.seen = msg.seq;
		await this.commit();
	}

	async toggle(): Promise<void> {
		this.partition = !this.partition;
		if (this.partition) {
			this.online = false;
			this.socket?.close();
			this.socket = undefined;
		}
		await this.start();
	}

	async start(): Promise<void> {
		await this.commit();
		if (this.partition) return;
		const url = new URL("/guild-relay/" + this.room, location.href);
		url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
		const ws = new WebSocket(url);
		this.socket = ws;
		ws.binaryType = "arraybuffer";
		ws.onopen = (): void => {
			if (this.socket !== ws) return;
			this.online = true;
			this.send(this.pack({ seen: this.seen, hello: true }));
			this.render();
		};
		ws.onmessage = (e: MessageEvent<ArrayBuffer>): void => {
			this.run(async () => {
				if (this.socket === ws && !this.partition) await this.receive(e.data);
			});
		};
		ws.onclose = (): void => {
			if (this.socket !== ws || this.stopped) return;
			this.online = false;
			this.render();
			window.setTimeout(() => {
				if (this.socket === ws) this.run(() => this.start());
			}, 1000);
		};
	}
}
