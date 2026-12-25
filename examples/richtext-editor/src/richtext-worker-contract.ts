/**
 * Light room-worker contract shared by the Rich-Text Editor page and its dedicated worker.
 */
import type { HostMigrationState } from "@ts-drp/example-v3-room";
import { call, defineRoomWorkerContract, latest } from "@ts-drp/room-worker";

import type { ArchivedEpochReadResult } from "./richtext-archive";
import type { RichTextLocalEditInput, RichTextRoomSnapshot } from "./richtext-room";

export const RICHTEXT_WORKER_CONTRACT = defineRoomWorkerContract({
	name: "ts-drp/richtext-editor",
	version: 1,
	commands: {
		create: call(),
		join: call(),
		applyEdit: call(),
		flush: call(),
		triggerRollover: call(),
		readArchivedEpoch: call(),
		eraseArchivedEpoch: call(),
		hostMigrationBackup: call(),
		hostMigrationQuorum2of3: call(),
		hostMigrationBft3of4: call(),
		hostMigrationHandoff: call(),
		hostMigrationSeal: call(),
		snapshot: call(),
		close: call(),
		stop: call(),
		session: call(),
	},
	streams: {
		projection: latest(),
		network: latest(),
	},
	hooks: [],
});

export interface RichTextWorkerInit {
	readonly seed: string;
}

export interface RichTextWorkerNetwork {
	readonly peerId: string;
	readonly peers: readonly string[];
	readonly dialable: boolean;
	/** What to say while no direct connection to the other players can be made. */
	readonly directNotice: string | null;
}

export type RichTextWorkerSessionSnapshot = Readonly<{ readonly peerId: string }> & Readonly<Record<string, unknown>>;

export interface RichTextWorkerReady {
	readonly peerId: string;
	readonly snapshot: RichTextRoomSnapshot;
	readonly session: RichTextWorkerSessionSnapshot;
}

export interface RichTextWorkerCommands {
	[name: string]: (...args: never[]) => unknown;
	create(memberEnrollments: string | readonly string[]): Promise<RichTextRoomSnapshot>;
	join(invite: string): Promise<RichTextRoomSnapshot>;
	applyEdit(edit: RichTextLocalEditInput): Promise<Readonly<{ readonly issueMs: number; readonly opCount: number }>>;
	flush(): Promise<void>;
	triggerRollover(): Promise<
		Readonly<{
			readonly epoch: number;
			readonly rolloverMs: number;
			readonly tombstonesBefore: number;
			readonly tombstonesAfter: number;
		}>
	>;
	readArchivedEpoch(epoch: number): Promise<ArchivedEpochReadResult>;
	eraseArchivedEpoch(
		epoch: number
	): Promise<Readonly<{ readonly erasedCount: number; readonly erasedAtMs: number; readonly epoch: number }>>;
	hostMigrationBackup(targetPeerId?: string): Promise<HostMigrationState>;
	hostMigrationQuorum2of3(targetPeerIds?: readonly string[]): Promise<HostMigrationState>;
	hostMigrationBft3of4(targetPeerIds?: readonly string[]): Promise<HostMigrationState>;
	hostMigrationHandoff(targetPeerId?: string): Promise<HostMigrationState>;
	hostMigrationSeal(): Promise<HostMigrationState>;
	snapshot(): RichTextRoomSnapshot;
	close(): Promise<void>;
	stop(): Promise<void>;
	session(): RichTextWorkerSessionSnapshot;
}
