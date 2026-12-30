import type { Page } from "@playwright/test";

import { exchange, type Exchange } from "./remote-clock";

declare global {
	interface Window {
		crimsonPeers: RTCPeerConnection[];
	}
}

interface Route {
	index: number;
	pair: string;
	changes?: number;
	local: string;
	remote: string;
	protocol: string;
	localType: string;
	remoteType: string;
	sent?: number;
	received?: number;
	rtt?: number;
	messagesSent: number;
	messagesReceived: number;
}

interface Probe {
	exchanges?: Exchange[];
	seat: number;
	lower: number;
	upper: number;
	midpoint: number;
	wallLower: number;
	wallUpper: number;
	samples: { before: number; at: number; wall: number; end: number; after: number }[];
	pairs: Route[];
}

/**
 * Track this page's connections before loading the test fixture.
 * @param page - Host or member page.
 */
export async function observePeers(page: Page): Promise<void> {
	await page.addInitScript(() => {
		// Keep disposable calibration connections out of the game route list.
		window.crimsonClockPeer = RTCPeerConnection;
		window.crimsonPeers = [];
		window.RTCPeerConnection = class extends RTCPeerConnection {
			constructor(config?: RTCConfiguration) {
				super(config);
				window.crimsonPeers.push(this);
			}
		};
	});
}

/**
 * @param page - Enrolled player.
 * @returns Selected ICE paths and raw ts-drp data channel counters.
 */
async function routes(page: Page): Promise<Route[]> {
	return page.evaluate(async () => {
		type Entry = {
			type: string;
			label?: string;
			messagesSent?: number;
			messagesReceived?: number;
			selectedCandidatePairId?: string;
			selectedCandidatePairChanges?: number;
		};
		type Candidate = { address: string; protocol: string; candidateType: string };
		const result = [];
		for (const [index, peer] of window.crimsonPeers.entries()) {
			const stats = await peer.getStats();
			const rows = Array.from(stats.values()) as Entry[];
			const controls = rows.find((row) => row.type === "data-channel" && row.label === "ts-drp-ephemeral/1");
			if (!controls) continue;
			for (const transport of rows) {
				if (transport.type !== "transport" || !transport.selectedCandidatePairId) continue;
				const pair = stats.get(transport.selectedCandidatePairId) as RTCIceCandidatePairStats;
				const local = stats.get(pair.localCandidateId) as Candidate;
				const remote = stats.get(pair.remoteCandidateId) as Candidate;
				result.push({
					index,
					pair: transport.selectedCandidatePairId,
					changes: transport.selectedCandidatePairChanges,
					local: local.address,
					remote: remote.address,
					protocol: local.protocol,
					localType: local.candidateType,
					remoteType: remote.candidateType,
					sent: pair.bytesSent,
					received: pair.bytesReceived,
					rtt: pair.currentRoundTripTime,
					messagesSent: controls.messagesSent ?? 0,
					messagesReceived: controls.messagesReceived ?? 0,
				});
			}
		}
		return result;
	});
}

async function sample(page: Page): Promise<Probe["samples"]> {
	const samples = [];
	for (let i = 0; i < 10; i++) {
		const before = performance.timeOrigin + performance.now();
		const times = await page.evaluate(() => ({
			at: performance.timeOrigin + performance.now(),
			wall: Date.now(),
			end: performance.timeOrigin + performance.now(),
		}));
		const after = performance.timeOrigin + performance.now();
		samples.push({ before, ...times, after });
	}
	return samples;
}

/**
 * Intersect controller round-trip bounds for a short burst. Allow 0.2 ms for
 * timer resolution and another millisecond for the Date.now() floor.
 * @param samples - Local calibration readings.
 * @param pairs - Direct game channel counters.
 * @param seat - Player index.
 * @returns Browser offset from the controller and wall clock offset from the browser.
 */
