import { encodeCanonical } from "@ts-drp/canonical";
import type { SnapshotChunkProtocolPort, SnapshotChunkProtocolStream } from "@ts-drp/network/snapshot-transfer";
import { expect, it } from "vitest";

import { joinCreatorSuccessorServingRouter } from "../packages/node/src/internal/creator-successor-serving.js";

// A network node keeps one server per protocol. A creator whose zone moved has two rooms open on it, the
// old zone and the new one, and members of both ask it for a successor.
type Handler = (stream: SnapshotChunkProtocolStream) => Promise<void>;
function networkNode(): Readonly<{ port(): SnapshotChunkProtocolPort; request(manifest: string): Promise<string> }> {
	let server: Handler | undefined;
	return {
		port: () => ({
			localPeerId: "creator",
			connectedPeers: () => [],
			open: () => Promise.reject(new Error("unused")),
			serve: (handler: Handler) => {
				if (server !== undefined) throw new TypeError("snapshot protocol server is unavailable");
				server = handler;
				return () => {
					if (server === handler) server = undefined;
				};
			},
			close: () => Promise.resolve(),
		}),
		request: async (manifestDigest: string): Promise<string> => {
			let answer = "no answer";
			const refuse = (reason?: Error): void => {
				answer = `refused: ${reason?.message}`;
			};
			if (server === undefined) return "no server";
			await server({
				peerId: "member",
				abort: refuse,
				close: () => Promise.resolve(),
				read: () => Promise.resolve(encodeCanonical({ manifestDigest })),
				write: (bytes: Uint8Array) => {
					answer = new TextDecoder().decode(bytes);
					return Promise.resolve();
				},
			});
			return answer;
		},
	};
}
const answering =
	(name: string): Handler =>
	(stream) =>
		stream.write(new TextEncoder().encode(name), { signal: new AbortController().signal });

it("two rooms of one node serve their successors at once, and closing one leaves the other", async () => {
	const node = networkNode();
	const oldZone = joinCreatorSuccessorServingRouter(node);
	const newZone = joinCreatorSuccessorServingRouter(node);
	await Promise.all([oldZone.attach(node.port()), newZone.attach(node.port())]);
	oldZone.port("old").serve(answering("old zone"));
	oldZone.setCurrent("old");
	newZone.port("new").serve(answering("new zone"));
	newZone.setCurrent("new");
	expect(await node.request("old")).toBe("old zone");
	expect(await node.request("new")).toBe("new zone");
	expect(await node.request("unknown")).toBe("new zone");

	await newZone.port("new").close();
	await newZone.close();
	expect(await node.request("old")).toBe("old zone");
	expect(await node.request("unknown")).toBe("old zone");
	await expect(newZone.attach(node.port())).rejects.toThrow("creator successor serving is closed");

	await oldZone.close();
	expect(await node.request("old")).toBe("no server");
	// The room that opens next on this node starts afresh.
	const reopened = joinCreatorSuccessorServingRouter(node);
	await reopened.attach(node.port());
	reopened.port("old").serve(answering("reopened"));
	expect(await node.request("old")).toBe("reopened");
	await reopened.close();
});
