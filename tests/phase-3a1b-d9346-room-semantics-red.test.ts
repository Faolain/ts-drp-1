/* eslint-disable @typescript-eslint/explicit-function-return-type -- Vitest mock factories infer their closed controlled shapes. */
import "fake-indexeddb/auto";
import { encodeCanonical } from "@ts-drp/canonical";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { controlledCreatorInvite, controlledRoomHead } from "./fixtures/phase-3a1b-d9346/controlled-invite.js";
import type {
	V3RoomAcceptedVertex,
	V3RoomCreatorInviteMaterial,
	V3RoomHeadAuthority,
} from "../examples/v3-room/src/index.js";
import type { EphemeralChannel, EphemeralChannelOptions } from "../packages/ephemeral/src/index.js";

interface Projection {
	readonly acceptedDigests: readonly string[];
	readonly transportPeerAuthors: readonly Readonly<{ author: string; peerId: string }>[];
	readonly writerAuthors: readonly string[];
}

interface AuthorizationProvider {
	authorForPeer(peerId: string): string | undefined;
	currentAuthority():
		| Readonly<{
				aclDigest: string;
				anchorDigest: string;
				epoch: 0;
				objectId: string;
		  }>
		| undefined;
	isCurrentWriter(author: string): boolean;
}

interface ExpectedApplication {
	readonly batchableOperationActions: readonly string[];
	readonly bootstrapOperation: Readonly<Record<string, unknown>>;
	readonly canonicalBlueprintPackageBytes: Uint8Array;
	readonly catalog: unknown;
	readonly displacementPolicies: Readonly<{ message: "rebase" }>;
	displacedOperationIdentity(operation: Readonly<Record<string, unknown>>): string;
	projectAcceptedOperations(input: {
		readonly authenticatedBase: undefined;
		readonly currentEpochOperations: readonly AcceptedOperation[];
	}): Projection;
}

interface AcceptedOperation {
	readonly author: string;
	readonly authorSequence: number;
	readonly logicalTime: number;
	readonly operation: Readonly<Record<string, unknown>>;
	readonly operationCount: number;
	readonly operationIndex: number;
	readonly vertexDigest: string;
}

interface ExpectedInput {
	readonly application: ExpectedApplication;
	readonly author: string;
	readonly creatorInvite: V3RoomCreatorInviteMaterial;
	readonly databaseName: string;
	readonly initialLogicalTime: number;
	readonly objectId: string;
	onAcceptedVertex(vertex: V3RoomAcceptedVertex): void;
	onProjection(projection: Projection): void;
	openTransport(): Readonly<Record<string, unknown>>;
	readonly publicKeyBytes: Uint8Array;
	readonly roomHeadAuthority: V3RoomHeadAuthority;
	signRegisteredVertexDigest(): Promise<Uint8Array>;
	readonly storageHost: typeof sixDatabaseStorageHost;
}

interface ExpectedSession {
	close(): Promise<void>;
	issue(operation: Readonly<Record<string, unknown>>): Promise<void>;
	openEphemeral(options: EphemeralChannelOptions): EphemeralChannel;
}

interface LocalIssueInput {
	readonly operations: readonly Readonly<{
		readonly logicalTime: number;
		readonly operation: Readonly<Record<string, unknown>>;
	}>[];
	signRegisteredVertexDigest(digest: Uint8Array): Promise<Uint8Array>;
}

const probe = vi.hoisted(() => ({
	bootstrapped: new WeakSet<object>(),
	pendingBootstrap: false,
	projectionHandles: new WeakMap<object, { vertices: unknown[]; anchorDigest: string; controlDigests: Set<string> }>(),
	projectionAnchor: "a".repeat(64),
	projectionOrderOverride: undefined as readonly string[] | undefined,
	projectionOrderFault: undefined as "objectId" | "epoch" | "anchorDigest" | "missing" | undefined,
	activatedSink: undefined as ((input: { readonly vertex: unknown }) => unknown) | undefined,
	closeCounts: { ahe: 0, issuance: 0, journal: 0, queue: 0, transport: 0 },
	deactivations: 0,
	ephemeralProvider: undefined as AuthorizationProvider | undefined,
	issueInputs: [] as LocalIssueInput[],
	issueBarrier: undefined as Promise<void> | undefined,
	issueBatchFailure: false,
	issueRejectedActions: new Set<string>(),
	issueRejectedTexts: new Set<string>(),
	issueRowsPerRequest: 1,
	issueSinkVertex: undefined as V3RoomAcceptedVertex | undefined,
	issuanceNames: [] as string[],
	onSign: undefined as (() => void) | undefined,
	pendingPublications: 0,
	publishCalls: 0,
	beforePublish: undefined as ((call: number) => Promise<void> | undefined) | undefined,
	publishFailureAtCall: undefined as number | undefined,
	recovered: [] as unknown[],
	retainedIngressHandler: undefined as ((message: unknown) => void) | undefined,
	retainedVertex: undefined as V3RoomAcceptedVertex | undefined,
	splitPrefixLength: undefined as number | undefined,
}));

// Declared controlled-node rows, not a replacement DAG algorithm.
function controlledProjectionOrder(
	vertices: readonly unknown[],
	anchorDigest = probe.projectionAnchor,
	controlDigests: ReadonlySet<string> = new Set()
) {
	const digests: string[] = [];
	for (const vertex of vertices) {
		if (typeof vertex !== "object" || vertex === null) throw new TypeError("controlled order vertex is invalid");
		if (Reflect.get(vertex, "kind") === "drp-epoch-anchor") continue;
		const bytes = Reflect.get(vertex, "digest");
		if (!(bytes instanceof Uint8Array)) throw new TypeError("controlled order digest is invalid");
		const digest = Buffer.from(bytes).toString("hex");
		if (!controlDigests.has(digest) && !digests.includes(digest)) digests.push(digest);
	}
	const declared = probe.projectionOrderOverride;
	const selected =
		declared === undefined
			? digests
			: [
					...declared.filter((digest) => digests.includes(digest)),
					...digests.filter((digest) => !declared.includes(digest)),
				];
	return Object.freeze({
		controlDigests: Object.freeze([...controlDigests].sort()),
		objectId: probe.projectionOrderFault === "objectId" ? "wrong-room" : `creator:${"d".repeat(32)}`,
		epoch: probe.projectionOrderFault === "epoch" ? 1 : 0,
		anchorDigest: probe.projectionOrderFault === "anchorDigest" ? "f".repeat(64) : anchorDigest,
		digests: Object.freeze(probe.projectionOrderFault === "missing" ? selected.slice(0, -1) : selected),
	});
}

