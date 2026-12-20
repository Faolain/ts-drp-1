/** Supplied by authenticated signaling, never decoded from a publisher's frame. */
export interface FanoutLink {
	readonly peerId: string;
	readonly connectionId: string;
	readonly channel: RTCDataChannel;
}

export interface FanoutGrant {
	readonly room: string;
	/** Room-local AOI/topic IDs, encoded in the first octet of each datagram. */
	readonly topics: readonly number[];
}

const defaults = Object.freeze({
	maxRooms: 128,
	maxPeers: 2000,
	maxRoomPeers: 1024,
	maxFrameBytes: 1200,
	maxQueuedFrames: 16,
	maxBufferedBytes: 65536,
	framesPerSecond: 120,
	bytesPerSecond: 128000,
});

function usable(channel: RTCDataChannel): boolean {
	return channel.readyState === "open" && !channel.ordered && channel.maxRetransmits === 0;
}

/** Send one room-scoped datagram, dropping at the uploader's high water mark. */
export function sendFanoutFrame(channel: RTCDataChannel, topic: number, payload: Uint8Array): boolean {
	const size = payload.byteLength + 1;
	if (
		!usable(channel) ||
		!Number.isInteger(topic) ||
		topic < 0 ||
		topic > 255 ||
		size < 2 ||
		size > defaults.maxFrameBytes ||
		channel.bufferedAmount + size > defaults.maxBufferedBytes
	)
		return false;
	const frame = new Uint8Array(size);
	frame[0] = topic;
	frame.set(payload, 1);
	try {
		channel.send(frame.buffer);
		return true;
	} catch {
		return false;
	}
}

type Limits = { readonly [K in keyof typeof defaults]: number };

function meter(limits: Limits): (bytes: number) => boolean {
	let last = performance.now();
	let frames = limits.framesPerSecond;
	let bytes = limits.bytesPerSecond;
	return (size): boolean => {
		const now = performance.now();
		const elapsed = (now - last) / 1000;
		last = now;
		frames = Math.min(limits.framesPerSecond, frames + elapsed * limits.framesPerSecond);
		bytes = Math.min(limits.bytesPerSecond, bytes + elapsed * limits.bytesPerSecond);
		if (frames < 1 || size > bytes) return false;
		frames--;
		bytes -= size;
		return true;
	};
}

interface Subscriber {
	readonly topics: ReadonlySet<number>;
	deliver(frame: ArrayBuffer): void;
	close(): void;
}

/** Operator endpoint for dedicated unordered, zero-retransmit WebRTC data channels. */
export class FanoutRelaySfu {
	readonly #limits: Limits;
	readonly #authorize: (link: FanoutLink) => FanoutGrant | undefined;
	readonly #rooms = new Map<string, Set<Subscriber>>();
	readonly #peers = new Map<string, Subscriber>();
	readonly #channels = new WeakSet<RTCDataChannel>();
	#forwarded = 0;
	#received = 0;
	#dropped = 0;
	#closed = false;

	constructor(authorize: (link: FanoutLink) => FanoutGrant | undefined, limits: Partial<Limits> = {}) {
		this.#authorize = authorize;
		this.#limits = { ...defaults, ...limits };
		for (const value of Object.values(this.#limits)) {
			if (!Number.isSafeInteger(value) || value < 1) throw new RangeError("invalid SFU limit");
		}
		if (this.#limits.maxFrameBytes < 2 || this.#limits.maxFrameBytes > this.#limits.maxBufferedBytes / 2) {
			throw new RangeError("invalid SFU frame or buffer limit");
		}
	}

	/** Bind one dedicated channel. The returned disposer also revokes the grant. */
	subscribe(link: FanoutLink): (() => void) | undefined {
		const { channel, peerId, connectionId } = link;
		const limits = this.#limits;
		if (
			this.#closed ||
			!peerId ||
			!connectionId ||
			this.#peers.has(peerId) ||
			this.#peers.size >= limits.maxPeers ||
			this.#channels.has(channel) ||
			!usable(channel)
		)
			return undefined;
		const grant = this.#authorize(link);
		if (
			!grant?.room ||
			grant.room.length > 256 ||
			!grant.topics.length ||
			grant.topics.length > 256 ||
			grant.topics.some((id) => !Number.isInteger(id) || id < 0 || id > 255)
		)
			return undefined;
		const { room } = grant;
		const members = this.#rooms.get(room) ?? new Set<Subscriber>();
		if ((!members.size && this.#rooms.size >= limits.maxRooms) || members.size >= limits.maxRoomPeers) return undefined;

		const ingress = meter(limits);
		const egress = meter(limits);
		const queue: ArrayBuffer[] = [];
		const topics = new Set(grant.topics);
		const receive = ({ data }: MessageEvent<unknown>): void => {
			if (
				!(data instanceof ArrayBuffer) ||
				data.byteLength < 2 ||
				data.byteLength > limits.maxFrameBytes ||
				!ingress(data.byteLength)
			) {
				this.#dropped++;
				return;
			}
			const topic = new Uint8Array(data)[0];
			if (!topics.has(topic)) {
				this.#dropped++;
				return;
			}
			this.#received++;
			const frame = data.slice(0);
			for (const recipient of members) {
				if (recipient !== subscriber && recipient.topics.has(topic)) recipient.deliver(frame);
			}
		};
		const close = (): void => {
			if (!members.delete(subscriber)) return;
			this.#peers.delete(peerId);
			if (!members.size) this.#rooms.delete(room);
			queue.length = 0;
			channel.removeEventListener("message", receive);
			channel.removeEventListener("bufferedamountlow", drain);
			channel.removeEventListener("close", close);
			channel.removeEventListener("error", close);
			channel.close();
		};
		const drain = (): void => {
			while (queue.length) {
				const frame = queue[0];
				if (channel.readyState !== "open") return close();
				if (channel.bufferedAmount + frame.byteLength > limits.maxBufferedBytes) return;
				queue.shift();
				if (!egress(frame.byteLength)) {
					this.#dropped++;
					continue;
				}
				try {
					channel.send(frame);
					this.#forwarded++;
				} catch {
					this.#dropped++;
					close();
					return;
				}
			}
		};
		const subscriber: Subscriber = {
			topics,
			close,
			deliver: (frame): void => {
				if (queue.length === limits.maxQueuedFrames) {
					queue.shift();
					this.#dropped++;
				}
				queue.push(frame);
				drain();
			},
		};
		channel.binaryType = "arraybuffer";
		channel.bufferedAmountLowThreshold = Math.floor(limits.maxBufferedBytes / 2);
		channel.addEventListener("message", receive);
		channel.addEventListener("bufferedamountlow", drain);
		channel.addEventListener("close", close);
		channel.addEventListener("error", close);
		this.#channels.add(channel);
		this.#rooms.set(room, members);
		members.add(subscriber);
		this.#peers.set(peerId, subscriber);
		return close;
	}

	snapshot(): Readonly<{ rooms: number; peers: number; received: number; forwarded: number; dropped: number }> {
		return Object.freeze({
			rooms: this.#rooms.size,
			peers: this.#peers.size,
			received: this.#received,
			forwarded: this.#forwarded,
			dropped: this.#dropped,
		});
	}

	close(): void {
		this.#closed = true;
		for (const peer of this.#peers.values()) peer.close();
	}
}
