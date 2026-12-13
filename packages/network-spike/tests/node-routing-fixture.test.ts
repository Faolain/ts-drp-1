import {
	AMINO_DHT_PROTOCOL,
	createNodeRouting,
	namespaceCid,
	type NodeRouting,
	type RoutingMeasurement,
	type RoutingPeer,
} from "@ts-drp/routing-node";
import { build } from "esbuild";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

import { runLocalAminoFixture, waitForProviderVisibility } from "../src/node-routing/fixture.js";
import { assertSanitizedEvidenceOutputRoot, createPublicCanaryArtifacts } from "../src/node-routing/public-evidence.js";
import { parseProbeJsonLines, type ProbeEvent } from "../src/probe/index.js";

const TEST_PEER_ID = "QmNnooDu7bfjPFoTZYxMNLWUQJyrVwtbZg5gBMjTezGAJN";

describe("Node routing spike fixtures", () => {
	it("proves local client-mode routing through the campaign evidence harness", async () => {
		const fixture = await runLocalAminoFixture();
		expect(fixture.result).toMatchObject({
			status: "success",
			value: {
				autonatAvailable: true,
				closestPeerCount: 1,
				findPeerSucceeded: true,
				observedAddressScopes: ["loopback"],
				providerVisible: true,
				routingTableSize: 1,
				transportBytesMeasured: false,
			},
		});
		expect(parseProbeJsonLines(fixture.jsonl)).toEqual(fixture.events);
		expect(fixture.jsonl).not.toMatch(/12D3Koo|Qm[1-9A-HJ-NP-Za-km-z]{40}/u);
		expect(fixture.events.filter(({ kind }) => kind === "routing-query")).toHaveLength(4);
		expect(fixture.events.filter(({ kind }) => kind === "autonat-reachability")).toContainEqual(
			expect.objectContaining({ details: { status: "private" } })
		);
		expect(fixture.events.filter(({ kind }) => kind === "identify-protocols")).toContainEqual(
			expect.objectContaining({
				details: { protocols: expect.arrayContaining([AMINO_DHT_PROTOCOL, "/ipfs/id/1.0.0"]) },
			})
		);
		const resourceSamples = fixture.events.filter(
			(event): event is Extract<ProbeEvent, { kind: "resource-sample" }> => event.kind === "resource-sample"
		);
		const initialOpenHandles = resourceSamples[0]?.details.openHandles ?? Number.POSITIVE_INFINITY;
		expect(fixture.events.at(-2)).toMatchObject({ details: { activeTimers: 0 }, kind: "resource-sample" });
		expect(resourceSamples.at(-1)?.details.openHandles).toBeLessThanOrEqual(initialOpenHandles);
		expect(fixture.events.at(-1)).toMatchObject({
			details: { reason: "completed", status: "success" },
			kind: "terminal",
		});
	}, 10_000);

	it("builds Phase 00-bound redacted public artifacts and rejects unsafe durable paths", async () => {
		const artifacts = await createPublicCanaryArtifacts({
			addressScopes: ["public"],
			closestPeerIds: [TEST_PEER_ID],
			dhtRequestBudget: 2,
			dialable: true,
			finishedAt: "2026-07-20T08:00:01.000Z",
			measurements: [measurement()],
			namespace: "drp/private-node-canary",
			reachabilityObservations: [
				{
					atMs: 1,
					autonat: "available",
					basis: "verified-address-set",
					dialable: true,
					observedAddressScopes: ["public"],
					source: "self-peer-update",
					status: "public",
				},
			],
			routingTableSize: 1,
			runId: "phase02-fixture",
			salt: new Uint8Array(32).fill(7),
			startedAt: "2026-07-20T08:00:00.000Z",
		});
		expect(artifacts.manifest.target).toBe("node");
		expect(artifacts.manifest.evidenceChecksums).toHaveProperty("node-routing-evidence.json");
		expect(artifacts.evidence.peerPseudonyms).toEqual([expect.stringMatching(/^peer_[a-f0-9]{12}$/u)]);
		expect(JSON.stringify(artifacts)).not.toContain(TEST_PEER_ID);
		expect(() => assertSanitizedEvidenceOutputRoot("../evidence")).toThrow(/must remain beneath/u);
		expect(() => assertSanitizedEvidenceOutputRoot("/tmp/evidence")).toThrow(/must remain beneath/u);
		expect(assertSanitizedEvidenceOutputRoot("specs/done/public-network-spike/evidence")).toMatch(
			/specs\/done\/public-network-spike\/evidence$/u
		);
	});

	it("polls across delayed one-way ADD_PROVIDER ingest, returns providerVisible: false when missing, and honors abort", async () => {
		const cid = await namespaceCid("drp/phase-02/delayed-fixture-provider");
		const expectedPeerId = "12D3KooWJ5w8fHqYvP6SgT4DcNeRuXMxLPrTbW1YsAqkH8u9mZ2R";
		const unrelatedPeerId = "12D3KooWUnrelatedPeerIdForMissingProviderCheck999999";

		vi.useFakeTimers();
		try {
			let delayedAttempts = 0;
			const delayedServer: Pick<NodeRouting, "findProviders"> = {
				findProviders(): AsyncIterable<RoutingPeer> {
					delayedAttempts += 1;
					if (delayedAttempts < 3) return toAsyncIterable([]);
					return toAsyncIterable([routingPeer(expectedPeerId)]);
				},
			};
			const delayedPending = waitForProviderVisibility(
				delayedServer,
				cid,
				expectedPeerId,
				new AbortController().signal,
				{ maxWaitMs: 500, pollIntervalMs: 100 }
			);
			await vi.advanceTimersByTimeAsync(200);
			const delayedResult = await delayedPending;
			expect(delayedAttempts).toBe(3);
			expect(delayedResult.providerVisible).toBe(true);
			expect(delayedResult.providers.map(({ peerId }) => peerId)).toEqual([expectedPeerId]);

			let missingAttempts = 0;
			const missingServer: Pick<NodeRouting, "findProviders"> = {
				findProviders(): AsyncIterable<RoutingPeer> {
					missingAttempts += 1;
					return toAsyncIterable([routingPeer(unrelatedPeerId)]);
				},
			};
			const missingPending = waitForProviderVisibility(
				missingServer,
				cid,
				expectedPeerId,
				new AbortController().signal,
				{ maxWaitMs: 250, pollIntervalMs: 100 }
			);
			await vi.advanceTimersByTimeAsync(250);
			const missingResult = await missingPending;
			expect(missingAttempts).toBe(4);
			expect(missingResult.providerVisible).toBe(false);
			expect(missingResult.providers.map(({ peerId }) => peerId)).toEqual([unrelatedPeerId]);

			const abortController = new AbortController();
			const abortedPending = waitForProviderVisibility(missingServer, cid, expectedPeerId, abortController.signal, {
				maxWaitMs: 5_000,
				pollIntervalMs: 100,
			});
			const rejection = expect(abortedPending).rejects.toThrow("fixture provider wait aborted");
			abortController.abort(new Error("fixture provider wait aborted"));
			await rejection;
		} finally {
			vi.useRealTimers();
		}
	});

	it("reports providerVisible: false against a real local DHT server when a CID was never provided", async () => {
		const server = await createNodeRouting({
			limits: { maxResults: 1 },
			mode: "server",
			network: "local",
		});
		try {
			const unpublishedCid = await namespaceCid("drp/phase-02/never-provided");
			const observation = await waitForProviderVisibility(
				server,
				unpublishedCid,
				TEST_PEER_ID,
				AbortSignal.timeout(3_000),
				{ maxWaitMs: 150, pollIntervalMs: 50 }
			);
			expect(observation).toEqual({ providers: [], providerVisible: false });
		} finally {
			await server.stop();
		}
	}, 10_000);
});

