import { generateKeyPairFromSeed } from "@libp2p/crypto/keys";
import { peerIdFromPublicKey } from "@libp2p/peer-id";
import {
	AddressPolicy,
	AdmissionPolicy,
	createCompositeRendezvousDirectory,
	createHttpRegistryEndpoint,
	createRendezvousEnsemble,
	DEFAULT_REGISTRY_LIMITS,
	FixtureRegistryEndpoint,
	RecordSigner,
	RecordValidator,
	RegistryClient,
	RegistryServer,
	type RendezvousDirectory,
	type SignedDrpRecordV1,
	type ValidatedDrpRecord,
} from "@ts-drp/rendezvous";
import { beforeAll, describe, expect, it } from "vitest";

import { address, fixtureInput, NAMESPACE, NOW, validator } from "./fixtures.js";

const INVITE = "large-room-fixture-token";
const MINUTE = 60_000;

describe("a registry room with more members than places", () => {
	let members: SignedDrpRecordV1[];

	beforeAll(async () => {
		members = await Promise.all(Array.from({ length: 600 }, (_, index) => signedMember(index)));
	}, 60_000);

	it("registers every member, keeps its bounds, and answers with a part of the room", async () => {
		const server = registryServer();
		for (const record of members) expect(await register(server, record)).toMatchObject({ accepted: true });

		expect(await placesIn(server, members)).toHaveLength(DEFAULT_REGISTRY_LIMITS.maxRecordsPerNamespace);
		expect(await lookup(server)).toHaveLength(DEFAULT_REGISTRY_LIMITS.maxResponseRecords);
	});

	it("gives different lookups different parts of the room", async () => {
		const server = registryServer();
		for (const record of members.slice(0, 256)) await register(server, record);
		const seen = new Set<string>();
		for (let reader = 0; reader < 40; reader += 1) {
			for (const peerId of await lookup(server, `reader-${reader}`)) seen.add(peerId);
		}

		expect(seen.size).toBeGreaterThan(250);
	});

	it("gives every member a place in turn when they publish again", async () => {
		const server = registryServer({ limits: { maxRecordsPerNamespace: 4 } });
		const room = await Promise.all(
			Array.from({ length: 40 }, (_, round) =>
				Promise.all(Array.from({ length: 12 }, (_, index) => signedMember(index, { sequence: round + 1 })))
			)
		);
		const seen = new Set<string>();
		for (const round of room) {
			for (const record of round) expect(await register(server, record)).toMatchObject({ accepted: true });
			const places = await lookup(server, `reader-${round[0]?.sequence}`);
			expect(places).toHaveLength(4);
			for (const peerId of places) seen.add(peerId);
		}

		expect(seen.size).toBe(12);
	});

	it("keeps every record, and no more than its places, when members register at the same moment", async () => {
		const small = registryServer();
		await Promise.all(members.slice(0, 20).map((record) => register(small, record)));
		expect(await placesIn(small, members.slice(0, 20))).toHaveLength(20);

		const full = registryServer();
		await Promise.all(members.map((record) => register(full, record)));
		expect(await placesIn(full, members)).toHaveLength(DEFAULT_REGISTRY_LIMITS.maxRecordsPerNamespace);
	});

	it("does not run out of replay entries while members take turns", async () => {
		const server = registryServer({ limits: { maxRecordsPerNamespace: 4 }, maxReplayEntries: 5 });
		for (const record of members.slice(0, 30)) {
			expect(await register(server, record)).toMatchObject({ accepted: true });
		}
	});

	it("gives no place in a full room to a member that is leaving", async () => {
		const server = registryServer({ limits: { maxRecordsPerNamespace: 4 } });
		const staying = members.slice(0, 4);
		for (const record of staying) await register(server, record);
		const leaving = await signedMember(5, { expiresAtMs: NOW + 5_000, issuedAtMs: NOW - 5_000 });

		expect(await register(server, leaving)).toMatchObject({ accepted: false, code: "quota-exceeded" });
		expect(await placesIn(server, staying)).toHaveLength(4);
	});
});