vi.mock("@ts-drp/control-plane", async (importOriginal) => ({
	...(await importOriginal()),
	createCurrentAnchorTrustStore: () => ({
		install: () => Promise.resolve({ ok: true, trust: { profileId: "creator-trusted-v1" } }),
		open: () => Promise.resolve({ ok: true, trust: { profileId: "creator-trusted-v1" } }),
	}),
}));

vi.mock("../packages/message-queue/dist/src/index.js", async (importOriginal) => ({
	...(await importOriginal()),
	MessageQueueManager: class {
		closeAll(): void {
			probe.closeCounts.queue += 1;
		}
	},
}));

vi.mock("@ts-drp/node/v3-live", async (importOriginal) => ({
	...(await importOriginal()),
	readV3ApplicationProjectionOrder: (input: { plane?: unknown }) => {
		const plane = input?.plane;
		const state = typeof plane === "object" && plane !== null ? probe.projectionHandles.get(plane) : undefined;
		return state === undefined
			? { ok: false, kind: "not-active", detail: "controlled projection plane is inactive" }
			: { ok: true, order: controlledProjectionOrder(state.vertices, state.anchorDigest, state.controlDigests) };
	},
	authorizeV3NewLocalOperation: () => ({ ok: true }),
	deactivateV3LivePlaneJoined: (handle: { deactivate(): void }) => Promise.resolve(handle.deactivate()),
	activateV3LivePlane: (input: { onAdmittedVertex(value: { readonly vertex: unknown }): unknown }) => {
		const vertices: unknown[] = [...probe.recovered];
		// This legacy-profile fixture declares no authenticated protocol controls.
		const controlDigests = new Set<string>();
		probe.activatedSink = (delivery) => {
			vertices.push(delivery.vertex);
			return input.onAdmittedVertex(delivery);
		};
		const result = {
			handle: {
				epoch: 0,
				currentEphemeralAuthority: () =>
					Object.freeze({
						aclDigest: "c".repeat(64),
						anchorDigest: probe.projectionAnchor,
						epoch: 0,
						isCurrentMember: (author: string) => author === "author-writer" || author === "author-reader",
						isCurrentWriter: (author: string): boolean => author === "author-writer",
						objectId: `creator:${"d".repeat(32)}`,
					}),
				deactivate: (): void => {
					probe.deactivations += 1;
					probe.projectionHandles.delete(result.handle);
				},
				issueLocal: async (input: LocalIssueInput) => {
					probe.issueInputs.push(input);
					await probe.issueBarrier;
					const entries = input.operations;
					if (entries.length > 16) {
						return { detail: "controlled split", kind: "split-required", ok: false, prefixLength: 16 };
					}
					if (probe.splitPrefixLength !== undefined && entries.length > probe.splitPrefixLength) {
						return {
							detail: "controlled byte split",
							kind: "split-required",
							ok: false,
							prefixLength: probe.splitPrefixLength,
						};
					}
					if (probe.issueBatchFailure && entries.length > 1) {
						return { detail: "controlled batch-owned failure", kind: "issuance-rejected", ok: false };
					}
					if (
						entries.some(
							({ operation }) =>
								probe.issueRejectedActions.has(String(Reflect.get(operation, "action"))) ||
								probe.issueRejectedTexts.has(String(Reflect.get(operation, "text")))
						)
					) {
						return { detail: "controlled malformed singleton", kind: "malformed-input", ok: false };
					}
					probe.onSign?.();
					await input.signRegisteredVertexDigest(new Uint8Array(32));
					probe.pendingPublications += probe.issueRowsPerRequest;
					if (probe.issueSinkVertex !== undefined) {
						try {
							await probe.activatedSink?.({ vertex: probe.issueSinkVertex });
						} catch {
							// The shipped node logs post-commit sink failure and returns its durable result.
						}
					}
					return {
						ok: true,
						kind: "accepted",
						digest: probe.issueInputs.length.toString(16).padStart(64, "0"),
						authorSequence: probe.issueInputs.length,
					};
				},
				publishPending: async () => {
					probe.publishCalls += 1;
					const call = probe.publishCalls;
					if (probe.beforePublish !== undefined) await probe.beforePublish(call);
					if (probe.publishFailureAtCall === call) return { kind: "publish-failed", ok: false };
					if (probe.pendingPublications === 0) return { kind: "empty", ok: true };
					probe.pendingPublications -= 1;
					return { kind: "published", ok: true };
				},
				previewLatchedAcl: () => ({}),
				republishRetained: () => Promise.resolve({ kind: "published", ok: true }),
			},
			ok: true,
		};
		probe.projectionHandles.set(result.handle, { vertices, anchorDigest: probe.projectionAnchor, controlDigests });
		return result;
	},
	prepareV3LiveGeneration: () =>
		Promise.resolve({
			capability: {},
			descriptor: {
				anchorDigest: probe.projectionAnchor,
				blueprintDigest: "b".repeat(64),
				objectId: `creator:${"d".repeat(32)}`,
				epoch: 0,
			},
			ok: true,
		}),
	recoverV3LiveReplica: ({ issuanceStore }: { issuanceStore: object }) => {
		if (!probe.bootstrapped.has(issuanceStore)) {
			probe.bootstrapped.add(issuanceStore);
			probe.pendingBootstrap = true;
			return Promise.resolve({
				ok: false,
				kind: "issuance-rejected",
				detail: "v3 recovery issued record chain is empty",
			});
		}
		return Promise.resolve({
			capability: {},
			descriptor: {
				recoveredVertices: [...probe.recovered],
				applicationProjectionOrder: controlledProjectionOrder(probe.recovered),
			},
			ok: true,
		});
	},
	routeV3Ingress: () => undefined,
	routeV3RetainedIngress: () => {
		if (probe.retainedVertex !== undefined) void probe.activatedSink?.({ vertex: probe.retainedVertex });
	},
}));

vi.mock("@ts-drp/protocol-v3", async (importOriginal) => ({
	...(await importOriginal()),
	createAdmissionBoundTransactionalVertexIssuer: () => ({
		issue: () => {
			if (!probe.pendingBootstrap) throw new Error("D9346_UNEXPECTED_BOOTSTRAP_ISSUER");
			probe.pendingBootstrap = false;
			return Promise.resolve({});
		},
	}),
	prepareBlueprintAdmission: () => ({}),
}));

vi.mock("../packages/storage/dist/src/index.js", async (importOriginal) => ({
	...(await importOriginal()),
	parseStorageObjectId: () => ({ ok: true, value: `creator:${"d".repeat(32)}` }),
}));

