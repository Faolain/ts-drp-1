/* eslint-disable @typescript-eslint/explicit-function-return-type -- SIGKILL child fixture. */
import { decodeCanonical } from "@ts-drp/canonical";
import { MessageType, V3Envelope, type Message } from "@ts-drp/types";

import { readinessHoldRoom } from "../track-x/readiness-hold-room.js";

// Track 2f SB10 (G28 native SIGKILL crash fixture):
// Opens a sequence-block room peer (`authorSequenceBlocks: 1`) in the parent-owned `directory`,
// issues normal write-behind `placeBlock` moves (signed in memory via `signFromBlock`, 0 pre-send
// SQLite commits!), captures the raw V3Envelope wire bytes sent before the idle flush fires, sends
// them to the parent over IPC, and pauses until the parent sends `SIGKILL`!
const [, , directory, roleArg] = process.argv;
if (!directory || (roleArg !== "creator" && roleArg !== "writer")) {
	process.stderr.write(`usage: sigkill-crash-child <directory> <creator|writer>\n`);
	process.exit(2);
}

const placeBlock = (owner: string, ordinal: number) =>
	Object.freeze({
		action: "placeBlock" as const,
		id: `${owner}-sigkill-blk-${ordinal}`,
		kind: "stone",
		x: ordinal % 16,
		y: Math.floor(ordinal / 16),
	});

function decodeMeta(message: Message): { action: string; authorSequence: number; canonicalPreimageHex: string; signatureHex: string; topic: string; wireHex: string } | undefined {
	if (message.type !== MessageType.MESSAGE_TYPE_V3_ENVELOPE) return undefined;
	try {
		const env = V3Envelope.decode(message.data);
		const pre = decodeCanonical(env.canonicalPreimage) as Record<string, unknown>;
		const op = pre.operation as Record<string, unknown> | undefined;
		if (typeof op?.action !== "string" || typeof pre.authorSequence !== "number") return undefined;
		return {
			action: op.action,
			authorSequence: pre.authorSequence,
			canonicalPreimageHex: Buffer.from(env.canonicalPreimage).toString("hex"),
			signatureHex: Buffer.from(env.signature).toString("hex"),
			topic: message.objectId,
			wireHex: Buffer.from(message.data).toString("hex"),
		};
	} catch {
		return undefined;
	}
}

async function main(): Promise<void> {
	const fixture = await readinessHoldRoom({
		directory,
		writers: 1,
		parameters: { authorSequenceBlocks: 1 } as never,
		wrapApplication: (zone) =>
			Object.freeze({
				...zone,
				writeBehindOperationActions: Object.freeze(["placeBlock"]),
			}) as typeof zone,
	});

	const peerIndex = roleArg === "creator" ? 0 : 1;
	const captured: Array<{
		action: string;
		authorSequence: number;
		canonicalPreimageHex: string;
		signatureHex: string;
		topic: string;
		wireHex: string;
	}> = [];

	const peer = await fixture.open(peerIndex, {
		onNetwork: (networkNode) => {
			const origPublish = networkNode.publishMessage.bind(networkNode);
			networkNode.publishMessage = async (topic, message) => {
				const meta = decodeMeta(message);
				if (meta !== undefined) captured.push(meta);
				return origPublish(topic, message);
			};
		},
	});

	// For Creator, bootstrap is already durably committed at seq 0 before we sign normal moves.
	// Issue 3 normal write-behind moves: move 0 reserves block [base, base+64) and signs seq base
	// in memory (UNFLUSHED!); moves 1 and 2 sign seq base+1 and base+2 in memory (0 commits!).
	// Because idle flush is 25ms+ and we issue them synchronously in a burst and immediately signal
	// the parent to SIGKILL us, none of the 3 normal moves are flushed to SQLite before death!
	for (let i = 0; i < 3; i += 1) {
		await peer.room.issue(placeBlock(roleArg, i));
	}

	const sentNormal = captured.filter((entry) => entry.action === "placeBlock");
	if (typeof process.send === "function") {
		process.send({
			kind: "unsaved-sent",
			author: fixture.identities[peerIndex]!.author,
			objectId: fixture.objectId,
			envelopes: sentNormal,
		});
	}

	// Block event loop slightly or wait cleanly for parent's SIGKILL so background idle flush cannot run.
	const deadline = Date.now() + 5_000;
	while (Date.now() < deadline) {
		// Busy-wait so neither idle timer (25ms) nor max-age timer (1000ms) can fire before SIGKILL arrives!
	}
	process.exit(99);
}

main().catch((error: unknown) => {
	process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
	process.exit(1);
});
