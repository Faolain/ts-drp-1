/* eslint-disable @typescript-eslint/explicit-function-return-type -- Transparent fixture inference preserves the existing native capability signatures. */
import { decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import type { DurableIssueCommit } from "@ts-drp/issuance-store";
import type { SnapshotChunkProtocolPort } from "@ts-drp/network/snapshot-transfer";
import { Message, MessageType, V3Envelope } from "@ts-drp/types";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

import { fakeNetwork } from "./fixtures/phase-4b-v3/live-snapshot.js";
import { ScriptedSnapshotChunkPort } from "./fixtures/phase-4c-v3/snapshot-pull-transport.js";
import {
	createV3RoomCreatorInviteMaterial,
	createV3RoomSession,
	type CreateV3RoomSessionInput,
	type V3RoomSession,
	waitForV3RoomStartupForDiagnostics,
} from "../examples/v3-room/src/index.js";
import { toCanvasWireOperation } from "../packages/blueprints/src/v3-canvas.js";
import { Keychain } from "../packages/keychain/src/keychain.js";
import { type CanvasProjection, createV3CanvasApplication } from "../packages/node/src/applications/canvas.js";
import { readCreatorSuccessorExport } from "../packages/node/src/creator-adoption.js";
import { parseStorageObjectId } from "../packages/storage/src/index.js";
import { SqliteNativeReadReservationOwner } from "../packages/storage-node/src/internal/native-read-reservation.js";
import { createNodeRoomHeadAuthority } from "../packages/storage-node/src/room-head.js";
import { createNodeV3RoomStorageHost } from "../packages/storage-node/src/v3-room-host.js";

// The opt-in recovery-pool lull on genuine SQLite, Ed25519, catalog and room owners
// with scripted native-byte transport. A receive-only recipient installs each successor
// and then runs its own lull, as the integrated Grid does after every rollover. Two
// behaviours follow a maintained lull: the room must keep admitting moves after a
// persisted close and reopen, and an orderly close must not turn the lull's retained
// repair, which its peers are still serving, into a transport fault.
//
// R0 (decision row 104): a maintained recipient lull asks for retained history only when a
// plane of the session dropped a received copy since its last lull repair, and asks nothing
// otherwise. The close tests therefore drop one creator move at the recipient's bounded
// input queue before the last lull, so that lull repairs, and every test checks the converse:
// a maintained lull with no dropped copy asks for nothing.
const directories = new Set<string>();
const rooms = new Set<V3RoomSession<CanvasProjection>>();
const heads = new Set<ReturnType<typeof createNodeRoomHeadAuthority>>();
const keychains = new Set<Keychain>();
const ports = new Set<SnapshotChunkProtocolPort>();
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
function required<Value>(value: Value | null | undefined): Value {
	if (value === undefined || value === null) throw new TypeError("LULL_REOPEN_REQUIRED_FIXTURE_VALUE");
	return value;
}
const paint = (id: string, rgb: [number, number, number]) =>
	toCanvasWireOperation({ action: "paint", offset: [1, 1], rgb }, id);
const epochOf = (row: DurableIssueCommit) =>
	(decodeCanonical(row.envelope.canonicalPreimageBytes) as Record<string, unknown>).epoch;

afterEach(async () => {
	const joined = await Promise.allSettled([...rooms].map((room) => room.close()));
	rooms.clear();
	const floorJoined = await Promise.allSettled([...heads].map((head) => head.close()));
	heads.clear();
	const portJoined = await Promise.allSettled([...ports].map((port) => port.close()));
	ports.clear();
	const keyJoined = await Promise.allSettled([...keychains].map((keychain) => keychain.stop()));
	keychains.clear();
	for (const directory of directories) rmSync(directory, { recursive: true, force: true });
	directories.clear();
	expect(
		[...joined, ...floorJoined, ...portJoined, ...keyJoined].filter((result) => result.status === "rejected"),
		"native admitted work and owners join"
	).toEqual([]);
});

async function lullFixture() {
	const directory = mkdtempSync(join(tmpdir(), "lull-reopen-recipient-"));
	directories.add(directory);
	const creator = new Keychain({ private_key_seed: "lull-reopen-creator" });
	const observer = new Keychain({ private_key_seed: "lull-reopen-recipient" });
	keychains.add(creator);
	keychains.add(observer);
	await Promise.all([creator.start(), observer.start()]);
	const application = createV3CanvasApplication(2, 2);
	const objectId = `creator:${hex(hashDomain("lull-reopen-object/v1", new TextEncoder().encode(directory))).slice(0, 32)}`;
	const signers = [{ publicKey: creator.localAuthorId, signerId: "creator" }];
	const invite = await createV3RoomCreatorInviteMaterial({
		blueprintDigest: required(application.catalog.blueprintDigests[0]),
		exactCanonicalApplicationStateBytes: required(application.migration).canonicalStateBytes(
			application.projectAcceptedOperations({ authenticatedBase: undefined, currentEpochOperations: [] })
		),
		exactCanonicalLatchedAclBytes: encodeCanonical({
			epoch: 0,
			kind: "drp-v3-latched-acl",
			members: [
				{ author: creator.localAuthorId, finalityKey: creator.localAuthorId, groups: ["admin", "finality", "writer"] },
			],
			objectId,
			permissionless: false,
			version: 1,
		}),
		exactCanonicalParametersCarrierBytes: encodeCanonical({
			maxDependencies: 16,
			maxEpochBytes: 8_388_608,
			maxEpochVertices: 8192,
			maxPendingBytes: 16_777_216,
			maxPendingEntries: 4096,
			maxSnapshotBytes: 268_435_456,
			snapshotChunkBytes: 131_072,
		}),
		exactCanonicalProfileBytes: encodeCanonical({
			cryptoSuiteId: "ed25519-sha256-v3",
			profileId: "creator-trusted-v1",
			quorum: 1,
			signers,
		}),
		exactCanonicalSignerSetBytes: encodeCanonical(signers),
		objectId,
		signGenesisAnchorDigest: (digest) => creator.signWithLocalAuthor(digest),
	});
	const host = createNodeV3RoomStorageHost({ directory, initialization: () => "create" });
	const open = async (name: string, identity: Keychain, options: { reopen?: boolean; receiveOnly?: true } = {}) => {
		const selectedHost = options.reopen
			? createNodeV3RoomStorageHost({ directory, initialization: () => "reopen" })
			: host;
		const floor = createNodeRoomHeadAuthority({
			filename: join(directory, `${name}-external-floor.sqlite`),
			initialization: { kind: options.reopen ? "reopen" : "create" },
		});
		heads.add(floor);
		let ingress: ((message: Message) => void) | undefined;
		let topic: string | undefined;
		let publisher: ((targetPeerId?: string) => Promise<void>) | undefined;
		let retainedRequests = 0;
		let transportRevoked = false;
		let revoked!: () => void;
		const revocation = new Promise<void>((resolve) => {
			revoked = resolve;
		});
		const accepted = new Set<string>();
		const acknowledged = new Map<string, () => void>();
		const peer = identity === creator ? "canvas-creator" : "canvas-observer";
		const networkNode = fakeNetwork(peer, false);
		const input: CreateV3RoomSessionInput<CanvasProjection> & { receiveOnly?: true } = {
			application,
			storageHost: selectedHost,
			author: identity.localAuthorId,
			...(options.receiveOnly ? { receiveOnly: true as const } : {}),
			// Each rollover drives both roles' lulls itself and reads what the lull just did (its
			// result, its retained repair request); a scheduled lull would settle the epoch first.
			recoveryPoolScheduledLull: false,
			...(identity === creator ? { creatorFinalitySigner: await creator.acquireLocalAuthorFinalitySigner() } : {}),
			creatorInvite: invite,
			databaseName: name,
			issuanceDatabaseName: name,
			migrationDatabaseNamespace: name,
			initialLogicalTime: 3,
			objectId,
			publicKeyBytes: Uint8Array.from(Buffer.from(identity.localAuthorId, "hex")),
			roomHeadAuthority: floor,
			signRegisteredVertexDigest: (digest) => identity.signWithLocalAuthor(digest),
			onProjection: () => undefined,
			onAcceptedVertex: (vertex) => {
				const digest = hex(vertex.digest);
				accepted.add(digest);
				acknowledged.get(digest)?.();
			},
			openTransport: () => {
				Reflect.set(networkNode, "gossipTopicFor", (message: Message) => message.objectId);
				return {
					networkNode,
					close: () => {
						transportRevoked = true;
						revoked();
					},
					openEphemeral: () => {
						throw new TypeError("LULL_REOPEN_EPHEMERAL_UNUSED");
					},
					requestRetainedHistory: () => {
						retainedRequests++;
					},
					setRetainedPublisher: (selected) => {
						publisher = selected;
					},
					setIngressHandler: (selectedTopic, handler) => {
						topic = selectedTopic;
						ingress = handler;
					},
				};
			},
		};
		const room = await createV3RoomSession(input);
		rooms.add(room);
		await waitForV3RoomStartupForDiagnostics(room);
		const message = (envelope: DurableIssueCommit["envelope"]) =>
			Message.create({
				objectId: required(topic),
				sender: "canvas-creator",
				type: MessageType.MESSAGE_TYPE_V3_ENVELOPE,
				data: V3Envelope.encode({
					canonicalPreimage: envelope.canonicalPreimageBytes,
					signature: envelope.signature,
				}).finish(),
			});
		const receive = async (envelopes: readonly DurableIssueCommit["envelope"][], finalDigest: string) => {
			if (accepted.has(finalDigest)) return;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const joined = new Promise<void>((resolve, reject) => {
				acknowledged.set(finalDigest, resolve);
				timer = setTimeout(() => reject(new TypeError("LULL_REOPEN_REMOTE_ADMISSION_TIMEOUT")), 30_000);
			});
			try {
				for (const envelope of envelopes) required(ingress)(message(envelope));
				await joined;
			} finally {
				if (timer !== undefined) clearTimeout(timer);
				acknowledged.delete(finalDigest);
			}
		};
		// Pushes `copies` copies of each envelope into the room's gossip ingress in one synchronous
		// burst and does not wait for admission: copies past the plane's bounded input queue are dropped.
		const inject = (envelopes: readonly DurableIssueCommit["envelope"][], copies: number) => {
			for (let copy = 0; copy < copies; copy++) for (const envelope of envelopes) required(ingress)(message(envelope));
		};
		return {
			room,
			floor,
			networkNode,
			receive,
			inject,
			hasAccepted: (digest: string) => accepted.has(digest),
			publisher: () => required(publisher),
			retainedRequests: () => retainedRequests,
			transportRevoked: () => transportRevoked,
			revocation,
		};
	};
	const issued = async () => {
		const store = await host.openIssuance("creator");
		try {
			const scope = { author: creator.localAuthorId, objectId };
			const lineage = await store.readLineage(scope);
			const rows: DurableIssueCommit[] = [];
			for (let sequence = 0; sequence < lineage.next; sequence++)
				rows.push(required(await store.readIssued(scope, sequence)));
			return rows;
		} finally {
			await store.close();
		}
	};
	const stop = async (opened: Awaited<ReturnType<typeof open>>) => {
		await opened.room.close();
		rooms.delete(opened.room);
		await opened.floor.close();
		heads.delete(opened.floor);
	};
	// Native observation only: the AHE retirement control the lull completed, never a grant.
	const retirementControl = async (name: string) => {
		const object = parseStorageObjectId(objectId);
		if (!object.ok) throw new TypeError("LULL_REOPEN_INVALID_OBJECT");
		const store = await host.openAhe(`${name}--ahe`);
		try {
			if (store.readRetirementControl === undefined) throw new TypeError("LULL_REOPEN_RETIREMENT_CONTROL_UNAVAILABLE");
			const result = await store.readRetirementControl(object.value);
			if (!result.ok) throw new TypeError(`LULL_REOPEN_RETIREMENT_CONTROL_${result.kind}`);
			return result.value;
		} finally {
			await store.close();
		}
	};
	return { creator, observer, objectId, invite, host, application, open, issued, stop, retirementControl, directory };
}

type LullFixture = Awaited<ReturnType<typeof lullFixture>>;
type OpenedRoom = Awaited<ReturnType<LullFixture["open"]>>;

async function delivery(fixture: LullFixture, creator: OpenedRoom) {
	const object = parseStorageObjectId(fixture.objectId);
	if (!object.ok) throw new TypeError("LULL_REOPEN_INVALID_OBJECT");
	const store = await fixture.host.openAhe("creator--ahe");
	const snapshots = await fixture.host.openSnapshots("creator");
	try {
		const exported = await readCreatorSuccessorExport({
			store,
			snapshotStore: snapshots,
			catalog: fixture.application.catalog,
			objectId: object.value,
			pinnedGenesisAnchorDigest: fixture.invite.pinnedGenesisAnchorDigest,
			exactCanonicalGenesisAnchorPreimageBytes: fixture.invite.exactCanonicalGenesisAnchorPreimageBytes,
			detachedGenesisSignature: fixture.invite.detachedGenesisSignature,
		});
		const scope = await snapshots.openScope(exported.declaration);
		const read = scope.verificationQuarantine.open(new AbortController().signal);
		const chunks: Uint8Array[] = [];
		try {
			for (const descriptor of exported.declaration.chunks) chunks.push(required(await read.read(descriptor)));
		} finally {
			await read.discard();
			await scope.release();
		}
		const scripted = new ScriptedSnapshotChunkPort(
			{ declaration: exported.declaration, chunks } as ConstructorParameters<typeof ScriptedSnapshotChunkPort>[0],
			new Map([["canvas-observer", "honest"]]),
			"canvas-creator"
		);
		Reflect.set(creator.networkNode, "createSnapshotChunkProtocolHost", () => scripted);
		const offer = await creator.room.exportCreatorSuccessor();
		ports.add(scripted);
		const port: SnapshotChunkProtocolPort = {
			localPeerId: "canvas-observer",
			connectedPeers: () => ["canvas-creator"],
			close: () => Promise.resolve(),
			serve: () => () => undefined,
			open: (peer) => {
				const frames: Uint8Array[] = [];
				let closed = false;
				return Promise.resolve({
					peerId: peer,
					abort: () => {
						closed = true;
					},
					close: () => {
						closed = true;
						return Promise.resolve();
					},
					read: (maximum, options) =>
						Promise.resolve().then(() => {
							options.signal.throwIfAborted();
							if (closed) throw new TypeError("LULL_REOPEN_STREAM_CLOSED");
							const frame = required(frames.shift());
							if (frame.byteLength > maximum) throw new TypeError("LULL_REOPEN_MATERIAL_FRAME_LIMIT");
							return frame;
						}),
					write: async (bytes, options) => {
						options.signal.throwIfAborted();
						if (closed) throw new TypeError("LULL_REOPEN_STREAM_CLOSED");
						frames.push(...(await scripted.dispatch("canvas-observer", [bytes])));
					},
				});
			},
		};
		ports.add(port);
		return { offer, port, peers: ["canvas-creator"] };
	} finally {
		await snapshots.close();
		await store.close();
	}
}

// Deliver every authenticated creator row of one epoch, in issue order, to the recipient.
async function deliverEpoch(fixture: LullFixture, recipient: OpenedRoom, epoch: number) {
	const rows = (await fixture.issued()).filter((row) => epochOf(row) === epoch);
	await recipient.receive(
		rows.map((row) => row.envelope),
		hex(required(rows.at(-1)).envelope.digest)
	);
}

// v3-live MAX_ADMITTED_INPUT_JOBS: the plane's bounded gossip input queue.
const INPUT_QUEUE_JOBS = 32;

// Drops one received copy at the recipient (R0's trigger): the creator issues its next move at
// `epoch`, and the recipient's bounded gossip input queue is filled, in one synchronous burst,
// with copies of a row it already holds; the move arrives in the same burst and is refused
// unread. Returns the dropped move's digest.
async function dropCreatorMove(fixture: LullFixture, creator: OpenedRoom, recipient: OpenedRoom, epoch: number) {
	const held = required((await fixture.issued()).filter((row) => epochOf(row) === epoch - 1).at(-1));
	expect(recipient.hasAccepted(hex(held.envelope.digest)), "the filler row is one the recipient holds").toBe(true);
	await creator.room.issue(paint(`dropped-${epoch}`, [2, 4, 6]));
	const move = required((await fixture.issued()).at(-1));
	expect(epochOf(move)).toBe(epoch);
	recipient.inject([held.envelope], INPUT_QUEUE_JOBS);
	recipient.inject([move.envelope], 1);
	return hex(move.envelope.digest);
}

// The integrated Grid's rollover with the opt-in lull: gameplay, seal, adopt, install,
// then the creator's lull and the recipient's lull at the new epoch. With `dropCopy`, the
// recipient drops a copy of the creator's next move after the creator's lull and before its own.
async function rollover(
	fixture: LullFixture,
	creator: OpenedRoom,
	recipient: OpenedRoom,
	epoch: number,
	options: Readonly<{ dropCopy?: boolean }> = {}
) {
	await creator.room.issue(paint(`paint-${epoch}-a`, [1, 2, 3]));
	await creator.room.issue(paint(`paint-${epoch}-b`, [3, 2, 1]));
	await deliverEpoch(fixture, recipient, epoch);
	expect(recipient.room.projection().state).toEqual(creator.room.projection().state);
	expect(await creator.room.sealEpoch()).toMatchObject({ ok: true, epoch, successorEpoch: epoch + 1 });
	await creator.room.adoptCreatorSuccessor();
	const transfer = await delivery(fixture, creator);
	Reflect.set(recipient.networkNode, "createSnapshotChunkProtocolHost", () => transfer.port);
	await recipient.room.installCreatorSuccessor({ offer: transfer.offer, peers: transfer.peers });
	expect(recipient.room.authority()).toMatchObject({ epoch: epoch + 1, objectId: fixture.objectId });
	const creatorLull = await creator.room.maintainRecoveryPool();
	const dropped = options.dropCopy === true ? await dropCreatorMove(fixture, creator, recipient, epoch + 1) : undefined;
	const requestsBefore = recipient.retainedRequests();
	const recipientLull = await recipient.room.maintainRecoveryPool();
	const repairRequested = recipient.retainedRequests() > requestsBefore;
	if (dropped !== undefined)
		expect(recipient.hasAccepted(dropped), "the recipient's input queue dropped the creator's move unread").toBe(false);
	return { creatorLull, recipientLull, repairRequested, dropped };
}

// R0's converse: a maintained recipient lull with no copy dropped since the last lull repair asks for nothing.
function expectNoRepairWithoutDrop(lulls: readonly Awaited<ReturnType<typeof rollover>>[]) {
	const maintained = lulls.filter((lull) => lull.recipientLull.kind === "maintained" && lull.dropped === undefined);
	expect(maintained.length, JSON.stringify(lulls)).toBeGreaterThan(0);
	expect(
		maintained.filter((lull) => lull.repairRequested),
		"a maintained lull with no dropped copy asks for no retained history"
	).toEqual([]);
}

// Enough rollovers for the recipient lull to find turnover due and complete a retirement
// at the final epoch (it is maintained from the third rollover on). LULL_REOPEN_EPOCHS=4
// reproduces a separate reopen refusal, RECOVERY_CERTIFICATE_UNPROVEN_ABSENCE, recorded in
// docs/realtime-latency/tracks/22-track-l-reopen-and-close/RESULT.md.
const EPOCHS = Number(process.env.LULL_REOPEN_EPOCHS ?? 5);

it("a recipient whose lull completed a retirement admits the creator's next move after a persisted reopen", async () => {
	const fixture = await lullFixture();
	let creator = await fixture.open("creator", fixture.creator);
	let recipient = await fixture.open("observer", fixture.observer, { receiveOnly: true });
	const lulls: Awaited<ReturnType<typeof rollover>>[] = [];
	for (let epoch = 0; epoch < EPOCHS; epoch++) lulls.push(await rollover(fixture, creator, recipient, epoch));
	expect(lulls.at(-1)?.recipientLull, JSON.stringify(lulls)).toEqual({ kind: "maintained" });
	expectNoRepairWithoutDrop(lulls);
	// The maintained lull completed the recipient's own retirement at this epoch.
	const control = required(await fixture.retirementControl("observer"));
	expect(control.active).toBeNull();
	expect(control.completed?.throughEpoch).toBe(EPOCHS - 1);
	const world = recipient.room.projection().state;
	expect(world).toEqual(creator.room.projection().state);

	await fixture.stop(recipient);
	await fixture.stop(creator);
	recipient = await fixture.open("observer", fixture.observer, { reopen: true, receiveOnly: true });
	creator = await fixture.open("creator", fixture.creator, { reopen: true });
	expect(recipient.room.authority()).toMatchObject({ epoch: EPOCHS, objectId: fixture.objectId });
	expect(recipient.room.projection().state).toEqual(world);

	// Continued gameplay: the reopened recipient admits the creator's next move.
	await creator.room.issue(paint("after-reopen", [9, 8, 7]));
	await deliverEpoch(fixture, recipient, EPOCHS);
	expect(recipient.room.projection().state).toEqual(creator.room.projection().state);
	// ... and keeps following the room through its next rollover and lull.
	const next = await rollover(fixture, creator, recipient, EPOCHS);
	expect(next.recipientLull.kind).not.toBe("deferred");
	expect(next.repairRequested, "no copy dropped since the reopen, so no lull repair").toBe(false);
	await creator.room.issue(paint("after-next-rollover", [4, 5, 6]));
	await deliverEpoch(fixture, recipient, EPOCHS + 1);
	expect(recipient.room.projection().state).toEqual(creator.room.projection().state);
}, 900_000);

it("an orderly close cancels the retained repair it is serving after a recipient lull instead of failing it", async () => {
	const fixture = await lullFixture();
	const creator = await fixture.open("creator", fixture.creator);
	const recipient = await fixture.open("observer", fixture.observer, { receiveOnly: true });
	const lulls: Awaited<ReturnType<typeof rollover>>[] = [];
	for (let epoch = 0; epoch < EPOCHS; epoch++)
		lulls.push(await rollover(fixture, creator, recipient, epoch, { dropCopy: epoch === EPOCHS - 1 }));
	const last = required(lulls.at(-1));
	expect(last.recipientLull, JSON.stringify(lulls)).toEqual({ kind: "maintained" });
	// The recipient dropped a copy before this lull, so the maintained lull fired its unawaited
	// retained repair at the recipient's transport.
	expect(last.repairRequested).toBe(true);
	expectNoRepairWithoutDrop(lulls);
	// Current-epoch rows for the creator to republish.
	await creator.room.issue(paint("served-a", [7, 7, 7]));
	await creator.room.issue(paint("served-b", [8, 8, 8]));
	await deliverEpoch(fixture, recipient, EPOCHS);
	expect(recipient.hasAccepted(required(last.dropped)), "the dropped move is admitted once delivered again").toBe(true);

	// The transport serves that request on the creator by calling the room's own retained
	// publisher with the requester, as the integrated transport does. A transport counts a
	// rejected publisher callback as an operation failure, which fails its close join.
	const network = creator.networkNode;
	const peers = () => ["canvas-observer"];
	Reflect.set(network, "getAllPeers", peers);
	const send = network.sendMessage.bind(network);
	// A genuine delivery failure outside any close is still a fault.
	Reflect.set(network, "sendMessage", () => Promise.reject(new TypeError("LULL_REOPEN_SEND_FAILED")));
	await expect(creator.publisher()("canvas-observer")).rejects.toThrow("publish-failed");
	// An absent requester outside any close is still reported.
	Reflect.set(network, "getAllPeers", () => []);
	await expect(creator.publisher()("canvas-observer")).rejects.toThrow("not-active");
	Reflect.set(network, "getAllPeers", peers);

	// Hold the first retained send; a second request queues behind it in the plane's FIFO.
	let entered!: () => void;
	const sending = new Promise<void>((resolve) => {
		entered = resolve;
	});
	let release!: () => void;
	const released = new Promise<void>((resolve) => {
		release = resolve;
	});
	let held = false;
	Reflect.set(network, "sendMessage", async (...args: Parameters<typeof send>) => {
		if (!held) {
			held = true;
			entered();
			await released;
		}
		return send(...args);
	});
	// The orderly close retires the plane (its topic leaves the network) while both are in flight.
	let retired!: () => void;
	const retirement = new Promise<void>((resolve) => {
		retired = resolve;
	});
	const unsubscribe = network.unsubscribe.bind(network);
	Reflect.set(network, "unsubscribe", (topic: string) => {
		retired();
		return unsubscribe(topic);
	});
	const outcomes: PromiseSettledResult<void>[] = [];
	const served = [creator.publisher()("canvas-observer"), creator.publisher()("canvas-observer")].map((task) =>
		task.then(
			() => void outcomes.push({ status: "fulfilled", value: undefined }),
			(reason: unknown) => void outcomes.push({ status: "rejected", reason })
		)
	);
	await sending;
	const closing = fixture.stop(creator);
	await retirement;
	release();
	await closing;
	await Promise.all(served);
	expect(
		outcomes.filter((outcome) => outcome.status === "rejected"),
		"transport operation failures"
	).toEqual([]);
	expect(outcomes).toHaveLength(2);
}, 900_000);

it("an orderly close cancels a retained send that its own transport revocation refused", async () => {
	const fixture = await lullFixture();
	const creator = await fixture.open("creator", fixture.creator);
	const recipient = await fixture.open("observer", fixture.observer, { receiveOnly: true });
	const lulls: Awaited<ReturnType<typeof rollover>>[] = [];
	for (let epoch = 0; epoch < EPOCHS; epoch++)
		lulls.push(await rollover(fixture, creator, recipient, epoch, { dropCopy: epoch === EPOCHS - 1 }));
	const last = required(lulls.at(-1));
	expect(last.recipientLull, JSON.stringify(lulls)).toEqual({ kind: "maintained" });
	// The recipient dropped a copy before this lull, so the maintained lull asked for retained history.
	expect(last.repairRequested).toBe(true);
	expectNoRepairWithoutDrop(lulls);
	await creator.room.issue(paint("served-c", [6, 6, 6]));
	await deliverEpoch(fixture, recipient, EPOCHS);
	expect(recipient.hasAccepted(required(last.dropped)), "the dropped move is admitted once delivered again").toBe(true);

	// Like the integrated transport, this one refuses sends once its owner has closed it.
	// The close revokes the transport first and retires the plane later; a send the plane
	// makes in between is refused by the revocation while the plane is still current.
	const network = creator.networkNode;
	Reflect.set(network, "getAllPeers", () => ["canvas-observer"]);
	const send = network.sendMessage.bind(network);
	let retired = false;
	const unsubscribe = network.unsubscribe.bind(network);
	Reflect.set(network, "unsubscribe", (topic: string) => {
		retired = true;
		return unsubscribe(topic);
	});
	let entered!: () => void;
	const sending = new Promise<void>((resolve) => {
		entered = resolve;
	});
	let release!: () => void;
	const released = new Promise<void>((resolve) => {
		release = resolve;
	});
	let retiredAtRefusal: boolean | undefined;
	Reflect.set(network, "sendMessage", async (...args: Parameters<typeof send>) => {
		entered();
		await released;
		if (creator.transportRevoked()) {
			retiredAtRefusal = retired;
			throw new TypeError("LULL_REOPEN_TRANSPORT_REVOKED");
		}
		return send(...args);
	});
	const served = creator
		.publisher()("canvas-observer")
		.then(
			() => undefined,
			(reason: unknown) => reason
		);
	await sending;
	const closing = fixture.stop(creator);
	await creator.revocation;
	release();
	await closing;
	expect(retiredAtRefusal, "the revocation refused the send while the plane was current").toBe(false);
	expect(await served, "transport operation failure").toBeUndefined();
}, 900_000);

// The room host addresses each native store by sha256([family, name]); an address only.
const aheFilename = (directory: string, name: string) =>
	join(
		directory,
		`${createHash("sha256")
			.update(JSON.stringify(["ahe", `${name}--ahe`]))
			.digest("hex")}.sqlite`
	);

async function behindRetainedRead<Result>(
	fixture: LullFixture,
	recipient: OpenedRoom,
	holdMs: number,
	start: () => Promise<Result>
) {
	// A retained read turn runs in the recipient plane's FIFO and holds the store's native
	// writer reservation (a real BEGIN IMMEDIATE on a second connection) across its awaits.
	// Hold the first such reservation on the recipient's own AHE file, exactly as a slow turn
	// would, while the room starts its next operation.
	const target = aheFilename(fixture.directory, "observer");
	const acquire = SqliteNativeReadReservationOwner.prototype.acquire;
	let armed = true;
	let entered!: () => void;
	const holding = new Promise<void>((resolve) => {
		entered = resolve;
	});
	let release!: () => void;
	const released = new Promise<void>((resolve) => {
		release = resolve;
	});
	SqliteNativeReadReservationOwner.prototype.acquire = async function (
		this: SqliteNativeReadReservationOwner,
		...args: Parameters<typeof acquire>
	) {
		const held = await acquire.apply(this, args);
		if (armed && Reflect.get(this, "filename") === target) {
			armed = false;
			entered();
			await released;
		}
		return held;
	};
	let maxGapMs = 0;
	let last = performance.now();
	const ticker = setInterval(() => {
		const now = performance.now();
		maxGapMs = Math.max(maxGapMs, now - last);
		last = now;
	}, 5);
	try {
		Reflect.set(recipient.networkNode, "getAllPeers", () => ["canvas-creator"]);
		const served = recipient
			.publisher()("canvas-creator")
			.then(
				() => undefined,
				(reason: unknown) => reason
			);
		let timer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			holding,
			new Promise((_, reject) => {
				timer = setTimeout(() => reject(new TypeError("HELD_READ_NEVER_RESERVED_AHE")), 30_000);
			}),
		]).finally(() => clearTimeout(timer));
		last = performance.now();
		maxGapMs = 0;
		let settledWhileHeld = false;
		const work = start().then(
			(value) => ({ ok: true as const, value }),
			(reason: unknown) => ({ ok: false as const, reason })
		);
		void work.finally(() => {
			settledWhileHeld = true;
		});
		await new Promise((resolve) => setTimeout(resolve, holdMs));
		const gapWhileHeld = maxGapMs;
		const pendingWhileHeld = !settledWhileHeld;
		release();
		const outcome = await work;
		expect(await served, "the held retained read completes").toBeUndefined();
		if (!outcome.ok) throw outcome.reason;
		expect(gapWhileHeld, "no synchronous busy-timeout spin on the event loop").toBeLessThan(500);
		expect(pendingWhileHeld, "head inspection queued behind the holding turn").toBe(true);
		return outcome.value;
	} finally {
		clearInterval(ticker);
		armed = false;
		release();
		SqliteNativeReadReservationOwner.prototype.acquire = acquire;
	}
}

