import { decodeCanonical, encodeCanonical } from "@ts-drp/canonical";

import { requiredValue } from "../required-value.js";
import type { RoleEndpoint } from "../track-m-apps/long-room-driver.js";

interface Message {
	author: string;
	clientOperationId: string;
	displayTimeMs: number;
	text: string;
}
type LaneRow = readonly [clientOperationId: string, displayTimeMs: number, text: string, seq: number];
type Lane = readonly [
	author: string,
	charge: number,
	chunks: readonly (readonly LaneRow[])[],
	index: readonly (readonly number[])[],
];
interface State {
	/** 5 (Chat v5) or 6 (Chat v6 flat or per-author chunked lanes). */
	version: 5 | 6;
	messages?: Message[];
	lanes?: Lane[];
	seq?: number;
	capacity: { windowBytes: number; allocations: [string, number, number][] };
	charges?: { total: number; byHolder?: number[] };
}
interface ModelBase {
	version: 5 | 6;
	isLanes: boolean;
	rawHex: string;
	messages: Message[];
	capacity: State["capacity"];
}
const hex = (value: Uint8Array): string => Array.from(value, (byte) => byte.toString(16).padStart(2, "0")).join("");
const parse = (value: string): State =>
	decodeCanonical(Uint8Array.from(value.match(/../gu) ?? [], (byte) => Number.parseInt(byte, 16))) as unknown as State;

function unpackLanes(state: State): { messages: Message[]; total: number; byAuthor: Map<string, number> } {
	if (!Array.isArray(state.lanes) || typeof state.seq !== "number" || state.charges === undefined)
		throw new Error("ENDURANCE_CHAT_V6_LANES_MALFORMED");
	const entries: { seq: number; message: Message }[] = [];
	const byAuthor = new Map<string, number>();
	let total = 0;
	let previousAuthor = "";
	for (const lane of state.lanes) {
		const [author, laneCharge, chunks] = lane;
		if (previousAuthor !== "" && !(previousAuthor < author)) throw new Error("ENDURANCE_CHAT_LANE_ORDER");
		previousAuthor = author;
		let computedCharge = 0;
		let previousSeq = 0;
		for (const chunk of chunks) {
			for (const [clientOperationId, displayTimeMs, text, seq] of chunk) {
				if (seq <= previousSeq || seq >= state.seq) throw new Error("ENDURANCE_CHAT_LANE_SEQ");
				previousSeq = seq;
				const message: Message = { author, clientOperationId, displayTimeMs, text };
				const bytes = encodeCanonical(message).byteLength;
				computedCharge += bytes;
				total += bytes;
				entries.push({ seq, message });
			}
		}
		if (computedCharge !== laneCharge) throw new Error("ENDURANCE_CHAT_LANE_CHARGE");
		byAuthor.set(author, computedCharge);
	}
	if (state.charges.total !== total) throw new Error("ENDURANCE_CHAT_TOTAL_CHARGE");
	entries.sort((left, right) => left.seq - right.seq);
	for (let i = 1; i < entries.length; i += 1) {
		if (entries[i].seq === entries[i - 1].seq) throw new Error("ENDURANCE_CHAT_DUPLICATE_SEQ");
	}
	return { messages: entries.map((entry) => entry.message), total, byAuthor };
}

/**
 * Independent application-policy oracle. The room supplies the authenticated
 * protocol order, but neither its reducer nor its resulting message window is
 * used to decide retention. Every successor base must equal the independently
 * frozen preceding cut. Protocol ordering and signature validity have separate gates.
 */
