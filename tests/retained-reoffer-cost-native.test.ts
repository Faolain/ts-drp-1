/* eslint-disable @typescript-eslint/explicit-function-return-type, @typescript-eslint/no-non-null-assertion -- Measurement harness; native fixture inference preserves the owners' signatures. */
// Retained repair cost (measurement only; runs only with RETAINED_REOFFER=1). Every re-send the production
// retained repair makes, counted per row by the receiver's verdict, with its bytes and its decode, verify and
// SQLite work, and whether it grows with the epoch's retained history (the delta bar: per-round cost scales
// with the change, never with history).
//
// The room is the pages' composition on genuine local libp2p (nativePlayNetwork: gossipsub with its seen
// cache, authenticated direct streams), a settlement-profile Grid zone, a creator and two Writers, one native
// storage host per peer. Nothing in the delivery path is replaced: the room transport's retained requests
// (room-network.ts: the open-time schedule, the single missing request, Track AA's delivery repair and its
// periodic sweep) and the plane's republishRetained answer them. The network observer sees each copy that
// reaches a peer after gossipsub (a gossip copy is a first delivery of a publish; a direct envelope copy is a
// retained re-send).
//
// Verdict of a copy at its receiver, decided at arrival:
//   other-epoch  the row's epoch is not the receiver's current epoch (a final refusal: its plane's anchor differs)
//   admitted     the receiver had already admitted the row (a duplicate; final)
//   needed       the first copy of a row the receiver later admitted
//   early-dup    a further copy of such a row before it was admitted
//   never        a row of the receiver's epoch it never admitted
// A row is admitted at a peer once the peer's application saw it (onAcceptedVertex: application rows) or the
// peer itself sent it (its own publish, or a retained re-send: only journal rows are re-sent), which covers
// control rows, which reach no application callback.
//
// Windows:
//   history      join, then for each history size H: issue rows until the epoch holds about H rows, then a
//                quiet window (no moves: every copy is a re-send) and a reconnect window (one Writer's
//                requestRetainedRepair, as the pages call on reconnect: the open-time schedule)
//   rollover     the shipped rollover policy and successor delivery, ROLLOVERS rollovers on the Grid budget:
//                every copy of the run, by verdict (installs and adoptions trigger their own requests)
// Work by role, from the call stack of each counted call: send (republishRetained and its reads), ingress
// (the plane's capture, authentication and admission of a copy), other.
import { observeEd25519Verifications } from "@ts-drp/protocol-v3/instrumentation";
import { Message, MessageType } from "@ts-drp/types";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";

import { nativePlayNetwork } from "./fixtures/active-endurance/native-network.js";
import { callSite, installSqliteCountSeams } from "./fixtures/perf-counts/counts.js";
import {
	creatorDeliveryRoom,
	envelopeDigest,
	envelopeVertex,
	sleep,
} from "./fixtures/track-aa/creator-delivery-room.js";
import { closeFixtures, directories, required } from "./fixtures/track-m/room-retention-fixture.js";
import { GRID_ROLLOVER_BUDGET } from "../examples/grid/src/rollover.js";
import { createV3RoomRolloverPolicy, type V3RoomRolloverPolicy } from "../examples/v3-room/src/rollover.js";
import {
	createV3RoomSuccessorChannel,
	createV3RoomSuccessorDelivery,
	type V3RoomSuccessorDelivery,
} from "../examples/v3-room/src/successor-delivery.js";
import { observeV3RetainedCoverLookups } from "../packages/node/src/v3-live.js";

const env = process.env;
const ENABLED = env.RETAINED_REOFFER === "1";
const LABEL = env.RETAINED_REOFFER_LABEL ?? "reoffer";
const OUT = path.resolve(env.RETAINED_REOFFER_OUT ?? "retained-reoffer-out");
const HISTORY = (env.RETAINED_REOFFER_HISTORY ?? "12,48,96").split(",").map(Number);
const QUIET_MS = Number(env.RETAINED_REOFFER_QUIET_MS ?? 12_000);
const RECONNECT_MS = Number(env.RETAINED_REOFFER_RECONNECT_MS ?? 17_000);
const ROLLOVERS = Number(env.RETAINED_REOFFER_ROLLOVERS ?? 2);