it("a recipient lull queues behind a read turn holding its native AHE custody instead of stalling on the write lock", async () => {
	const fixture = await lullFixture();
	const creator = await fixture.open("creator", fixture.creator);
	const recipient = await fixture.open("observer", fixture.observer, { receiveOnly: true });
	// Two rollovers put the recipient at epoch 2, where its lull inspects the native head.
	for (let epoch = 0; epoch < 2; epoch++) await rollover(fixture, creator, recipient, epoch);
	await creator.room.issue(paint("held-read", [5, 5, 5]));
	await deliverEpoch(fixture, recipient, 2);

	const outcome = await behindRetainedRead(fixture, recipient, 250, () => recipient.room.maintainRecoveryPool());
	expect(outcome.kind, "an observational lull at epoch 2").not.toBe("deferred");
	// The recipient keeps following the room after the lull.
	await creator.room.issue(paint("after-held-read", [6, 6, 6]));
	await deliverEpoch(fixture, recipient, 2);
	expect(recipient.room.projection().state).toEqual(creator.room.projection().state);
}, 900_000);

it("a recipient installs its successor behind a retained read holding the native AHE writer", async () => {
	const fixture = await lullFixture();
	const creator = await fixture.open("creator", fixture.creator);
	const recipient = await fixture.open("observer", fixture.observer, { receiveOnly: true });
	await creator.room.issue(paint("before-install", [5, 5, 5]));
	await deliverEpoch(fixture, recipient, 0);
	expect(await creator.room.sealEpoch()).toMatchObject({ ok: true, epoch: 0, successorEpoch: 1 });
	await creator.room.adoptCreatorSuccessor();
	const transfer = await delivery(fixture, creator);
	Reflect.set(recipient.networkNode, "createSnapshotChunkProtocolHost", () => transfer.port);

	// A direct recoverActiveGeneration exhausts its 1 s writer wait. The same install
	// must stay queued until the retained read releases, then succeed on its first try.
	await behindRetainedRead(fixture, recipient, 1_250, () =>
		recipient.room.installCreatorSuccessor({ offer: transfer.offer, peers: transfer.peers })
	);
	expect(recipient.room.authority()).toMatchObject({ epoch: 1, objectId: fixture.objectId });
	await creator.room.issue(paint("after-install", [6, 6, 6]));
	await deliverEpoch(fixture, recipient, 1);
	expect(recipient.room.projection().state).toEqual(creator.room.projection().state);
}, 60_000);

