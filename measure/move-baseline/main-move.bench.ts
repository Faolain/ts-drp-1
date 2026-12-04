/* eslint-disable */
// Move baseline, MAIN side (d041baffc, pre-golden-path). Measurement only.
//
// Copy to <main checkout>/packages/node/tests/move-baseline-main.bench.ts and run from packages/node:
//   npx tsx tests/move-baseline-main.bench.ts <outDir>
// Env: MB_OBJECT_MOVES (default 2000), MB_E2E_MOVES (default 300), MB_E2E=0 skips the libp2p section.
//
// A "move" is a Grid moveUser() on a DRPObject (the Grid DRP copied verbatim from main's examples/grid/src/objects/grid.ts).
//   Section A (object level, no network, one process):
//     local    = drp.moveUser() call until it returns (the local state reflects it synchronously);
//     sign     = keychain.signWithSecp256k1(vertex.hash) (what DRPNode's signGeneratedVertices does per own vertex);
//     encode   = Update.encode of that one vertex (the UPDATE message body DRPNode broadcasts);
//     decode / verify = Update.decode + verifyACLIncomingVertices (secp256k1 recover) on the peer;
//     merge    = peer DRPObject.merge([vertex]) until it resolves;
//     remote   = decode + verify + merge (the peer's work from receiving the bytes to its state reflecting the move).
//   Section B (end to end, DRPNode over in-process libp2p as packages/node/tests/node.bench.ts sets it up:
//     one bootstrap/relay node + 2 peers, gossipsub):
//     local    = moveUser() on peer 1 until it returns (includes DRPNode's synchronous change handler);
//     recvToVisible = gossipsub message for the object's topic at peer 2 until peer 2's Grid state shows the move;
//     endToEnd = moveUser() call on peer 1 until peer 2's Grid state shows the move (serial: one move in flight).
//     blsSign  = keychain.signWithBls(vertex.hash) (DRPNode's signFinalityVertices, for a finality signer), timed apart.
// Each sample records wall (performance.now) and process on-CPU (process.cpuUsage user+system, all threads).
import { performance } from "node:perf_hooks";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import os from "node:os";

import { privateKeyFromRaw } from "@libp2p/crypto/keys";
import { peerIdFromPublicKey } from "@libp2p/peer-id";
import { sha512 } from "@noble/hashes/sha2";
import { etc } from "@noble/secp256k1";
import { Keychain } from "@ts-drp/keychain";
import { createACL, createPermissionlessACL, DRPObject } from "@ts-drp/object";
import {
	ActionType,
	type IDRP,
	type ResolveConflictsType,
	SemanticsType,
	Update,
	type Vertex,
} from "@ts-drp/types";

import { verifyACLIncomingVertices } from "../src/handlers.js";
import { DRPNode } from "../src/index.js";
import { gossipSubOf, libp2pOf } from "./default-network.js";

// ---- Grid DRP, verbatim from main examples/grid/src/objects/grid.ts ----
class Grid implements IDRP {
	semanticsType: SemanticsType = SemanticsType.pair;
	positions: Map<string, { x: number; y: number }>;
	constructor() {
		this.positions = new Map<string, { x: number; y: number }>();
	}
	addUser(userId: string, color: string): void {
		const userColorString = `${userId}:${color}`;
		this.positions.set(userColorString, { x: 0, y: 0 });
	}
	moveUser(userId: string, direction: string): void {
		const userColorString = [...this.positions.keys()].find((u) => u.startsWith(`${userId}:`));
		if (userColorString) {
			const position = this.positions.get(userColorString);
			if (position) {
				switch (direction) {
					case "U":
						position.y += 1;
						break;
					case "D":
						position.y -= 1;
						break;
					case "L":
						position.x -= 1;
						break;
					case "R":
						position.x += 1;
						break;
				}
			}
		}
	}
	query_users(): string[] {
		return [...this.positions.keys()];
	}
	query_userPosition(userColorString: string): { x: number; y: number } | undefined {
		return this.positions.get(userColorString);
	}
	resolveConflicts(_: Vertex[]): ResolveConflictsType {
		return { action: ActionType.Nop };
	}
}

const out = process.argv[2] ?? join(os.tmpdir(), `move-baseline-main-${Date.now()}`);
mkdirSync(out, { recursive: true });
const OBJECT_MOVES = Number(process.env.MB_OBJECT_MOVES ?? 2000);
const E2E_MOVES = Number(process.env.MB_E2E_MOVES ?? 300);

