/* eslint-disable @typescript-eslint/explicit-function-return-type -- Transparent fixture inference preserves the native capability signatures. */
import { decodeCanonical } from "@ts-drp/canonical";
import {
	archiveManifestToColdJoinPin,
	createArchiveStorageSegmentProvider,
	createVerifiedArchivePageSource,
	fetchVerifiedArchiveContentPage,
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
	capacity: Parameters<typeof createNodeArchiveStorage>[0]["capacity"] = CAPACITY
) =>
	createNodeArchiveStorage({
		filename: archiveFile(directory),
		initialization: existsSync(archiveFile(directory)) ? "reopen" : "create",
		objectId: scope.objectId,
		pinnedGenesisAnchorDigest: scope.pinnedGenesisAnchorDigest,
		capacity,
	});

/** Every message in the archive, each page verified against the archive's own Merkle root. */
export async function archivedMessages(store: Store, objectId: string, limits: typeof LIMITS = LIMITS) {
	const provider = createArchiveStorageSegmentProvider({ store, objectId, limits, readEpoch: () => 0 });
	const manifest = await provider.getManifest({ objectId });
	if (manifest === null) throw new TypeError("archive manifest is unavailable");
	const pin = archiveManifestToColdJoinPin(manifest);
	const messages: string[] = [];
	const epochs = new Set<number>();
	let next = 0;
	for (let leafIndex = 0; leafIndex < manifest.archiveIndexSize; leafIndex++) {
		const read = await fetchVerifiedArchiveContentPage({
			pin,
			leafIndex,
			limits,
			source: createVerifiedArchivePageSource(provider),
		});
		if (!read.ok) throw new TypeError(`archive leaf ${leafIndex}: ${read.code} ${read.detail}`);
		for (const row of read.page.records) {
			expect(row.ordinal, "the archive has no gap").toBe(next++);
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
	return { messages: messages.sort(), epochs: [...epochs].sort((left, right) => left - right) };
}

/** A room's archive policy where it differs from the shipped one. */
export interface ArchivePolicy {
	readonly limits?: typeof LIMITS;
	readonly schemaVersion?: 1 | 2;
	readonly capacity?: Parameters<typeof createNodeArchiveStorage>[0]["capacity"];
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
		wrap?(store: Store): Store;
		event?(event: Readonly<Record<string, unknown>>): void;
		chatText?: Parameters<typeof openRole>[2]["chatText"];
	}> = {},
	policy: ArchivePolicy & Pick<LongRoomOptions, "chatFormat"> = {}
) {
	const reopen = existsSync(join(directory, "creator-external-floor.sqlite"));
	const storage = () =>
		createNodeV3RoomStorageHost({ directory, initialization: () => (reopen ? "reopen" : "create") });
	const track = { rooms: new Set<never>(), heads: new Set<never>(), ports: new Set<never>() };
	const previous = Reflect.get(globalThis, "__warmProofEvent") as unknown;
	Reflect.set(globalThis, "__warmProofEvent", (event: Readonly<Record<string, unknown>>) => hooks.event?.(event));
	let scope: Scope | undefined;
	const role = await openRole(
		{
			app: "chat",
			...(policy.chatFormat === undefined ? {} : { chatFormat: policy.chatFormat }),
			host: "node",
			recipient: "receive-only",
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
			track,
			scheduledLull: false,
			...(hooks.chatText === undefined ? {} : { chatText: hooks.chatText }),
			openCreatorArchive: (input) => {
				scope = input;
				const store = openNodeArchive(directory, input, policy.capacity);
				return Promise.resolve({
					store: hooks.wrap?.(store) ?? store,
					limits: policy.limits ?? LIMITS,
					schemaVersion: policy.schemaVersion ?? 2,
				});
			},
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
	const store = openNodeArchive(directory, scope, policy.capacity);
	try {
		return await archivedMessages(store, scope.objectId, policy.limits);
	} finally {
		await store.close();
	}
}
