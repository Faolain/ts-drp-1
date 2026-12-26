/* eslint-disable @typescript-eslint/explicit-function-return-type -- Transparent fixture inference preserves the native capability signatures. */
import { decodeCanonical } from "@ts-drp/canonical";
import {
	archiveManifestToColdJoinPin,
	createArchiveStorageSegmentProvider,
	createVerifiedArchivePageSource,
	fetchVerifiedArchiveContentPage,
	type V3RoomSession,
} from "@ts-drp/node/v3-room";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";

import { openRole } from "./long-room-core.js";
import type { LongRoomOptions } from "./long-room-driver.js";
import { createNodeArchiveStorage } from "../../../packages/storage-node/src/archive.js";
import { createNodeRoomHeadAuthority } from "../../../packages/storage-node/src/room-head.js";
import { createNodeV3RoomStorageHost } from "../../../packages/storage-node/src/v3-room-host.js";

// One Chat creator alone on SQLite with its live archive, driven step by step, and the archive read back from disk.

/** The shipped Chat page's own policy (openChatCreatorArchive, CHAT_ARCHIVE_DEFAULT_LIMITS). */
export const CAPACITY = Object.freeze({
	maxArtifactBytes: 1_048_576,
	maxTotalEncodedBytes: 134_217_728,
	maxArtifacts: 65_536,
	maxAppendArtifacts: 1024,
	maxAppendEncodedBytes: 16_777_216,
	maxControlBytes: 16_384,
	maxReadPageEntries: 64,
	maxReadPageBytes: 4_194_304,
	maxReadHandles: 4,
	maxQueuedCalls: 16,
});
export const LIMITS = Object.freeze({
	maxSegmentBytes: 1_048_576,
	maxRecordsPerSegment: 4096,
	chunkBytes: 262_144,
	maxChunks: 16,
	maxSegments: 64,
});
export type Scope = Readonly<{ databaseName: string; objectId: string; pinnedGenesisAnchorDigest: string }>;
export type Store = ReturnType<typeof createNodeArchiveStorage>;

const scratch = new Set<string>();
const openCreators = new Set<() => Promise<void>>();
/** Joins every creator a failed case left open (its writer lock would fail the next case) and removes the files. */
export async function closeCreatorRooms(): Promise<void> {
	for (const close of openCreators) await close().catch(() => undefined);
	for (const directory of scratch) rmSync(directory, { recursive: true, force: true });
	scratch.clear();
}

const archiveFile = (directory: string) => join(directory, "creator-archive.sqlite");
export const openNodeArchive = (
	directory: string,
	scope: Omit<Scope, "databaseName">,
	capacity: Parameters<typeof createNodeArchiveStorage>[0]["capacity"] = CAPACITY,
	whenFull?: "refuse" | "delete-oldest"
) =>
	createNodeArchiveStorage({
		filename: archiveFile(directory),
		initialization: existsSync(archiveFile(directory)) ? "reopen" : "create",
		objectId: scope.objectId,
		pinnedGenesisAnchorDigest: scope.pinnedGenesisAnchorDigest,
		capacity,
		...(whenFull === undefined ? {} : { whenFull }),
	});

/**
 * Every message the archive keeps, each page verified against the archive's own Merkle root. A page it deleted on
 * purpose must say exactly that.
 */
export async function archivedMessages(store: Store, objectId: string, limits: typeof LIMITS = LIMITS) {
	const provider = createArchiveStorageSegmentProvider({ store, objectId, limits, readEpoch: () => 0 });
	const manifest = await provider.getManifest({ objectId });
	if (manifest === null) throw new TypeError("archive manifest is unavailable");
	const pin = archiveManifestToColdJoinPin(manifest);
	const messages: string[] = [];
	const epochs = new Set<number>();
	const deleted = manifest.firstKeptLeafIndex ?? 0;
	let next = deleted === 0 ? 0 : undefined;
	for (let leafIndex = 0; leafIndex < manifest.archiveIndexSize; leafIndex++) {
		const read = await fetchVerifiedArchiveContentPage({
			pin,
			leafIndex,
			limits,
			source: createVerifiedArchivePageSource(provider),
		});
		if (leafIndex < deleted) {
			expect(read).toMatchObject({ ok: false, code: "ARCHIVE_NO_LONGER_KEPT" });
			continue;
		}
		if (!read.ok) throw new TypeError(`archive leaf ${leafIndex}: ${read.code} ${read.detail}`);
		for (const row of read.page.records) {
			expect(row.ordinal, "the archive has no gap").toBe((next ??= row.ordinal));
			next++;
			const vertex = decodeCanonical(row.exactCanonicalPreimageBytes) as { epoch: number };
			epochs.add(vertex.epoch);
			messages.push(
				...(Buffer.from(row.exactCanonicalPreimageBytes)
					.toString("latin1")
					.match(/m-\d+-\d+-\d+/gu) ?? [])
			);
		}
	}
	expect(next).toBe(manifest.lastArchivedOrdinal + 1);
	return { messages: messages.sort(), epochs: [...epochs].sort((left, right) => left - right), deleted };
}

/** A room's archive policy where it differs from the shipped one. */
export interface ArchivePolicy {
	readonly limits?: typeof LIMITS;
	readonly schemaVersion?: 1 | 2;
	readonly capacity?: Parameters<typeof createNodeArchiveStorage>[0]["capacity"];
	/** What the archive does when it is full (default: refuse). */
	readonly whenFull?: "refuse" | "delete-oldest";
}