export class ChatWindowOracle {
	private readonly bases = new Map<number, ModelBase>();
	/**
	 *
	 * @param genesis - Exact signed empty Chat v5 or v6 state as hex.
	 */
	constructor(genesis: string) {
		const state = parse(genesis);
		const isLanes = state.version === 6 && Array.isArray(state.lanes);
		if (
			(state.version !== 5 && state.version !== 6) ||
			(isLanes
				? requiredValue(state.lanes).length !== 0
				: !Array.isArray(state.messages) || state.messages.length !== 0)
		)
			throw new Error("ENDURANCE_CHAT_GENESIS");
		this.bases.set(0, {
			version: state.version,
			isLanes,
			rawHex: genesis,
			messages: [],
			capacity: structuredClone(state.capacity),
		});
	}
	/**
	 *
	 * @param peer - Creator endpoint reporting the protocol projection order.
	 * @param freezeSuccessor - Successor epoch to bind to this exact closed-cut state.
	 */
	async check(peer: RoleEndpoint, freezeSuccessor?: number): Promise<void> {
		const audit = await peer.projectionAudit();
		const epoch = audit.base?.epoch ?? 0;
		const base = this.bases.get(epoch);
		if (base === undefined) throw new Error(`ENDURANCE_CHAT_MODEL_BASE_ABSENT:${epoch}`);
		if (audit.base !== null && audit.base.state !== base.rawHex)
			throw new Error(`ENDURANCE_CHAT_BASE_DIVERGED:${epoch}`);
		const messages: Message[] = structuredClone(base.messages);
		const capacity = structuredClone(base.capacity);
		let total = 0;
		const charge = new Map<string, number>();
		for (const value of messages) {
			const bytes = encodeCanonical(value).byteLength;
			total += bytes;
			charge.set(value.author, (charge.get(value.author) ?? 0) + bytes);
		}
		for (const row of audit.operations) {
			if (row.operation.action !== "message") continue;
			const message: Message = {
				author: row.author,
				clientOperationId: String(row.operation.clientOperationId),
				displayTimeMs: Number(row.operation.displayTimeMs),
				text: String(row.operation.text),
			};
			const previous = messages.findIndex(
				(value) => value.author === message.author && value.clientOperationId === message.clientOperationId
			);
			if (previous >= 0) {
				const removed = messages.splice(previous, 1)[0];
				if (removed === undefined) throw new Error("ENDURANCE_CHAT_RETRY_ABSENT");
				if (hex(encodeCanonical(removed)) !== hex(encodeCanonical(message)))
					throw new Error("ENDURANCE_CHAT_IDENTITY_CONFLICT");
			}
			messages.push(message);
			const budget = new Map(capacity.allocations.map(([author, bytes]) => [author, bytes]));
			charge.clear();
			total = 0;
			for (const value of messages) {
				const bytes = encodeCanonical(value).byteLength;
				total += bytes;
				charge.set(value.author, (charge.get(value.author) ?? 0) + bytes);
			}
			while (total > capacity.windowBytes) {
				let index = messages.findIndex((value) => !budget.has(value.author));
				if (index < 0)
					index = messages.findIndex((value) => (charge.get(value.author) ?? 0) > (budget.get(value.author) ?? 0));
				if (index < 0) throw new Error("ENDURANCE_CHAT_CANNOT_RECLAIM");
				const removed = messages.splice(index, 1)[0];
				if (removed === undefined) throw new Error("ENDURANCE_CHAT_RECLAIM_ABSENT");
				const bytes = encodeCanonical(removed).byteLength;
				total -= bytes;
				charge.set(removed.author, (charge.get(removed.author) ?? 0) - bytes);
			}
		}
		const actualHex = await peer.state();
		if (base.isLanes) {
			const actual = parse(actualHex);
			if (actual.version !== 6 || hex(encodeCanonical(actual.capacity)) !== hex(encodeCanonical(capacity)))
				throw new Error(`ENDURANCE_CHAT_WINDOW_DIVERGED:${epoch}`);
			const unpacked = unpackLanes(actual);
			if (unpacked.total !== total || hex(encodeCanonical(unpacked.messages)) !== hex(encodeCanonical(messages)))
				throw new Error(`ENDURANCE_CHAT_WINDOW_DIVERGED:${epoch}`);
		} else {
			const expected: State = {
				version: base.version,
				messages,
				capacity,
				...(base.version === 6
					? { charges: { total, byHolder: capacity.allocations.map(([author]) => charge.get(author) ?? 0) } }
					: {}),
			};
			if (actualHex !== hex(encodeCanonical(expected))) throw new Error(`ENDURANCE_CHAT_WINDOW_DIVERGED:${epoch}`);
		}
		if (freezeSuccessor !== undefined)
			this.bases.set(freezeSuccessor, {
				version: base.version,
				isLanes: base.isLanes,
				rawHex: actualHex,
				messages,
				capacity,
			});
		for (const retained of this.bases.keys()) if (retained < epoch - 1) this.bases.delete(retained);
	}
}