describe("network-spike browser bundle firewall", () => {
	it("keeps the universal entry free of Node routing", async () => {
		const packageRoot = fileURLToPath(new URL("..", import.meta.url));
		const packageJson = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as {
			exports: Record<string, unknown>;
		};
		expect(packageJson.exports["./node-routing"]).toBeUndefined();
		const bundle = await build({
			bundle: true,
			entryPoints: [`${packageRoot}/src/index.ts`],
			metafile: true,
			platform: "browser",
			external: ["node:*"],
			write: false,
		});
		const inputs = Object.keys(bundle.metafile?.inputs ?? {});
		expect(inputs.some((input) => input.includes("@libp2p+kad-dht"))).toBe(false);
		expect(inputs.some((input) => input.includes("@libp2p+tcp"))).toBe(false);
		expect(inputs.some((input) => input.includes("/routing-node/src/index.ts"))).toBe(false);
	});
});

function routingPeer(peerId: string): RoutingPeer {
	return {
		addressDecisions: [],
		addresses: [],
		inputAddressCount: 0,
		peerId,
		truncatedAddressCount: 0,
	};
}

function toAsyncIterable<Value>(values: readonly Value[]): AsyncIterable<Value> {
	return {
		[Symbol.asyncIterator](): AsyncIterator<Value> {
			let index = 0;
			return {
				next(): Promise<IteratorResult<Value>> {
					if (index >= values.length) return Promise.resolve({ done: true, value: undefined });
					const value = values[index];
					index += 1;
					return Promise.resolve({ done: false, value });
				},
			};
		},
	};
}

function measurement(): RoutingMeasurement {
	return {
		connectionCount: 1,
		cpuSystemMicros: 20,
		cpuUserMicros: 30,
		durationMs: 100,
		logicalReceivedBytes: 40,
		logicalSentBytes: 50,
		networkRequestsConsumed: 1,
		operation: "getClosestPeers",
		rssAfterBytes: 1_100,
		rssBeforeBytes: 1_000,
		transportBytes: {
			reason: "not-exposed-by-libp2p-public-api",
			status: "unavailable",
		},
	};
}
