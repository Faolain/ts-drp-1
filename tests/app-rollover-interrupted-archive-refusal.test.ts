import { expect, it } from "vitest";

import { createV3RoomRolloverPolicy } from "../examples/v3-room/src/rollover.js";

type Policy = ReturnType<typeof createV3RoomRolloverPolicy>;
type Room = Parameters<Policy["bind"]>[0];

// A Chat creator that reloads its page inside a rollover reopens with an archive that already holds the
// epoch the room still has to close. The room then refuses every move with "archive admission
// predecessor differs ..." until that close is finished. The page showed the error and lost the
// message, and members' messages waited, until the idle rollover came 15 s later.
const REFUSAL = "archive admission predecessor differs from the authenticated complete history";

/**
 * A creator's room that refuses moves until its interrupted close is finished.
 * @returns The room, the moves it accepted and its epoch.
 */
function interruptedRoom(): { room: Room; accepted: unknown[]; epoch(): number } {
	let epoch = 4;
	const accepted: unknown[] = [];
	const room = {
		authority: (): { epoch: number } => ({ epoch }),
		issue: (operation: Readonly<Record<string, unknown>>): Promise<void> => {
			if (epoch === 4) return Promise.reject(new TypeError(`v3 room issue failed: issuance-rejected: ${REFUSAL}`));
			accepted.push(operation.id);
			return Promise.resolve();
		},
		sealEpoch: (): Promise<object> => Promise.resolve({ epoch: 4, successorEpoch: 5 }),
		adoptCreatorSuccessor: (): Promise<void> => {
			epoch = 5;
			return Promise.resolve();
		},
		exportCreatorSuccessor: (): Promise<object> => Promise.resolve({}),
	};
	return { room: room as unknown as Room, accepted, epoch: () => epoch };
}

const creatorPolicy = (): Policy =>
	createV3RoomRolloverPolicy({ role: "creator", budget: { movesPerAuthor: 100, idleMs: 60_000 } });

it("a creator that reopened inside a rollover finishes it for its first move, which is then accepted", async () => {
	const { room, accepted } = interruptedRoom();
	const policy = creatorPolicy();
	policy.bind(room);
	try {
		await policy.issue({ action: "message", id: "after-reload" });
		expect(accepted).toEqual(["after-reload"]);
	} finally {
		policy.close();
	}
});

it("a member's move refused for the same reason makes the creator finish the rollover", async () => {
	const { room, epoch } = interruptedRoom();
	const policy = creatorPolicy();
	policy.bind(room);
	try {
		policy.refused(REFUSAL);
		await expect.poll(epoch).toBe(5);
	} finally {
		policy.close();
	}
});
