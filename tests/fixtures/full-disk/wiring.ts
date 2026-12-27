/* eslint-disable @typescript-eslint/explicit-function-return-type -- Transparent fixture inference preserves the native capability signatures. */
import type { V3RoomAcceptedVertex, V3RoomSession } from "../../../examples/v3-room/src/index.js";

/** What the tests reach behind the apps, by author: the storage of each device and its open room session. */
export interface Wiring {
	readonly hosts: Map<string, unknown>;
	readonly sessions: Map<string, V3RoomSession>;
	/** Every signed row any device admitted: author/epoch/sequence, and the digest first seen there. */
	readonly rows: Map<string, string>;
	readonly equivocations: string[];
}

type OpenRoom = (input: Record<string, unknown>) => Promise<V3RoomSession>;

/**
 * The shared room library with each device's own native storage.
 * @param actual - The library.
 * @param wiring - The test's registry.
 * @returns The library to mock it with.
 */
export function wiredRoomLibrary<T extends object>(actual: T, wiring: Wiring): T {
	const open = Reflect.get(actual, "createV3RoomSession") as OpenRoom;
	return {
		...actual,
		createV3RoomSession: async ({ storageBackend: _browser, ...input }: Record<string, unknown>) => {
			const author = String(input.author);
			const accepted = input.onAcceptedVertex as ((vertex: V3RoomAcceptedVertex) => void) | undefined;
			const session = await open({
				...input,
				storageHost: wiring.hosts.get(author),
				onAcceptedVertex: (vertex: V3RoomAcceptedVertex) => {
					const at = `${vertex.author}/${vertex.epoch}/${vertex.authorSequence}`;
					const digest = Buffer.from(vertex.digest).toString("hex");
					const first = wiring.rows.get(at);
					if (first !== undefined && first !== digest) wiring.equivocations.push(at);
					wiring.rows.set(at, first ?? digest);
					accepted?.(vertex);
				},
			});
			wiring.sessions.set(author, session);
			return session;
		},
	};
}