const cpuMs = (): number => {
	const u = process.cpuUsage();
	return (u.user + u.system) / 1000;
};
type Sample = { wall: number; cpu: number };
const q = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
function dist(values: number[]) {
	const s = [...values].sort((a, b) => a - b);
	const sum = s.reduce((a, b) => a + b, 0);
	return { n: s.length, mean: sum / Math.max(1, s.length), p50: q(s, 0.5), p90: q(s, 0.9), p99: q(s, 0.99), max: s.at(-1) };
}
function summarize(samples: Sample[]) {
	return { wallMs: dist(samples.map((s) => s.wall)), cpuMs: dist(samples.map((s) => s.cpu)) };
}
// Per-history-depth buckets (main's hashgraph has no compaction: cost may grow with the number of vertices).
function buckets(samples: Sample[], size: number) {
	const outB: Record<string, unknown> = {};
	for (let i = 0; i < samples.length; i += size) {
		const part = samples.slice(i, i + size);
		outB[`${i}-${i + part.length - 1}`] = {
			wallP50: dist(part.map((s) => s.wall)).p50,
			wallP99: dist(part.map((s) => s.wall)).p99,
			cpuMean: dist(part.map((s) => s.cpu)).mean,
		};
	}
	return outB;
}

async function keychainFor(seed: string): Promise<{ keychain: Keychain; peerId: string }> {
	const keychain = new Keychain({ private_key_seed: seed });
	await keychain.start();
	// Same derivation as Keychain.start / DRPNetworkNode's peer id.
	const raw = etc.hashToPrivateKey(sha512.create().update(seed).digest());
	const key = privateKeyFromRaw(raw);
	return { keychain, peerId: peerIdFromPublicKey(key.publicKey).toString() };
}

async function objectLevel() {
	const a = await keychainFor("move-baseline-a");
	const b = await keychainFor("move-baseline-b");
	const id = "grid-move-baseline";
	const objA = new DRPObject<Grid>({ peerId: a.peerId, id, acl: createPermissionlessACL([a.peerId, b.peerId]), drp: new Grid() });
	const objB = new DRPObject<Grid>({ peerId: b.peerId, id, acl: createPermissionlessACL([a.peerId, b.peerId]), drp: new Grid() });
	let produced: Vertex[] = [];
	objA.subscribe((_obj, origin, vertices) => {
		if (origin === "callFn") produced = vertices;
	});
	const color = "#ff0000";
	const userKey = `${a.peerId}:${color}`;
	// The user joins (one vertex), delivered to B the same way.
	const deliver = async (vertices: Vertex[]) => {
		for (const v of vertices) v.signature = await a.keychain.signWithSecp256k1(v.hash);
		const bytes = Update.encode(Update.create({ vertices, attestations: [] })).finish();
		const decoded = Update.decode(bytes);
		const verified = verifyACLIncomingVertices(decoded.vertices);
		await objB.merge(verified);
	};
	objA.drp!.addUser(a.peerId, color);
	await deliver(produced);
	if (objB.drp!.query_userPosition(userKey) === undefined) throw new Error("MB_ADD_USER_NOT_MERGED");
	const local: Sample[] = [],
		sign: Sample[] = [],
		encode: Sample[] = [],
		decode: Sample[] = [],
		verify: Sample[] = [],
		merge: Sample[] = [],
		remote: Sample[] = [],
		blsSign: Sample[] = [];
	const bytesPerUpdate: number[] = [];
	const t0 = performance.now(),
		c0 = cpuMs();
	for (let i = 0; i < OBJECT_MOVES; i++) {
		produced = [];
		let w = performance.now(),
			c = cpuMs();
		objA.drp!.moveUser(a.peerId, "R");
		local.push({ wall: performance.now() - w, cpu: cpuMs() - c });
		if (objA.drp!.query_userPosition(userKey)?.x !== i + 1) throw new Error("MB_LOCAL_NOT_REFLECTED");
		const vertices = produced;
		if (vertices.length !== 1) throw new Error(`MB_VERTICES ${vertices.length}`);
		w = performance.now();
		c = cpuMs();
		vertices[0].signature = await a.keychain.signWithSecp256k1(vertices[0].hash);
		sign.push({ wall: performance.now() - w, cpu: cpuMs() - c });
		// DRPNode's change handler also signs a BLS finality attestation per own vertex when the node is a
		// finality signer (signFinalityVertices); timed here on its own, not added to "remote".
		w = performance.now();
		c = cpuMs();
		a.keychain.signWithBls(vertices[0].hash);
		blsSign.push({ wall: performance.now() - w, cpu: cpuMs() - c });
		w = performance.now();
		c = cpuMs();
		const bytes = Update.encode(Update.create({ vertices, attestations: [] })).finish();
		encode.push({ wall: performance.now() - w, cpu: cpuMs() - c });
		bytesPerUpdate.push(bytes.byteLength);
		// Peer B: bytes received -> state reflects the move.
		const rw = performance.now(),
			rc = cpuMs();
		w = rw;
		c = rc;
		const decoded = Update.decode(bytes);
		decode.push({ wall: performance.now() - w, cpu: cpuMs() - c });
		w = performance.now();
		c = cpuMs();
		const verified = verifyACLIncomingVertices(decoded.vertices);
		verify.push({ wall: performance.now() - w, cpu: cpuMs() - c });
		w = performance.now();
		c = cpuMs();
		await objB.merge(verified);
		merge.push({ wall: performance.now() - w, cpu: cpuMs() - c });
		remote.push({ wall: performance.now() - rw, cpu: cpuMs() - rc });
		if (objB.drp!.query_userPosition(userKey)?.x !== i + 1) throw new Error(`MB_REMOTE_NOT_REFLECTED at ${i}`);
	}
	const totalWall = performance.now() - t0,
		totalCpu = cpuMs() - c0;
	return {
		moves: OBJECT_MOVES,
		local: summarize(local),
		sign: summarize(sign),
		blsSign: summarize(blsSign),
		encode: summarize(encode),
		decode: summarize(decode),
		verify: summarize(verify),
		merge: summarize(merge),
		remote: summarize(remote),
		localBuckets: buckets(local, 500),
		mergeBuckets: buckets(merge, 500),
		updateBytes: dist(bytesPerUpdate),
		loopPerMove: { wallMs: totalWall / OBJECT_MOVES, cpuMs: totalCpu / OBJECT_MOVES },
		verticesA: objA.vertices.length,
	};
}