const { counts, warnings, state } = vi.hoisted(() => {
	const recorded: unknown[][] = [];
	const original = console.warn;
	console.warn = (...args: unknown[]): void => {
		if (args[0] === "::v3-ingress") recorded.push(args);
		else original(...args);
	};
	return { counts: new Map<string, number>(), warnings: recorded, state: { counting: false } };
});

const SEND =
	/republishRetained|readRetainedReplayMessage|prepareRetainedReplay|readRetainedUncoveredRows|readRetainedNativeSource|authenticateRetainedJournalRow/u;
const INGRESS = /authenticateV3Ingress|captureV3Ingress|handleV3Ingress|drainPendingIngress|appendAccepted/u;
const role = () => {
	const site = callSite(40);
	return SEND.test(site) ? "send" : INGRESS.test(site) ? "ingress" : "other";
};
const bump = (key: string) => counts.set(key, (counts.get(key) ?? 0) + 1);

// The factory runs while the first importer of the codec loads, before this file's own imports: import lazily.
vi.mock("@ts-drp/canonical", async (importOriginal) => {
	// counting-canonical.js, not counts.js: counts.js loads the durable host graph, which imports @ts-drp/canonical,
	// so importing it while this mock is created waits on the module being mocked (the file hung at collection).
	const { countingCanonical } = await import("./fixtures/perf-counts/counting-canonical.js");
	return countingCanonical(importOriginal, (key) => {
		if (state.counting) bump(`${role()}.${key}`);
	});
});

type Verdict = "admitted" | "needed" | "early-dup" | "never";
interface Copy {
	readonly kind: "gossip" | "direct";
	readonly from: number;
	readonly to: number;
	readonly digest: string;
	readonly bytes: number;
	readonly window: string;
	readonly control: boolean;
	verdict?: Verdict | "other-epoch";
}