function probe(samples: Probe["samples"], pairs: Route[], seat: number): Probe {
	const lower = Math.max(...samples.map(({ at, after }) => at - after)) - 0.2;
	const upper = Math.min(...samples.map(({ at, before }) => at - before)) + 0.2;
	const midpoint = (lower + upper) / 2;
	const wallLower = Math.max(...samples.map(({ wall, end }) => wall - end)) - 0.2;
	const wallUpper = Math.min(...samples.map(({ wall, at }) => wall + 1 - at)) + 0.2;
	if (lower > upper || wallLower > wallUpper) throw new Error("Clock changed during calibration");
	return { seat, lower, upper, midpoint, wallLower, wallUpper, samples, pairs };
}

/**
 * Keep controller samples as the sole basis for the fixed play schedule.
 * The separate exchange only supplies additional constraints for fresh audits.
 * @param pages - Host and member in seat order.
 * @returns Controller samples plus the host's clock transcript.
 */
export async function probePair(pages: Page[]): Promise<Probe[]> {
	const pairs = await Promise.all(pages.map(routes));
	const first = await Promise.all(pages.map(sample));
	// Bracket every direct exchange with readings from both browsers in this
	// calibration window. Never intersect a pre-play bound with a post-play one.
	const exchanges = process.env.CRIMSON_FRESH === "1" ? await exchange(pages) : undefined;
	const last = await Promise.all(pages.map(sample));
	const probes = first.map((values, seat) => probe(values.concat(last[seat]), pairs[seat], seat));
	if (exchanges) probes[0].exchanges = exchanges;
	return probes;
}

/**
 * Require a direct UDP route with no recorded switch between the two probes.
 * @param before - Channel state before input.
 * @param after - Same page after the final simulation step.
 */
export function checkRoute(before: Probe, after: Probe): void {
	const local = before.seat === 0 ? process.env.CRIMSON_HOST_IP : process.env.CRIMSON_MEMBER_IP;
	const remote = before.seat === 0 ? process.env.CRIMSON_MEMBER_IP : process.env.CRIMSON_HOST_IP;
	if (!local || !remote || local === remote) throw new Error("Supply distinct Crimson peer IPs");
	for (const p of after.pairs) {
		const previous = before.pairs.find((q) => q.index === p.index && q.pair === p.pair);
		if (!previous || !Number.isFinite(p.changes) || p.changes !== previous.changes) continue;
		if (p.local !== local || p.remote !== remote || p.protocol !== "udp") continue;
		if (p.localType !== "host" || p.remoteType !== "host") continue;
		// This short match submits 2,050 controls plus acknowledgements. Allow
		// some loss and repair, but reject an idle or signaling-only connection.
		if (p.messagesSent - previous.messagesSent >= 2000 && p.messagesReceived - previous.messagesReceived >= 2000)
			return;
	}
	throw new Error("Missing direct game traffic to " + remote);
}

/**
 * A draw follows the two inputs and precedes the browser frame acknowledging it.
 * @param sample - Browser timestamps in the host's timeline.
 * @param sample.captured - Local capture times.
 * @param sample.arrived - Times the peer controls arrived.
 * @param sample.ready - Browser frames acknowledging each verified step.
 * @param tick - Zero-based control index, including each tick covered by a batched draw.
 * @param at - Renderer wall time minus the fixed seat offset.
 * @param before - Local wall to browser mapping before the match.
 * @param after - Mapping observed after the match.
 */
export function checkPresentation(
	sample: { captured: number[]; arrived: number[]; ready: number[] },
	tick: number,
	at: number,
	before: Probe,
	after: Probe
): void {
	const earliest = at - Math.max(before.wallUpper, after.wallUpper);
	const latest = at - Math.min(before.wallLower, after.wallLower);
	const input = Math.max(sample.captured[tick], sample.arrived[tick]);
	if (!(input <= latest && earliest <= sample.ready[tick] && input <= sample.ready[tick]))
		throw new Error(`Native draw outside browser interval at seat ${before.seat}, tick ${tick}`);
}