// ---- Section B: DRPNode over libp2p, set up as packages/node/tests/node.bench.ts does ----
let btNode: DRPNode | undefined;
function waitForLibp2pEvent(libp2p: any, type: string, filter: (e: any) => boolean, callback: (err: Error | null, e: any) => void) {
	const listener = (event: any) => {
		if (filter(event)) {
			libp2p.removeEventListener(type, listener);
			callback(null, event);
		}
	};
	libp2p.addEventListener(type, listener);
}
async function nodeConfig(id: number, isBootstrap: boolean) {
	const log_config = { level: "silent" as const };
	if (isBootstrap)
		return {
			log_config,
			keychain_config: { private_key_seed: `seed-${id}` },
			network_config: {
				listen_addresses: ["/ip4/0.0.0.0/tcp/0/ws", "/ip4/0.0.0.0/tcp/0"],
				bootstrap_peers: [],
				log_config,
				relay_service: { enabled: true },
				seed: true,
				pubsub: { peer_discovery_interval: 30_000 },
			},
		};
	const bt = await bootstrap();
	return {
		log_config,
		keychain_config: { private_key_seed: `seed-${id}` },
		network_config: {
			listen_addresses: ["/p2p-circuit", "/webrtc"],
			bootstrap_peers: bt.networkNode.getMultiaddrs(),
			log_config,
			pubsub: { peer_discovery_interval: 30_000 },
		},
	};
}
async function bootstrap(): Promise<DRPNode> {
	if (!btNode) {
		btNode = new DRPNode((await nodeConfig(-1, true)) as never);
		await btNode.start();
	}
	return btNode;
}
async function createNode(id: number): Promise<DRPNode> {
	const node = new DRPNode((await nodeConfig(id, false)) as never);
	const btLibp2p = libp2pOf((await bootstrap()).networkNode);
	await Promise.all([
		node.start(),
		promisify(waitForLibp2pEvent)(
			btLibp2p,
			"peer:identify",
			(event: any) => event.detail.peerId.toString() === node.networkNode.peerId && event.detail.listenAddrs.length > 0
		),
	]);
	return node;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function endToEnd() {
	const n1 = await createNode(1);
	const n2 = await createNode(2);
	const admins = [n1.networkNode.peerId, n2.networkNode.peerId];
	const acl = createACL({ admins, permissionless: true });
	const id = "grid-move-baseline-e2e";
	const o1 = await n1.createObject({ id, drp: new Grid(), acl, log_config: { level: "silent" } } as never);
	const o2 = await n2.connectObject({ id, drp: new Grid(), acl: createACL({ admins, permissionless: true }), log_config: { level: "silent" } } as never);
	for (const n of [n1, n2]) gossipSubOf(n.networkNode).subscribe(id);
	await sleep(2000);
	const color = "#00ff00";
	const userKey = `${n1.networkNode.peerId}:${color}`;
	let lastRecvAt = 0;
	gossipSubOf(n2.networkNode).addEventListener("gossipsub:message", (msg: any) => {
		if (msg.detail.msg.topic === id) lastRecvAt = performance.now();
	});
	// Visible on peer 2: resolved by peer 2's object-change callback when its Grid state shows x.
	let waiter: { x: number; resolve: (at: number) => void } | undefined;
	n2.subscribe(id, () => {
		const at = performance.now();
		if (waiter !== undefined && (o2.drp as Grid).query_userPosition(userKey)?.x === waiter.x) {
			const w = waiter;
			waiter = undefined;
			w.resolve(at);
		}
	});
	const waitVisible = (x: number, timeoutMs: number) =>
		new Promise<number | null>((resolve) => {
			if ((o2.drp as Grid).query_userPosition(userKey)?.x === x) return resolve(performance.now());
			const timer = setTimeout(() => {
				waiter = undefined;
				resolve(null);
			}, timeoutMs);
			waiter = {
				x,
				resolve: (at) => {
					clearTimeout(timer);
					resolve(at);
				},
			};
		});
	// Join: retry until peer 2 sees the user (mesh formation).
	(o1.drp as Grid).addUser(n1.networkNode.peerId, color);
	const joinStart = performance.now();
	while ((o2.drp as Grid).query_userPosition(userKey) === undefined && performance.now() - joinStart < 30_000) await sleep(50);
	if ((o2.drp as Grid).query_userPosition(userKey) === undefined) throw new Error("MB_E2E_JOIN_NOT_SEEN");
	const joinMs = performance.now() - joinStart;
	const local: Sample[] = [],
		recvToVisible: Sample[] = [],
		e2e: Sample[] = [];
	let lost = 0;
	for (let i = 0; i < E2E_MOVES; i++) {
		const x = ((o1.drp as Grid).query_userPosition(userKey)?.x ?? 0) + 1;
		lastRecvAt = 0;
		const visible = waitVisible(x, 5000);
		const w = performance.now(),
			c = cpuMs();
		(o1.drp as Grid).moveUser(n1.networkNode.peerId, "R");
		const lw = performance.now();
		local.push({ wall: lw - w, cpu: cpuMs() - c });
		const at = await visible;
		const c2 = cpuMs();
		if (at === null) {
			lost++;
			continue;
		}
		e2e.push({ wall: at - w, cpu: c2 - c });
		if (lastRecvAt > 0) recvToVisible.push({ wall: at - lastRecvAt, cpu: NaN });
		// Small gap so gossipsub/handlers settle between serial moves (not counted).
		await sleep(5);
	}
	const result = {
		moves: E2E_MOVES,
		joinMs,
		lost,
		local: summarize(local),
		recvToVisible: { wallMs: dist(recvToVisible.map((s) => s.wall)) },
		endToEnd: summarize(e2e),
		note: "cpu = process on-CPU (all 3 nodes share the process) from moveUser() call to peer 2 visible",
	};
	await Promise.all([n1.stop(), n2.stop()].map((p) => p.catch(() => undefined)));
	if (btNode) await btNode.stop().catch(() => undefined);
	return result;
}

async function main() {
	const meta = { side: "main", node: process.version, cpu: os.cpus()[0]?.model, cores: os.cpus().length, load: os.loadavg(), at: new Date().toISOString() };
	const objectResult = await objectLevel();
	writeFileSync(join(out, "main-object.json"), JSON.stringify({ meta, ...objectResult }, null, 2));
	console.log("MB_MAIN_OBJECT " + JSON.stringify({ local: objectResult.local, remote: objectResult.remote, merge: objectResult.merge }));
	if ((process.env.MB_E2E ?? "1") === "1") {
		const e2eResult = await endToEnd();
		writeFileSync(join(out, "main-e2e.json"), JSON.stringify({ meta, ...e2eResult }, null, 2));
		console.log("MB_MAIN_E2E " + JSON.stringify(e2eResult));
	}
	process.exit(0);
}
main().catch((error) => {
	console.error("MB_MAIN_FAILED", error);
	process.exit(1);
});
