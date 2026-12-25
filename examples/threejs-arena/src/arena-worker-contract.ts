/**
 * Light room-worker contract shared by the Arena page and its dedicated worker.
 * Contains no node, room, or Three.js imports.
 */
import type { HostMigrationState } from "@ts-drp/example-v3-room";
import { call, defineRoomWorkerContract, latest } from "@ts-drp/room-worker";

import type { ArenaCellInput } from "./arena-blocks";
import type { ArenaSnapshot } from "./arena-room";

export const ARENA_WORKER_CONTRACT = defineRoomWorkerContract({
	name: "ts-drp/threejs-arena",
	version: 1,
	commands: {
		create: call(),
		join: call(),
		placeCell: call(),
		triggerRollover: call(),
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

export interface ArenaWorkerInit {
	readonly seed: string;
}

export interface ArenaWorkerNetwork {
	readonly peerId: string;
	readonly peers: readonly string[];
	readonly dialable: boolean;
	/** What to say while no direct connection to the other players can be made. */
	readonly directNotice: string | null;
}

export type ArenaWorkerSessionSnapshot = Readonly<{ readonly peerId: string }> & Readonly<Record<string, unknown>>;

export interface ArenaWorkerReady {
	readonly peerId: string;
	readonly snapshot: ArenaSnapshot;
	readonly session: ArenaWorkerSessionSnapshot;
}

export interface ArenaWorkerCommands {
	[name: string]: (...args: never[]) => unknown;
	create(memberEnrollments: string | readonly string[]): Promise<ArenaSnapshot>;
	join(invite: string): Promise<ArenaSnapshot>;
	placeCell(input: ArenaCellInput): Promise<Readonly<{ readonly issueMs: number }>>;
	triggerRollover(): Promise<Readonly<{ readonly epoch: number; readonly rolloverMs: number }>>;
	hostMigrationBackup(targetPeerId?: string): Promise<HostMigrationState>;
	hostMigrationQuorum2of3(targetPeerIds?: readonly string[]): Promise<HostMigrationState>;
	hostMigrationBft3of4(targetPeerIds?: readonly string[]): Promise<HostMigrationState>;
	hostMigrationHandoff(targetPeerId?: string): Promise<HostMigrationState>;
	hostMigrationSeal(): Promise<HostMigrationState>;
	snapshot(): ArenaSnapshot;
	close(): Promise<void>;
	stop(): Promise<void>;
	session(): ArenaWorkerSessionSnapshot;
}