vi.mock("../packages/storage-browser/dist/src/index.js", async (importOriginal) => ({
	...(await importOriginal()),
	createBrowserAheDurableStore: () =>
		Promise.resolve({
			acquireBoundedRecoveryRoleRead: ({ objectId }: { objectId: string }) =>
				Promise.resolve({
					ok: true,
					value: { head: { kind: "none", objectId }, generations: [], release: () => Promise.resolve() },
				}),
			close: (): void => {
				probe.closeCounts.ahe += 1;
			},
		}),
}));

vi.mock("../packages/storage-browser/dist/src/issuance.js", async (importOriginal) => ({
	...(await importOriginal()),
	createBrowserDurableIssuanceStore: ({ primaryDatabaseName }: { primaryDatabaseName: string }) => {
		probe.issuanceNames.push(primaryDatabaseName);
		return Promise.resolve({
			close: (): void => {
				probe.closeCounts.issuance += 1;
			},
			readLineage: () => Promise.resolve({ next: 1 }),
			readOutboxPage: () => Promise.resolve([]),
		});
	},
}));

vi.mock("../packages/storage-browser/dist/src/live-journal.js", async (importOriginal) => ({
	...(await importOriginal()),
	createBrowserDurableLiveJournalStore: () =>
		Promise.resolve({
			close: (): void => {
				probe.closeCounts.journal += 1;
			},
		}),
}));

const roomModule = import("../examples/v3-room/src/index.js");
const sixDatabaseStorageHost = (await roomModule).createBrowserV3SixDatabaseStorageHost();

const openControlledRoom = (await roomModule).createV3RoomSession as unknown as (
	options: ExpectedInput
) => Promise<ExpectedSession>;

function pausePublication(atCall: number) {
	let release!: () => void;
	let enter!: () => void;
	const paused = new Promise<void>((resolve) => {
		release = resolve;
	});
	const entered = new Promise<void>((resolve) => {
		enter = resolve;
	});
	probe.beforePublish = (call) => {
		if (call !== atCall) return;
		enter();
		return paused;
	};
	return { entered, release };
}

function accepted(
	digestBytes: number | Uint8Array,
	input: Readonly<{
		author: string;
		authorSequence: number;
		epoch: number;
		logicalTime: number;
		operation?: Readonly<Record<string, unknown>>;
	}>
): V3RoomAcceptedVertex {
	return {
		...input,
		digest: typeof digestBytes === "number" ? new Uint8Array(32).fill(digestBytes) : new Uint8Array(digestBytes),
		objectId: `creator:${"d".repeat(32)}`,
		operation: input.operation ?? Object.freeze({ action: "message" }),
	} as unknown as V3RoomAcceptedVertex;
}

function digest(vertex: V3RoomAcceptedVertex): string {
	return Array.from(vertex.digest, (value) => value.toString(16).padStart(2, "0")).join("");
}

function project(input: {
	readonly authenticatedBase: undefined;
	readonly currentEpochOperations: readonly AcceptedOperation[];
}): Projection {
	const operations = input.currentEpochOperations;
	const transportPeerAuthors = operations.flatMap((acceptedOperation) => {
		const peerId = Reflect.get(acceptedOperation.operation, "peerId");
		return Reflect.get(acceptedOperation.operation, "action") === "join" && typeof peerId === "string"
			? [{ author: acceptedOperation.author, peerId }]
			: [];
	});
	return Object.freeze({
		acceptedDigests: Object.freeze(
			operations
				.filter(({ operation }) => Reflect.get(operation, "action") !== "projection-hidden")
				.map(({ vertexDigest }) => vertexDigest)
		),
		transportPeerAuthors: Object.freeze(transportPeerAuthors),
		writerAuthors: Object.freeze(transportPeerAuthors.map(({ author }) => author)),
	});
}

const authenticatedInvite = controlledCreatorInvite("shared-room");

function channel(): EphemeralChannel {
	return Object.freeze({
		authorizedPeers: () => [],
		close: () => undefined,
		publish: () => Promise.resolve(true),
		publishTo: () => Promise.resolve(true),
		resetReliable: () => Promise.resolve(),
		restartUnreliable: () => Promise.resolve(),
		stats: () => ({
			authorityMismatch: 0,
			delivered: 0,
			dropped: 0,
			localSequencedKeys: 0,
			malformed: 0,
			overLimit: 0,
			published: 0,
			received: 0,
			rateLimited: 0,
			remoteSequencedKeys: 0,
			sequencedKeys: 0,
			sequencedSenders: 0,
			stale: 0,
			subscriberFailures: 0,
			unauthorized: 0,
			writerBuckets: 0,
		}),
		subscribe: () => () => undefined,
	});
}

function input(application: ExpectedApplication, onProjection: (projection: Projection) => void): ExpectedInput {
	return {
		application,
		author: "author-local",
		creatorInvite: authenticatedInvite,
		databaseName: "controlled-room",
		initialLogicalTime: 3,
		objectId: `creator:${"d".repeat(32)}`,
		onAcceptedVertex: () => undefined,
		onProjection,
		openTransport: () => ({
			close: (): void => {
				probe.closeCounts.transport += 1;
			},
			networkNode: {} as never,
			openEphemeral: (provider: AuthorizationProvider, _options: EphemeralChannelOptions): EphemeralChannel => {
				probe.ephemeralProvider = provider;
				return channel();
			},
			requestRetainedHistory: () => undefined,
			setIngressHandler: (
				_ingressId: string,
				_live: (message: unknown) => void,
				retained: (message: unknown) => void
			) => {
				probe.retainedIngressHandler = retained;
			},
			setRetainedPublisher: () => undefined,
		}),
		publicKeyBytes: Uint8Array.of(1),
		roomHeadAuthority: controlledRoomHead(authenticatedInvite),
		signRegisteredVertexDigest: () => Promise.resolve(new Uint8Array(64)),
		storageHost: sixDatabaseStorageHost,
	};
}

function application(projector: ExpectedApplication["projectAcceptedOperations"] = project): ExpectedApplication {
	const canonicalBlueprintPackageBytes = encodeCanonical({
		manifest: {
			operations: [
				{
					name: "message",
					maxCanonicalOperationBytes: 65_536,
					argumentSchema: {
						kind: "closed-record",
						fields: [
							{ name: "clientOperationId", required: true, type: "string" },
							{ name: "text", required: true, type: "string" },
						],
					},
				},
			],
		},
	});
	return {
		batchableOperationActions: Object.freeze(["message"]),
		displacementPolicies: Object.freeze({ message: "rebase" }),
		displacedOperationIdentity: (operation) => String(operation.clientOperationId),
		bootstrapOperation: Object.freeze({ action: "join", peerId: "peer-local" }),
		canonicalBlueprintPackageBytes,
		catalog: {
			resolve(blueprintDigest: string) {
				if (blueprintDigest !== "b".repeat(64)) throw new TypeError("unknown shared-room blueprint");
				return { blueprintDigest, canonicalBlueprintPackageBytes };
			},
		},
		projectAcceptedOperations: projector,
	};
}

