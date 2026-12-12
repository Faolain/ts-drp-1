/* eslint-disable @typescript-eslint/explicit-function-return-type -- controlled module factories expose exact room/plane probes. */
import "fake-indexeddb/auto";
import { ed25519 } from "@noble/curves/ed25519.js";
import { encodeCanonical, hashDomain } from "@ts-drp/canonical";
import type { SettlementPlan } from "@ts-drp/issuance-store";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { microtaskTurns, observeResult } from "./fixtures/phase-6b-d110c-0c1f5b0w/manual-review-probe.js";
import type { V3RoomCreatorInviteMaterial } from "../examples/v3-room/src/index.js";
import type * as CreatorAdoption from "../packages/node/src/creator-adoption.js";
import type * as Live from "../packages/node/src/v3-live.js";

const probe = vi.hoisted(() => ({
	projectionHandles: new WeakMap<object, { vertices: unknown[]; anchorDigest: string; controlDigests: Set<string> }>(),
	projectionAnchor: "b".repeat(64),
	issued: new Map<number, Uint8Array>(),
	reserved: false,
	activationCount: 0,
	policy: undefined as undefined | { derive(operations: unknown[]): object },
	afterEffect: undefined as undefined | ((sequence: number) => void),
	acceptedActions: [] as string[],
	completedSources: [] as unknown[],
	events: [] as string[],
	issueInputs: [] as Readonly<Record<string, unknown>>[],
	issueOutcomes: [] as (Readonly<Record<string, unknown>> & { readonly applyEffect?: boolean })[],
	journalInstalled: true,
	nextCapabilityId: 0,
	nextSequence: 20,
	plan: null as Readonly<Record<string, unknown>> | null,
	profileId: "creator-trusted-settlement-v1",
	publicationOutcomes: [] as Readonly<Record<string, unknown>>[],
	rebasePages: [] as unknown[],
	rebaseReads: 0,
	recoveredVertices: [] as Readonly<Record<string, unknown>>[],
	settlementPlanReads: 0,
	settlementPlanWrites: [] as Readonly<Record<string, unknown>>[],
	splitPrefixLength: null as number | null,
	sourceOwners: [] as number[],
}));

const seed = new Uint8Array(32).fill(71);
const publicKey = ed25519.getPublicKey(seed);
const AUTHOR = Buffer.from(publicKey).toString("hex");
const OBJECT_ID = `creator:${"d".repeat(32)}`;

function detachedPlan(plan: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
	const scope = Reflect.get(plan, "scope") as Readonly<Record<string, unknown>>;
	const entries = Reflect.get(plan, "entries") as readonly Readonly<Record<string, unknown>>[];
	return Object.freeze({
		entries: Object.freeze(
			entries.map((entry) =>
				Object.freeze({
					disposition: Reflect.get(entry, "disposition"),
					...(Object.hasOwn(entry, "replacementProgress")
						? {
								replacementProgress: structuredClone(Reflect.get(entry, "replacementProgress")),
							}
						: {}),
					replacementSequence: Reflect.get(entry, "replacementSequence"),
					sourceDigest: new Uint8Array(Reflect.get(entry, "sourceDigest") as Uint8Array),
					sourceSequence: Reflect.get(entry, "sourceSequence"),
				})
			)
		),
		fenceSequence: Reflect.get(plan, "fenceSequence"),
		revision: Reflect.get(plan, "revision"),
		scope: Object.freeze({ author: Reflect.get(scope, "author"), objectId: Reflect.get(scope, "objectId") }),
	});
}

function applyPlanEffect(effect: Readonly<Record<string, unknown>>, sequence: number): void {
	const current = probe.plan;
	if (current === null) throw new TypeError("controlled settlement plan is absent");
	const entries = Reflect.get(current, "entries") as readonly Readonly<Record<string, unknown>>[];
	const kind = Reflect.get(effect, "kind");
	if (kind === "fence") {
		probe.plan = detachedPlan(
			Object.freeze({
				...current,
				fenceSequence: sequence,
				revision: (Reflect.get(current, "revision") as number) + 1,
			})
		);
		return;
	}
	if (kind !== "replacement") throw new TypeError("controlled settlement effect is invalid");
	const sourceSequence = Reflect.get(effect, "sourceSequence");
	const selected = entries.findIndex((entry) => Reflect.get(entry, "sourceSequence") === sourceSequence);
	if (selected < 0) throw new TypeError("controlled settlement entry is absent");
	const fromIntent = Reflect.get(effect, "fromIntent");
	const throughIntent = Reflect.get(effect, "throughIntent");
	probe.plan = detachedPlan(
		Object.freeze({
			...current,
			entries: Object.freeze(
				entries.map((entry, index) =>
					index === selected
						? fromIntent === undefined
							? Object.freeze({ ...entry, replacementSequence: sequence })
							: Object.freeze({
									...entry,
									replacementProgress: Object.freeze({
										...(Reflect.get(entry, "replacementProgress") as object),
										chunks: Object.freeze([
											...((Reflect.get(
												Reflect.get(entry, "replacementProgress") as object,
												"chunks"
											) as readonly object[]) ?? []),
											Object.freeze({
												lastLogicalTime: Number(throughIntent) + 40,
												replacementSequence: sequence,
												throughIntent,
											}),
										]),
									}),
									replacementSequence:
										throughIntent === Reflect.get(Reflect.get(entry, "replacementProgress") as object, "intentCount")
											? sequence
											: null,
								})
						: entry
				)
			),
			revision: (Reflect.get(current, "revision") as number) + 1,
		})
	);
}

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
	return Object.freeze({
		controlDigests: Object.freeze([...controlDigests].sort()),
		objectId: `creator:${"d".repeat(32)}`,
		epoch: 0,
		anchorDigest,
		digests: Object.freeze(digests),
	});
}

vi.mock("@ts-drp/control-plane", async (importOriginal) => ({
	...(await importOriginal()),
	createCurrentAnchorTrustStore: () => ({
		install: () => Promise.resolve({ ok: true, trust: { profileId: probe.profileId } }),
		open: () => Promise.resolve({ ok: true, trust: { profileId: probe.profileId } }),
	}),
}));

vi.mock("@ts-drp/storage", async (importOriginal) => ({
	...(await importOriginal()),
	parseStorageObjectId: (value: string) => ({ ok: true, value }),
}));

vi.mock("@ts-drp/storage-browser", async (importOriginal) => ({
	...(await importOriginal()),
	createBrowserAheDurableStore: () => Promise.resolve({ close: () => Promise.resolve() }),
}));

vi.mock("@ts-drp/node/creator-adoption", async (importOriginal) => {
	const original = await importOriginal<typeof CreatorAdoption>();
	return {
		...original,
		// This controlled plane always starts at its authenticated genesis.
		selectRetainedCreatorSuccessorAdoption: () => Promise.resolve(null),
	};
});