async function measuredRoom(withRollover: boolean) {
	const network = await nativePlayNetwork(5, 3);
	const epochRows = new Map<string, number>();
	const policies: (V3RoomRolloverPolicy | undefined)[] = [];
	const fixture = await creatorDeliveryRoom({
		profile: "settlement",
		network: network as never,
		peerIds: network.peerIds,
		writers: 2,
		separateStorage: true,
		onAccepted: (receiver, _digest, author, vertex) => {
			if (vertex !== undefined) {
				const key = `${receiver}:${vertex.epoch}`;
				epochRows.set(key, (epochRows.get(key) ?? 0) + 1);
				policies[receiver]?.observe({ ...(vertex as object), author, epoch: vertex.epoch } as never);
			}
		},
	});
	const indexOf = new Map(network.peerIds.map((peerId, index) => [peerId, index]));
	const copies: Copy[] = [];
	const requests = new Map<string, number>();
	// Journal evidence: digests each peer itself sent (its own publishes and its retained re-sends).
	const sentByPeer = new Map<number, Set<string>>();
	const admittedAt = (peer: number, digest: string) =>
		fixture.accepted.get(peer)?.has(digest) === true || sentByPeer.get(peer)?.has(digest) === true;
	let epochOfPeer: (index: number) => number = () => 0;
	let window = "open";
	network.observe(({ kind, from, to, message }) => {
		if (message.type === MessageType.MESSAGE_TYPE_CUSTOM) {
			const key = `${window}.${kind}`;
			requests.set(key, (requests.get(key) ?? 0) + 1);
			return;
		}
		const digest = envelopeDigest(message);
		if (digest === undefined) return;
		const receiver = indexOf.get(to) ?? -1;
		const sender = indexOf.get(from) ?? -1;
		const vertex = envelopeVertex(message);
		const operation = vertex?.operation as Readonly<Record<string, unknown>> | undefined;
		const copy: Copy = {
			kind,
			from: sender,
			to: receiver,
			digest,
			bytes: Message.encode(message).finish().byteLength,
			window,
			control: operation?.action !== "placeBlock",
		};
		if (typeof vertex?.epoch === "number" && vertex.epoch !== epochOfPeer(receiver)) copy.verdict = "other-epoch";
		else if (admittedAt(receiver, digest)) copy.verdict = "admitted";
		copies.push(copy);
		let sent = sentByPeer.get(sender);
		if (sent === undefined) sentByPeer.set(sender, (sent = new Set()));
		sent.add(digest);
	});
	const peers: Awaited<ReturnType<typeof fixture.open>>[] = [];
	for (let index = 0; index <= 2; index++) peers.push(await fixture.open(index));
	const deliveries: (V3RoomSuccessorDelivery | undefined)[] = [];
	if (withRollover) {
		const creatorPeer = required(peers[0]).peerId;
		const budget = Object.freeze({ ...GRID_ROLLOVER_BUDGET, idleMs: 3_600_000 });
		for (const [index, peer] of peers.entries()) {
			const delivery = createV3RoomSuccessorDelivery({
				role: index === 0 ? "creator" : "member",
				objectId: fixture.objectId,
				creatorPeer,
				channel: createV3RoomSuccessorChannel(network.successorNode(peer.peerId), fixture.objectId),
				hooks: {},
			});
			deliveries[index] = delivery;
			const policy = createV3RoomRolloverPolicy({
				role: index === 0 ? "creator" : "member",
				budget,
				hooks: {
					publishSuccessor: (offer, successorEpoch) => delivery.publish(offer, successorEpoch),
					requestSuccessor: () => delivery.request(),
					creatorReachable: () => delivery.creatorReachable(),
				},
			});
			policies[index] = policy;
			policy.bind(peer.room as never);
			delivery.bind(peer.room as never);
		}
	}
	const epochOf = (index: number) => peers[index]?.room.authority()?.epoch ?? 0;
	epochOfPeer = epochOf;
	// Settle the verdicts of every copy not yet admitted at arrival.
	const settle = () => {
		const first = new Set<string>();
		for (const copy of copies) {
			if (copy.verdict !== undefined) continue;
			const key = `${copy.to}:${copy.digest}`;
			if (!admittedAt(copy.to, copy.digest)) copy.verdict = "never";
			else if (first.has(key)) copy.verdict = "early-dup";
			else {
				first.add(key);
				copy.verdict = "needed";
			}
		}
	};
	const snapshot = () => ({
		counts: new Map(counts),
		warnings: warnings.length,
		epochRows: peers.map((_, index) => epochRows.get(`${index}:${epochOf(index)}`) ?? 0),
		epochs: peers.map((_, index) => epochOf(index)),
	});
	const summarize = (
		name: string,
		before: ReturnType<typeof snapshot>,
		after: ReturnType<typeof snapshot>,
		durationMs: number
	) => {
		const own = copies.filter((copy) => copy.window === name);
		const byVerdict: Record<string, { copies: number; bytes: number }> = {};
		for (const copy of own) {
			const key = `${copy.kind}.${copy.control ? "control" : "move"}.${copy.verdict ?? "?"}`;
			const slot = (byVerdict[key] ??= { copies: 0, bytes: 0 });
			slot.copies++;
			slot.bytes += copy.bytes;
		}
		const work: Record<string, number> = {};
		for (const [key, value] of after.counts) {
			const delta = value - (before.counts.get(key) ?? 0);
			if (delta !== 0) work[key] = delta;
		}
		const ingress: Record<string, number> = {};
		for (const args of warnings.slice(before.warnings, after.warnings)) {
			const key = args.slice(1).join(" ");
			ingress[key] = (ingress[key] ?? 0) + 1;
		}
		const direct = own.filter((copy) => copy.kind === "direct");
		return {
			window: name,
			durationMs: Math.round(durationMs),
			epochs: after.epochs,
			// Application rows each peer admitted in its current epoch at the window's end (control rows excluded).
			epochRows: after.epochRows,
			requests: Object.fromEntries([...requests].filter(([key]) => key.startsWith(`${name}.`))),
			copies: byVerdict,
			directCopies: direct.length,
			directBytes: direct.reduce((sum, copy) => sum + copy.bytes, 0),
			directByRoute: direct.reduce<Record<string, number>>((routes, copy) => {
				const key = `${copy.from}->${copy.to}`;
				routes[key] = (routes[key] ?? 0) + 1;
				return routes;
			}, {}),
			work,
			ingress,
		};
	};
	const close = async () => {
		for (const policy of policies) policy?.close();
		for (const delivery of deliveries) delivery?.close();
		const cleanup = [...(await closeFixtures()), ...(await network.close())];
		directories.clear();
		return cleanup;
	};
	return {
		network,
		fixture,
		peers,
		policies,
		copies,
		epochOf,
		settle,
		snapshot,
		summarize,
		close,
		creatorEpochRows: () => epochRows.get(`0:${epochOf(0)}`) ?? 0,
		setWindow: (name: string) => (window = name),
	};
}

