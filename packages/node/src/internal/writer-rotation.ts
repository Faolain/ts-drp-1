import { type AuthorRotation, verifyAuthorRotation } from "@ts-drp/keychain/rotation";
import type { LatchedAclSnapshot } from "@ts-drp/protocol-v3/latched-acl";

import type { V3RoomSession } from "../v3-room.js";

export type WriterChange =
	| Readonly<{ kind: "rotate"; rotation: AuthorRotation }>
	| Readonly<{ kind: "compromise"; author: string }>;

// Bind only these local requests through the asynchronous admission queue.
// The on-wire ACL operation must retain its exact closed shape.
const epochs = new WeakMap<object, number>();
export function writerChangeEpoch(operation: object): number | undefined {
	return epochs.get(operation);
}

/** Stage signed ACL controls. Only an installed successor changes admission. */
export function writerChangeHandler(
	room: () => Pick<V3RoomSession, "previewLatchedAcl" | "issue">,
	admin: string,
	objectId: string
): (change: WriterChange) => Promise<void> {
	let busy = false;
	return async (change) => {
		if (busy) throw new Error("writer change in progress");
		busy = true;
		try {
			const session = room();
			const { current } = session.previewLatchedAcl() as { current: LatchedAclSnapshot };
			const kind = change.kind;
			if (kind !== "rotate" && kind !== "compromise") throw new TypeError("invalid writer change");
			const rotation = kind === "rotate" ? Object.freeze({ ...change.rotation }) : undefined;
			const author = kind === "compromise" ? change.author : rotation?.oldPublicKey;
			const target = current.members.find((m) => m.author === author);
			if (
				current.permissionless ||
				current.objectId !== objectId ||
				!current.members.some((m) => m.author === admin && m.groups.includes("admin")) ||
				!target?.groups.includes("writer") ||
				target.groups.length !== 1
			)
				throw new Error("requires admin and dedicated permissioned writer");
			if (
				rotation &&
				(!(await verifyAuthorRotation(rotation, current)) ||
					current.members.some((m) => m.author === rotation.newPublicKey))
			)
				throw new Error("invalid writer rotation");
			const check = (removed: boolean, granted: boolean): void => {
				const preview = session.previewLatchedAcl() as { current: LatchedAclSnapshot; next: LatchedAclSnapshot };
				const writer = (id: string): boolean =>
					preview.next.members.some((m) => m.author === id && m.groups.includes("writer"));
				if (
					preview.current.objectId !== objectId ||
					preview.current.epoch !== current.epoch ||
					writer(target.author) === removed ||
					(rotation && writer(rotation.newPublicKey) !== granted)
				)
					throw new Error("stale or conflicting writer change");
			};
			const issue = (kind: "grant" | "revoke", id: string): Promise<void> => {
				const control = Object.freeze({ action: "acl", group: "writer", kind, target: id });
				epochs.set(control, current.epoch);
				return session.issue(control);
			};
			check(false, false);
			await issue("revoke", target.author);
			check(true, false);
			if (rotation) {
				await issue("grant", rotation.newPublicKey);
				check(true, true);
			}
		} finally {
			busy = false;
		}
	};
}