vi.mock("../packages/storage-browser/dist/src/issuance.js", async (importOriginal) => ({
	...(await importOriginal()),
	createBrowserDurableIssuanceStore: () =>
		Promise.resolve({
			close: () => Promise.resolve(),
			compareAndMarkOutboxPublished: () => Promise.resolve(),
			readIssued: (_scope: unknown, sequence: number) => {
				const canonicalPreimageBytes = probe.issued.get(sequence);
				return Promise.resolve(
					canonicalPreimageBytes === undefined
						? null
						: { envelope: { canonicalPreimageBytes }, issuedRecord: { envelope: { canonicalPreimageBytes } } }
				);
			},
			readLineage: () => Promise.resolve({ exhausted: false, next: probe.nextSequence }),
			readOutboxPage: () => Promise.resolve([]),
			readSettlementPlan: () => {
				probe.settlementPlanReads += 1;
				probe.events.push("plan-read");
				return Promise.resolve(probe.plan === null ? null : detachedPlan(probe.plan));
			},
			transactIssue: () => Promise.reject(new Error("controlled active plane owns issue transactions")),
			transactWriteSettlementPlan: (input: Readonly<Record<string, unknown>>) => {
				const expectedRevision = Reflect.get(input, "expectedRevision");
				const currentRevision = probe.plan === null ? null : Reflect.get(probe.plan, "revision");
				if (expectedRevision !== currentRevision) throw new TypeError("controlled settlement CAS changed");
				const plan = detachedPlan(Reflect.get(input, "plan") as Readonly<Record<string, unknown>>);
				probe.events.push("plan-write");
				probe.settlementPlanWrites.push(Object.freeze({ ...input, plan }));
				probe.plan = plan;
				return Promise.resolve(detachedPlan(plan));
			},
		}),
}));

vi.mock("../packages/storage-browser/dist/src/live-journal.js", async (importOriginal) => ({
	...(await importOriginal()),
	createBrowserDurableLiveJournalStore: () =>
		Promise.resolve({
			appendAccepted: () => Promise.resolve({ ok: true }),
			close: () => Promise.resolve(),
			installGenesis: () => Promise.resolve({ idempotent: true, ok: true }),
			readPage: () => Promise.resolve({ nextSequence: null, ok: true, rows: [] }),
			readiness: () =>
				Promise.resolve({
					ok: true,
					ready: true,
					rowCount: 1,
					scope: { anchorDigest: probe.projectionAnchor, epoch: 0, objectId: `creator:${"d".repeat(32)}` },
					snapshot: {
						genesisDigest: "1".repeat(64),
						highWatermark: 0,
						kind: "v3-live-journal-snapshot-token-1",
						orderedRowDigest: "2".repeat(64),
						parametersDigest: "3".repeat(64),
						scope: { anchorDigest: probe.projectionAnchor, epoch: 0, objectId: `creator:${"d".repeat(32)}` },
						snapshotDigest: "4".repeat(64),
					},
				}),
		}),
}));

vi.mock("@ts-drp/protocol-v3", async (importOriginal) => ({
	...(await importOriginal()),
	createAdmissionBoundTransactionalVertexIssuer: () => ({ issue: () => Promise.resolve({}) }),
	prepareBlueprintAdmission: () => ({}),
}));

function acceptedVertex(
	operation: Readonly<Record<string, unknown>>,
	logicalTime: number,
	authorSequence: number,
	digestByte: number
): Readonly<Record<string, unknown>> {
	return Object.freeze({
		anchor: probe.projectionAnchor,
		author: AUTHOR,
		authorSequence,
		dependencies: Object.freeze([probe.projectionAnchor]),
		digest: new Uint8Array(32).fill(digestByte),
		epoch: 0,
		kind: "drp-vertex",
		logicalTime,
		objectId: OBJECT_ID,
		operation,
		protocolMajor: 3,
	});
}

