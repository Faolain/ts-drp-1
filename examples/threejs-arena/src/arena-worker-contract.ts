/**
 * Light room-worker contract shared by the Arena page and its dedicated worker.
 * Contains no node, room, or Three.js imports.
 */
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
	snapshot(): ArenaSnapshot;
	close(): Promise<void>;
	stop(): Promise<void>;
	session(): ArenaWorkerSessionSnapshot;
}