// fix/lull-ingress-wake (model packages/node/formal/recipient-lull-ingress-wake.qnt). Measured at every member
// round change (legs ldef-a1/a2): a child row queued ahead of its re-delivered parents is held in pending
// ingress when the next lull step is admitted, so that step defers on exactly that boundary term; the
// orphan drains ~50 ms later, but the lull waited the 500 ms retry timer. A step deferred on pending ingress
// alone now wakes once that ingress drains (the timer kept as backstop). The bound is far below the timer.
const LULL_WAKE_BOUND_MS = 100;
type ProofEvent = { kind: string; answer?: string; at?: number; epoch?: number | null; settled?: boolean };

it("a recipient lull step deferred on an orphan at its boundary runs once the orphan's parent drains, not after the retry timer", async () => {
	const fixture = await lullFixture();
	const creator = await fixture.open("creator", fixture.creator);
	const recipient = await fixture.open("observer", fixture.observer, { receiveOnly: true });
	for (let epoch = 0; epoch < EPOCHS - 1; epoch++) await rollover(fixture, creator, recipient, epoch);
	// The last rollover up to the creator's lull (the recipient's lull is due from the third rollover on).
	const epoch = EPOCHS - 1;
	await creator.room.issue(paint(`paint-${epoch}-a`, [1, 2, 3]));
	await creator.room.issue(paint(`paint-${epoch}-b`, [3, 2, 1]));
	await deliverEpoch(fixture, recipient, epoch);
	expect(await creator.room.sealEpoch()).toMatchObject({ ok: true, epoch, successorEpoch: epoch + 1 });
	await creator.room.adoptCreatorSuccessor();
	const transfer = await delivery(fixture, creator);
	Reflect.set(recipient.networkNode, "createSnapshotChunkProtocolHost", () => transfer.port);
	await recipient.room.installCreatorSuccessor({ offer: transfer.offer, peers: transfer.peers });
	await creator.room.maintainRecoveryPool();
	// Two creator moves of the new epoch: the child arrives first and alone, as when its parent was dropped
	// at the install's closing gate and is re-delivered behind it.
	await creator.room.issue(paint("orphan-parent", [5, 5, 5]));
	await creator.room.issue(paint("orphan-child", [6, 6, 6]));
	const [parent, child] = (await fixture.issued()).slice(-2).map((row) => row.envelope);
	const childDigest = hex(required(child).digest);
	const events: ProofEvent[] = [];
	const previous: unknown = Reflect.get(globalThis, "__warmProofEvent");
	Reflect.set(globalThis, "__warmProofEvent", (event: ProofEvent) => {
		events.push(event);
		if (typeof previous === "function") Reflect.apply(previous, undefined, [event]);
	});
	const until = async <T>(find: () => T | undefined, timeoutMs: number, what: string): Promise<T> => {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const found = find();
			if (found !== undefined) return found;
			if (Date.now() > deadline) throw new TypeError(`LULL_WAKE_TIMEOUT_${what}`);
			await new Promise((resolve) => setTimeout(resolve, 2));
		}
	};
	try {
		recipient.inject([required(child)], 1);
		// The child is authenticated and held in pending ingress for its missing parent.
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(recipient.hasAccepted(childDigest), "the child waits for its parent").toBe(false);
		const deferred = await recipient.room.maintainRecoveryPool();
		expect(deferred, "the lull step finds the orphan at its boundary").toEqual({ kind: "deferred", reason: "busy" });
		const steps = events.filter((event) => event.kind === "recipient-lull-step");
		expect(
			steps.map((event) => event.answer),
			"one step ran and deferred"
		).toEqual(["start", "deferred"]);
		const from = events.length;
		await recipient.receive([required(parent)], childDigest);
		const drained = performance.now();
		const retried = await until(
			() => events.slice(from).find((event) => event.kind === "recipient-lull-step" && event.answer === "start"),
			10_000,
			"RETRIED_STEP"
		);
		expect(
			required(retried.at) - drained,
			`the retried lull step starts within ${LULL_WAKE_BOUND_MS} ms of the orphan draining, not after the retry timer`
		).toBeLessThan(LULL_WAKE_BOUND_MS);
		const settle = await until(
			() =>
				events
					.slice(from)
					.find((event) => event.kind === "recipient-lull-turnover-settle" && event.epoch === epoch + 1),
			120_000,
			"SETTLE"
		);
		expect(settle.settled, "the woken lull settles its turnover").toBe(true);
		expect(recipient.room.projection().state).toEqual(creator.room.projection().state);
	} finally {
		Reflect.set(globalThis, "__warmProofEvent", previous);
	}
}, 900_000);