vi.mock("@ts-drp/node/v3-live", async (importOriginal) => {
	const original = await importOriginal<typeof Live>();
	return {
		...original,
		deactivateV3LivePlaneJoined: (plane: { deactivate(): void }) => {
			plane.deactivate();
			return Promise.resolve();
		},
		resumeV3PendingIssuanceIntent: (plane: object) => {
			if (!probe.projectionHandles.has(plane)) throw new TypeError("inactive controlled resume owner");
			return Promise.resolve({ ok: true, kind: "none" });
		},
		authorizeV3NewLocalOperation: (input: Parameters<typeof original.authorizeV3NewLocalOperation>[0]) =>
			typeof input.plane === "object" && input.plane !== null && probe.projectionHandles.has(input.plane)
				? { ok: true }
				: { ok: false, kind: "not-active", detail: "controlled current-Writer fixture plane is inactive" },
		readV3ApplicationProjectionOrder: (input: { plane?: unknown }) => {
			const plane = input?.plane;
			const state = typeof plane === "object" && plane !== null ? probe.projectionHandles.get(plane) : undefined;
			return state === undefined
				? { ok: false, kind: "not-active", detail: "controlled projection plane is inactive" }
				: { ok: true, order: controlledProjectionOrder(state.vertices, state.anchorDigest, state.controlDigests) };
		},
		prepareV3LiveGeneration: (input: {
			pinnedGenesisAnchorDigest: string;
			settlementPolicy: { derive(operations: unknown[]): object };
		}) => {
			probe.policy = input.settlementPolicy;
			// Both target and displaced material are prepared before journal readiness.
			// Only activation can replace the current projection anchor.
			probe.nextCapabilityId += 1;
			return Promise.resolve({
				capability: Object.freeze({ anchor: input.pinnedGenesisAnchorDigest, id: probe.nextCapabilityId }),
				descriptor: {
					anchorDigest: input.pinnedGenesisAnchorDigest,
					blueprintDigest: "b".repeat(64),
					objectId: OBJECT_ID,
					epoch: 0,
					signerSetDigest: "c".repeat(64),
					trustProfile: "creator-only",
				},
				ok: true,
			});
		},
		recoverV3LiveReplica: (input: Readonly<Record<string, unknown>>) => {
			const targetCapability = Reflect.get(input, "capability");
			if (typeof targetCapability === "object" && targetCapability !== null) {
				const anchor = Reflect.get(targetCapability, "anchor");
				if (typeof anchor === "string") probe.projectionAnchor = anchor;
			}
			return Promise.resolve({
				capability: {},
				descriptor: {
					recoveredVertices: probe.recoveredVertices,
					applicationProjectionOrder: controlledProjectionOrder(probe.recoveredVertices),
				},
				ok: true,
			});
		},
		activateV3LivePlane: (input: Readonly<Record<string, unknown>>) => {
			const vertices: unknown[] = [...probe.recoveredVertices];
			// Existing recovered rows declare no controls; settlement fence issuance below records its exact digest.
			const controlDigests = new Set<string>();
			probe.activationCount += 1;
			const ownerId = probe.activationCount;
			const sink = Reflect.get(input, "onAdmittedVertex") as
				| ((delivery: Readonly<Record<string, unknown>>) => void | Promise<void>)
				| undefined;
			const admittedSink = (delivery: Readonly<Record<string, unknown>>) => {
				vertices.push(Reflect.get(delivery, "vertex"));
				return sink?.(delivery);
			};
			const result = {
				handle: {
					epoch: 0,
					beginTerminalTransition: () => Promise.resolve({ kind: "not-active", ok: false }),
					completeRebaseSource: (source: unknown) => {
						probe.completedSources.push(source);
						probe.events.push(`complete:${String(Reflect.get(source as object, "authorSequence"))}`);
						return Promise.resolve({ kind: "published", ok: true });
					},
					currentEphemeralAuthority: () => undefined,
					deactivate: () => {
						probe.projectionHandles.delete(result.handle);
					},
					issueLocal: async (issueInput: Readonly<Record<string, unknown>>) => {
						if (probe.reserved) throw new Error("controlled floor reservation must end before issuance");
						probe.issueInputs.push(issueInput);
						const operations = Reflect.get(issueInput, "operations") as readonly Readonly<Record<string, unknown>>[];
						if (probe.splitPrefixLength !== null && operations.length > probe.splitPrefixLength) {
							return Object.freeze({
								detail: "controlled genuine-size split",
								kind: "split-required",
								ok: false,
								prefixLength: probe.splitPrefixLength,
							});
						}
						const first = operations[0] as Readonly<Record<string, unknown>>;
						const operation = Reflect.get(first, "operation") as Readonly<Record<string, unknown>>;
						const action = String(Reflect.get(operation, "action"));
						const sequence = probe.nextSequence;
						probe.nextSequence += 1;
						const planEffect = Reflect.get(issueInput, "planEffect") as Readonly<Record<string, unknown>> | undefined;
						const effectivePlanEffect =
							action === "$drp.author-fence.v1" ? Object.freeze({ kind: "fence" }) : planEffect;
						probe.events.push(
							action === "$drp.author-fence.v1"
								? `issue:fence:${sequence}`
								: `issue:${String(Reflect.get(planEffect ?? {}, "sourceSequence") ?? "ordinary")}:${action}`
						);
						const selectedOutcome = probe.issueOutcomes.shift();
						if (selectedOutcome?.signedUnchanged === true) {
							const sign = Reflect.get(issueInput, "signRegisteredVertexDigest") as (
								value: Uint8Array
							) => Promise<Uint8Array>;
							await sign(new Uint8Array(32));
							// This focused controlled trace entered signing but observed an
							// unchanged native plan/lineage before original owner recovery.
							probe.nextSequence = sequence;
						}
						if (
							effectivePlanEffect !== undefined &&
							(selectedOutcome?.applyEffect !== false || selectedOutcome === undefined)
						) {
							applyPlanEffect(effectivePlanEffect, sequence);
							probe.issued.set(sequence, encodeCanonical({ epoch: 0, logicalTime: first.logicalTime, operation }));
						}
						if (selectedOutcome !== undefined) {
							probe.afterEffect?.(sequence);
							probe.afterEffect = undefined;
							const { applyEffect: _applyEffect, ...outcome } = selectedOutcome;
							return Object.freeze(outcome);
						}
						if (action === "$drp.author-fence.v1") {
							const fence = acceptedVertex(operation, Reflect.get(first, "logicalTime") as number, sequence, sequence);
							vertices.push(fence);
							controlDigests.add(Buffer.from(Reflect.get(fence, "digest") as Uint8Array).toString("hex"));
						}
						if (action !== "$drp.author-fence.v1" && admittedSink !== undefined) {
							probe.acceptedActions.push(action);
							await admittedSink(
								Object.freeze({
									exactReceivedCanonicalPreimageBytes: new Uint8Array(),
									signature: new Uint8Array(64),
									transportSender: "peer:local",
									vertex: acceptedVertex(operation, Reflect.get(first, "logicalTime") as number, sequence, sequence),
								})
							);
						}
						return Object.freeze({
							authorSequence: sequence,
							digest: sequence.toString(16).padStart(64, "0"),
							kind: "accepted",
							ok: true,
						});
					},
					publishPending: () => {
						probe.events.push("publish");
						return Promise.resolve(probe.publicationOutcomes.shift() ?? { kind: "empty", ok: true });
					},
					readRebaseOutbox: () => {
						probe.rebaseReads += 1;
						const page = probe.rebasePages.shift() ?? { kind: "empty", ok: true };
						if (typeof page !== "object" || page === null || Reflect.get(page, "kind") !== "displaced")
							return Promise.resolve(page);
						const row = Reflect.get(page, "source") as Record<string, unknown>;
						const ownedSource = Object.freeze({
							...row,
							epoch: 0,
							frontierDisplaced: false,
							requiresCreatorSelection: false,
							withDependencies: (
								inspect: (view: { readExactCanonicalCensus(): Uint8Array }, bytes: number) => Promise<void>
							) => {
								if (!probe.reserved || !probe.projectionHandles.has(result.handle) || probe.plan === null)
									throw new Error("controlled source custody is inactive");
								const bytes = encodeCanonical({
									activeUnsettled: {
										sourceSequence: row.authorSequence,
										sourceDigest: new Uint8Array(Buffer.from(String(row.vertexDigest), "hex")),
									},
									currentJournal: { scope: { objectId: OBJECT_ID, epoch: 0, anchorDigest: probe.projectionAnchor } },
									debt: [{ scope: { author: AUTHOR, objectId: OBJECT_ID }, planIndex: 0 }],
									nativeIssuance: { rows: { plans: [detachedPlan(probe.plan)] } },
								});
								return inspect({ readExactCanonicalCensus: () => bytes.slice() }, bytes.byteLength);
							},
							prepareReplacements: (sources: { intents: { operation: unknown }[] }[]) => {
								const policy = probe.policy;
								if (!probe.projectionHandles.has(result.handle) || !policy)
									throw new TypeError("inactive controlled preparation owner");
								return Promise.resolve(
									sources.map((source) => policy.derive(source.intents.map((intent) => intent.operation)))
								);
							},
							issueReplacement: (input: Readonly<Record<string, unknown>>) => {
								probe.sourceOwners.push(ownerId);
								return result.handle.issueLocal(input);
							},
						});
						return Promise.resolve(Object.freeze({ ...page, source: ownedSource }));
					},
					republishRetained: () => Promise.resolve({ kind: "empty", ok: true }),
				},
				ok: true,
			};
			probe.projectionHandles.set(result.handle, { vertices, anchorDigest: probe.projectionAnchor, controlDigests });
			return result;
		},
		routeV3Ingress: () => false,
		routeV3RetainedIngress: () => false,
	};
});

const roomModule = import("../examples/v3-room/src/index.js");
const sixDatabaseStorageHost = (await roomModule).createBrowserV3SixDatabaseStorageHost();