describe("a few clients that flood a registry", () => {
	const flooders = ["flooder-a", "flooder-b", "flooder-c"];
	let honest: SignedDrpRecordV1[];
	let flood: SignedDrpRecordV1[];

	beforeAll(async () => {
		honest = await Promise.all(Array.from({ length: 40 }, (_, index) => signedMember(index)));
		// The longest lifetime that a record may have, so that the flood outlives the members' own records.
		flood = await Promise.all(
			Array.from({ length: 1_200 }, (_, index) => signedMember(1_000 + index, { expiresAtMs: NOW + 5 * MINUTE }))
		);
	}, 60_000);

	it.each(["before", "after", "before and after"])(
		"do not take the places of honest members when they flood %s them",
		async (order) => {
			const server = registryServer();
			const half = order === "before and after" ? 600 : 1_200;
			const pour = async (records: readonly SignedDrpRecordV1[]): Promise<void> => {
				for (const [index, record] of records.entries()) {
					await register(server, record, flooders[index % flooders.length]);
				}
			};
			if (order !== "after") await pour(flood.slice(0, half));
			for (const record of honest) expect(await register(server, record)).toMatchObject({ accepted: true });
			if (order !== "before") await pour(flood.slice(order === "after" ? 0 : half));

			expect(await placesIn(server, honest)).toHaveLength(honest.length);
			expect(await placesIn(server, [...honest, ...flood])).toHaveLength(
				DEFAULT_REGISTRY_LIMITS.maxRecordsPerNamespace
			);
			// Every client gets one record into an answer before any client gets a second one.
			const answer = new Set(await lookup(server, "newcomer"));
			expect(honest.filter(({ peerId }) => answer.has(peerId))).toHaveLength(honest.length);
		}
	);

	it("are limited per client, whatever Peer IDs they sign with", async () => {
		const server = registryServer({ limits: { maxRegistrationsPerWindow: 10 } });
		for (const record of flood.slice(0, 10)) {
			expect(await register(server, record, "flooder-a")).toMatchObject({ accepted: true });
		}
		expect(await register(server, flood[10] as SignedDrpRecordV1, "flooder-a")).toMatchObject({
			accepted: false,
			code: "rate-limited",
		});
		expect(await register(server, honest[0] as SignedDrpRecordV1)).toMatchObject({ accepted: true });
	});

	it("cannot make an answer larger than a client reads", async () => {
		const server = registryServer();
		const large = await Promise.all(
			Array.from({ length: 64 }, async (_, index) => {
				const { peerId } = await signedMember(3_000 + index);
				return signedMember(3_000 + index, {
					addresses: Array.from({ length: 8 }, (_, port) =>
						address(peerId, 4_001 + port).replace("relay.example.test", `${"a".repeat(850)}.example.test`)
					),
				});
			})
		);
		for (const [index, record] of large.entries()) {
			expect(await register(server, record, flooders[index % flooders.length])).toMatchObject({ accepted: true });
		}
		const member = honest[0] as SignedDrpRecordV1;
		await register(server, member);
		const overHttp = createHttpRegistryEndpoint({
			fetchImpl: async (): Promise<Response> =>
				new Response(
					JSON.stringify(
						await server.discover({ clientId: "newcomer", namespace: NAMESPACE, signal: AbortSignal.timeout(1_000) })
					),
					{ headers: { "content-type": "application/json" } }
				),
			id: "over-http",
			url: "https://registry.example/",
		});

		const answer = await overHttp.discover({
			clientId: "newcomer",
			namespace: NAMESPACE,
			signal: AbortSignal.timeout(1_000),
		});
		expect(answer).toMatchObject({ endpointId: "registry-a" });
		if (!("records" in answer)) return;
		expect(answer.records.map(({ record }) => record.peerId)).toContain(member.peerId);
	});
});

describe("a lookup in a room that is larger than one answer", () => {
	let members: SignedDrpRecordV1[];

	beforeAll(async () => {
		members = await Promise.all(Array.from({ length: 128 }, (_, index) => signedMember(index)));
	}, 60_000);

	it("uses the answers of all registries when they know different members", async () => {
		const first = registryServer({ endpointId: "registry-a" });
		const second = registryServer({ endpointId: "registry-b" });
		for (const [index, record] of members.entries()) await register(index < 64 ? first : second, record);
		const client = new RegistryClient({
			backoffMs: 0,
			clientId: "newcomer",
			endpoints: [new FixtureRegistryEndpoint(first), new FixtureRegistryEndpoint(second)],
			random: seededRandom(1),
			validatorFactory: (): RecordValidator => validator(),
		});

		const found = await client.discover(NAMESPACE, AbortSignal.timeout(5_000));
		expect(client.lastAttempts.map(({ status }) => status)).toEqual(["accepted", "accepted"]);
		expect(found).toHaveLength(DEFAULT_REGISTRY_LIMITS.maxResponseRecords);
		expect(new Set(found.map(({ sourceEndpointId }) => sourceEndpointId)).size).toBe(2);
	});

	it("still finds members when two backends together know more than one answer holds", async () => {
		const issuedAtMs = Date.now();
		const fresh = await Promise.all(
			Array.from({ length: 80 }, (_, index) => signedMember(index, { expiresAtMs: issuedAtMs + MINUTE, issuedAtMs }))
		);
		const ensemble = createRendezvousEnsemble({
			addressPolicy: { policy: new AddressPolicy({ target: "node" }), resolver: RESOLVER },
			registries: createCompositeRendezvousDirectory([directory(fresh.slice(0, 40)), directory(fresh.slice(40))]),
			validatorFactory: () => validator(Date.now),
		});

		const found: string[] = [];
		for await (const { record } of ensemble.bootstrap(NAMESPACE, AbortSignal.timeout(5_000))) found.push(record.peerId);
		expect(found).toHaveLength(64);
	});

	it("hands the members out in a different order to every joiner", async () => {
		const issuedAtMs = Date.now();
		const fresh = await Promise.all(
			Array.from({ length: 64 }, (_, index) => signedMember(index, { expiresAtMs: issuedAtMs + MINUTE, issuedAtMs }))
		);
		const firstEight = async (seed: number): Promise<string[]> => {
			const ensemble = createRendezvousEnsemble({
				addressPolicy: { policy: new AddressPolicy({ target: "node" }), resolver: RESOLVER },
				random: seededRandom(seed),
				registries: directory(fresh),
				validatorFactory: () => validator(Date.now),
			});
			const found: string[] = [];
			for await (const { record } of ensemble.bootstrap(NAMESPACE, AbortSignal.timeout(5_000))) {
				found.push(record.peerId);
			}
			expect([...found].sort()).toEqual(fresh.map(({ peerId }) => peerId).sort());
			return found.slice(0, 8);
		};

		expect(await firstEight(1)).toEqual(await firstEight(1));
		const joiners = await Promise.all(Array.from({ length: 30 }, (_, seed) => firstEight(seed)));
		expect(new Set(joiners.flat()).size).toBeGreaterThan(50);
	});
});

