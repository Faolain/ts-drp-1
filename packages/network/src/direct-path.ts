import type { Multiaddr } from "@multiformats/multiaddr";

/**
 * Tells "no direct connection can be made to this peer" from "this peer is not there".
 *
 * A browser dials a browser by exchanging WebRTC descriptions through a circuit relay. When the peer's
 * answer arrives (libp2p then reports ANSWERED), that peer was online a moment ago: only it can write
 * the answer. What is left is to open the direct path, which takes about a second when one exists. A
 * peer that has left never answers, so it cannot get here. RTCPeerConnection's "failed" state is no
 * help: with UDP blocked Chromium finds no address to try and the state stays "new".
 */
const ANSWERED = "webrtc:read-ice-candidates";
/** A dial that ended sooner after the answer says nothing (its relay stream was cut, its caller stopped). */
const DIRECT_PATH_MIN_WAIT_MS = 3_000;
/** One dial can fail for a passing reason: a busy machine, a peer that closed its page after answering. */
const DIRECT_PATH_FAILURES = 3;
/** Between the first and the last answer, so one burst of dials to a peer that then leaves does not count. */
const DIRECT_PATH_MIN_SPAN_MS = 10_000;
/** A peer that no longer answers has left, or nobody dials it any more. A room dials about every 6-10 s. */
const DIRECT_PATH_FRESH_MS = 30_000;

interface Evidence {
	failures: number;
	readonly firstAnswerMs: number;
	lastAnswerMs: number;
}

export interface DirectPathMonitor {
	/** Peers that answer through a relay while every direct connection to them fails. */
	blockedPeers(): readonly string[];
	/** Observes the dials of one host's connection manager. */
	watch(connectionManager: object): void;
}

function dialedPeer(target: unknown): string | undefined {
	const first: unknown = Array.isArray(target) ? target[0] : target;
	if (typeof first !== "object" || first === null) return undefined;
	if (!("getComponents" in first)) return String(first);
	return (first as Multiaddr)
		.getComponents()
		.filter(({ name }) => name === "p2p")
		.at(-1)?.value;
}

/**
 * Create the monitor of one host.
 * @param hasDirectConnection - Whether an open connection to a peer does not run through a relay.
 * @param now - Monotonic clock.
 * @returns The monitor.
 */
export function createDirectPathMonitor(
	hasDirectConnection: (peerId: string) => boolean,
	now: () => number = () => performance.now()
): DirectPathMonitor {
	const evidence = new Map<string, Evidence>();
	const recordAnswer = (peerId: string): void => {
		const atMs = now();
		const known = evidence.get(peerId);
		if (known === undefined || atMs - known.lastAnswerMs >= DIRECT_PATH_FRESH_MS) {
			evidence.set(peerId, { failures: 0, firstAnswerMs: atMs, lastAnswerMs: atMs });
		} else known.lastAnswerMs = atMs;
	};
	return {
		blockedPeers(): readonly string[] {
			const atMs = now();
			for (const [peerId, { lastAnswerMs }] of evidence) {
				if (atMs - lastAnswerMs >= DIRECT_PATH_FRESH_MS || hasDirectConnection(peerId)) evidence.delete(peerId);
			}
			return [...evidence]
				.filter(
					([, { failures, firstAnswerMs, lastAnswerMs }]) =>
						failures >= DIRECT_PATH_FAILURES && lastAnswerMs - firstAnswerMs >= DIRECT_PATH_MIN_SPAN_MS
				)
				.map(([peerId]) => peerId);
		},
		watch(connectionManager): void {
			const manager = connectionManager as { openConnection(...arguments_: unknown[]): Promise<unknown> };
			const original = manager.openConnection;
			manager.openConnection = async (target: unknown, options?: object, ...rest: unknown[]): Promise<unknown> => {
				const peerId = dialedPeer(target);
				if (peerId === undefined) return Reflect.apply(original, manager, [target, options, ...rest]);
				let answeredMs: number | undefined;
				const observed = {
					...options,
					onProgress: (event: { readonly type?: string }): void => {
						if (event.type === ANSWERED) {
							answeredMs = now();
							recordAnswer(peerId);
						}
						(options as { onProgress?(event: unknown): void } | undefined)?.onProgress?.(event);
					},
				};
				try {
					return await Reflect.apply(original, manager, [target, observed, ...rest]);
				} catch (error) {
					const known = evidence.get(peerId);
					if (hasDirectConnection(peerId)) evidence.delete(peerId);
					else if (known !== undefined && answeredMs !== undefined && now() - answeredMs >= DIRECT_PATH_MIN_WAIT_MS)
						known.failures++;
					throw error;
				}
			};
		},
	};
}