async function invite(target: boolean): Promise<V3RoomCreatorInviteMaterial> {
	const signers = [{ publicKey: AUTHOR, signerId: "creator" }];
	return (await roomModule).createV3RoomCreatorInviteMaterial({
		blueprintDigest: "b".repeat(64),
		objectId: OBJECT_ID,
		exactCanonicalApplicationStateBytes: encodeCanonical([target]),
		exactCanonicalLatchedAclBytes: encodeCanonical({
			epoch: 0,
			kind: "drp-v3-latched-acl",
			members: [
				{
					author: AUTHOR,
					finalityKey: AUTHOR,
					groups: ["admin", "finality", "writer"],
				},
			],
			objectId: OBJECT_ID,
			permissionless: false,
			version: probe.profileId === "creator-trusted-settlement-v1" ? 3 : 1,
		}),
		exactCanonicalParametersCarrierBytes: encodeCanonical({
			maxDependencies: 16,
			maxEpochBytes: 8_388_608,
			maxEpochVertices: 8_192,
			maxPendingBytes: 16_777_216,
			maxPendingEntries: 4_096,
			maxSnapshotBytes: 268_435_456,
			snapshotChunkBytes: 131_072,
		}),
		exactCanonicalProfileBytes: encodeCanonical({
			cryptoSuiteId: "ed25519-sha256-v3",
			profileId: probe.profileId,
			quorum: 1,
			signers,
		}),
		exactCanonicalSignerSetBytes: encodeCanonical(signers),
		signGenesisAnchorDigest: (value) => Promise.resolve(ed25519.sign(value, seed)),
	});
}

function application(
	overrides: Readonly<Record<string, "expire" | "manual-review" | "rebase" | "transform">> = {}
): Readonly<Record<string, unknown>> {
	const actions = Object.freeze(["acl", "expire-me", "message", "review-me", "transform-me"]);
	const displacementPolicies = Object.freeze({
		"acl": "manual-review" as const,
		"expire-me": "expire" as const,
		"message": "rebase" as const,
		"review-me": "manual-review" as const,
		"transform-me": "transform" as const,
		...overrides,
	});
	return Object.freeze({
		batchableOperationActions: actions,
		bootstrapOperation: Object.freeze({ action: "join", peerId: "peer:local" }),
		canonicalBlueprintPackageBytes: encodeCanonical({ manifest: { operations: [] } }),
		catalog: Object.freeze({
			blueprintDigests: Object.freeze(["b".repeat(64)]),
			catalogDigest: "c".repeat(64),
			resolve: () =>
				Object.freeze({
					blueprintDigest: "b".repeat(64),
					canonicalBlueprintPackageBytes: encodeCanonical({ manifest: { operations: [] } }),
				}),
		}),
		displacedOperationIdentity: (operation: Readonly<Record<string, unknown>>) => {
			const action = String(Reflect.get(operation, "action"));
			probe.events.push(`policy:${action}`);
			return String(Reflect.get(operation, "clientOperationId") ?? action);
		},
		displacementPolicies,
		projectAcceptedOperations: () =>
			Object.freeze({ acceptedDigests: [], transportPeerAuthors: [], writerAuthors: [] }),
		transformDisplacedOperation: (operation: Readonly<Record<string, unknown>>) =>
			Object.freeze({ ...operation, transformed: true }),
	});
}

function roomInput(selectedApplication = application()): Readonly<Record<string, unknown>> {
	return Object.freeze({
		application: selectedApplication,
		storageHost: sixDatabaseStorageHost,
		author: AUTHOR,

		databaseName: "settlement-target-plane",
		initialLogicalTime: 40,
		issuanceDatabaseName: "settlement-shared-lineage",
		objectId: OBJECT_ID,
		onAcceptedVertex: () => undefined,
		onProjection: () => undefined,
		openTransport: () => ({
			close: () => undefined,
			networkNode: {},
			openEphemeral: () => ({ close: () => undefined }),
			requestRetainedHistory: () => undefined,
			setIngressHandler: () => undefined,
			setRetainedPublisher: () => undefined,
		}),
		publicKeyBytes: publicKey,

		signRegisteredVertexDigest: () => Promise.resolve(new Uint8Array(64)),
	});
}

function intent(
	action: string,
	clientOperationId: string,
	logicalTime: number
): Readonly<{
	readonly logicalTime: number;
	readonly operation: Readonly<{
		readonly action: string;
		readonly clientOperationId: string;
		readonly transformed?: boolean;
	}>;
	readonly operationCount: number;
	readonly operationIndex: number;
}> {
	return Object.freeze({
		logicalTime,
		operation: Object.freeze({
			action,
			clientOperationId,
			...(action === "transform-me" ? { transformed: false } : {}),
		}),
		operationCount: 1,
		operationIndex: 0,
	});
}

function displaced(
	authorSequence: number,
	vertexDigest: string,
	intents: readonly Readonly<Record<string, unknown>>[],
	publishState: "pending" | "published" = "pending"
): Readonly<Record<string, unknown>> {
	return Object.freeze({
		kind: "displaced",
		ok: true,
		source: Object.freeze({
			author: AUTHOR,
			authorSequence,
			intents: Object.freeze(intents),
			publishState,
			vertexDigest,
		}),
	});
}

function entry(
	sourceSequence: number,
	disposition: "expire" | "manual-review" | "rebase" | "transform",
	replacementSequence: number | null = null,
	digestByte = sourceSequence
): Readonly<Record<string, unknown>> {
	return Object.freeze({
		disposition,
		replacementSequence,
		sourceDigest: new Uint8Array(32).fill(digestByte),
		sourceSequence,
	});
}

function plan(
	entries: readonly Readonly<Record<string, unknown>>[],
	fenceSequence: number | null = null,
	revision = 0
): SettlementPlan {
	return detachedPlan(
		Object.freeze({
			entries: Object.freeze(entries),
			fenceSequence,
			revision,
			scope: Object.freeze({ author: AUTHOR, objectId: OBJECT_ID }),
		})
	) as unknown as SettlementPlan;
}

function selectedActions(): readonly string[] {
	return probe.issueInputs.flatMap((input) => {
		const operations = Reflect.get(input, "operations");
		return Array.isArray(operations)
			? operations.map((selected) => String(Reflect.get(Reflect.get(selected, "operation") as object, "action")))
			: [];
	});
}