const results: unknown[] = [];
const write = () => {
	mkdirSync(OUT, { recursive: true });
	writeFileSync(path.join(OUT, `${LABEL}.json`), JSON.stringify(results, null, 1));
};

async function measured<T>(room: Awaited<ReturnType<typeof measuredRoom>>, name: string, run: () => Promise<T>) {
	room.setWindow(name);
	const before = room.snapshot();
	const started = performance.now();
	await run();
	await room.network.idle();
	const durationMs = performance.now() - started;
	const after = room.snapshot();
	room.setWindow(`${name}.after`);
	return { before, after, durationMs };
}

it.runIf(ENABLED)(
	"retained repair: copies by verdict, bytes and work per re-send, against epoch history",
	async () => {
		const restoreSql = await installSqliteCountSeams((key) => {
			if (state.counting) bump(`${role()}.${key}`);
		});
		observeEd25519Verifications((outcome) => {
			if (state.counting) bump(`${role()}.verify.${outcome}`);
		});
		observeV3RetainedCoverLookups((lookups, { reads, full }) => {
			if (!state.counting) return;
			counts.set("send.coverLookups", (counts.get("send.coverLookups") ?? 0) + lookups);
			counts.set("send.coverReads", (counts.get("send.coverReads") ?? 0) + reads);
			bump("send.coverAnswers");
			if (full) bump("send.coverFull");
		});
		const room = await measuredRoom(false);
		let failure: unknown;
		try {
			state.counting = true;
			const windows: {
				name: string;
				before: ReturnType<typeof room.snapshot>;
				after: ReturnType<typeof room.snapshot>;
				durationMs: number;
			}[] = [];
			windows.push({ name: "join", ...(await measured(room, "join", () => sleep(16_000))) });
			let issued = 0;
			for (const size of HISTORY) {
				windows.push({
					name: `issue-${size}`,
					...(await measured(room, `issue-${size}`, async () => {
						const accepted = (peer: number) => room.fixture.accepted.get(peer)!.size;
						const base = room.peers.map((_, peer) => accepted(peer));
						let mine = 0;
						while (room.creatorEpochRows() < size && mine < 4 * size) {
							const index = issued % 3;
							await room.peers[index]!.room.issue({
								action: "placeBlock",
								id: `h${index}-${issued % 8}`,
								kind: "stone",
								x: issued % 16,
								y: index,
							});
							issued++;
							mine++;
							const deadline = performance.now() + 10_000;
							while (performance.now() < deadline && room.peers.some((_, peer) => accepted(peer) - base[peer]! < mine))
								await sleep(10);
						}
					})),
				});
				windows.push({ name: `quiet-${size}`, ...(await measured(room, `quiet-${size}`, () => sleep(QUIET_MS))) });
				windows.push({
					name: `reconnect-${size}`,
					...(await measured(room, `reconnect-${size}`, async () => {
						await room.peers[1]!.room.requestRetainedRepair({});
						await sleep(RECONNECT_MS);
					})),
				});
			}
			state.counting = false;
			room.settle();
			const summaries = windows.map(({ name, before, after, durationMs }) =>
				room.summarize(name, before, after, durationMs)
			);
			results.push({ scenario: "history", summaries });
			for (const summary of summaries) process.stdout.write(`RETAINED_REOFFER ${JSON.stringify(summary)}\n`);
			write();
			expect(summaries.length).toBeGreaterThan(0);
		} catch (error) {
			failure = error;
			throw error;
		} finally {
			state.counting = false;
			observeEd25519Verifications(undefined);
			observeV3RetainedCoverLookups(undefined);
			restoreSql();
			const cleanup = await room.close();
			if (failure === undefined && cleanup.length > 0) throw new AggregateError(cleanup, "cleanup failed");
		}
	},
	600_000
);

