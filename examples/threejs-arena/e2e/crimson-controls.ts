// Four float32 axes and a uint32 button mask. Two little-endian header words
// give the first tick and the next tick the sender still needs from its peer.
export const width = 20;
const header = 8;
export const maxFrames = Math.floor((1024 - header) / width);

/** A finite match with independent input and acknowledgement progress. */
export class ControlStream {
	readonly arrived: number[] = [];
	readonly controls: Uint8Array;
	readonly #local: Uint8Array;
	#captured = 0;
	#received = 0;
	#acknowledged = 0;
	/** @param ticks - Number of ticks in this recording. */
	constructor(readonly ticks: number) {
		this.controls = new Uint8Array(ticks * width);
		this.#local = new Uint8Array(ticks * width);
	}

	/** @returns Whether both peers acknowledged every input. */
	get complete(): boolean {
		return this.#received === this.ticks && this.#acknowledged === this.ticks;
	}

	/** @param frame - Local player input bytes for the next tick. */
	capture(frame: number[] | Uint8Array): void {
		if (frame.length !== width || this.#captured >= this.ticks) throw new Error("Invalid local input");
		this.#local.set(frame, this.#captured++ * width);
	}

	// Always send at least the most recent captured tick on the final acknowledgement.
	// Even a prolonged outage can be repaired in bounded batches, oldest gap first.
	/** @returns A transferable batch starting at the oldest missing tick. */
	packet(): Uint8Array {
		if (!this.#captured) throw new Error("No local inputs");
		const first = Math.min(this.#acknowledged, this.#captured - 1);
		const end = Math.min(this.#captured, first + maxFrames);
		const packet = new Uint8Array(header + width * (end - first));
		const view = new DataView(packet.buffer);
		view.setUint32(0, first, true);
		view.setUint32(4, this.#received, true);
		packet.set(this.#local.subarray(first * width, end * width), header);
		return packet;
	}

	/**
	 * @param payload - Remote input packet.
	 * @param at - First arrival time on the browser timeline.
	 */
	receive(payload: Uint8Array, at: number): void {
		const count = (payload.length - header) / width;
		if (!Number.isInteger(count) || count < 1 || count > maxFrames) throw new Error("Invalid controls");
		const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
		const first = view.getUint32(0, true);
		const next = view.getUint32(4, true);
		if (first + count > this.ticks || next > this.#captured) throw new Error("Invalid input range");
		for (let i = header, tick = first; i < payload.length; i += width, tick++) {
			const offset = tick * width;
			if (this.arrived[tick] !== undefined) {
				for (let j = 0; j < width; j++)
					if (payload[i + j] !== this.controls[offset + j]) throw new Error("Conflicting controls at " + tick);
				continue;
			}
			this.arrived[tick] = at;
			this.controls.set(payload.subarray(i, i + width), offset);
		}
		while (this.arrived[this.#received] !== undefined) this.#received++;
		this.#acknowledged = Math.max(this.#acknowledged, next);
	}
}