async function openRoom(): Promise<{
	close(): Promise<void>;
	issue(operation: Readonly<Record<string, unknown>>): Promise<void>;
}> {
	const create = Reflect.get(await roomModule, "createV3RoomSession") as (input: unknown) => Promise<{
		confirmCurrent(statement: {
			objectId: string;
			epoch: number;
			anchorDigest: string;
			frontiers: [];
		}): Promise<string>;
		close(): Promise<void>;
		issue(operation: Readonly<Record<string, unknown>>): Promise<void>;
	}>;
	const creatorInvite = await invite(true);
	probe.projectionAnchor = creatorInvite.pinnedGenesisAnchorDigest;
	// A persisted fence can be reused only after reopening its own epoch.
	const priorFence = probe.plan?.fenceSequence;
	if (typeof priorFence === "number" && !probe.issued.has(priorFence)) {
		probe.issued.set(
			priorFence,
			encodeCanonical({
				epoch: 0,
				logicalTime: 40,
				operation: { action: "$drp.author-fence.v1", fenceSequence: priorFence, version: 1 },
			})
		);
	}
	const session = await create({
		...roomInput(),
		creatorInvite,
		rebaseSourceInvite: await invite(false),
		roomHeadAuthority: {
			initialization: { kind: "reopen" },
			acquireNativeReadReservation: () => {
				if (probe.reserved) throw new TypeError("overlapping controlled floor reservations");
				probe.reserved = true;
				return Promise.resolve({
					check: () => {
						expect(probe.reserved).toBe(true);
						return Promise.resolve();
					},
					release: () => {
						expect(probe.reserved).toBe(true);
						probe.reserved = false;
						return Promise.resolve();
					},
				});
			},
			begin: () => Promise.resolve({ ok: false, reason: "conflict" }),
			commit: () => Promise.resolve({ ok: false, reason: "conflict" }),
			create: () => Promise.resolve({ ok: false, reason: "conflict" }),
			migrate: () => Promise.resolve({ ok: false, reason: "conflict" }),
			read: () =>
				Promise.resolve({
					ok: true,
					state: {
						stable: { objectId: OBJECT_ID, epoch: 0, currentAnchorDigest: creatorInvite.pinnedGenesisAnchorDigest },
						pending: null,
					},
				}),
		},
	});
	// This controlled writer has a prior local lineage. The creator's authenticated
	// current view of the target genesis contains no admitted predecessor rows.
	expect(
		await session.confirmCurrent({
			objectId: OBJECT_ID,
			epoch: 0,
			anchorDigest: creatorInvite.pinnedGenesisAnchorDigest,
			frontiers: [],
		})
	).toBe("current");
	return session;
}

async function settleRoomWork(): Promise<void> {
	for (let turn = 0; turn < 64; turn += 1) await Promise.resolve();
}

beforeEach(() => {
	probe.projectionHandles = new WeakMap();
	probe.projectionAnchor = "b".repeat(64);
	probe.issued.clear();
	probe.reserved = false;
	probe.activationCount = 0;
	probe.afterEffect = undefined;
	probe.acceptedActions = [];
	probe.completedSources = [];
	probe.events = [];
	probe.issueInputs = [];
	probe.issueOutcomes = [];
	probe.journalInstalled = true;
	probe.nextCapabilityId = 0;
	probe.nextSequence = 20;
	probe.plan = null;
	probe.profileId = "creator-trusted-settlement-v1";
	probe.publicationOutcomes = [];
	probe.rebasePages = [];
	probe.rebaseReads = 0;
	probe.recoveredVertices = [];
	probe.settlementPlanReads = 0;
	probe.settlementPlanWrites = [];
	probe.splitPrefixLength = null;
	probe.sourceOwners = [];
});

describe("D.110c-0c1f5b0u room reconciliation boundaries", () => {
	it("reacquires exact later source through the original bounded ordered owner after signed unchanged recovery", async () => {
		const first = displaced(5, "05".repeat(32), [intent("message", "first-5", 5)]);
		const later = displaced(7, "07".repeat(32), [intent("message", "later-7", 7)]);
		probe.rebasePages = [first, later, { kind: "empty", ok: true }, first, later];
		probe.issueOutcomes = [
			{ ok: true, kind: "accepted", authorSequence: 20, digest: "14".repeat(32) },
			{ ok: true, kind: "accepted", authorSequence: 21, digest: "15".repeat(32) },
			{ ok: false, kind: "issuance-rejected", applyEffect: false, signedUnchanged: true },
		];
		const session = await openRoom();
		try {
			await session.issue({ action: "message", clientOperationId: "after-later-source-recovery" });
			expect(probe.activationCount).toBe(2);
			// Each owner reads both sources and the empty terminator.
			expect(probe.rebaseReads).toBe(6);
			expect(probe.sourceOwners).toEqual([1, 1, 2]);
			expect(probe.plan).toMatchObject({
				entries: [
					{ sourceSequence: 5, replacementSequence: 21 },
					{ sourceSequence: 7, replacementSequence: 22 },
				],
				fenceSequence: 20,
			});
			expect(
				probe.issueInputs.filter((input) => Reflect.get(Reflect.get(input, "planEffect") ?? {}, "sourceSequence") === 5)
			).toHaveLength(1);
			expect(
				probe.issueInputs.filter((input) => Reflect.get(Reflect.get(input, "planEffect") ?? {}, "sourceSequence") === 7)
			).toHaveLength(2);
		} finally {
			await session.close();
		}
	});
	it("treats a compatible pre-sign race as durable truth without reusing the unclassified handle", async () => {
		probe.plan = plan([entry(7, "rebase")], 20, 2) as unknown as Readonly<Record<string, unknown>>;
		probe.rebasePages = [
			displaced(7, "07".repeat(32), [intent("message", "pre-sign-race", 7)]),
			{ kind: "empty", ok: true },
		];
		probe.issueOutcomes = [{ applyEffect: true, kind: "issuance-rejected", ok: false }];
		const session = await openRoom();
		try {
			await session.issue({ action: "message", clientOperationId: "after-race" });
			expect(probe.activationCount, "D110C_0C1F5B0U_COMPATIBLE_PLAN_REUSED_UNCLASSIFIED_HANDLE").toBe(2);
		} finally {
			await session.close();
		}
	});
	it.each(["message", "transform-me"])("rejects stale %s progress before the missing fence", async (action) => {
		probe.plan = plan(
			[
				{
					...entry(7, action === "message" ? "rebase" : "transform"),
					replacementProgress: {
						chunks: [],
						intentCount: 1,
						intentDigest: new Uint8Array(32).fill(255),
						version: 1,
					},
				},
			],
			null,
			2
		) as unknown as Readonly<Record<string, unknown>>;
		probe.rebasePages = [displaced(7, "07".repeat(32), [intent(action, "stale", 7)]), { kind: "empty", ok: true }];
		const before = structuredClone(probe.plan);
		const session = await openRoom();
		try {
			await expect(session.issue({ action: "message", clientOperationId: "must-not-issue" })).rejects.toThrow(
				"intent digest changed"
			);
			expect.soft(probe.issueInputs, "D110C_0C1F5B0U_STALE_INTENT_SIGNED_FENCE").toEqual([]);
			expect.soft(probe.nextSequence).toBe(20);
			expect.soft(probe.plan).toEqual(before);
		} finally {
			await session.close();
		}
	});
	it("does not interpret an absent legacy entry as a durable replacement link", async () => {
		probe.plan = plan([entry(7, "rebase")], 20, 2) as unknown as Readonly<Record<string, unknown>>;
		probe.rebasePages = [
			displaced(7, "07".repeat(32), [intent("message", "absent-link", 7)]),
			{ kind: "empty", ok: true },
		];
		probe.issueOutcomes = [{ applyEffect: false, kind: "issuance-rejected", ok: false }];
		probe.afterEffect = () => {
			probe.plan = plan([], 20, 2) as unknown as Readonly<Record<string, unknown>>;
		};
		const session = await openRoom();
		try {
			await expect(
				session.issue({ action: "message", clientOperationId: "must-not-issue" }),
				"D110C_0C1F5B0U_ABSENT_LEGACY_LINK_ACCEPTED"
			).rejects.toThrow();
			expect(selectedActions()).toEqual(["message"]);
		} finally {
			await session.close();
		}
	});
	it.each([
		"wrong-sequence",
		"unchanged-revision",
		"surplus-revision",
		"skipped-range",
		"duplicate-range",
		"incompatible-prefix",
		"wrong-final-scalar",
	])("refuses %s ambiguous progress readback", async (mutation) => {
		const intents = [
			intent("message", "range-0", 7),
			intent("message", "range-1", 9),
			intent("message", "range-2", 11),
		];
		probe.plan = plan(
			[
				{
					...entry(7, "rebase"),
					replacementProgress: {
						chunks: [],
						intentCount: 3,
						intentDigest: hashDomain(
							"ts-drp/settlement-replacement-intents/v1",
							encodeCanonical(intents.map((row) => row.operation))
						),
						version: 1,
					},
				},
			],
			20,
			2
		) as unknown as Readonly<Record<string, unknown>>;
		probe.nextSequence = 21;
		probe.splitPrefixLength = 2;
		probe.rebasePages = [displaced(7, "07".repeat(32), intents), { kind: "empty", ok: true }];
		probe.issueOutcomes = [{ applyEffect: true, kind: "issuance-rejected", ok: false }];
		probe.afterEffect = (sequence) => {
			const current = structuredClone(probe.plan) as {
				revision: number;
				entries: {
					replacementSequence: number | null;
					replacementProgress: {
						chunks: { replacementSequence: number; throughIntent: number; lastLogicalTime: number }[];
						intentDigest: Uint8Array;
					};
				}[];
			};
			const selected = current.entries[0];
			const chunk = selected?.replacementProgress.chunks[0];
			if (selected === undefined || chunk === undefined) throw new TypeError("readback fixture chunk is absent");
			if (mutation === "wrong-sequence") chunk.replacementSequence = sequence + 1;
			if (mutation === "unchanged-revision") current.revision = 2;
			if (mutation === "surplus-revision") current.revision = 4;
			if (mutation === "skipped-range") chunk.throughIntent = 3;
			if (mutation === "duplicate-range") selected.replacementProgress.chunks.push({ ...chunk });
			if (mutation === "incompatible-prefix")
				selected.replacementProgress.chunks.unshift({ lastLogicalTime: 1, replacementSequence: 1, throughIntent: 1 });
			if (mutation === "wrong-final-scalar") selected.replacementSequence = sequence;
			probe.plan = current as unknown as Readonly<Record<string, unknown>>;
		};
		const session = await openRoom();
		try {
			await expect(
				session.issue({ action: "message", clientOperationId: "must-not-issue" }),
				`D110C_0C1F5B0U_INEXACT_READBACK_${mutation}`
			).rejects.toThrow();
			expect(probe.issueInputs.some((input) => JSON.stringify(input).includes("must-not-issue"))).toBe(false);
		} finally {
			await session.close();
		}
	});
});

