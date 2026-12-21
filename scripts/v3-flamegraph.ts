import { ed25519 } from "@noble/curves/ed25519.js";
import { encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { CausalityIndex, type EpochVertex, linearizeEpoch } from "@ts-drp/compaction";
import { writeFileSync } from "node:fs";
import { Session } from "node:inspector/promises";

import { verifyReceivedVertex } from "../packages/protocol-v3/src/index.js";
import { VERTEX_DOMAIN, VERTEX_SUITE_ID } from "../packages/protocol-v3/src/internal/vertex-digest.js";

const [mode, output] = process.argv.slice(process.argv[2] === "--" ? 3 : 2);
if (!["growth", "merge"].includes(mode) || !output?.endsWith(".cpuprofile")) {
	throw new Error("Usage: flamegraph [growth|merge] output.cpuprofile");
}

function workload(writers: number, count: number): void {
	const objectId = `creator:${"a".repeat(32)}`;
	const anchor = "a".repeat(64);
	const vertices = new Map<string, EpochVertex>([
		[
			anchor,
			{
				kind: "drp-epoch-anchor",
				hash: anchor,
				dependencies: [],
				epoch: 0,
				objectId,
			},
		],
	]);
	const index = new CausalityIndex(vertices);
	const keys = Array.from({ length: writers }, (_, i) => {
		const secret = new Uint8Array(32).fill(i + 1);
		const bytes = ed25519.getPublicKey(secret);
		return { secret, bytes, author: Buffer.from(bytes).toString("hex") };
	});
	// Concurrent writers build on the previous round's shared frontier.
	let dependencies = [anchor];
	for (let round = 0; round < count; round++) {
		const next: string[] = [];
		for (const key of keys) {
			const vertex = {
				kind: "drp-vertex" as const,
				objectId,
				anchor,
				epoch: 0,
				dependencies,
				operation: { action: "add", value: 1 },
				author: key.author,
				authorSequence: round,
				logicalTime: round + 1,
				protocolMajor: 3,
			};
			const bytes = encodeCanonical(vertex);
			const signature = ed25519.sign(hashDomain(VERTEX_DOMAIN, bytes), key.secret);
			const result = verifyReceivedVertex({
				domain: VERTEX_DOMAIN,
				suiteId: VERTEX_SUITE_ID,
				expectedAnchor: anchor,
				receivedCanonicalPreimageBytes: bytes,
				signature,
				resolveAuthorPublicKey: (author) => (author === key.author ? { format: "raw", bytes: key.bytes } : undefined),
			});
			if (!result.accepted || !result.digest) throw new Error("Vertex verification failed");
			const hash = Buffer.from(result.digest).toString("hex");
			const entry = { ...vertex, hash };
			if (index.append(hash, entry)) throw new Error("Epoch full");
			vertices.set(hash, entry);
			next.push(hash);
		}
		dependencies = next.sort();
	}
	const ordered = linearizeEpoch({ vertices, anchorHash: anchor });
	if (ordered.length !== count * writers) throw new Error("Incomplete epoch");
}

const session = new Session();
session.connect();
try {
	await session.post("Profiler.enable");
	await session.post("Profiler.start");
	if (mode === "growth") workload(1, 1000);
	else workload(2, 500);
	const { profile } = await session.post("Profiler.stop");
	if (!profile.samples?.length) throw new Error("No CPU samples collected");
	writeFileSync(output, JSON.stringify(profile));
} finally {
	session.disconnect();
}