// Decision row 198 (the recipient side of row 118): a move received during a recipient lull step waits for
// that step only. The transport hands the plane one received move at a time, the next only when the prior
// one's job settles, so the lull's next step must wait until the moves received during the previous one are
// all admitted; admitted at once, it entered ahead of the moves still waiting in the transport and each of
// them waited one more step (measured before the fix: 3 moves gossiped mid step 1 waited 1, 2 and 2 steps).
// Model: packages/node/formal/recipient-lull-received-wait.qnt.
// The shared scenario module is also loaded under four rollovers (recipient-lull-reopen-four-epochs): the lull
// this scenario needs (two steps, at the fifth rollover) is the five-rollover one.
const gossipedDuringStep =
	"moves gossiped during a recipient lull step are all admitted before the lull admits its next step";
it.skipIf(EPOCHS !== 5)(gossipedDuringStep, { timeout: 900_000 }, async () => {
	const ROWS = 3;
	const fixture = await lullFixture();
	const creator = await fixture.open("creator", fixture.creator);
	const recipient = await fixture.open("observer", fixture.observer, { receiveOnly: true });
	for (let epoch = 0; epoch < EPOCHS - 1; epoch++) await rollover(fixture, creator, recipient, epoch);
	const epoch = EPOCHS - 1;
	await creator.room.issue(paint(`paint-${epoch}-a`, [1, 2, 3]));
	await creator.room.issue(paint(`paint-${epoch}-b`, [3, 2, 1]));
	await deliverEpoch(fixture, recipient, epoch);
	expect(await creator.room.sealEpoch()).toMatchObject({ ok: true, epoch, successorEpoch: epoch + 1 });
	await creator.room.adoptCreatorSuccessor();
	const transfer = await delivery(fixture, creator);
	Reflect.set(recipient.networkNode, "createSnapshotChunkProtocolHost", () => transfer.port);
	await recipient.room.installCreatorSuccessor({ offer: transfer.offer, peers: transfer.peers });
	await creator.room.maintainRecoveryPool();
	for (let index = 0; index < ROWS; index++) await creator.room.issue(paint(`gossiped-${index}`, [index, 1, 1]));
	const rows = (await fixture.issued()).slice(-ROWS).map((row) => row.envelope);
	const digests = rows.map((envelope) => hex(envelope.digest));
	// Each step as the lull admits it: whether the moves were already gossiped, and how many were not yet admitted.
	const steps: { injected: boolean; unadmitted: number }[] = [];
	let running = false;
	let injectedDuringStep: boolean | undefined;
	Reflect.set(globalThis, "__warmProofEvent", (event: { kind?: string; reason?: string; answer?: string }) => {
		if (event.kind !== "lull-step" || event.reason !== "recipient-turnover") return;
		running = event.answer === "admit";
		if (event.answer !== "admit") return;
		steps.push({
			injected: injectedDuringStep !== undefined,
			unadmitted: digests.filter((digest) => !recipient.hasAccepted(digest)).length,
		});
		// The moves are gossiped 20 ms into the lull's first step, in one burst.
		if (steps.length === 1)
			setTimeout(() => {
				injectedDuringStep = running;
				recipient.inject(rows, 1);
			}, 20);
	});
	try {
		expect(await recipient.room.maintainRecoveryPool()).toEqual({ kind: "maintained" });
		const deadline = performance.now() + 30_000;
		while (digests.some((digest) => !recipient.hasAccepted(digest)) && performance.now() < deadline)
			await new Promise((resolve) => setTimeout(resolve, 5));
	} finally {
		Reflect.deleteProperty(globalThis, "__warmProofEvent");
	}
	expect(injectedDuringStep, "the moves were gossiped while the lull's first step ran").toBe(true);
	const later = steps.filter((step) => step.injected);
	expect(later.length, `the lull ran a step after the moves arrived: ${JSON.stringify(steps)}`).toBeGreaterThan(0);
	expect(
		later.map((step) => step.unadmitted),
		"every move gossiped during a step is admitted before the lull admits its next step"
	).toEqual(later.map(() => 0));
	expect(digests.every((digest) => recipient.hasAccepted(digest))).toBe(true);
	expect(recipient.room.projection().state).toEqual(creator.room.projection().state);
});