describe("D.110c-0c1f5b0c room settlement orchestration RED", () => {
	it("[f5b0t RED] upgrades only after a nonmutating legal split and drains a 1:1 transform as two exact chunks", async () => {
		const intents = Object.freeze(
			Array.from({ length: 3 }, (_, index) =>
				Object.freeze({
					logicalTime: index + 7,
					operation: Object.freeze({
						action: "transform-me",
						clientOperationId: `large-transform-${index}`,
						padding: "x".repeat(25_000),
						transformed: false,
					}),
					operationCount: 1,
					operationIndex: 0,
				})
			)
		);
		const transformed = intents.map((selected) => Object.freeze({ ...selected.operation, transformed: true }));
		expect(transformed.every((operation) => encodeCanonical(operation).byteLength < 65_536)).toBe(true);
		expect(encodeCanonical(transformed).byteLength).toBeGreaterThan(65_536);
		probe.splitPrefixLength = 2;
		probe.rebasePages = [displaced(7, "07".repeat(32), intents), { kind: "empty", ok: true }];
		const session = await openRoom();
		let issueFailure: unknown;
		const publicIssue = session
			.issue(Object.freeze({ action: "message", clientOperationId: "after-split-settlement" }))
			.catch((error: unknown) => {
				issueFailure = error;
			});
		await publicIssue;
		const effects = probe.issueInputs.flatMap((input) => {
			const effect = Reflect.get(input, "planEffect");
			return effect !== null && typeof effect === "object" && Reflect.get(effect, "kind") === "replacement"
				? [effect]
				: [];
		});
		expect.soft(effects).toHaveLength(3);
		expect.soft(effects.slice(1)).toMatchObject([
			{ fromIntent: 0, kind: "replacement", sourceSequence: 7, throughIntent: 2 },
			{ fromIntent: 2, kind: "replacement", sourceSequence: 7, throughIntent: 3 },
		]);
		expect.soft(probe.plan).toMatchObject({
			entries: [
				{
					replacementProgress: {
						chunks: [
							{ replacementSequence: 21, throughIntent: 2 },
							{ replacementSequence: 22, throughIntent: 3 },
						],
						intentCount: 3,
						intentDigest: expect.any(Uint8Array),
						version: 1,
					},
					replacementSequence: 22,
					sourceSequence: 7,
				},
			],
			fenceSequence: 20,
		});
		expect.soft(issueFailure).toBeUndefined();
		await session.close();
		// Fence 20, chunks 21/22 and the awaited public issue 23 are the only allocations; the rejected split allocates none.
		expect.soft(probe.nextSequence, "D110C_0C1F5B0T_SPLIT_DID_NOT_ALLOCATE_AFTER_COMPLETION").toBe(24);
	});

	it("[f5b0t RED] resumes a durable partial prefix with strict logical-time continuity and no replay", async () => {
		const intents = Object.freeze([
			intent("transform-me", "resume-0", 7),
			intent("transform-me", "resume-1", 8),
			intent("transform-me", "resume-2", 9),
		]);
		const ordered = intents.map((selected) => Object.freeze({ ...selected.operation, transformed: true }));
		const digest = hashDomain("ts-drp/settlement-replacement-intents/v1", encodeCanonical(ordered));
		probe.plan = plan(
			[
				Object.freeze({
					...entry(7, "transform"),
					replacementProgress: Object.freeze({
						chunks: Object.freeze([Object.freeze({ lastLogicalTime: 42, replacementSequence: 21, throughIntent: 2 })]),
						intentCount: 3,
						intentDigest: digest,
						version: 1,
					}),
				}),
			],
			20,
			2
		) as unknown as Readonly<Record<string, unknown>>;
		probe.nextSequence = 22;
		probe.rebasePages = [displaced(7, "07".repeat(32), intents), { kind: "empty", ok: true }];
		const session = await openRoom();
		await session.issue(Object.freeze({ action: "message", clientOperationId: "after-partial-reopen" }));
		const resumed = probe.issueInputs.filter((input) => {
			const effect = Reflect.get(input, "planEffect");
			return effect !== null && typeof effect === "object" && Reflect.get(effect, "sourceSequence") === 7;
		});
		expect(resumed).toHaveLength(1);
		expect(Reflect.get(resumed[0] as object, "planEffect")).toMatchObject({ fromIntent: 2, throughIntent: 3 });
		const operations = Reflect.get(resumed[0] as object, "operations") as readonly Readonly<Record<string, unknown>>[];
		expect(operations).toHaveLength(1);
		expect(Reflect.get(operations[0] as object, "logicalTime")).toBeGreaterThan(42);
		expect(probe.plan).toMatchObject({
			entries: [{ replacementSequence: 22, replacementProgress: { chunks: [{}, {}] } }],
		});
		await session.close();
	});

	it("[f5b0t RED] fails closed on rederived digest mismatch without issuing or downgrading open progress", async () => {
		probe.plan = plan(
			[
				Object.freeze({
					...entry(7, "rebase"),
					replacementProgress: Object.freeze({
						chunks: Object.freeze([]),
						intentCount: 1,
						intentDigest: new Uint8Array(32).fill(0xff),
						version: 1,
					}),
				}),
			],
			20,
			2
		) as unknown as Readonly<Record<string, unknown>>;
		probe.rebasePages = [
			displaced(7, "07".repeat(32), [intent("message", "digest-mismatch", 7)]),
			{ kind: "empty", ok: true },
		];
		const session = await openRoom();
		await settleRoomWork();
		expect(probe.issueInputs).toEqual([]);
		expect(probe.plan).toMatchObject({
			entries: [{ replacementProgress: { intentDigest: new Uint8Array(32).fill(0xff) } }],
		});
		await session.close();
	});

	it("[f5b0t RED] keeps the original prefix monotonic while re-sourcing a displaced replacement chunk after close", async () => {
		const originalIntents = Object.freeze([
			intent("message", "cross-close-0", 7),
			intent("message", "cross-close-1", 8),
			intent("message", "cross-close-2", 9),
		]);
		const ordered = originalIntents.map((selected) => selected.operation);
		const digest = hashDomain("ts-drp/settlement-replacement-intents/v1", encodeCanonical(ordered));
		probe.plan = plan(
			[
				Object.freeze({
					...entry(7, "rebase"),
					replacementProgress: Object.freeze({
						chunks: Object.freeze([Object.freeze({ lastLogicalTime: 42, replacementSequence: 21, throughIntent: 2 })]),
						intentCount: 3,
						intentDigest: digest,
						version: 1,
					}),
				}),
			],
			20,
			2
		) as unknown as Readonly<Record<string, unknown>>;
		probe.nextSequence = 22;
		probe.rebasePages = [
			displaced(7, "07".repeat(32), originalIntents),
			displaced(21, "15".repeat(32), originalIntents.slice(0, 2)),
			{ kind: "empty", ok: true },
		];
		const session = await openRoom();
		await session.issue(Object.freeze({ action: "message", clientOperationId: "after-displaced-chunk" }));
		const effects = probe.issueInputs.flatMap((input) => {
			const effect = Reflect.get(input, "planEffect");
			return effect !== null && typeof effect === "object" ? [effect] : [];
		});
		expect(effects).toMatchObject([
			{ fromIntent: 2, sourceSequence: 7, throughIntent: 3 },
			{ kind: "replacement", sourceSequence: 21 },
		]);
		const originalIssue = probe.issueInputs.find(
			(input) => Reflect.get(Reflect.get(input, "planEffect") as object, "sourceSequence") === 7
		);
		expect(Reflect.get(originalIssue as object, "operations")).toHaveLength(1);
		expect(probe.plan).toMatchObject({
			entries: [
				{ replacementProgress: { chunks: [{ throughIntent: 2 }, { throughIntent: 3 }] }, replacementSequence: 22 },
				{ replacementSequence: 23, sourceSequence: 21 },
			],
		});
		await session.close();
	});

	it("[RED] durably builds the plan before a fence, then links rebase/transform replacements while expire issues nothing", async () => {
		probe.rebasePages = [
			displaced(7, "07".repeat(32), [intent("message", "rebase-7", 7)]),
			displaced(8, "08".repeat(32), [intent("expire-me", "expire-8", 9)]),
			displaced(9, "09".repeat(32), [intent("transform-me", "transform-9", 11)]),
			{ kind: "empty", ok: true },
		];
		const session = await openRoom();
		await session.issue(Object.freeze({ action: "message", clientOperationId: "after-settlement" }));
		const actions = selectedActions();
		expect(actions).toEqual(["$drp.author-fence.v1", "message", "transform-me", "message"]);
		expect(Reflect.get(probe.issueInputs[1] ?? {}, "planEffect")).toEqual({
			kind: "replacement",
			sourceSequence: 7,
		});
		expect(Reflect.get(probe.issueInputs[2] ?? {}, "planEffect")).toEqual({
			kind: "replacement",
			sourceSequence: 9,
		});
		expect(probe.events.indexOf("plan-write")).toBeLessThan(probe.events.indexOf("issue:fence:20"));
		expect(probe.events.indexOf("issue:fence:20")).toBeLessThan(probe.events.indexOf("issue:7:message"));
		expect(probe.completedSources).toEqual([]);
		expect(probe.plan).toMatchObject({
			entries: [
				{ disposition: "rebase", replacementSequence: 21, sourceSequence: 7 },
				{ disposition: "expire", replacementSequence: null, sourceSequence: 8 },
				{ disposition: "transform", replacementSequence: 22, sourceSequence: 9 },
			],
			fenceSequence: 20,
		});
		await session.close();
	});

	it("[f5b0w RED] keeps manual-review durable and promptly refuses public issue before any fence or replacement", async () => {
		probe.rebasePages = [
			displaced(7, "07".repeat(32), [intent("review-me", "review-7", 7)]),
			{ kind: "empty", ok: true },
		];
		const session = await openRoom();
		await settleRoomWork();
		expect(probe.plan).toMatchObject({
			entries: [{ disposition: "manual-review", replacementSequence: null, sourceSequence: 7 }],
			fenceSequence: null,
		});
		expect(selectedActions()).toEqual([]);
		expect(probe.completedSources).toEqual([]);
		const before = structuredClone(probe.plan);
		const writes = probe.settlementPlanWrites.length;
		try {
			const result = observeResult(
				session.issue(Object.freeze({ action: "message", clientOperationId: "must-refuse" }))
			);
			await microtaskTurns();
			expect(probe.plan).toEqual(before);
			expect(probe.settlementPlanWrites).toHaveLength(writes);
			expect(probe.issueInputs).toEqual([]);
			expect(result.result().settled, "D110C_F5B0W_MANUAL_REVIEW_ISSUE_HANG").toBe(true);
			expect(result.result().error).toEqual(new TypeError("v3 room settlement plan requires manual review"));
		} finally {
			await session.close();
		}
	});

	it("[RED] preserves linked entries across same-epoch reopen and plans a displaced linked replacement as a new source", async () => {
		probe.plan = plan([entry(7, "rebase", 11)], 10, 2) as unknown as Readonly<Record<string, unknown>>;
		probe.nextSequence = 12;
		probe.rebasePages = [
			displaced(7, "07".repeat(32), [intent("message", "original-7", 7)]),
			displaced(11, "0b".repeat(32), [intent("message", "replacement-11", 11)]),
			{ kind: "empty", ok: true },
		];
		const session = await openRoom();
		await session.issue(Object.freeze({ action: "message", clientOperationId: "after-reopen" }));
		const replacementEffects = probe.issueInputs.flatMap((input) => {
			const effect = Reflect.get(input, "planEffect");
			return effect !== null && typeof effect === "object" && Reflect.get(effect, "kind") === "replacement"
				? [effect]
				: [];
		});
		expect(replacementEffects).toEqual([{ kind: "replacement", sourceSequence: 11 }]);
		expect(probe.plan).toMatchObject({
			entries: [
				{ replacementSequence: 11, sourceSequence: 7 },
				{ replacementSequence: 12, sourceSequence: 11 },
			],
			fenceSequence: 10,
		});
		expect(probe.completedSources).toEqual([]);
		await session.close();
	});

	it("[RED] clears a displaced fence and drops terminal plan rows before issuing one larger fence", async () => {
		// Only completed sources that native storage has pruned may leave the plan.
		probe.plan = plan([entry(5, "rebase", 11), entry(7, "rebase")], 10, 4) as unknown as Readonly<
			Record<string, unknown>
		>;
		probe.nextSequence = 20;
		probe.rebasePages = [
			displaced(10, "0a".repeat(32), []),
			displaced(7, "07".repeat(32), [intent("message", "live-7", 7)]),
			{ kind: "empty", ok: true },
		];
		const session = await openRoom();
		await session.issue(Object.freeze({ action: "message", clientOperationId: "after-new-fence" }));
		expect(selectedActions().filter((action) => action === "$drp.author-fence.v1")).toHaveLength(1);
		expect(probe.events).toContain("issue:fence:20");
		expect(probe.plan).toMatchObject({
			entries: [{ sourceSequence: 7 }],
			fenceSequence: 20,
		});
		expect(probe.completedSources).toEqual([]);
		await session.close();
	});

	it("[RED] rebases a published displaced source without requiring in-memory target-map presence", async () => {
		probe.rebasePages = [
			displaced(7, "07".repeat(32), [intent("message", "published-7", 7)], "published"),
			{ kind: "empty", ok: true },
		];
		const session = await openRoom();
		await session.issue(Object.freeze({ action: "message", clientOperationId: "after-published" }));
		expect(selectedActions()).toEqual(["$drp.author-fence.v1", "message", "message"]);
		expect(probe.plan).toMatchObject({ entries: [{ replacementSequence: 21, sourceSequence: 7 }] });
		expect(probe.completedSources).toEqual([]);
		await session.close();
	});

	it("[RED] surfaces an ACL source into a durable manual-review entry before any fence", async () => {
		probe.rebasePages = [displaced(7, "07".repeat(32), [intent("acl", "acl-7", 7)]), { kind: "empty", ok: true }];
		const session = await openRoom();
		await settleRoomWork();
		expect(probe.events.indexOf("policy:acl")).toBeLessThan(probe.events.indexOf("plan-write"));
		expect(probe.plan).toMatchObject({
			entries: [{ disposition: "manual-review", replacementSequence: null, sourceSequence: 7 }],
			fenceSequence: null,
		});
		expect(selectedActions()).toEqual([]);
		expect(probe.completedSources).toEqual([]);
		await session.close();
	});

	it("[RED] covers reserved empty-intent rows with a settlement fence and never calls the legacy completion owner", async () => {
		probe.rebasePages = [displaced(7, "07".repeat(32), []), { kind: "empty", ok: true }];
		const session = await openRoom();
		await session.issue(Object.freeze({ action: "message", clientOperationId: "after-control" }));
		expect(selectedActions()).toEqual(["$drp.author-fence.v1", "message"]);
		expect(probe.acceptedActions).toEqual(["message"]);
		expect(probe.plan).toMatchObject({ entries: [], fenceSequence: 20 });
		expect(probe.completedSources).toEqual([]);
		await session.close();
	});

	it("[RED] reads back an ambiguous atomic replacement link and never reissues it after reopen", async () => {
		probe.rebasePages = [
			displaced(7, "07".repeat(32), [intent("message", "ambiguous-7", 7)]),
			{ kind: "empty", ok: true },
		];
		probe.issueOutcomes = [
			Object.freeze({ authorSequence: 20, digest: "14".repeat(32), kind: "accepted", ok: true }),
			Object.freeze({ applyEffect: true, detail: "controlled unknown", kind: "issuance-rejected", ok: false }),
		];
		const first = await openRoom();
		await settleRoomWork();
		expect(probe.plan).toMatchObject({ entries: [{ replacementSequence: 21, sourceSequence: 7 }], fenceSequence: 20 });
		expect(probe.issueInputs).toHaveLength(2);
		await first.close();

		probe.issueInputs = [];
		probe.events = [];
		probe.issueOutcomes = [];
		probe.rebasePages = [
			displaced(7, "07".repeat(32), [intent("message", "ambiguous-7", 7)]),
			{ kind: "empty", ok: true },
		];
		const reopened = await openRoom();
		await reopened.issue(Object.freeze({ action: "message", clientOperationId: "after-unknown-reopen" }));
		expect(
			probe.issueInputs.filter((input) => {
				const effect = Reflect.get(input, "planEffect");
				return effect !== null && typeof effect === "object" && Object.is(Reflect.get(effect, "sourceSequence"), 7);
			})
		).toEqual([]);
		await reopened.close();
	});

	it("keeps creator-trusted-v1 on the retained completion path with no settlement plan or fence", async () => {
		probe.profileId = "creator-trusted-v1";
		probe.rebasePages = [
			displaced(7, "07".repeat(32), [intent("message", "legacy-7", 7)]),
			{ kind: "empty", ok: true },
		];
		const session = await openRoom();
		await session.issue(Object.freeze({ action: "message", clientOperationId: "legacy-after" }));
		expect(selectedActions()).toEqual(["message", "message"]);
		expect(probe.issueInputs.every((input) => Reflect.get(input, "planEffect") === undefined)).toBe(true);
		expect(probe.plan).toBeNull();
		expect(probe.settlementPlanReads).toBe(0);
		expect(probe.completedSources).toEqual([{ authorSequence: 7, digest: "07".repeat(32) }]);
		await session.close();
	});
});