const RESOLVER = { resolve: (): Promise<string[]> => Promise.resolve(["93.184.216.34"]) };

function registryServer(
	options: {
		readonly endpointId?: string;
		readonly limits?: ConstructorParameters<typeof RegistryServer>[0]["limits"];
		readonly maxReplayEntries?: number;
	} = {}
): RegistryServer {
	return new RegistryServer({
		endpointId: options.endpointId ?? "registry-a",
		limits: options.limits,
		now: () => NOW,
		policy: new AdmissionPolicy({ inviteToken: INVITE }),
		random: seededRandom(184),
		validator: new RecordValidator({
			...(options.maxReplayEntries === undefined ? {} : { limits: { maxReplayEntries: options.maxReplayEntries } }),
			now: () => NOW,
			resolver: RESOLVER,
		}),
	});
}

function register(
	server: RegistryServer,
	record: SignedDrpRecordV1,
	clientId = record.peerId
): ReturnType<RegistryServer["register"]> {
	return server.register({
		clientId,
		credential: { kind: "invite", token: INVITE },
		record,
		signal: AbortSignal.timeout(30_000),
	});
}

async function lookup(server: RegistryServer, clientId = "reader"): Promise<string[]> {
	const answer = await server.discover({ clientId, namespace: NAMESPACE, signal: AbortSignal.timeout(30_000) });
	if (!("records" in answer)) throw new Error(`lookup refused: ${answer.code}`);
	return answer.records.map(({ record }) => record.peerId);
}

/**
 * The members of `candidates` that hold a place, asked for one by one.
 * @param server - Registry to read.
 * @param candidates - Members to look for.
 * @returns Peer IDs of the members that hold a place.
 */
async function placesIn(server: RegistryServer, candidates: readonly SignedDrpRecordV1[]): Promise<string[]> {
	const held: string[] = [];
	for (const { peerId } of candidates) {
		const answer = await server.discover({
			clientId: `asks-${peerId}`.slice(0, 64),
			namespace: NAMESPACE,
			signal: AbortSignal.timeout(30_000),
			targetPeerId: peerId,
		});
		if (!("records" in answer)) throw new Error(`lookup refused: ${answer.code}`);
		held.push(...answer.records.map(({ record }) => record.peerId));
	}
	return held;
}

function directory(records: readonly SignedDrpRecordV1[]): RendezvousDirectory {
	return {
		discover: (): Promise<readonly ValidatedDrpRecord[]> =>
			Promise.resolve(records.map((record) => ({ admissionMode: "open", record, sourceEndpointId: "source" }))),
		register: (record) => Promise.resolve({ acceptedEndpointIds: [], attempts: [], sequence: record.sequence }),
	};
}

// The shared fixture keys repeat after 256 members.
async function signedMember(
	index: number,
	overrides: Parameters<typeof fixtureInput>[1] = {}
): Promise<SignedDrpRecordV1> {
	const seed = new Uint8Array(32).fill(7);
	new DataView(seed.buffer).setUint32(0, index);
	const key = await generateKeyPairFromSeed("Ed25519", seed);
	return new RecordSigner(key).sign(fixtureInput(peerIdFromPublicKey(key.publicKey).toString(), overrides));
}

function seededRandom(seed: number): () => number {
	let state = (seed * 2_654_435_761 + 1) >>> 0;
	return () => {
		state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
		return state / 2 ** 32;
	};
}