beforeEach(() => {
	probe.projectionHandles = new WeakMap();
	probe.projectionAnchor = authenticatedInvite.pinnedGenesisAnchorDigest;
	probe.projectionOrderOverride = undefined;
	probe.projectionOrderFault = undefined;
	probe.activatedSink = undefined;
	probe.closeCounts = { ahe: 0, issuance: 0, journal: 0, queue: 0, transport: 0 };
	probe.deactivations = 0;
	probe.ephemeralProvider = undefined;
	probe.issueInputs = [];
	probe.issueBarrier = undefined;
	probe.issueBatchFailure = false;
	probe.issueRejectedActions = new Set<string>();
	probe.issueRejectedTexts = new Set<string>();
	probe.issueRowsPerRequest = 1;
	probe.issueSinkVertex = undefined;
	probe.issuanceNames = [];
	probe.onSign = undefined;
	probe.pendingPublications = 0;
	probe.publishCalls = 0;
	probe.beforePublish = undefined;
	probe.publishFailureAtCall = undefined;
	probe.recovered = [];
	probe.retainedIngressHandler = undefined;
	probe.retainedVertex = undefined;
	probe.splitPrefixLength = undefined;
});

afterEach(() => {
	vi.clearAllMocks();
});

describe("D.93.46b real shared-room semantics", () => {
	it("rejects recovered node projection order with a wrong object epoch or anchor", async () => {
		const { createV3RoomSession: currentCreateV3RoomSession } = await roomModule;
		const createV3RoomSession = currentCreateV3RoomSession as unknown as (
			input: ExpectedInput
		) => Promise<ExpectedSession>;
		probe.recovered = [accepted(0x11, { author: "author-a", authorSequence: 1, epoch: 0, logicalTime: 1 })];
		for (const fault of ["objectId", "epoch", "anchorDigest"] as const) {
			probe.projectionOrderFault = fault;
			const result = await createV3RoomSession(input(application(), () => undefined)).then(
				async (session) => {
					await session.close();
					return "unexpected-success";
				},
				(error: unknown) => error
			);
			expect(result, `ROOM_BINDS_RECOVERED_NODE_ORDER_${fault}`).toBeInstanceOf(Error);
			expect(result instanceof Error ? result.message : result).toMatch(/projection order/u);
		}
	});

	it("rejects a recovered selected row outside the node projection order epoch", async () => {
		const { createV3RoomSession: currentCreateV3RoomSession } = await roomModule;
		const createV3RoomSession = currentCreateV3RoomSession as unknown as (
			input: ExpectedInput
		) => Promise<ExpectedSession>;
		probe.recovered = [accepted(0x14, { author: "author-a", authorSequence: 1, epoch: 1, logicalTime: 1 })];
		const result = await createV3RoomSession(input(application(), () => undefined)).then(
			async (session) => {
				await session.close();
				return "unexpected-success";
			},
			(error: unknown) => error
		);
		expect(result, "ROOM_REJECTS_CROSS_EPOCH_SELECTED_ROW").toBeInstanceOf(Error);
		expect(result instanceof Error ? result.message : result).toMatch(/projection order/u);
	});

	it("rejects recovered node projection order omitting a selected digest", async () => {
		const { createV3RoomSession: currentCreateV3RoomSession } = await roomModule;
		const createV3RoomSession = currentCreateV3RoomSession as unknown as (
			input: ExpectedInput
		) => Promise<ExpectedSession>;
		probe.recovered = [accepted(0x12, { author: "author-a", authorSequence: 1, epoch: 0, logicalTime: 1 })];
		probe.projectionOrderFault = "missing";
		const result = await createV3RoomSession(input(application(), () => undefined)).then(
			async (session) => {
				await session.close();
				return "unexpected-success";
			},
			(error: unknown) => error
		);
		expect(result).toBeInstanceOf(Error);
		expect(result instanceof Error ? result.message : result).toMatch(/projection order/u);
	});

	it("rejects live node projection order omitting the newly selected digest", async () => {
		const { createV3RoomSession: currentCreateV3RoomSession } = await roomModule;
		const createV3RoomSession = currentCreateV3RoomSession as unknown as (
			input: ExpectedInput
		) => Promise<ExpectedSession>;
		const session = await createV3RoomSession(input(application(), () => undefined));
		probe.projectionOrderFault = "missing";
		try {
			await expect(
				Promise.resolve().then(() =>
					probe.activatedSink?.({
						vertex: accepted(0x13, {
							author: "author-a",
							authorSequence: 1,
							epoch: 0,
							logicalTime: 1,
						}),
					})
				)
			).rejects.toThrow(/projection order/u);
		} finally {
			await session.close();
		}
	});

	it("accepts the exact Phase 3g application policy and split durable database input", async () => {
		const { createV3RoomSession: currentCreateV3RoomSession } = await roomModule;
		const candidateApplication = Object.freeze({
			...application(),
			displacedOperationIdentity: (operation: Readonly<Record<string, unknown>>) =>
				String(Reflect.get(operation, "clientOperationId")),
			displacementPolicies: Object.freeze({ message: "rebase" as const }),
			transformDisplacedOperation: undefined,
		});
		const candidateInput = Object.freeze({
			...input(candidateApplication, () => undefined),
			issuanceDatabaseName: "controlled-room-shared-issuance",
		});
		const session = await Reflect.apply(currentCreateV3RoomSession, undefined, [candidateInput]);
		expect(session.roomId).toBe(authenticatedInvite.pinnedGenesisAnchorDigest);
		expect(probe.issuanceNames).toEqual(["controlled-room-shared-issuance", "controlled-room-shared-issuance"]);
		await session.close();
	});

	it("coalesces two same-turn eligible requests into one node-owned operations input", async () => {
		const { createV3RoomSession: currentCreateV3RoomSession } = await roomModule;
		const createV3RoomSession = currentCreateV3RoomSession as unknown as (
			input: ExpectedInput
		) => Promise<ExpectedSession>;
		const session = await createV3RoomSession(input(application(), () => undefined));
		probe.issueInputs.length = 0;
		const firstOperation = { action: "message", text: "first" };
		const firstIssue = session.issue(firstOperation);
		firstOperation.text = "mutated-after-capture";
		await Promise.all([firstIssue, session.issue(Object.freeze({ action: "message", text: "second" }))]);
		expect(probe.issueInputs).toEqual([
			{
				operations: [
					{ logicalTime: 3, operation: { action: "message", text: "first" } },
					{ logicalTime: 5, operation: { action: "message", text: "second" } },
				],
				signRegisteredVertexDigest: expect.any(Function),
			},
		]);
		await session.close();
	});

	it("splits seventeen requests and never batches across a control barrier", async () => {
		const { createV3RoomSession: currentCreateV3RoomSession } = await roomModule;
		const createV3RoomSession = currentCreateV3RoomSession as unknown as (
			input: ExpectedInput
		) => Promise<ExpectedSession>;
		const session = await createV3RoomSession(input(application(), () => undefined));
		probe.issueInputs.length = 0;
		await Promise.all(
			Array.from({ length: 17 }, (_, index) =>
				session.issue(Object.freeze({ action: "message", text: `message-${index}` }))
			)
		);
		expect(probe.issueInputs.map(({ operations }) => operations?.length)).toEqual([16, 1]);

		probe.issueInputs.length = 0;
		await Promise.all([
			session.issue({ action: "message", text: "before-a" }),
			session.issue({ action: "message", text: "before-b" }),
			session.issue({ action: "acl", group: "writer", kind: "grant", target: "a".repeat(64) }),
			session.issue({ action: "message", text: "after" }),
		]);
		expect(
			probe.issueInputs.map((entry) =>
				(entry.operations ?? []).map(({ operation }) => String(Reflect.get(operation, "action")))
			)
		).toEqual([["message", "message"], ["acl"], ["message"]]);
		await session.close();
	});

	it("rejects one over-budget eligible head without dropping or coalescing the untouched suffix", async () => {
		const invalidApplication = application();
		probe.issueRejectedTexts.add("oversized");
		const { createV3RoomSession: currentCreateV3RoomSession } = await roomModule;
		const createV3RoomSession = currentCreateV3RoomSession as unknown as (
			input: ExpectedInput
		) => Promise<ExpectedSession>;
		const session = await createV3RoomSession(input(invalidApplication, () => undefined));
		probe.issueInputs.length = 0;
		const outcomes = await Promise.allSettled([
			session.issue({ action: "message", text: "oversized" }),
			session.issue({ action: "message", text: "survives-a" }),
			session.issue({ action: "message", text: "survives-b" }),
		]);
		expect(outcomes.map(({ status }) => status)).toEqual(["rejected", "fulfilled", "fulfilled"]);
		expect(
			probe.issueInputs.map(({ operations }) => operations.map(({ operation }) => Reflect.get(operation, "text")))
		).toEqual([
			["oversized", "survives-a", "survives-b"],
			["survives-a", "survives-b"],
		]);
		await session.close();
	});

	it("retries the exact node-selected prefix and suffix after a byte-budget split", async () => {
		probe.splitPrefixLength = 1;
		const { createV3RoomSession: currentCreateV3RoomSession } = await roomModule;
		const createV3RoomSession = currentCreateV3RoomSession as unknown as (
			input: ExpectedInput
		) => Promise<ExpectedSession>;
		const session = await createV3RoomSession(input(application(), () => undefined));
		probe.issueInputs.length = 0;
		await Promise.all([
			session.issue({ action: "message", text: "large-prefix" }),
			session.issue({ action: "message", text: "suffix" }),
		]);
		expect(probe.issueInputs.map(({ operations }) => operations.map(({ operation }) => operation))).toEqual([
			[
				{ action: "message", text: "large-prefix" },
				{ action: "message", text: "suffix" },
			],
			[{ action: "message", text: "large-prefix" }],
			[{ action: "message", text: "suffix" }],
		]);
		await session.close();
	});

	it("expands one genuine batch once for recovery and live projection without publishing a malformed prefix", async () => {
		const validBatch = accepted(0x61, {
			author: "author-batch",
			authorSequence: 7,
			epoch: 0,
			logicalTime: 9,
			operation: Object.freeze({
				action: "applicationBatch",
				batch: Object.freeze({
					entries: Object.freeze([
						Object.freeze({ logicalTime: 7, operation: Object.freeze({ action: "message", text: "first" }) }),
						Object.freeze({ logicalTime: 9, operation: Object.freeze({ action: "message", text: "second" }) }),
					]),
					version: 1,
				}),
			}),
		});
		const malformedBatch = accepted(0x62, {
			author: "author-hostile",
			authorSequence: 8,
			epoch: 0,
			logicalTime: 11,
			operation: Object.freeze({
				action: "applicationBatch",
				batch: Object.freeze({
					entries: Object.freeze([
						Object.freeze({ logicalTime: 10, operation: Object.freeze({ action: "message", text: "prefix" }) }),
						Object.freeze({
							logicalTime: 11,
							operation: Object.freeze({ action: "applicationBatch", batch: { entries: [], version: 1 } }),
						}),
					]),
					version: 1,
				}),
			}),
		});
		const productInvalidBatch = accepted(0x64, {
			author: "author-product-invalid",
			authorSequence: 9,
			epoch: 0,
			logicalTime: 11,
			operation: Object.freeze({
				action: "applicationBatch",
				batch: Object.freeze({
					entries: Object.freeze([
						Object.freeze({ logicalTime: 10, operation: Object.freeze({ action: "message", text: "prefix" }) }),
						Object.freeze({ logicalTime: 11, operation: Object.freeze({ action: "message", text: 7 }) }),
					]),
					version: 1,
				}),
			}),
		});
		const projected: readonly AcceptedOperation[][] = [];
		const snapshots = projected as AcceptedOperation[][];
		probe.recovered = [malformedBatch, productInvalidBatch, validBatch];
		const { createV3RoomSession: currentCreateV3RoomSession } = await roomModule;
		const createV3RoomSession = currentCreateV3RoomSession as unknown as (
			input: ExpectedInput
		) => Promise<ExpectedSession>;
		const session = await createV3RoomSession(
			input(
				application((projectInput) => {
					const operations = projectInput.currentEpochOperations;
					if (
						operations.some(
							({ operation }) =>
								Reflect.get(operation, "action") === "message" && typeof Reflect.get(operation, "text") !== "string"
						)
					) {
						throw new TypeError("D93515_PRODUCT_INVALID_BATCH");
					}
					snapshots.push([...operations]);
					return project(projectInput);
				}),
				() => undefined
			)
		);
		const validDigest = digest(validBatch);
		expect(snapshots.at(-1)).toEqual([
			{
				author: "author-batch",
				authorSequence: 7,
				logicalTime: 7,
				operation: { action: "message", text: "first" },
				operationCount: 2,
				operationIndex: 0,
				vertexDigest: validDigest,
			},
			{
				author: "author-batch",
				authorSequence: 7,
				logicalTime: 9,
				operation: { action: "message", text: "second" },
				operationCount: 2,
				operationIndex: 1,
				vertexDigest: validDigest,
			},
		]);
		expect(snapshots.flat().some(({ vertexDigest }) => vertexDigest === digest(malformedBatch))).toBe(false);
		expect(snapshots.flat().some(({ vertexDigest }) => vertexDigest === digest(productInvalidBatch))).toBe(false);
		probe.issueInputs.length = 0;
		await session.issue({ action: "message", text: "after-quarantine" });
		expect(probe.issueInputs[0]?.operations[0]?.logicalTime).toBe(13);
		const later = accepted(0x63, {
			author: "author-later",
			authorSequence: 1,
			epoch: 0,
			logicalTime: 13,
			operation: Object.freeze({ action: "message", text: "later" }),
		});
		await probe.activatedSink?.({ vertex: later });
		expect(snapshots.at(-1)?.map(({ operation }) => operation)).toEqual([
			{ action: "message", text: "first" },
			{ action: "message", text: "second" },
			{ action: "message", text: "later" },
		]);
		await session.close();

		probe.recovered = [];
		const liveSnapshots: AcceptedOperation[][] = [];
		const liveSession = await createV3RoomSession(
			input(
				application((projectInput) => {
					liveSnapshots.push([...projectInput.currentEpochOperations]);
					return project(projectInput);
				}),
				() => undefined
			)
		);
		await probe.activatedSink?.({ vertex: validBatch });
		expect(liveSnapshots.at(-1)).toEqual(snapshots[0]);
		await liveSession.close();

		const retainedSnapshots: AcceptedOperation[][] = [];
		const retainedSession = await createV3RoomSession(
			input(
				application((projectInput) => {
					retainedSnapshots.push([...projectInput.currentEpochOperations]);
					return project(projectInput);
				}),
				() => undefined
			)
		);
		probe.retainedVertex = validBatch;
		probe.retainedIngressHandler?.(Object.freeze({}));
		await Promise.resolve();
		await Promise.resolve();
		expect(retainedSnapshots.at(-1)).toEqual(snapshots[0]);
		await retainedSession.close();
	});

	it("rejects every promise owned by one failed batch while leaving the next snapshot independent", async () => {
		probe.issueBatchFailure = true;
		const { createV3RoomSession: currentCreateV3RoomSession } = await roomModule;
		const createV3RoomSession = currentCreateV3RoomSession as unknown as (
			input: ExpectedInput
		) => Promise<ExpectedSession>;
		const session = await createV3RoomSession(input(application(), () => undefined));
		probe.issueInputs.length = 0;
		const failed = await Promise.allSettled([
			session.issue({ action: "message", text: "first" }),
			session.issue({ action: "message", text: "second" }),
		]);
		expect(failed.map(({ status }) => status)).toEqual(["rejected", "rejected"]);
		expect(probe.issueInputs).toHaveLength(1);
		probe.issueBatchFailure = false;
		await expect(session.issue({ action: "message", text: "later" })).resolves.toBeUndefined();
		expect(probe.issueInputs).toHaveLength(2);
		await session.close();
	});

	it("puts signer reentry into the next room drain snapshot", async () => {
		const { createV3RoomSession: currentCreateV3RoomSession } = await roomModule;
		const createV3RoomSession = currentCreateV3RoomSession as unknown as (
			input: ExpectedInput
		) => Promise<ExpectedSession>;
		const session = await createV3RoomSession(input(application(), () => undefined));
		probe.issueInputs.length = 0;
		let reentered: Promise<void> | undefined;
		probe.onSign = () => {
			probe.onSign = undefined;
			reentered = session.issue({ action: "message", text: "reentrant" });
		};
		await Promise.all([
			session.issue({ action: "message", text: "first" }),
			session.issue({ action: "message", text: "second" }),
		]);
		await reentered;
		expect(probe.issueInputs.map(({ operations }) => operations.map(({ operation }) => operation))).toEqual([
			[
				{ action: "message", text: "first" },
				{ action: "message", text: "second" },
			],
			[{ action: "message", text: "reentrant" }],
		]);
		await session.close();
	});

	it("puts admitted-sink reentry into the next room drain snapshot", async () => {
		const { createV3RoomSession: currentCreateV3RoomSession } = await roomModule;
		const createV3RoomSession = currentCreateV3RoomSession as unknown as (
			input: ExpectedInput
		) => Promise<ExpectedSession>;
		const sessionHolder: { current?: ExpectedSession } = {};
		let reentered: Promise<void> | undefined;
		const selectedApplication = application((projectInput) => {
			if (
				projectInput.currentEpochOperations.length > 0 &&
				sessionHolder.current !== undefined &&
				reentered === undefined
			) {
				reentered = sessionHolder.current.issue({ action: "message", text: "sink-reentrant" });
			}
			return project(projectInput);
		});
		const session = await createV3RoomSession(input(selectedApplication, () => undefined));
		sessionHolder.current = session;
		probe.issueInputs.length = 0;
		probe.issueSinkVertex = accepted(0x45, {
			author: "author-local",
			authorSequence: 4,
			epoch: 0,
			logicalTime: 4,
			operation: Object.freeze({ action: "message", text: "durable" }),
		});
		await Promise.all([
			session.issue({ action: "message", text: "first" }),
			session.issue({ action: "message", text: "second" }),
		]);
		await reentered;
		expect(probe.issueInputs.map(({ operations }) => operations.map(({ operation }) => operation))).toEqual([
			[
				{ action: "message", text: "first" },
				{ action: "message", text: "second" },
			],
			[{ action: "message", text: "sink-reentrant" }],
		]);
		await session.close();
	});

	it("settles captured work and rejects new capture when close begins during the active node issue", async () => {
		let release = (): void => undefined;
		probe.issueBarrier = new Promise<void>((resolve) => {
			release = resolve;
		});
		const session = await openControlledRoom(input(application(), () => undefined));
		const owned = Promise.allSettled([
			session.issue({ action: "message", text: "first" }),
			session.issue({ action: "message", text: "second" }),
		]);
		await vi.waitFor(() => expect(probe.issueInputs).toHaveLength(1));
		const beforeClose = { ...probe.closeCounts };
		const closing = session.close();
		expect(session.close()).toBe(closing);
		await expect(session.issue({ action: "message", text: "too-late" })).rejects.toThrow("session is closed");
		expect(probe.closeCounts).toEqual({ ...beforeClose, transport: 1 });
		expect(probe.deactivations).toBe(0);
		release();
		expect((await owned).map(({ status }) => status)).toEqual(["fulfilled", "fulfilled"]);
		await closing;
		expect(probe.issueInputs).toHaveLength(1);
		expect(probe.publishCalls).toBe(2);
		expect(probe.pendingPublications).toBe(0);
		expect(probe.deactivations).toBe(1);
		expect(probe.closeCounts).toEqual({ ahe: 2, issuance: 2, journal: 2, queue: 1, transport: 1 });
	});

	it("finishes a queued control operation after the active message publishes during close", async () => {
		const session = await openControlledRoom(input(application(), () => undefined));
		const blocked = pausePublication(1);
		const owned = Promise.allSettled([
			session.issue({ action: "message", text: "active" }),
			session.issue({ action: "acl", text: "queued" }),
		]);
		await blocked.entered;
		const closing = session.close();
		expect(probe.issueInputs).toHaveLength(1);
		blocked.release();
		await closing;
		expect((await owned).map(({ status }) => status)).toEqual(["fulfilled", "fulfilled"]);
		expect(probe.issueInputs.map(({ operations }) => operations[0]?.operation.action)).toEqual(["message", "acl"]);
		expect(probe.publishCalls).toBe(4);
		expect(probe.pendingPublications).toBe(0);
		expect(probe.deactivations).toBe(1);
	});

	it("joins a publication already in flight and reports a subsequent row failure to both callers during close", async () => {
		const session = await openControlledRoom(input(application(), () => undefined));
		const blocked = pausePublication(1);
		probe.issueRowsPerRequest = 2;
		probe.publishFailureAtCall = 2;
		const owned = Promise.allSettled([
			session.issue({ action: "message", text: "first" }),
			session.issue({ action: "message", text: "second" }),
		]);
		await blocked.entered;
		const beforeClose = { ...probe.closeCounts };
		const closing = session.close();
		await expect(session.issue({ action: "message", text: "too-late" })).rejects.toThrow("session is closed");
		expect(probe.closeCounts).toEqual({ ...beforeClose, transport: 1 });
		expect(probe.deactivations).toBe(0);
		blocked.release();
		const failure = { status: "rejected", reason: new TypeError("v3 room publication failed: publish-failed") };
		expect(await owned).toEqual([failure, failure]);
		await closing;
		expect(probe.publishCalls).toBe(2);
		expect(probe.pendingPublications).toBe(1);
		expect(probe.deactivations).toBe(1);
		expect(probe.closeCounts).toEqual({ ahe: 2, issuance: 2, journal: 2, queue: 1, transport: 1 });
	});

	it("keeps a terminal sink failure while closing through the final outbox read and refuses the queued suffix", async () => {
		const failure = new Error("D9346_SINK_FAILED_DURING_CLOSE");
		const session = await openControlledRoom({
			...input(application(), () => undefined),
			onAcceptedVertex: () => {
				throw failure;
			},
		});
		const blocked = pausePublication(2);
		const owned = Promise.allSettled([
			session.issue({ action: "message", text: "active" }),
			session.issue({ action: "acl", text: "queued" }),
		]);
		await blocked.entered;
		const admitted = probe.activatedSink?.({
			vertex: accepted(0x52, { author: "author-a", authorSequence: 1, epoch: 0, logicalTime: 1 }),
		});
		const closing = session.close();
		await expect(admitted).rejects.toBe(failure);
		blocked.release();
		const rejected = { status: "rejected", reason: failure };
		expect(await owned).toEqual([rejected, rejected]);
		await closing;
		expect(probe.issueInputs).toHaveLength(1);
		expect(probe.publishCalls).toBe(2);
		expect(probe.deactivations).toBe(1);
		expect(probe.closeCounts).toEqual({ ahe: 2, issuance: 2, journal: 2, queue: 1, transport: 1 });
	});

	it("refolds one digest-keyed set identically across recovery order, replay, and opposite live order", async () => {
		const recovered = accepted(0x10, {
			author: "author-base",
			authorSequence: 1,
			epoch: 0,
			logicalTime: 0,
		});
		const earlierDigest = new Uint8Array(32).fill(0x7a);
		earlierDigest[31] = 0x23;
		const laterDigest = new Uint8Array(earlierDigest);
		laterDigest[31] = 0x24;
		const digestEarlier = accepted(earlierDigest, {
			author: "author-a",
			authorSequence: 1,
			epoch: 0,
			logicalTime: 1,
		});
		const digestLater = accepted(laterDigest, {
			author: "author-a",
			authorSequence: 1,
			epoch: 0,
			logicalTime: 1,
		});
		const sequenceLater = accepted(0x22, {
			author: "author-a",
			authorSequence: 2,
			epoch: 0,
			logicalTime: 1,
		});
		const authorLater = accepted(0x21, {
			author: "author-b",
			authorSequence: 1,
			epoch: 0,
			logicalTime: 1,
		});
		const logicalTimeLater = accepted(0x25, {
			author: "author-a",
			authorSequence: 1,
			epoch: 0,
			logicalTime: 2,
		});
		const projectionHidden = accepted(0x30, {
			author: "author-hidden",
			authorSequence: 1,
			epoch: 0,
			logicalTime: 19,
			operation: Object.freeze({ action: "projection-hidden" }),
		});
		const live = [logicalTimeLater, authorLater, sequenceLater, digestLater, digestEarlier];
		const expected = [recovered, digestEarlier, digestLater, sequenceLater, authorLater, logicalTimeLater].map(digest);
		// This scenario consumes declared node-owned order under reversed delivery;
		// it no longer asks the room to reconstruct an ordering comparator.
		probe.projectionOrderOverride = [
			recovered,
			digestEarlier,
			digestLater,
			sequenceLater,
			authorLater,
			projectionHidden,
			logicalTimeLater,
		].map(digest);
		const visibleApplication = application(project);
		const observed: Projection[] = [];
		probe.recovered = [projectionHidden, recovered];
		const { createV3RoomSession: currentCreateV3RoomSession } = await roomModule;
		const createV3RoomSession = currentCreateV3RoomSession as unknown as (
			input: ExpectedInput
		) => Promise<ExpectedSession>;
		const first = await createV3RoomSession(input(visibleApplication, (value) => observed.push(value)));
		expect(observed.at(-1)?.acceptedDigests).toEqual([digest(recovered)]);
		for (const vertex of live) await probe.activatedSink?.({ vertex });
		expect(observed.at(-1)?.acceptedDigests).toEqual(expected);
		const projectionCount = observed.length;
		await probe.activatedSink?.({ vertex: digestEarlier });
		expect(observed).toHaveLength(projectionCount);
		probe.issueRowsPerRequest = 3;
		await first.issue(Object.freeze({ action: "after-hidden-recovery" }));
		expect(probe.issueInputs.at(-1)?.operations.at(-1)?.logicalTime).toBe(21);
		expect(probe.publishCalls).toBe(4);
		await first.close();

		observed.length = 0;
		probe.recovered = [recovered, projectionHidden];
		const second = await createV3RoomSession(input(visibleApplication, (value) => observed.push(value)));
		for (const vertex of [...live].reverse()) await probe.activatedSink?.({ vertex });
		expect(observed.at(-1)?.acceptedDigests).toEqual(expected);
		await second.close();
	});

	it("rejects both batch promises when publication fails after durable acceptance", async () => {
		const { createV3RoomSession: currentCreateV3RoomSession } = await roomModule;
		const createV3RoomSession = currentCreateV3RoomSession as unknown as (
			input: ExpectedInput
		) => Promise<ExpectedSession>;
		probe.issueRowsPerRequest = 3;
		probe.publishFailureAtCall = 3;
		const durableBatch = accepted(0x43, {
			author: "author-local",
			authorSequence: 3,
			epoch: 0,
			logicalTime: 3,
			operation: Object.freeze({
				action: "applicationBatch",
				batch: Object.freeze({
					entries: Object.freeze([
						Object.freeze({ logicalTime: 3, operation: Object.freeze({ action: "message", text: "first" }) }),
						Object.freeze({ logicalTime: 5, operation: Object.freeze({ action: "message", text: "second" }) }),
					]),
					version: 1,
				}),
			}),
		});
		probe.issueSinkVertex = durableBatch;
		const session = await createV3RoomSession(input(application(), () => undefined));
		const outcomes = await Promise.allSettled([
			session.issue(Object.freeze({ action: "message", text: "first" })),
			session.issue(Object.freeze({ action: "message", text: "second" })),
		]);
		expect(outcomes.map(({ status }) => status)).toEqual(["rejected", "rejected"]);
		expect(probe.publishCalls).toBe(3);
		expect(probe.pendingPublications).toBe(1);
		await session.close();

		probe.issueSinkVertex = undefined;
		probe.publishFailureAtCall = undefined;
		probe.recovered = [durableBatch];
		const recovered: Projection[] = [];
		const reopened = await createV3RoomSession(input(application(), (projection) => recovered.push(projection)));
		expect(recovered.at(-1)?.acceptedDigests).toEqual([digest(durableBatch), digest(durableBatch)]);
		expect(probe.issueInputs).toHaveLength(1);
		await reopened.close();
	});

	it("surfaces a post-commit admitted-sink failure through terminalFailure", async () => {
		const { createV3RoomSession: currentCreateV3RoomSession } = await roomModule;
		const createV3RoomSession = currentCreateV3RoomSession as unknown as (
			input: ExpectedInput
		) => Promise<ExpectedSession>;
		probe.issueSinkVertex = accepted(0x44, {
			author: "author-local",
			authorSequence: 4,
			epoch: 0,
			logicalTime: 4,
			operation: Object.freeze({ action: "sink-failure" }),
		});
		const session = await createV3RoomSession(
			input(
				application((projectInput) => {
					if (projectInput.currentEpochOperations.length > 0) throw new Error("D9351_SINK_FAILURE");
					return project(projectInput);
				}),
				() => undefined
			)
		);
		const outcomes = await Promise.allSettled([
			session.issue(Object.freeze({ action: "message", text: "committed-before-sink-a" })),
			session.issue(Object.freeze({ action: "message", text: "committed-before-sink-b" })),
		]);
		expect(outcomes.map(({ status }) => status)).toEqual(["rejected", "rejected"]);
		await expect(session.issue(Object.freeze({ action: "must-remain-terminal" }))).rejects.toThrow(
			"D9351_SINK_FAILURE"
		);
		expect(probe.issueInputs).toHaveLength(1);
		expect(probe.deactivations).toBe(1);
		await session.close();
	});

	it("keeps projector failure recoverable and releases every opened owner exactly once", async () => {
		probe.recovered = [accepted(1, { author: "author-a", authorSequence: 1, epoch: 0, logicalTime: 1 })];
		const { createV3RoomSession: currentCreateV3RoomSession } = await roomModule;
		const createV3RoomSession = currentCreateV3RoomSession as unknown as (
			input: ExpectedInput
		) => Promise<ExpectedSession>;
		await expect(
			createV3RoomSession(
				input(
					application(() => {
						throw new Error("D9346_PROJECTOR_FAILURE");
					}),
					() => undefined
				)
			)
		).rejects.toThrow("D9346_PROJECTOR_FAILURE");
		expect(probe.closeCounts).toEqual({ ahe: 2, issuance: 2, journal: 2, queue: 0, transport: 0 });

		const recovered: Projection[] = [];
		const session = await createV3RoomSession(input(application(), (value) => recovered.push(value)));
		expect(recovered).toHaveLength(1);
		await session.close();
		await session.close();
		expect(probe.closeCounts).toEqual({ ahe: 4, issuance: 4, journal: 4, queue: 1, transport: 1 });
		expect(probe.deactivations).toBe(1);
	});

	it("opens E1 only from the signed accepted roster and current writer projection", async () => {
		probe.recovered = [
			accepted(1, {
				author: "author-writer",
				authorSequence: 1,
				epoch: 0,
				logicalTime: 1,
				operation: Object.freeze({ action: "join", peerId: "peer-writer" }),
			}),
			accepted(2, {
				author: "author-reader",
				authorSequence: 1,
				epoch: 0,
				logicalTime: 2,
				operation: Object.freeze({ action: "join", peerId: "peer-reader" }),
			}),
		];
		const widenedProjection = application((projectInput) => {
			const value = project(projectInput);
			return { ...value, writerAuthors: ["author-writer", "author-reader"] };
		});
		const { createV3RoomSession: currentCreateV3RoomSession } = await roomModule;
		const createV3RoomSession = currentCreateV3RoomSession as unknown as (
			input: ExpectedInput
		) => Promise<ExpectedSession>;
		const session = await createV3RoomSession(input(widenedProjection, () => undefined));
		session.openEphemeral({ maxMessageBytes: 65_536, maxSequencedKeys: 1, maxSequencedSenders: 2 });
		const provider = probe.ephemeralProvider;
		expect(provider).toBeDefined();
		expect(provider?.authorForPeer("peer-writer")).toBe("author-writer");
		expect(provider?.currentAuthority()).toEqual({
			aclDigest: "c".repeat(64),
			anchorDigest: probe.projectionAnchor,
			epoch: 0,
			isCurrentMember: expect.any(Function),
			isCurrentWriter: expect.any(Function),
			objectId: `creator:${"d".repeat(32)}`,
		});
		expect(provider?.isCurrentWriter("author-writer")).toBe(true);
		expect(provider?.isCurrentWriter(provider.authorForPeer("peer-reader") ?? "")).toBe(false);
		expect(provider?.authorForPeer("peer-unknown")).toBeUndefined();
		await session.close();
		expect(() =>
			session.openEphemeral({ maxMessageBytes: 65_536, maxSequencedKeys: 1, maxSequencedSenders: 2 })
		).toThrow();
	});
});