/** Copies what a process killed now would leave: every SQLite file and its write-ahead log. */
export function preserveArchive(directory: string): string {
	const target = mkdtempSync(join(tmpdir(), "chat-archive-image-"));
	scratch.add(target);
	for (const name of readdirSync(directory))
		if (name.endsWith(".sqlite") || name.endsWith("-wal")) copyFileSync(join(directory, name), join(target, name));
	return target;
}

/** One creator alone on SQLite, driven step by step. */
export async function creatorRoom(
	directory: string,
	hooks: Readonly<{
		/** Another archive store than the SQLite one. */
		archive?(scope: Scope): Promise<Store>;
		wrap?(store: Store): Store;
		event?(event: Readonly<Record<string, unknown>>): void;
		chatText?: Parameters<typeof openRole>[2]["chatText"];
	}> = {},
	policy: ArchivePolicy &
		Pick<LongRoomOptions, "chatFormat"> & {
			/** Opens the room without any archive (a control run). */
			readonly noArchive?: boolean;
			/** Enrols a second author; its rows are pushed in by hand (openMember). */
			readonly writer?: boolean;
		} = {}
) {
	const reopen = existsSync(join(directory, "creator-external-floor.sqlite"));
	const storage = () =>
		createNodeV3RoomStorageHost({ directory, initialization: () => (reopen ? "reopen" : "create") });
	const track = { rooms: new Set<unknown>(), heads: new Set<never>(), ports: new Set<never>() };
	const previous = Reflect.get(globalThis, "__warmProofEvent") as unknown;
	Reflect.set(globalThis, "__warmProofEvent", (event: Readonly<Record<string, unknown>>) => hooks.event?.(event));
	let scope: Scope | undefined;
	const role = await openRole(
		{
			app: "chat",
			...(policy.chatFormat === undefined ? {} : { chatFormat: policy.chatFormat }),
			host: "node",
			recipient: policy.writer === true ? "writer" : "receive-only",
			bound: "shipped",
			epochs: 0,
			moves: 0,
			lullMoves: 0,
		},
		0,
		{
			host: { storageHost: storage(), observe: storage() as never, census: () => Promise.resolve({}) },
			unique: "chat-archive-background-cleanup",
			openFloor: (name) =>
				createNodeRoomHeadAuthority({
					filename: join(directory, `${name}-external-floor.sqlite`),
					initialization: { kind: reopen ? "reopen" : "create" },
				}),
			track: track as never,
			scheduledLull: false,
			...(hooks.chatText === undefined ? {} : { chatText: hooks.chatText }),
			...(policy.noArchive === true
				? {}
				: {
						openCreatorArchive: async (input: Scope) => {
							scope = input;
							const store =
								(await hooks.archive?.(input)) ?? openNodeArchive(directory, input, policy.capacity, policy.whenFull);
							return {
								store: hooks.wrap?.(store) ?? store,
								limits: policy.limits ?? LIMITS,
								schemaVersion: policy.schemaVersion ?? (2 as const),
							};
						},
					}),
		}
	);
	const close = async () => {
		openCreators.delete(close);
		await role.close();
		Reflect.set(globalThis, "__warmProofEvent", previous);
	};
	openCreators.add(close);
	return {
		role,
		/** The session itself, for a rollover policy or a delivery to drive. */
		room: [...track.rooms][0] as V3RoomSession,
		close,
		scope: () => {
			if (scope === undefined) throw new TypeError("the creator never opened its archive");
			return scope;
		},
	};
}
export const directoryFor = (label: string) => {
	const directory = mkdtempSync(join(tmpdir(), `chat-archive-${label}-`));
	scratch.add(directory);
	return directory;
};
export type Role = Awaited<ReturnType<typeof creatorRoom>>["role"];
export async function rollover(role: Role, epoch: number) {
	await role.issue(epoch, 0);
	await role.issue(epoch, 1);
	await role.seal(epoch);
	await role.adopt();
}
/** The archive, reopened from disk after its room closed. */
export async function readArchive(directory: string, scope: Scope, policy: ArchivePolicy = {}) {
	const store = openNodeArchive(directory, scope, policy.capacity, policy.whenFull);
	try {
		return await archivedMessages(store, scope.objectId, policy.limits);
	} finally {
		await store.close();
	}
}

/** The second author of a `writer` room, on its own files, never connected: its rows are handed over by hand. */
export async function openMember(directory: string) {
	const storage = () => createNodeV3RoomStorageHost({ directory, initialization: () => "create" });
	const track = { rooms: new Set<unknown>(), heads: new Set<never>(), ports: new Set<never>() };
	const role = await openRole(
		{
			app: "chat",
			chatFormat: "v7",
			host: "node",
			recipient: "writer",
			bound: "shipped",
			epochs: 0,
			moves: 0,
			lullMoves: 0,
		},
		1,
		{
			host: { storageHost: storage(), observe: storage() as never, census: () => Promise.resolve({}) },
			unique: "chat-archive-background-cleanup",
			openFloor: (name) =>
				createNodeRoomHeadAuthority({
					filename: join(directory, `${name}-external-floor.sqlite`),
					initialization: { kind: "create" },
				}),
			track: track as never,
			scheduledLull: false,
		}
	);
	const close = async () => {
		openCreators.delete(close);
		await role.close();
	};
	openCreators.add(close);
	return { role, room: [...track.rooms][0] as V3RoomSession, close };
}