it.runIf(ENABLED)(
	"retained repair across rollovers: every copy of the run by verdict",
	async () => {
		const restoreSql = await installSqliteCountSeams((key) => {
			if (state.counting) bump(`${role()}.${key}`);
		});
		observeEd25519Verifications((outcome) => {
			if (state.counting) bump(`${role()}.verify.${outcome}`);
		});
		observeV3RetainedCoverLookups((lookups, { reads, full }) => {
			if (!state.counting) return;
			counts.set("send.coverLookups", (counts.get("send.coverLookups") ?? 0) + lookups);
			counts.set("send.coverReads", (counts.get("send.coverReads") ?? 0) + reads);
			bump("send.coverAnswers");
			if (full) bump("send.coverFull");
		});
		const room = await measuredRoom(true);
		let failure: unknown;
		try {
			state.counting = true;
			const windows: {
				name: string;
				before: ReturnType<typeof room.snapshot>;
				after: ReturnType<typeof room.snapshot>;
				durationMs: number;
			}[] = [];
			windows.push({ name: "join", ...(await measured(room, "join", () => sleep(16_000))) });
			let move = 0;
			for (let round = 0; round < ROLLOVERS; round++) {
				const from = room.epochOf(0);
				windows.push({
					name: `epoch-${from}`,
					...(await measured(room, `epoch-${from}`, async () => {
						while (room.epochOf(0) === from && move < 200) {
							const index = move % 3;
							await required(room.policies[index]).issue({
								action: "placeBlock",
								id: `r${index}-${move % 8}`,
								kind: "stone",
								x: move % 16,
								y: index,
							});
							move++;
							await sleep(50);
						}
						await required(room.policies[0]).settled();
						const target = room.epochOf(0);
						const deadline = performance.now() + 90_000;
						while (performance.now() < deadline && room.peers.some((_, index) => room.epochOf(index) < target))
							await sleep(100);
					})),
				});
			}
			windows.push({ name: "tail", ...(await measured(room, "tail", () => sleep(QUIET_MS))) });
			state.counting = false;
			room.settle();
			const summaries = windows.map(({ name, before, after, durationMs }) =>
				room.summarize(name, before, after, durationMs)
			);
			results.push({ scenario: "rollover", summaries, epochs: room.peers.map((_, index) => room.epochOf(index)) });
			for (const summary of summaries) process.stdout.write(`RETAINED_REOFFER_ROLLOVER ${JSON.stringify(summary)}\n`);
			write();
			expect(room.epochOf(0)).toBeGreaterThanOrEqual(ROLLOVERS);
		} catch (error) {
			failure = error;
			throw error;
		} finally {
			state.counting = false;
			observeEd25519Verifications(undefined);
			observeV3RetainedCoverLookups(undefined);
			restoreSql();
			const cleanup = await room.close();
			if (failure === undefined && cleanup.length > 0) throw new AggregateError(cleanup, "cleanup failed");
		}
	},
	900_000
);
