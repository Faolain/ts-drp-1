import { ed25519 } from "@noble/curves/ed25519.js";
import type * as Ed25519Module from "@noble/curves/ed25519.js";
import { decodeCanonical, encodeCanonical } from "@ts-drp/canonical";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";

import {
	checkConservationInvariants,
	type ConservationInvariant,
	type ConservationViolation,
	createDestinationSagaShard,
	createSourceSagaShard,
	deserializeDestinationSagaShard,
	deserializeSourceSagaShard,
	destinationAdvanceEpoch,
	destinationCompactUpToEpoch,
	destinationMintRedemptionReceipt,
	destinationRecordNonRedemptionAndAttest,
	destinationRedeemVerifiedCert,
	type DestinationSagaShardState,
	mintDestinationNonRedemptionAttestation,
	mintDestinationRedemptionReceipt,
	type SagaCheck,
	type SagaHistoryEvent,
	sagaReservationDigest,
	sagaTransferKey,
	serializeDestinationSagaShard,
	serializeSourceSagaShard,
	signRequesterAbort,
	sourceAbortReservation,
	sourceCanPruneEpoch,
	sourceCompactUpToEpoch,
	sourceExpiredReservations,
	sourceFinalizeReservation,
	sourceReservations,
	sourceReserveAsset,
	type SourceSagaShardState,
	sourceSealEpoch,
	syncObservedPeerHandoffs,
	type VerifiedTransferPayload,
	verifyDestinationNonRedemptionAttestation,
	verifyDestinationRedemptionReceipt,
	verifyRequesterAbort,
} from "../packages/sharding/src/conservation-saga.js";
import {
	type AuthorityChain,
	type AuthoritySet,
	canonicalDomainHashHex,
	createObjectTrustPin,
	deriveCreatorBoundObjectId,
	encodeTransferOpLeaf,
	type EpochSealCert,
	extractObservedAuthorityHandoffs,
	mintAuthorityHandoffLink,
	mintEpochSealCert,
	type ObjectTrustPin,
	type ObservedAuthorityHandoff,
	type SagaReservationRecord,
	type SignerKeyMaterial,
	type TransferReservation,
	type VerifiedAuthorityState,
	verifyAuthorityChain,
	verifyEpochSealCert,
} from "../packages/sharding/src/index.js";
import {
	assertSnapshotPreservesUnreconciledReserves,
	evaluateSourceEpochPruning,
	evaluateSourceRangePruning,
	unreconciledReserveEpochs,
} from "../packages/sharding/src/pruning-guard.js";

// Ed25519 sign and verify are pure functions of their input bytes (RFC 8032 signing is deterministic). The schedule
// suite replays the same few thousand signed statements millions of times, so results are memoized on the EXACT
// (message, key, signature, options) bytes. Every distinct input still runs the real curve arithmetic, and an altered
// signature, message or key is a different input. Production code has no such hook.
const curve = vi.hoisted(() => ({ signs: 0, verifies: 0, verifyCalls: 0 }));
vi.mock("@noble/curves/ed25519.js", async (importOriginal) => {
	const original = await importOriginal<typeof Ed25519Module>();
	const real = original.ed25519;
	const signed = new Map<string, Uint8Array>();
	const verified = new Map<string, boolean>();
	const key = (parts: readonly Uint8Array[], options: unknown): string =>
		parts.map((part) => Buffer.from(part).toString("base64")).join("|") + JSON.stringify(options ?? null);
	const sign: typeof real.sign = (message, secretKey, options) => {
		const id = key([message, secretKey], options);
		let signature = signed.get(id);
		if (signature === undefined) {
			curve.signs++;
			signature = real.sign(message, secretKey, options);
			signed.set(id, signature);
		}
		return Uint8Array.from(signature);
	};
	const verify: typeof real.verify = (signature, message, publicKey, options) => {
		curve.verifyCalls++;
		const id = key([signature, message, publicKey], options);
		let ok = verified.get(id);
		if (ok === undefined) {
			curve.verifies++;
			ok = real.verify(signature, message, publicKey, options);
			verified.set(id, ok);
		}
		return ok;
	};
	return { ...original, ed25519: { ...real, sign, verify } };
});

function must<T>(value: T | null | undefined, what = "value"): T {
	if (value === undefined || value === null) throw new Error(`missing ${what}`);
	return value;
}

// --- Authorities ----------------------------------------------------------------------------------------------

interface Governance {
	readonly authority: AuthoritySet;
	readonly signers: readonly SignerKeyMaterial[];
}

let nextSeed = 1;
function keypair(): { readonly secretKey: Uint8Array; readonly publicKey: Uint8Array } {
	const secretKey = new Uint8Array(32).fill(nextSeed++);
	return { secretKey, publicKey: ed25519.getPublicKey(secretKey) };
}

function creatorGovernance(id: string): Governance {
	const key = keypair();
	return {
		authority: { profile: "creator-certified", quorum: 1, signers: [{ id, publicKey: key.publicKey }] },
		signers: [{ signerId: id, secretKey: key.secretKey }],
	};
}

/** 2-of-3; `signers` holds all three keys. */
function bftGovernance(prefix: string): Governance {
	const members = [0, 1, 2].map((i) => ({ id: `${prefix}-${i}`, ...keypair() }));
	return {
		authority: {
			profile: "bft-quorum",
			quorum: 2,
			signers: members.map(({ id, publicKey }) => ({ id, publicKey })),
		},
		signers: members.map(({ id, secretKey }) => ({ signerId: id, secretKey })),
	};
}

interface Party {
	readonly objectId: string;
	readonly pin: ObjectTrustPin;
	/** Genesis governance followed by the governance after each successive handoff. */
	readonly terms: readonly Governance[];
}

function party(namespace: string): Party {
	const genesis = creatorGovernance(`${namespace}-creator`);
	const objectId = deriveCreatorBoundObjectId(namespace, must(genesis.authority.signers[0]).publicKey, "s3");
	return {
		objectId,
		pin: createObjectTrustPin({
			objectId,
			genesisAuthority: genesis.authority,
			creatorBoundNamespace: namespace,
			creatorBoundSalt: "s3",
		}),
		terms: [genesis, bftGovernance(`${namespace}-council`), creatorGovernance(`${namespace}-successor`)],
	};
}

const SRC = party("inventory-a");
const DST = party("inventory-b");
const ALICE = keypair();
const MALLORY = bftGovernance("mallory");
const MALLORY_KEY = must(MALLORY.signers[0]).secretKey;

function quorumOf(governance: Governance): readonly SignerKeyMaterial[] {
	return governance.signers.slice(0, governance.authority.quorum);
}

function chainWith(owner: Party, effectiveEpochs: readonly number[]): AuthorityChain {
	return {
		pin: owner.pin,
		handoffs: effectiveEpochs.map((effectiveEpoch, i) =>
			mintAuthorityHandoffLink({
				objectId: owner.objectId,
				fromAuthorityEpoch: effectiveEpochs[i - 1] ?? 0,
				effectiveEpoch,
				previousAuthority: must(owner.terms[i]).authority,
				nextAuthority: must(owner.terms[i + 1]).authority,
				signers: quorumOf(must(owner.terms[i])),
			})
		),
	};
}

function activeGovernance(owner: Party, chain: AuthorityChain, epoch: number): Governance {
	return must(owner.terms[chain.handoffs.filter((link) => link.effectiveEpoch <= epoch).length]);
}

// --- Source certificates --------------------------------------------------------------------------------------
// Stand-in for S2's inclusion proof: the sealed cut digest commits to the list of sealed reservation digests. The
// quorum signature, authority chain and pin checks are the real ones.

interface SagaCert {
	readonly record: SagaReservationRecord;
	readonly sealedDigests: readonly string[];
	readonly sealCert: EpochSealCert;
	readonly chain: AuthorityChain;
	readonly authority: VerifiedAuthorityState;
}

const CUT_DOMAIN = "ts-drp/test/track-s-s3-cut/v1";
const ZERO_DIGEST = "0".repeat(64);

function sealCertificates(
	sealedEpoch: number,
	records: readonly SagaReservationRecord[],
	chain: AuthorityChain,
	governance: Governance = activeGovernance(SRC, chain, sealedEpoch)
): SagaCert[] {
	if (records.length === 0) return [];
	const sealedDigests = records.map((record) => record.reservationDigest).sort();
	const resolved = verifyAuthorityChain(chain, SRC.pin, sealedEpoch);
	if (!resolved.ok) throw new Error(resolved.reason);
	const sealCert = mintEpochSealCert({
		objectId: SRC.objectId,
		epoch: sealedEpoch,
		cutDigest: canonicalDomainHashHex(CUT_DOMAIN, sealedDigests),
		aclDigest: ZERO_DIGEST,
		archiveIndexRoot: ZERO_DIGEST,
		archiveIndexSize: 0,
		authorityEpoch: resolved.state.authorityEpoch,
		authority: governance.authority,
		signers: quorumOf(governance),
	});
	return records.map((record) => ({ record, sealedDigests, sealCert, chain, authority: resolved.state }));
}

function certPayload(cert: SagaCert): VerifiedTransferPayload {
	return {
		reservation: cert.record.reservation,
		reservationDigest: cert.record.reservationDigest,
		srcEpoch: cert.sealCert.epoch,
		verifiedSourceAuthority: cert.authority,
		sourceAuthorityChain: cert.chain,
	};
}

function certVerifier(cert: SagaCert): (payload: VerifiedTransferPayload) => SagaCheck {
	return (payload) => {
		const seal = verifyEpochSealCert(cert.sealCert, cert.chain, SRC.pin);
		if (!seal.ok) return seal;
		if (seal.cert.epoch !== payload.srcEpoch) return { ok: false, reason: "epoch" };
		if (seal.cert.cutDigest !== canonicalDomainHashHex(CUT_DOMAIN, cert.sealedDigests)) {
			return { ok: false, reason: "cut" };
		}
		return cert.sealedDigests.includes(payload.reservationDigest) ? { ok: true } : { ok: false, reason: "inclusion" };
	};
}

// --- Saga under test ------------------------------------------------------------------------------------------

/** The decisions the broken sagas get wrong. Everything else in the harness is shared with the real saga. */
interface Saga {
	/** Reservations the source releases on its own once their TTL has passed. */
	releaseOnExpiry(state: SourceSagaShardState): readonly SagaReservationRecord[];
	redeem: typeof destinationRedeemVerifiedCert;
	finalize: typeof sourceFinalizeReservation;
	abort: typeof sourceAbortReservation;
	compactSource: typeof sourceCompactUpToEpoch;
	compactDestination: typeof destinationCompactUpToEpoch;
}

const REAL_SAGA: Saga = {
	releaseOnExpiry: () => [],
	redeem: destinationRedeemVerifiedCert,
	finalize: sourceFinalizeReservation,
	abort: sourceAbortReservation,
	compactSource: sourceCompactUpToEpoch,
	compactDestination: destinationCompactUpToEpoch,
};

const BROKEN_SAGAS = {
	"local TTL abort without a destination tombstone": {
		...REAL_SAGA,
		releaseOnExpiry(state) {
			const expired = sourceExpiredReservations(state);
			for (const record of expired) {
				state.escrowedReservations.delete(record.reservationDigest);
				state.terminalReservations.set(record.reservationDigest, { ...record, phase: "aborted" });
				state.activeAssets.set(record.reservation.assetId, record.reservation.owner);
			}
			return expired;
		},
	},
	"redeem without nonce deduplication": {
		...REAL_SAGA,
		redeem(state, payload, verifyCert) {
			const { srcObjectId, nonce, assetId } = payload.reservation;
			if (state.redeemedByKey.delete(sagaTransferKey(srcObjectId, nonce))) state.ownedAssets.delete(assetId);
			return destinationRedeemVerifiedCert(state, payload, verifyCert);
		},
	},
	"destination compaction drops tombstones": {
		...REAL_SAGA,
		compactDestination(state, upToEpoch) {
			state.nonRedemptionTombstones.clear();
			return destinationCompactUpToEpoch(state, upToEpoch);
		},
	},
	"destination compaction drops redemption history": {
		...REAL_SAGA,
		compactDestination(state, upToEpoch) {
			state.redeemedByKey.clear();
			return destinationCompactUpToEpoch(state, upToEpoch);
		},
	},
	"source forgets observed destination handoffs": {
		...REAL_SAGA,
		finalize(state, receipt, pinnedDstTrust) {
			state.observedPeerHandoffs.clear();
			return sourceFinalizeReservation(state, receipt, pinnedDstTrust);
		},
		abort(state, input) {
			state.observedPeerHandoffs.clear();
			return sourceAbortReservation(state, input);
		},
	},
	"destination forgets observed source handoffs": {
		...REAL_SAGA,
		redeem(state, payload, verifyCert) {
			state.observedPeerHandoffs.clear();
			return destinationRedeemVerifiedCert(state, payload, verifyCert);
		},
	},
	"source prunes an epoch with an unreconciled reserve": {
		...REAL_SAGA,
		compactSource(state, upToEpoch) {
			for (const [digest, record] of state.escrowedReservations) {
				if (record.sealedAtEpoch !== undefined && record.reserveEpoch <= upToEpoch) {
					state.escrowedReservations.delete(digest);
				}
			}
			return sourceCompactUpToEpoch(state, upToEpoch);
		},
	},
} as const satisfies Record<string, Saga>;

// --- Schedules ------------------------------------------------------------------------------------------------

const OPS = [
	"reserve",
	"seal",
	"deliver",
	"expire",
	"request-abort",
	"resend",
	"drop",
	"partition",
	"compact-src",
	"compact-dst",
	"advance-dst",
	"handoff-src",
	"handoff-dst",
	"crash-src",
	"crash-dst",
	"forge",
	"rollback-src",
	"rollback-dst",
] as const;
type Op = (typeof OPS)[number];
/** Crash the acting shard before its transition is durable, or after that but before its messages leave. */
type Fault = "none" | "before-persist" | "after-persist";

interface Step {
	readonly op: Op;
	readonly pick: number;
	/** Delivery leaves a copy in the network, so the message arrives again later. */
	readonly duplicate: boolean;
	readonly fault: Fault;
}

function step(op: Op, pick = 0, duplicate = false, fault: Fault = "none"): Step {
	return { op, pick, duplicate, fault };
}

type Side = "src" | "dst";
type RollbackReason = "authority-handoff-superseded" | "authority-handoff-chain-fork";
/** `rollback` marks a message from a retired authority, with the reason a verifier must refuse it for. */
type Message = { readonly to: Side; readonly rollback?: RollbackReason } & (
	| { readonly type: "cert"; readonly cert: SagaCert }
	| { readonly type: "attest-request"; readonly reservation: TransferReservation }
	| { readonly type: "attestation"; readonly body: ReturnType<typeof mintDestinationNonRedemptionAttestation> }
	| { readonly type: "receipt"; readonly body: ReturnType<typeof mintDestinationRedemptionReceipt> }
	| { readonly type: "requester-abort"; readonly body: ReturnType<typeof signRequesterAbort> }
);

interface Effects {
	readonly events?: readonly SagaHistoryEvent[];
	readonly send?: readonly Message[];
	readonly certs?: readonly SagaCert[];
	/** Peer chain the acting shard accepted, and must remember from now on. */
	readonly accepted?: AuthorityChain;
	readonly compacted?: boolean;
}

interface Failure {
	readonly prefix: number;
	readonly violations: readonly ConservationViolation[];
}

const ASSETS = ["sword", "shield"] as const;
type Counters = Map<string, number>;

class World {
	source = createSourceSagaShard({ objectId: SRC.objectId, assets: ASSETS.map((asset) => [asset, "alice"] as const) });
	destination = createDestinationSagaShard({ objectId: DST.objectId });
	readonly history: SagaHistoryEvent[] = [];
	network: Message[] = [];
	readonly everSent: Message[] = [];
	readonly certs = new Map<string, SagaCert>();
	readonly partitioned = new Set<Side>();
	readonly handoffs: Record<Side, readonly number[]> = { src: [], dst: [] };
	/** Effective epochs of the peer handoffs each shard has been shown, tracked apart from the shard's own memory. */
	readonly observed: Record<Side, readonly number[]> = { src: [], dst: [] };
	/** What each shard has been through since it last observed a peer handoff. */
	readonly since: Record<Side, Set<"restart" | "compaction">> = { src: new Set(), dst: new Set() };
	prefixes = 0;
	/** Set while old messages are replayed: every transfer is terminal, so nobody is left to read a reply. */
	replaying = false;

	constructor(
		readonly saga: Saga,
		readonly counters: Counters = new Map()
	) {}

	count(name: string): void {
		this.counters.set(name, (this.counters.get(name) ?? 0) + 1);
	}

	chain(side: Side): AuthorityChain {
		return chainFor(side, this.handoffs[side]);
	}

	/** Reloads a shard from its serialized bytes, discarding the in-memory object. */
	restart(side: Side, bytes = this.persist(side)): void {
		this.since[side].add("restart");
		if (side === "src") this.source = deserializeSourceSagaShard(bytes);
		else this.destination = deserializeDestinationSagaShard(bytes);
	}

	persist(side: Side): Uint8Array {
		return side === "src" ? serializeSourceSagaShard(this.source) : serializeDestinationSagaShard(this.destination);
	}

	/** Runs one shard transition with persist-before-send semantics and an optional crash. */
	commit(side: Side, fault: Fault, transition: () => Effects): void {
		const durable = fault === "before-persist" ? this.persist(side) : undefined;
		const effects = transition();
		if (durable !== undefined) {
			this.count("crash before persist");
			this.restart(side, durable);
			return;
		}
		this.history.push(...(effects.events ?? []));
		for (const event of effects.events ?? []) this.count(event.kind);
		for (const cert of effects.certs ?? []) this.certs.set(cert.record.reservationDigest, cert);
		if (effects.compacted === true) this.since[side].add("compaction");
		const accepted = effects.accepted?.handoffs.map((link) => link.effectiveEpoch) ?? [];
		if (accepted.length > this.observed[side].length) {
			this.observed[side] = accepted;
			this.since[side].clear();
			this.count(`${side} observed a peer handoff`);
		}
		if (fault === "after-persist") {
			this.count("crash after persist");
			this.restart(side);
			return;
		}
		this.send(effects.send ?? []);
	}

	send(messages: readonly Message[]): void {
		this.network.push(...messages);
		this.everSent.push(...messages);
	}

	/** Whether a committed effect of this kind exists for the transfer. */
	did(kind: SagaHistoryEvent["kind"], { nonce }: Pick<TransferReservation, "nonce">): boolean {
		return this.history.some((event) => event.kind === kind && event.nonce === nonce);
	}

	/** The real saga must answer exactly what the committed effects call for; the oracle judges the broken ones. */
	expectOutcome(what: string, actual: string, expected: string | null): void {
		if (this.replaying) this.count(`replayed ${what}: ${actual}`);
		if (this.saga !== REAL_SAGA || expected === null || actual === expected) return;
		throw new Error(`${what} was answered with ${actual} instead of ${expected}`);
	}

	/** Counts a refused rollback, and what the verifier's memory of the handoff has survived. */
	refusedRollback(verifier: Side, reason: RollbackReason): void {
		this.count(`${verifier} refused rollback: ${reason}`);
		for (const event of this.since[verifier]) this.count(`${verifier} refused rollback after ${event}`);
	}

	event(kind: SagaHistoryEvent["kind"], { assetId, srcObjectId, nonce }: TransferReservation): SagaHistoryEvent {
		return { kind, assetId, srcObjectId, nonce };
	}

	apply({ op, pick, duplicate, fault }: Step): void {
		switch (op) {
			case "reserve":
				return this.commit("src", fault, () => this.reserve(pick));
			case "seal":
				return this.commit("src", fault, () => {
					const { sealedEpoch, sealedReservations } = sourceSealEpoch(this.source);
					const certs = sealCertificates(sealedEpoch, sealedReservations, this.chain("src"));
					return { certs, send: certs.map((cert) => ({ to: "dst", type: "cert", cert })) };
				});
			case "expire":
				return this.commit("src", fault, () => {
					const released = this.saga.releaseOnExpiry(this.source);
					return {
						events: released.map((record) => this.event("aborted", record.reservation)),
						send: sourceExpiredReservations(this.source).map(({ reservation }) => ({
							to: "dst",
							type: "attest-request",
							reservation,
						})),
					};
				});
			case "deliver": {
				const deliverable = this.network.filter((message) => !this.partitioned.has(message.to));
				const message = deliverable[pick % Math.max(1, deliverable.length)];
				if (message === undefined) return;
				if (duplicate) this.count("duplicate delivery");
				else this.network = this.network.filter((other) => other !== message);
				if (message !== this.network[0] && message !== deliverable[0]) this.count("out-of-order delivery");
				return this.deliver(message, fault);
			}
			case "request-abort": {
				const records = [...this.source.escrowedReservations.values()];
				const record = records[pick % Math.max(1, records.length)];
				if (record === undefined) return;
				const body = signRequesterAbort({ reservation: record.reservation, secretKey: ALICE.secretKey });
				return this.send([{ to: "src", type: "requester-abort", body }]);
			}
			case "resend":
				return this.resend(pick);
			case "drop":
				this.network = this.network.filter((_, i) => i !== pick % this.network.length);
				return;
			case "partition": {
				const side: Side = pick % 2 === 0 ? "src" : "dst";
				if (!this.partitioned.delete(side)) {
					this.partitioned.add(side);
					this.count("partition");
				}
				return;
			}
			case "compact-src":
				return this.compactSource(pick, fault);
			case "compact-dst":
				return this.commit("dst", fault, () => {
					const sealed = this.destination.currentEpoch;
					destinationAdvanceEpoch(this.destination);
					const result = this.saga.compactDestination(this.destination, sealed);
					if (!result.ok) throw new Error(result.reason);
					this.count("destination compaction");
					return { compacted: true };
				});
			case "advance-dst":
				return this.commit("dst", fault, () => {
					destinationAdvanceEpoch(this.destination);
					return {};
				});
			case "handoff-src":
				return this.handoff("src", this.source.currentEpoch);
			case "handoff-dst":
				return this.handoff("dst", this.destination.currentEpoch);
			case "crash-src":
				return this.restart("src");
			case "crash-dst":
				return this.restart("dst");
			case "forge":
				return this.forge(pick);
			case "rollback-src":
				return this.rollback("src", pick, fault);
			case "rollback-dst":
				return this.rollback("dst", pick, fault);
		}
	}

	reserve(pick: number): Effects {
		const assetId = must(ASSETS[pick % ASSETS.length]);
		// Derived from committed reserves, so a reserve lost in a crash is retried under the same nonce.
		const ordinal = this.history.filter((event) => event.kind === "reserved" && event.assetId === assetId).length;
		const reservation: TransferReservation = {
			assetId,
			srcObjectId: SRC.objectId,
			dstObjectId: DST.objectId,
			owner: "alice",
			recipient: "bob",
			nonce: `${assetId}-${ordinal}`,
			ttlEpochs: pick < 6 ? 1 : 3,
		};
		const spendable = this.source.activeAssets.has(assetId);
		const result = sourceReserveAsset(this.source, reservation, `op:${reservation.nonce}`);
		if (result.ok !== spendable) throw new Error("reserve must succeed exactly when the asset is spendable");
		return { events: result.ok ? [this.event("reserved", reservation)] : [] };
	}

	deliver(message: Message, fault: Fault): void {
		this.commit(message.to, fault, () => {
			switch (message.type) {
				case "cert":
					return this.deliverCert(message.cert, message.rollback);
				case "attest-request":
					return this.deliverAttestRequest(message.reservation);
				case "receipt": {
					const result = this.saga.finalize(this.source, message.body, DST.pin);
					this.sourceAnswered(message, result);
					if (!result.ok || result.status !== "finalized") return {};
					return {
						events: [this.event("finalized", result.record.reservation)],
						accepted: message.body.dstAuthorityChain,
					};
				}
				case "attestation":
				case "requester-abort": {
					const result = this.saga.abort(this.source, {
						reservationDigest: message.body.reservationDigest,
						ownerPublicKey: ALICE.publicKey,
						pinnedDstTrust: DST.pin,
						...(message.type === "attestation" ? { nonRedemption: message.body } : { requesterAbort: message.body }),
					});
					this.sourceAnswered(message, result);
					if (!result.ok || result.status !== "aborted") return {};
					return {
						events: [this.event("aborted", result.record.reservation)],
						...(message.type === "attestation" ? { accepted: message.body.dstAuthorityChain } : {}),
					};
				}
			}
		});
	}

	sourceAnswered(
		message: Extract<Message, { readonly type: "receipt" | "attestation" | "requester-abort" }>,
		result: ReturnType<typeof sourceFinalizeReservation>
	): void {
		const outcome = result.ok ? result.status : result.reason;
		this.count(`${message.type}: ${outcome}`);
		const settled = (["finalized", "aborted"] as const).find((kind) => this.did(kind, message.body));
		const refusal = message.rollback === undefined ? null : `authority-chain-invalid:${message.rollback}`;
		this.expectOutcome(message.type, outcome, settled === undefined ? refusal : `already-${settled}`);
		if (message.rollback !== undefined && outcome === refusal) this.refusedRollback("src", message.rollback);
	}

	deliverCert(cert: SagaCert, rollback?: RollbackReason): Effects {
		const { reservation } = cert.record;
		const result = this.saga.redeem(this.destination, certPayload(cert), certVerifier(cert));
		const outcome = result.status === "rejected" ? result.reason : result.status;
		this.count(`redeem: ${outcome}`);
		const settled = this.did("redeemed", reservation)
			? "duplicate"
			: this.did("tombstoned", reservation)
				? "tombstoned-non-redeemed"
				: null;
		this.expectOutcome("certificate", outcome, settled ?? rollback ?? "redeemed");
		if (rollback !== undefined && outcome === rollback) this.refusedRollback("dst", rollback);
		if (result.status === "rejected") return {};
		return {
			...(result.status === "redeemed" ? { events: [this.event("redeemed", reservation)], accepted: cert.chain } : {}),
			send: this.receipt(reservation.nonce),
		};
	}

	deliverAttestRequest(reservation: TransferReservation): Effects {
		const chain = this.chain("dst");
		const result = destinationRecordNonRedemptionAndAttest(this.destination, {
			reservation,
			dstAuthorityChain: chain,
			signers: quorumOf(activeGovernance(DST, chain, this.destination.currentEpoch)),
		});
		const answered = this.did("redeemed", reservation)
			? "already-redeemed"
			: this.did("tombstoned", reservation)
				? "already-tombstoned"
				: "tombstoned";
		const outcome = result.ok ? (result.alreadyTombstoned ? "already-tombstoned" : "tombstoned") : result.reason;
		this.expectOutcome("attest-request", outcome, answered);
		if (!result.ok) {
			this.count(`attest: ${result.reason}`);
			return { send: this.receipt(reservation.nonce) };
		}
		return {
			events: result.alreadyTombstoned ? [] : [this.event("tombstoned", reservation)],
			send: [{ to: "src", type: "attestation", body: result.attestation }],
		};
	}

	receipt(nonce: string): Message[] {
		if (this.replaying) return [];
		const chain = this.chain("dst");
		const result = destinationMintRedemptionReceipt(this.destination, {
			srcObjectId: SRC.objectId,
			nonce,
			dstAuthorityChain: chain,
			signers: quorumOf(activeGovernance(DST, chain, this.destination.currentEpoch)),
		});
		return result.ok ? [{ to: "src", type: "receipt", body: result.receipt }] : [];
	}

	/** Retry: re-issues a certificate for an open escrow, or a receipt for a past redemption. */
	resend(pick: number): void {
		const sealed = [...this.source.escrowedReservations.values()].filter((r) => r.sealedAtEpoch !== undefined);
		const redeemed = [...this.destination.redeemedByKey.values()];
		const index = pick % Math.max(1, sealed.length + redeemed.length);
		const record = sealed[index];
		if (record !== undefined) {
			const cert = must(this.certs.get(record.reservationDigest), "certificate of a sealed reserve");
			this.send([{ to: "dst", type: "cert", cert }]);
			return;
		}
		const entry = redeemed[index - sealed.length];
		if (entry !== undefined) this.send(this.receipt(entry.reservation.nonce));
	}

	compactSource(pick: number, fault: Fault): void {
		if (this.source.currentEpoch === 0) return;
		const upToEpoch = this.source.currentEpoch - 1 - (pick % this.source.currentEpoch);
		const before = sourceReservations(this.source);
		const open = before.some((r) => r.phase === "reserved" && r.reserveEpoch <= upToEpoch);
		this.commit("src", fault, () => {
			const result = this.saga.compactSource(this.source, upToEpoch);
			this.count(result.ok ? "source compaction" : `source compaction: ${result.reason}`);
			if (this.saga === REAL_SAGA) {
				if (result.ok === open) throw new Error("source must compact exactly when no reserve in range is open");
				// Compaction hands its snapshot to a fresh replica.
				const snapshot = deserializeSourceSagaShard(serializeSourceSagaShard(this.source));
				assertSnapshotPreservesUnreconciledReserves(before, sourceReservations(snapshot));
				this.source = snapshot;
			}
			return { compacted: result.ok };
		});
	}

	handoff(side: Side, currentEpoch: number): void {
		const epochs = this.handoffs[side];
		if (epochs.length >= SRC.terms.length - 1) return;
		this.handoffs[side] = [...epochs, Math.max(currentEpoch, epochs.at(-1) ?? 0) + 1];
		this.count(`${side} authority handoff`);
	}

	/** Injects an attestation or a receipt certified by an authority that is not the pinned destination. */
	forge(pick: number): void {
		const records = [...this.source.escrowedReservations.values()];
		const record = records[(pick >> 1) % Math.max(1, records.length)];
		if (record === undefined) return;
		const input = {
			reservation: record.reservation,
			dstEpoch: 0,
			dstAuthorityChain: {
				pin: createObjectTrustPin({ objectId: DST.objectId, genesisAuthority: MALLORY.authority }),
				handoffs: [],
			},
			signers: quorumOf(MALLORY),
		};
		this.send([
			pick % 2 === 0
				? { to: "src", type: "attestation", body: mintDestinationNonRedemptionAttestation(input) }
				: { to: "src", type: "receipt", body: mintDestinationRedemptionReceipt(input) },
		]);
	}

	/**
	 * A retired authority of `peer` certifies an outcome at an epoch its replacement governs, under a chain that omits
	 * the handoff or that replaces it with a handoff to Mallory. Only a verifier that observed the handoff can tell, so
	 * nothing happens before that. A retired source certifies a transfer that was never reserved; a retired destination
	 * certifies an open escrow either way.
	 */
	rollback(peer: Side, pick: number, fault: Fault): void {
		const verifier: Side = peer === "src" ? "dst" : "src";
		const observed = this.observed[verifier];
		if (observed.length === 0) return;
		const kept = (pick >> 2) % observed.length;
		const omit = pick % 2 === 0;
		const replaced = must(observed[kept]);
		const chain = omit ? chainFor(peer, observed.slice(0, kept)) : forkFor(peer, observed.slice(0, kept), replaced);
		const governance = omit ? must((peer === "src" ? SRC : DST).terms[kept]) : MALLORY;
		const epoch = Math.max(replaced, (peer === "src" ? this.source : this.destination).currentEpoch);
		const rollback = omit ? "authority-handoff-superseded" : "authority-handoff-chain-fork";
		let message: Message;
		if (peer === "src") {
			const assetId = must(ASSETS[(pick >> 1) % ASSETS.length]);
			const reservation = reservationOf({ assetId, nonce: `${assetId}-never-reserved-${epoch}-${pick}` });
			const record: SagaReservationRecord = {
				reservation,
				reservationDigest: sagaReservationDigest(reservation),
				reserveEpoch: epoch,
				expiryEpoch: epoch + reservation.ttlEpochs,
				phase: "reserved",
				opRef: "op:never-reserved",
				sealedAtEpoch: epoch,
			};
			const cert = must(sealCertificates(epoch, [record], chain, governance)[0]);
			message = { to: "dst", type: "cert", cert, rollback };
		} else {
			const record = [...this.source.escrowedReservations.values()].find((r) => r.sealedAtEpoch !== undefined);
			if (record === undefined) return;
			const input = {
				reservation: record.reservation,
				dstEpoch: epoch,
				dstAuthorityChain: chain,
				signers: quorumOf(governance),
			};
			message =
				(pick >> 1) % 2 === 0
					? { to: "src", type: "attestation", body: mintDestinationNonRedemptionAttestation(input), rollback }
					: { to: "src", type: "receipt", body: mintDestinationRedemptionReceipt(input), rollback };
		}
		// Kept for the final replay as well, after both shards have settled, compacted and restarted.
		this.everSent.push(message);
		this.deliver(message, fault);
	}

	/** The real shards must remember exactly the peer handoffs they accepted, whatever happened to them since. */
	checkMemory(): void {
		for (const side of ["src", "dst"] as const) {
			const peer = side === "src" ? DST : SRC;
			const { observedPeerHandoffs } = side === "src" ? this.source : this.destination;
			const expected = this.observed[side];
			const remembered = JSON.stringify(observedPeerHandoffs.get(peer.objectId) ?? []);
			const chain = chainFor(side === "src" ? "dst" : "src", expected);
			if (remembered !== JSON.stringify(extractObservedAuthorityHandoffs(chain))) {
				throw new Error(`${side} should remember handoffs at ${expected.join(",")}, not ${remembered}`);
			}
		}
	}

	check(): Failure | null {
		this.prefixes++;
		if (this.saga === REAL_SAGA) this.checkMemory();
		const violations = ASSETS.flatMap((assetId) => {
			const result = checkConservationInvariants({
				assetId,
				sourceState: this.source,
				destinationState: this.destination,
				historyLog: this.history,
			});
			return result.ok ? [] : result.violations;
		});
		return violations.length === 0 ? null : { prefix: this.prefixes, violations };
	}

	/**
	 * Heals the network after losing every message in flight, settles all open transfers, compacts both shards
	 * completely, and then replays every message ever sent against the compacted shards.
	 */
	*healSettleAndReplay(): Generator<undefined> {
		this.partitioned.clear();
		this.network = [];
		this.apply(step("seal"));
		yield;
		for (const { reservationDigest, reservation } of [...this.source.escrowedReservations.values()]) {
			const inbox = this.network.length;
			this.deliver({ to: "dst", type: "cert", cert: must(this.certs.get(reservationDigest)) }, "none");
			yield;
			// Refused means tombstoned: collect the attestation instead.
			if (this.network.length === inbox) this.deliver({ to: "dst", type: "attest-request", reservation }, "none");
			yield;
			for (const reply of this.network.slice(inbox)) {
				this.deliver(reply, "none");
				yield;
			}
		}
		if (this.source.escrowedReservations.size > 0) throw new Error("healed transfer did not reach a terminal phase");
		this.apply(step("compact-src"));
		yield;
		this.apply(step("compact-dst"));
		yield;
		if (this.source.prunedEpochs.size !== this.source.currentEpoch) throw new Error("settled history must be prunable");
		this.restart("src");
		this.restart("dst");
		for (const kind of [0, 1]) {
			this.apply(step("rollback-src", kind));
			yield;
		}
		this.replaying = true;
		for (const message of [...this.everSent]) {
			this.deliver(message, "none");
			yield;
		}
	}
}

const chains = new Map<string, AuthorityChain>();
function chainFor(side: Side, epochs: readonly number[]): AuthorityChain {
	const key = `${side}:${epochs.join(",")}`;
	let chain = chains.get(key);
	if (chain === undefined) {
		chain = chainWith(side === "src" ? SRC : DST, epochs);
		chains.set(key, chain);
	}
	return chain;
}

/** The chain `epochs` describes, continued by a handoff to Mallory that the last authority really signed. */
function forkFor(side: Side, epochs: readonly number[], effectiveEpoch: number): AuthorityChain {
	const key = `${side}:${epochs.join(",")}>${effectiveEpoch}`;
	let fork = chains.get(key);
	if (fork === undefined) {
		const owner = side === "src" ? SRC : DST;
		const base = chainFor(side, epochs);
		const retired = must(owner.terms[epochs.length]);
		const link = mintAuthorityHandoffLink({
			objectId: owner.objectId,
			fromAuthorityEpoch: epochs.at(-1) ?? 0,
			effectiveEpoch,
			previousAuthority: retired.authority,
			nextAuthority: MALLORY.authority,
			signers: quorumOf(retired),
		});
		fork = { pin: base.pin, handoffs: [...base.handoffs, link] };
		chains.set(key, fork);
	}
	return fork;
}

function runSteps(world: World, schedule: readonly Step[]): Failure | null {
	let failure = world.check();
	for (const next of schedule) {
		if (failure !== null) return failure;
		world.apply(next);
		failure = world.check();
	}
	return failure;
}

function violated(failure: Failure | null): ConservationInvariant[] {
	return [...new Set((failure?.violations ?? []).map((violation) => violation.invariant))].sort();
}

const arbitraryStep: fc.Arbitrary<Step> = fc.record({
	op: fc.oneof(
		{ weight: 5, arbitrary: fc.constant<Op>("reserve") },
		{ weight: 5, arbitrary: fc.constant<Op>("seal") },
		{ weight: 11, arbitrary: fc.constant<Op>("deliver") },
		{ weight: 4, arbitrary: fc.constant<Op>("expire") },
		{ weight: 20, arbitrary: fc.constantFrom(...OPS.slice(4)) }
	),
	pick: fc.nat(7),
	duplicate: fc.boolean(),
	fault: fc.oneof(
		{ weight: 8, arbitrary: fc.constant<Fault>("none") },
		{ weight: 1, arbitrary: fc.constant<Fault>("before-persist") },
		{ weight: 1, arbitrary: fc.constant<Fault>("after-persist") }
	),
});

function arbitrarySchedule(minLength: number): fc.Arbitrary<Step[]> {
	return fc.array(arbitraryStep, { minLength, maxLength: 28, size: "max" });
}

/**
 * Two transfers settle across a handoff of both authorities, with random steps in between, and then the retired
 * authorities strike among crashes, compactions and deliveries. Uniform schedules almost never have a shard observe a
 * handoff while another of its transfers is still open. The first `seal` leaves an empty epoch that can be compacted.
 */
const arbitraryHandoffSchedule: fc.Arbitrary<Step[]> = fc
	.tuple(
		fc.tuple(
			...[
				step("seal"),
				step("handoff-src"),
				step("handoff-dst"),
				step("reserve", 0),
				step("reserve", 1),
				step("seal"),
				step("deliver"),
				step("deliver", 1),
			].map((scripted) =>
				fc.array(arbitraryStep, { maxLength: 1 }).map((noise): readonly Step[] => [scripted, ...noise])
			)
		),
		fc.array(
			fc.record({
				op: fc.constantFrom<Op>(
					"rollback-src",
					"rollback-dst",
					"rollback-dst",
					"crash-src",
					"crash-dst",
					"compact-src",
					"compact-dst",
					"handoff-dst",
					"deliver"
				),
				pick: fc.nat(7),
				duplicate: fc.boolean(),
				fault: arbitraryStep.map((random) => random.fault),
			}),
			{ minLength: 6, maxLength: 12, size: "max" }
		)
	)
	.map(([scripted, tail]) => [...scripted.flat(), ...tail]);

const SCHEDULES = 10_500;
const BATCH = 500;
const SEED = 0x53_33;

describe("Track S S3: conservation property suite", () => {
	it(`holds I1-I4 at every prefix of ${SCHEDULES} schedules`, { timeout: 300_000 }, async () => {
		const counters: Counters = new Map();
		let schedules = 0;
		let prefixes = 0;
		const cpu = process.cpuUsage();
		const started = performance.now();
		const holds = fc.property(
			fc.oneof({ weight: 3, arbitrary: arbitrarySchedule(12) }, { weight: 1, arbitrary: arbitraryHandoffSchedule }),
			(schedule) => {
				const world = new World(REAL_SAGA, counters);
				let failure = runSteps(world, schedule);
				if (failure === null) {
					for (const _ of world.healSettleAndReplay()) {
						failure = world.check();
						if (failure !== null) break;
					}
				}
				schedules++;
				prefixes += world.prefixes;
				if (failure !== null) throw new Error(JSON.stringify(failure));
			}
		);
		for (let batch = 0; batch < SCHEDULES / BATCH; batch++) {
			fc.assert(holds, { numRuns: BATCH, seed: SEED + batch });
			// Let the worker answer Vitest: on a starved machine one unbroken run outlives its RPC timeout.
			await new Promise((resolve) => setImmediate(resolve));
		}
		const used = process.cpuUsage(cpu);
		console.info(
			JSON.stringify({
				schedules,
				prefixes,
				wallMs: Math.round(performance.now() - started),
				cpuMs: Math.round((used.user + used.system) / 1000),
				curve,
				counters: Object.fromEntries([...counters].sort()),
			})
		);

		expect(schedules).toBe(SCHEDULES);
		expect(prefixes).toBeGreaterThan(SCHEDULES * 12);
		expect(curve.verifies).toBeGreaterThan(100);
		// The suite is only evidence for the interleavings it actually reaches.
		for (const reached of [
			"reserved",
			"redeemed",
			"tombstoned",
			"finalized",
			"aborted",
			"redeem: duplicate",
			"redeem: tombstoned-non-redeemed",
			"attest: already-redeemed",
			"attestation: aborted",
			"attestation: already-aborted",
			"attestation: authority-chain-invalid:genesis-authority-mismatch",
			"receipt: authority-chain-invalid:genesis-authority-mismatch",
			"receipt: finalized",
			"receipt: already-finalized",
			"requester-abort: aborted",
			"requester-abort: destination-non-redemption-required",
			"crash before persist",
			"crash after persist",
			"duplicate delivery",
			"out-of-order delivery",
			"partition",
			"source compaction",
			"source compaction: unreconciled-reserve-in-epoch",
			"destination compaction",
			"src authority handoff",
			"dst authority handoff",
			"src observed a peer handoff",
			"dst observed a peer handoff",
			"src refused rollback: authority-handoff-superseded",
			"src refused rollback: authority-handoff-chain-fork",
			"src refused rollback after restart",
			"src refused rollback after compaction",
			"dst refused rollback: authority-handoff-superseded",
			"dst refused rollback: authority-handoff-chain-fork",
			"dst refused rollback after restart",
			"dst refused rollback after compaction",
			"replayed certificate: duplicate",
			"replayed certificate: tombstoned-non-redeemed",
			"replayed certificate: authority-handoff-superseded",
			"replayed certificate: authority-handoff-chain-fork",
			"replayed attest-request: already-redeemed",
			"replayed attest-request: already-tombstoned",
			"replayed receipt: already-finalized",
			"replayed attestation: already-aborted",
		]) {
			expect(counters.get(reached) ?? 0, reached).toBeGreaterThan(200);
		}
	});
});

describe("Track S S3: committed shrunk counterexamples", () => {
	type BrokenName = keyof typeof BROKEN_SAGAS;
	interface Counterexample {
		readonly saga: BrokenName;
		readonly title: string;
		readonly breaks: readonly ConservationInvariant[];
		readonly schedule: readonly Step[];
		/** Where the first violation leads if the schedule goes on: later steps, and what is violated after them. */
		readonly consequence?: { readonly steps: readonly Step[]; readonly breaks: readonly ConservationInvariant[] };
		/** Committed effects of the real saga on the same schedule. */
		readonly realEffects: readonly SagaHistoryEvent["kind"][];
	}
	const COUNTEREXAMPLES: readonly Counterexample[] = [
		{
			saga: "local TTL abort without a destination tombstone",
			title: "redeem, then expire",
			breaks: ["I1", "I3", "I4"],
			schedule: [step("reserve"), step("seal"), step("deliver"), step("expire")],
			realEffects: ["reserved", "redeemed"],
		},
		{
			saga: "local TTL abort without a destination tombstone",
			title: "expire, then redeem",
			breaks: ["I1", "I3", "I4"],
			schedule: [step("reserve"), step("seal"), step("expire"), step("deliver")],
			realEffects: ["reserved", "redeemed"],
		},
		{
			saga: "redeem without nonce deduplication",
			title: "the same certificate is delivered twice",
			breaks: ["I2", "I3"],
			schedule: [step("reserve"), step("seal"), step("deliver", 0, true), step("deliver")],
			realEffects: ["reserved", "redeemed"],
		},
		{
			saga: "destination compaction drops tombstones",
			title: "tombstone, compact, then redeem",
			breaks: ["I4"],
			// Network after `expire`: [cert, attest-request]; after the tombstone: [cert, attestation].
			schedule: [step("reserve"), step("seal"), step("expire"), step("deliver", 1), step("compact-dst")],
			consequence: { steps: [step("deliver", 1), step("deliver")], breaks: ["I1", "I3", "I4"] },
			realEffects: ["reserved", "tombstoned"],
		},
		{
			saga: "destination compaction drops redemption history",
			title: "redeem, compact; the asset is still owned",
			breaks: ["I1", "I2"],
			schedule: [step("reserve"), step("seal"), step("deliver"), step("compact-dst")],
			// Finalizing removes the escrow, so only the lost ledger entry is left to see.
			consequence: { steps: [step("deliver")], breaks: ["I2"] },
			realEffects: ["reserved", "redeemed"],
		},
		{
			saga: "source forgets observed destination handoffs",
			title: "redeem both, finalize one, a retired destination refuses the other",
			breaks: ["I1", "I3", "I4"],
			schedule: [
				step("reserve", 0),
				step("reserve", 1),
				step("seal"),
				step("handoff-dst"),
				step("deliver"),
				step("deliver"),
				step("deliver"),
				step("rollback-dst", 0),
			],
			realEffects: ["reserved", "reserved", "redeemed", "redeemed", "finalized"],
		},
		{
			saga: "source forgets observed destination handoffs",
			title: "redeem and finalize one, a retired destination claims the other",
			breaks: ["I1", "I3"],
			schedule: [
				step("reserve", 0),
				step("reserve", 1),
				step("seal"),
				step("handoff-dst"),
				step("deliver"),
				step("deliver", 1),
				step("rollback-dst", 2),
			],
			realEffects: ["reserved", "reserved", "redeemed", "finalized"],
		},
		{
			saga: "destination forgets observed source handoffs",
			title: "a retired source certifies an asset it still holds",
			breaks: ["I1", "I3"],
			schedule: [step("handoff-src"), step("reserve", 0), step("seal"), step("deliver"), step("rollback-src", 2)],
			realEffects: ["reserved", "redeemed"],
		},
		{
			saga: "source prunes an epoch with an unreconciled reserve",
			title: "the escrowed asset vanishes",
			breaks: ["I1", "I3"],
			schedule: [step("reserve"), step("seal"), step("compact-src")],
			realEffects: ["reserved"],
		},
	];

	it.each(COUNTEREXAMPLES)("$saga: $title", ({ saga, breaks, schedule, consequence, realEffects }) => {
		const broken = new World(BROKEN_SAGAS[saga]);
		const failure = runSteps(broken, schedule);
		expect(violated(failure)).toEqual(breaks);
		// The violation appears at the last step (prefix 1 is the initial state) and every step is needed for it.
		expect(failure?.prefix).toBe(schedule.length + 1);
		for (let omitted = 0; omitted < schedule.length; omitted++) {
			const shorter = schedule.filter((_, i) => i !== omitted);
			const rest = violated(runSteps(new World(BROKEN_SAGAS[saga]), shorter));
			expect(breaks.every((invariant) => rest.includes(invariant))).toBe(false);
		}

		const real = new World(REAL_SAGA);
		expect(runSteps(real, schedule)).toBeNull();
		expect(real.history.map((event) => event.kind)).toEqual(realEffects);

		if (consequence !== undefined) {
			for (const next of consequence.steps) broken.apply(next);
			expect(violated(broken.check())).toEqual(consequence.breaks);
			expect(runSteps(real, consequence.steps)).toBeNull();
		}
	});

	it.each(Object.keys(BROKEN_SAGAS) as BrokenName[])(
		"the random schedules find and shrink: %s",
		{ timeout: 120_000 },
		(name) => {
			const result = fc.check(
				fc.property(arbitrarySchedule(0), (schedule) => runSteps(new World(BROKEN_SAGAS[name]), schedule) === null),
				{ numRuns: SCHEDULES, seed: SEED }
			);
			expect(result.failed).toBe(true);
			const [shrunk] = must(result.counterexample);
			const committed = COUNTEREXAMPLES.filter((example) => example.saga === name).map((e) => e.schedule.length);
			console.info(JSON.stringify({ name, foundAfter: result.numRuns, shrunk: shrunk.map((s) => s.op) }));
			expect(committed).toContain(shrunk.length);
			for (let omitted = 0; omitted < shrunk.length; omitted++) {
				const shorter = shrunk.filter((_, i) => i !== omitted);
				expect(runSteps(new World(BROKEN_SAGAS[name]), shorter)).toBeNull();
			}
			expect(runSteps(new World(REAL_SAGA), shrunk)).toBeNull();
		}
	);
});

describe("Track S S3: conservation oracle", () => {
	const settled = [step("reserve"), step("seal"), step("deliver"), step("deliver")];

	it("sees redemption history lost behind a finalized transfer and a retained asset", () => {
		const world = new World(BROKEN_SAGAS["destination compaction drops redemption history"]);
		expect(runSteps(world, settled)).toBeNull();
		expect(world.history.map((event) => event.kind)).toEqual(["reserved", "redeemed", "finalized"]);
		world.apply(step("compact-dst"));
		// Location and instance counts still look right. The certificate is simply no longer a duplicate.
		expect([...world.destination.ownedAssets]).toEqual([["sword", "bob"]]);
		expect(world.check()?.violations).toEqual([
			{ invariant: "I2", detail: `sword: ${SRC.objectId}/sword-0 was redeemed but its ledger entry is lost` },
		]);
		const cert = must([...world.certs.values()][0]);
		const redeliver = (state: DestinationSagaShardState): unknown =>
			destinationRedeemVerifiedCert(state, certPayload(cert), certVerifier(cert));
		expect(redeliver(world.destination)).toEqual({ status: "rejected", reason: "asset-already-owned" });

		const real = new World(REAL_SAGA);
		expect(runSteps(real, [...settled, step("compact-dst"), step("crash-dst")])).toBeNull();
		expect(redeliver(real.destination)).toEqual({ status: "duplicate" });
	});

	it("does not accept a ledger entry for another asset as the lost one", () => {
		const world = new World(REAL_SAGA);
		expect(runSteps(world, settled)).toBeNull();
		const [key, entry] = must([...world.destination.redeemedByKey][0]);
		const reservation = { ...entry.reservation, assetId: "shield" };
		world.destination.redeemedByKey.set(key, { ...entry, reservation });
		expect(violated(world.check())).toEqual(["I2"]);
	});
});

// --- Directed fixtures ----------------------------------------------------------------------------------------

function reservationOf(overrides: Partial<TransferReservation> = {}): TransferReservation {
	return {
		assetId: "sword",
		srcObjectId: SRC.objectId,
		dstObjectId: DST.objectId,
		owner: "alice",
		recipient: "bob",
		nonce: "n-0",
		ttlEpochs: 2,
		...overrides,
	};
}

function reserved(options: { readonly sealed: boolean }): {
	readonly source: SourceSagaShardState;
	readonly record: SagaReservationRecord;
} {
	const source = createSourceSagaShard({ objectId: SRC.objectId, assets: [["sword", "alice"]] });
	const result = sourceReserveAsset(source, reservationOf(), "op:1");
	if (!result.ok) throw new Error(result.reason);
	if (options.sealed) sourceSealEpoch(source);
	return { source, record: must(source.escrowedReservations.get(result.record.reservationDigest)) };
}

const SRC_AUTHORITY = ((): VerifiedAuthorityState => {
	const resolved = verifyAuthorityChain(chainFor("src", []), SRC.pin, 0);
	if (!resolved.ok) throw new Error(resolved.reason);
	return resolved.state;
})();

function payloadOf(reservation: TransferReservation): VerifiedTransferPayload {
	return {
		reservation,
		reservationDigest: sagaReservationDigest(reservation),
		srcEpoch: 0,
		verifiedSourceAuthority: SRC_AUTHORITY,
	};
}

function destinationWith(options: { readonly epoch?: number } = {}): DestinationSagaShardState {
	return createDestinationSagaShard({ objectId: DST.objectId, currentEpoch: options.epoch ?? 0 });
}

const GENESIS_PROOF = { dstEpoch: 0, dstAuthorityChain: chainFor("dst", []), signers: quorumOf(must(DST.terms[0])) };

describe("Track S S3: requester aborts", () => {
	it("releases an unsealed reserve on the owner's signature and burns the nonce", () => {
		const { source, record } = reserved({ sealed: false });
		const requesterAbort = signRequesterAbort({ reservation: record.reservation, secretKey: ALICE.secretKey });
		const input = { reservationDigest: record.reservationDigest, requesterAbort, ownerPublicKey: ALICE.publicKey };
		expect(sourceAbortReservation(source, input)).toMatchObject({ ok: true, status: "aborted" });
		expect(source.activeAssets.get("sword")).toBe("alice");
		expect(sourceAbortReservation(source, input)).toMatchObject({ ok: true, status: "already-aborted" });
		expect(sourceReserveAsset(source, reservationOf(), "op:2")).toEqual({ ok: false, reason: "duplicate-nonce" });
		// The cancelled reserve is not certifiable.
		expect(sourceSealEpoch(source).sealedReservations).toEqual([]);
	});

	it("rejects aborts that are unsigned, forged, altered or from someone else", () => {
		const { source, record } = reserved({ sealed: false });
		const { reservation, reservationDigest } = record;
		const genuine = signRequesterAbort({ reservation, secretKey: ALICE.secretKey });
		const flipped = Uint8Array.from(genuine.signature);
		flipped[0] = must(flipped[0]) ^ 1;
		const attempts = [
			[{ ...genuine, signature: flipped }, "invalid-requester-signature"],
			[signRequesterAbort({ reservation, secretKey: MALLORY_KEY }), "invalid-requester-signature"],
			[{ ...genuine, requesterId: "bob" }, "requester-is-not-owner"],
			[{ ...genuine, nonce: "n-1" }, "requester-abort-reservation-mismatch"],
			[{ ...genuine, version: 2 as 1 }, "invalid-requester-abort-header"],
			[{ ...genuine, signature: null as unknown as Uint8Array }, "invalid-requester-signature"],
			[null as unknown as typeof genuine, "invalid-requester-abort-header"],
		] as const;
		for (const [requesterAbort, reason] of attempts) {
			expect(verifyRequesterAbort(requesterAbort, reservation, ALICE.publicKey)).toEqual({ ok: false, reason });
			expect(
				sourceAbortReservation(source, { reservationDigest, requesterAbort, ownerPublicKey: ALICE.publicKey })
			).toEqual({ ok: false, reason });
		}
		expect(sourceAbortReservation(source, { reservationDigest })).toEqual({
			ok: false,
			reason: "requester-abort-required",
		});
		expect(source.activeAssets.size).toBe(0);
	});

	it("rejects a bare requester abort once the reserve has sealed, before and after the TTL", () => {
		const { source, record } = reserved({ sealed: true });
		const { reservation, reservationDigest } = record;
		const requesterAbort = signRequesterAbort({ reservation, secretKey: ALICE.secretKey });
		const bare = { reservationDigest, requesterAbort, ownerPublicKey: ALICE.publicKey, pinnedDstTrust: DST.pin };
		for (let epoch = 0; epoch < 4; epoch++) {
			expect(sourceAbortReservation(source, bare)).toEqual({
				ok: false,
				reason: "destination-non-redemption-required",
			});
			sourceSealEpoch(source);
		}
		expect(sourceExpiredReservations(source)).toHaveLength(1);
		expect(source.activeAssets.size).toBe(0);
		const nonRedemption = mintDestinationNonRedemptionAttestation({ ...GENESIS_PROOF, reservation });
		expect(sourceAbortReservation(source, { ...bare, nonRedemption })).toMatchObject({ ok: true, status: "aborted" });
	});
});

describe("Track S S3: destination-certified outcomes", () => {
	const reservation = reservationOf();
	// Creator-certified until epoch 3, 2-of-3 BFT until epoch 6, then a new single certifier.
	const chain = chainFor("dst", [3, 6]);
	const kinds = [
		{
			name: "non-redemption attestation",
			mint: mintDestinationNonRedemptionAttestation,
			// Same shape apart from `kind`; one signature lets both run the same cases.
			verify: verifyDestinationNonRedemptionAttestation as unknown as typeof verifyDestinationRedemptionReceipt,
		},
		{
			name: "redemption receipt",
			mint: mintDestinationRedemptionReceipt,
			verify: verifyDestinationRedemptionReceipt,
		},
	] as const;

	describe.each(kinds)("$name", ({ mint, verify }) => {
		const mintAt = (dstEpoch: number, signers: readonly SignerKeyMaterial[]): Parameters<typeof verify>[0] =>
			mint({ reservation, dstEpoch, dstAuthorityChain: chain, signers }) as Parameters<typeof verify>[0];

		it("verifies under every authority of the handoff chain", () => {
			for (const [term, dstEpoch] of [0, 3, 6].entries()) {
				const governance = must(DST.terms[term]);
				const verified = verify(mintAt(dstEpoch, quorumOf(governance)), reservation, DST.pin);
				expect(verified).toMatchObject({ ok: true, authority: { authorityEpoch: dstEpoch, handoffCount: term } });
			}
			// Any two of the three council members suffice; one does not, nor does one counted twice.
			const council = must(DST.terms[1]).signers;
			expect(verify(mintAt(4, council.slice(1)), reservation, DST.pin).ok).toBe(true);
			expect(() => mintAt(4, council.slice(0, 1))).toThrow("insufficient-quorum-signatures");
			expect(() => mintAt(4, [must(council[0]), must(council[0])])).toThrow("duplicate-quorum-signer");
		});

		it("refuses retired, future and foreign signers at the signed epoch", () => {
			expect(() => mintAt(3, quorumOf(must(DST.terms[0])))).toThrow("quorum");
			expect(() => mintAt(2, quorumOf(must(DST.terms[1])))).toThrow("unknown-quorum-signer");
			expect(() => mintAt(0, quorumOf(MALLORY))).toThrow("quorum");
			// A retired creator re-dating its own statement past the handoff.
			const old = mintAt(2, quorumOf(must(DST.terms[0])));
			expect(verify({ ...old, dstEpoch: 4 }, reservation, DST.pin)).toEqual({
				ok: false,
				reason: "authority-epoch-mismatch",
			});
		});

		it("rejects every altered field, signature, chain and pin", () => {
			const genuine = mintAt(4, quorumOf(must(DST.terms[1])));
			expect(verify(genuine, reservation, DST.pin).ok).toBe(true);
			const [first, second] = genuine.signatures;
			const flipped = Uint8Array.from(must(first).signature);
			flipped[40] = must(flipped[40]) ^ 1;
			const forgedChain: AuthorityChain = {
				pin: createObjectTrustPin({ objectId: DST.objectId, genesisAuthority: MALLORY.authority }),
				handoffs: [],
			};
			const forged = mint({ reservation, dstEpoch: 4, dstAuthorityChain: forgedChain, signers: quorumOf(MALLORY) });
			const altered: readonly (readonly [Partial<typeof genuine>, string])[] = [
				[{ version: 2 as 1 }, "invalid-destination-proof-header"],
				[{ kind: "other" as typeof genuine.kind }, "invalid-destination-proof-header"],
				[{ assetId: "shield" }, "destination-proof-reservation-mismatch"],
				[{ nonce: "n-1" }, "destination-proof-reservation-mismatch"],
				[{ srcObjectId: "other" }, "destination-proof-reservation-mismatch"],
				[{ dstObjectId: "other" }, "destination-proof-reservation-mismatch"],
				[{ reservationDigest: ZERO_DIGEST }, "destination-proof-reservation-mismatch"],
				[{ dstEpoch: 5 }, "quorum-invalid:invalid-quorum-signature"],
				[{ dstEpoch: -1 }, "authority-chain-invalid:invalid-target-epoch"],
				[{ authorityDigest: ZERO_DIGEST }, "authority-digest-mismatch"],
				[{ signatures: [] }, "quorum-invalid:insufficient-quorum-signatures"],
				[{ signatures: [null, null] as never }, "quorum-invalid:invalid-signature-entry"],
				[{ signatures: null as never }, "quorum-invalid:insufficient-quorum-signatures"],
				[
					{ signatures: [{ ...must(first), signature: flipped }, must(second)] },
					"quorum-invalid:invalid-quorum-signature",
				],
				[{ dstAuthorityChain: chainFor("dst", []) }, "authority-epoch-mismatch"],
				[{ dstAuthorityChain: chainFor("src", []) }, "authority-chain-invalid:object-id-mismatch"],
				[{ dstAuthorityChain: {} as AuthorityChain }, "authority-chain-invalid:invalid-authority-chain-structure"],
				[forged as Partial<typeof genuine>, "authority-chain-invalid:genesis-authority-mismatch"],
			];
			for (const [change, reason] of altered) {
				expect(verify({ ...genuine, ...change }, reservation, DST.pin)).toEqual({ ok: false, reason });
			}
			expect(verify(genuine, reservationOf({ ttlEpochs: 9 }), DST.pin).ok).toBe(false);
			expect(verify(genuine, reservation, SRC.pin)).toEqual({
				ok: false,
				reason: "pinned-trust-is-not-the-destination",
			});
		});
	});

	it("does not let a receipt stand in for an attestation, or the reverse", () => {
		const receipt = mintDestinationRedemptionReceipt({ ...GENESIS_PROOF, reservation });
		const attestation = mintDestinationNonRedemptionAttestation({ ...GENESIS_PROOF, reservation });
		// Even relabelled: the signature domains differ.
		const relabelledReceipt = { ...receipt, kind: attestation.kind };
		const relabelledAttestation = { ...attestation, kind: receipt.kind };
		const { source, record } = reserved({ sealed: true });
		const abort = { reservationDigest: record.reservationDigest, pinnedDstTrust: DST.pin };
		const badSignature = { ok: false, reason: "quorum-invalid:invalid-quorum-signature" };
		expect(sourceAbortReservation(source, { ...abort, nonRedemption: relabelledReceipt })).toEqual(badSignature);
		expect(sourceFinalizeReservation(source, relabelledAttestation, DST.pin)).toEqual(badSignature);
		expect(source.escrowedReservations.size).toBe(1);
	});

	it("settles each reserve once, on the first outcome", () => {
		const receipt = mintDestinationRedemptionReceipt({ ...GENESIS_PROOF, reservation });
		const nonRedemption = mintDestinationNonRedemptionAttestation({ ...GENESIS_PROOF, reservation });
		const abort = { reservationDigest: receipt.reservationDigest, nonRedemption, pinnedDstTrust: DST.pin };

		const finalized = reserved({ sealed: true }).source;
		expect(sourceFinalizeReservation(finalized, receipt, DST.pin)).toMatchObject({ ok: true, status: "finalized" });
		expect(sourceFinalizeReservation(finalized, receipt, DST.pin)).toMatchObject({ status: "already-finalized" });
		expect(sourceAbortReservation(finalized, abort)).toEqual({ ok: false, reason: "already-finalized" });
		expect(finalized.activeAssets.size).toBe(0);

		const aborted = reserved({ sealed: true }).source;
		expect(sourceAbortReservation(aborted, abort)).toMatchObject({ ok: true, status: "aborted" });
		expect(sourceAbortReservation(aborted, abort)).toMatchObject({ ok: true, status: "already-aborted" });
		expect(sourceFinalizeReservation(aborted, receipt, DST.pin)).toEqual({ ok: false, reason: "already-aborted" });
		expect([...aborted.activeAssets]).toEqual([["sword", "alice"]]);

		const unsealed = reserved({ sealed: false }).source;
		expect(sourceFinalizeReservation(unsealed, receipt, DST.pin)).toEqual({
			ok: false,
			reason: "reserve-epoch-not-sealed",
		});
	});
});

describe("Track S S3: malformed evidence is refused, never thrown", () => {
	const reservation = reservationOf();
	const receipt = mintDestinationRedemptionReceipt({ ...GENESIS_PROOF, reservation });
	const nonRedemption = mintDestinationNonRedemptionAttestation({ ...GENESIS_PROOF, reservation });
	const link = must(chainFor("dst", [3]).handoffs[0]);
	const throwing = new Proxy(
		{},
		{
			get(): never {
				throw new Error("hostile getter");
			},
		}
	);
	const chainsOf = (...handoffs: readonly unknown[]): unknown => ({ pin: DST.pin, handoffs });
	const changes: readonly (readonly [name: string, change: Record<string, unknown>, reason: string])[] = [
		["signatures: [null]", { signatures: [null] }, "quorum-invalid:invalid-signature-entry"],
		["signatures: null", { signatures: null }, "quorum-invalid:insufficient-quorum-signatures"],
		["no chain", { dstAuthorityChain: null }, "authority-chain-invalid:invalid-authority-chain-structure"],
		["an empty chain", { dstAuthorityChain: {} }, "authority-chain-invalid:invalid-authority-chain-structure"],
		[
			"a chain without a genesis authority",
			{ dstAuthorityChain: { pin: { ...DST.pin, genesisAuthority: null }, handoffs: [] } },
			"authority-chain-invalid:invalid-chain-pin:invalid-authority-set",
		],
		["a null handoff", { dstAuthorityChain: chainsOf(null) }, "authority-chain-invalid:invalid-handoff-link"],
		[
			"a handoff to nobody",
			{ dstAuthorityChain: chainsOf({ ...link, nextAuthority: null }) },
			"authority-chain-invalid:handoff-next-authority:invalid-authority-set",
		],
		[
			"a handoff with a null signature",
			{ dstAuthorityChain: chainsOf({ ...link, signatures: [null] }) },
			"authority-chain-invalid:handoff-signature-invalid:invalid-signature-entry",
		],
		["a hostile chain", { dstAuthorityChain: throwing }, "malformed-destination-proof"],
	];

	it.each(changes)("%s", (_name, change, reason) => {
		const { source, record } = reserved({ sealed: true });
		const before = serializeSourceSagaShard(source);
		const badReceipt = { ...receipt, ...change } as typeof receipt;
		const badAttestation = { ...nonRedemption, ...change } as typeof nonRedemption;
		const refusal = { ok: false, reason };
		expect(verifyDestinationRedemptionReceipt(badReceipt, reservation, DST.pin)).toEqual(refusal);
		expect(verifyDestinationNonRedemptionAttestation(badAttestation, reservation, DST.pin)).toEqual(refusal);
		expect(sourceFinalizeReservation(source, badReceipt, DST.pin)).toEqual(refusal);
		expect(
			sourceAbortReservation(source, {
				reservationDigest: record.reservationDigest,
				nonRedemption: badAttestation,
				pinnedDstTrust: DST.pin,
			})
		).toEqual(refusal);
		expect(serializeSourceSagaShard(source)).toEqual(before);
	});

	it("any argument that is not a record", () => {
		const abort = signRequesterAbort({ reservation, secretKey: ALICE.secretKey });
		for (const junk of [null, undefined, 7, "x", [], [null], throwing]) {
			const bad = junk as never;
			for (const result of [
				verifyDestinationRedemptionReceipt(bad, reservation, DST.pin),
				verifyDestinationRedemptionReceipt(receipt, bad, DST.pin),
				verifyDestinationRedemptionReceipt(receipt, reservation, bad),
				verifyDestinationNonRedemptionAttestation(bad, reservation, DST.pin),
				verifyDestinationNonRedemptionAttestation(nonRedemption, bad, DST.pin),
				verifyDestinationNonRedemptionAttestation(nonRedemption, reservation, bad),
				verifyRequesterAbort(bad, reservation, ALICE.publicKey),
				verifyRequesterAbort(abort, bad, ALICE.publicKey),
				verifyRequesterAbort(abort, reservation, bad),
			]) {
				expect(result).toEqual({ ok: false, reason: expect.any(String) });
			}
		}
		const { source } = reserved({ sealed: true });
		expect(sourceFinalizeReservation(source, null as never, DST.pin)).toEqual({
			ok: false,
			reason: "invalid-destination-proof-header",
		});
	});
});

describe("Track S S3: observed peer authority handoffs", () => {
	const HANDOFF = 2;
	const [retired, council] = [must(DST.terms[0]), must(DST.terms[1])];
	const honest = chainFor("dst", [HANDOFF]);
	const attacks = [
		["authority-handoff-superseded", chainFor("dst", []), retired],
		["authority-handoff-chain-fork", forkFor("dst", [], HANDOFF), MALLORY],
	] as const;

	/** Both assets are in escrow since epoch 1, and epoch 0 is empty and can be compacted. */
	function twoSealedReserves(): { source: SourceSagaShardState; records: readonly SagaReservationRecord[] } {
		const source = createSourceSagaShard({
			objectId: SRC.objectId,
			assets: ASSETS.map((assetId) => [assetId, "alice"] as const),
		});
		sourceSealEpoch(source);
		for (const assetId of ASSETS) {
			expect(sourceReserveAsset(source, reservationOf({ assetId, nonce: `n-${assetId}` }), "op:1").ok).toBe(true);
		}
		return { source, records: sourceSealEpoch(source).sealedReservations };
	}

	it("a source that finalized under B refuses retired A, across compaction and restart", () => {
		const { source: initial, records } = twoSealedReserves();
		let source = initial;
		const [first, second] = [must(records[0]).reservation, must(records[1]).reservation];
		const byB = { dstEpoch: HANDOFF, dstAuthorityChain: honest, signers: quorumOf(council) };
		const receipt = mintDestinationRedemptionReceipt({ ...byB, reservation: first });
		expect(source.observedPeerHandoffs.size).toBe(0);
		expect(sourceFinalizeReservation(source, receipt, DST.pin)).toMatchObject({ ok: true, status: "finalized" });
		const remembered = new Map([[DST.objectId, extractObservedAuthorityHandoffs(honest)]]);
		expect(source.observedPeerHandoffs).toEqual(remembered);

		expect(sourceCompactUpToEpoch(source, 0)).toEqual({ ok: true, prunedEpochs: [0] });
		source = deserializeSourceSagaShard(serializeSourceSagaShard(source));
		expect(source.observedPeerHandoffs).toEqual(remembered);

		const reservationDigest = sagaReservationDigest(second);
		for (const [reason, dstAuthorityChain, governance] of attacks) {
			for (const dstEpoch of [HANDOFF, HANDOFF + 5]) {
				const input = { reservation: second, dstEpoch, dstAuthorityChain, signers: quorumOf(governance) };
				const nonRedemption = mintDestinationNonRedemptionAttestation(input);
				const claimed = mintDestinationRedemptionReceipt(input);
				// Nothing in the proof gives it away: only the memory of the handoff does.
				expect(verifyDestinationNonRedemptionAttestation(nonRedemption, second, DST.pin).ok).toBe(true);
				expect(verifyDestinationRedemptionReceipt(claimed, second, DST.pin).ok).toBe(true);
				const refusal = { ok: false, reason: `authority-chain-invalid:${reason}` };
				const observed = source.observedPeerHandoffs.get(DST.objectId);
				expect(verifyDestinationNonRedemptionAttestation(nonRedemption, second, DST.pin, observed)).toEqual(refusal);
				expect(verifyDestinationRedemptionReceipt(claimed, second, DST.pin, observed)).toEqual(refusal);
				expect(sourceAbortReservation(source, { reservationDigest, nonRedemption, pinnedDstTrust: DST.pin })).toEqual(
					refusal
				);
				expect(sourceFinalizeReservation(source, claimed, DST.pin)).toEqual(refusal);
			}
		}
		expect([...source.activeAssets]).toEqual([]);
		expect(source.observedPeerHandoffs).toEqual(remembered);
		const genuine = mintDestinationRedemptionReceipt({ ...byB, reservation: second });
		expect(sourceFinalizeReservation(source, genuine, DST.pin)).toMatchObject({ ok: true, status: "finalized" });
	});

	it("a source learns from an abort too, and still accepts what A signed before the handoff", () => {
		const { source, records } = twoSealedReserves();
		const [first, second] = [must(records[0]), must(records[1])];
		const nonRedemption = mintDestinationNonRedemptionAttestation({
			reservation: first.reservation,
			dstEpoch: HANDOFF,
			dstAuthorityChain: honest,
			signers: quorumOf(council),
		});
		const abort = { reservationDigest: first.reservationDigest, nonRedemption, pinnedDstTrust: DST.pin };
		expect(sourceAbortReservation(source, abort)).toMatchObject({ ok: true, status: "aborted" });
		expect(source.observedPeerHandoffs.get(DST.objectId)).toEqual(extractObservedAuthorityHandoffs(honest));
		const early = mintDestinationRedemptionReceipt({
			reservation: second.reservation,
			dstEpoch: HANDOFF - 1,
			dstAuthorityChain: chainFor("dst", []),
			signers: quorumOf(retired),
		});
		expect(sourceFinalizeReservation(source, early, DST.pin)).toMatchObject({ ok: true, status: "finalized" });
		// The shorter chain does not shorten the memory.
		expect(source.observedPeerHandoffs.get(DST.objectId)).toEqual(extractObservedAuthorityHandoffs(honest));
	});

	function sourcePayload(assetId: string, srcEpoch: number, chain: AuthorityChain): VerifiedTransferPayload {
		const resolved = verifyAuthorityChain(chain, SRC.pin, srcEpoch);
		if (!resolved.ok) throw new Error(resolved.reason);
		const reservation = reservationOf({ assetId, nonce: `n-${assetId}` });
		return {
			reservation,
			reservationDigest: sagaReservationDigest(reservation),
			srcEpoch,
			verifiedSourceAuthority: resolved.state,
			sourceAuthorityChain: chain,
		};
	}

	it("a destination that redeemed under B refuses retired A, across compaction and restart", () => {
		let destination = destinationWith();
		const chain = chainFor("src", [HANDOFF]);
		const good = sourcePayload("sword", HANDOFF, chain);
		// A rejected payload teaches nothing.
		expect(destinationRedeemVerifiedCert(destination, good, () => ({ ok: false, reason: "bad" })).status).toBe(
			"rejected"
		);
		expect(destination.observedPeerHandoffs.size).toBe(0);
		expect(destinationRedeemVerifiedCert(destination, good)).toEqual({ status: "redeemed" });
		const remembered = new Map([[SRC.objectId, extractObservedAuthorityHandoffs(chain)]]);
		destinationAdvanceEpoch(destination);
		destinationCompactUpToEpoch(destination, 0);
		destination = deserializeDestinationSagaShard(serializeDestinationSagaShard(destination));
		expect(destination.observedPeerHandoffs).toEqual(remembered);

		const verifyCert = vi.fn((): SagaCheck => ({ ok: true }));
		for (const [reason, rolledBack] of [
			["authority-handoff-superseded", chainFor("src", [])],
			["authority-handoff-chain-fork", forkFor("src", [], HANDOFF)],
		] as const) {
			for (const srcEpoch of [HANDOFF, HANDOFF + 5]) {
				const { sourceAuthorityChain, ...chainless } = sourcePayload("shield", srcEpoch, rolledBack);
				const { srcObjectId } = chainless.reservation;
				const cert = {
					srcObjectId,
					epoch: srcEpoch,
					reservationDigest: chainless.reservationDigest,
					authorityChain: rolledBack,
				} as VerifiedTransferPayload["cert"] & object;
				for (const payload of [{ ...chainless, sourceAuthorityChain: rolledBack }, { ...chainless, cert }, chainless]) {
					expect(destinationRedeemVerifiedCert(destination, payload, verifyCert)).toEqual({
						status: "rejected",
						reason,
					});
				}
				expect(sourceAuthorityChain).toBe(rolledBack);
			}
		}
		expect(verifyCert).not.toHaveBeenCalled();
		expect(destination.ownedAssets.size).toBe(1);
		// Certificates never expire: one sealed before the handoff is still good, whichever chain it carries.
		const historical = sourcePayload("shield", HANDOFF - 1, chainFor("src", []));
		expect(destinationRedeemVerifiedCert(destination, historical)).toEqual({ status: "redeemed" });
		expect(destination.observedPeerHandoffs).toEqual(remembered);
		const extended = sourcePayload("helmet", 6, chainFor("src", [HANDOFF, 6]));
		expect(destinationRedeemVerifiedCert(destination, extended)).toEqual({ status: "redeemed" });
		expect(destination.observedPeerHandoffs.get(SRC.objectId)).toHaveLength(2);
	});

	it("a destination refuses a chain that does not prove the authority it is presented for", () => {
		const good = sourcePayload("sword", HANDOFF, chainFor("src", [HANDOFF]));
		const broken = { ...must(chainFor("src", [HANDOFF]).handoffs[0]), signatures: [] };
		for (const [sourceAuthorityChain, reason] of [
			[chainFor("src", []), "source-authority-mismatch"],
			[chainFor("dst", [HANDOFF]), "source-authority-mismatch"],
			[
				{ pin: SRC.pin, handoffs: [broken] },
				"source-authority-chain-invalid:handoff-signature-invalid:insufficient-quorum-signatures",
			],
			[{} as AuthorityChain, "source-authority-chain-invalid:invalid-authority-chain-structure"],
			[null as unknown as AuthorityChain, "source-authority-chain-malformed"],
		] as const) {
			const destination = destinationWith();
			const result = destinationRedeemVerifiedCert(destination, { ...good, sourceAuthorityChain });
			expect(result).toEqual({ status: "rejected", reason });
			expect(destination.observedPeerHandoffs.size).toBe(0);
			expect(destination.ownedAssets.size).toBe(0);
		}
	});
});

describe("Track S S3: one object in both roles", () => {
	// Bob's inventory is SRC. Alice's is DST: she receives Bob's sword, and has sent him her shield.
	const HANDOFF = 2;
	const [retired, council] = [must(DST.terms[0]), must(DST.terms[1])];
	const honest = chainFor("dst", [HANDOFF]);
	const remembered = new Map([[DST.objectId, extractObservedAuthorityHandoffs(honest)]]);
	const shieldToBob = ((): VerifiedTransferPayload => {
		const resolved = verifyAuthorityChain(honest, DST.pin, HANDOFF);
		if (!resolved.ok) throw new Error(resolved.reason);
		const reservation = reservationOf({
			assetId: "shield",
			srcObjectId: DST.objectId,
			dstObjectId: SRC.objectId,
			nonce: "n-shield",
		});
		return {
			reservation,
			reservationDigest: sagaReservationDigest(reservation),
			srcEpoch: HANDOFF,
			verifiedSourceAuthority: resolved.state,
			sourceAuthorityChain: honest,
		};
	})();
	/** Alice's retired key claims that she refused Bob's sword, and leaves its own replacement out of the chain. */
	const retiredRefusal = {
		reservationDigest: sagaReservationDigest(reservationOf()),
		nonRedemption: mintDestinationNonRedemptionAttestation({
			reservation: reservationOf(),
			dstEpoch: HANDOFF,
			dstAuthorityChain: chainFor("dst", []),
			signers: quorumOf(retired),
		}),
		pinnedDstTrust: DST.pin,
	};
	const refused = { ok: false, reason: "authority-chain-invalid:authority-handoff-superseded" };

	interface Halves {
		readonly source: SourceSagaShardState;
		readonly destination: DestinationSagaShardState;
	}
	function halves(observedPeerHandoffs?: Map<string, readonly ObservedAuthorityHandoff[]>): Halves {
		const shared = observedPeerHandoffs === undefined ? {} : { observedPeerHandoffs };
		const source = createSourceSagaShard({ objectId: SRC.objectId, assets: [["sword", "alice"]], ...shared });
		expect(sourceReserveAsset(source, reservationOf(), "op:1").ok).toBe(true);
		sourceSealEpoch(source);
		return { source, destination: createDestinationSagaShard({ objectId: SRC.objectId, ...shared }) };
	}
	const redeemShield = ({ destination }: Halves): void =>
		expect(destinationRedeemVerifiedCert(destination, shieldToBob)).toEqual({ status: "redeemed" });
	function restored(
		{ source, destination }: Halves,
		shared?: Map<string, readonly ObservedAuthorityHandoff[]>
	): Halves {
		const options = shared === undefined ? undefined : { observedPeerHandoffs: shared };
		return {
			source: deserializeSourceSagaShard(serializeSourceSagaShard(source), options),
			destination: deserializeDestinationSagaShard(serializeDestinationSagaShard(destination), options),
		};
	}

	it("separate memories are the bug: the source half releases an escrow on the retired key's word", () => {
		const bob = halves();
		redeemShield(bob);
		expect(bob.destination.observedPeerHandoffs).toEqual(remembered);
		expect(bob.source.observedPeerHandoffs.size).toBe(0);
		expect(sourceAbortReservation(bob.source, retiredRefusal)).toMatchObject({ ok: true, status: "aborted" });
	});

	it.each<[string, () => Halves]>([
		[
			"created with one map",
			(): Halves => {
				const bob = halves(new Map());
				redeemShield(bob);
				return bob;
			},
		],
		[
			"linked before the redemption",
			(): Halves => {
				const bob = halves();
				syncObservedPeerHandoffs(bob.source, bob.destination);
				redeemShield(bob);
				return bob;
			},
		],
		[
			"linked after the redemption",
			(): Halves => {
				const bob = halves();
				redeemShield(bob);
				syncObservedPeerHandoffs(bob.source, bob.destination);
				return bob;
			},
		],
		[
			"restored with one map from snapshots that disagree",
			(): Halves => {
				const bob = halves();
				redeemShield(bob);
				return restored(bob, new Map());
			},
		],
		[
			"restored separately and linked again",
			(): Halves => {
				const bob = halves(new Map());
				redeemShield(bob);
				const again = restored(bob);
				syncObservedPeerHandoffs(again.source, again.destination);
				return again;
			},
		],
	])("a handoff learned while redeeming binds the source half: %s", (_name, linked) => {
		const { source, destination } = linked();
		expect(source.observedPeerHandoffs).toBe(destination.observedPeerHandoffs);
		expect(source.observedPeerHandoffs).toEqual(remembered);
		expect(sourceAbortReservation(source, retiredRefusal)).toEqual(refused);
		expect([source.activeAssets.size, source.escrowedReservations.size]).toEqual([0, 1]);
		// The authority in force can still refuse the transfer.
		const nonRedemption = mintDestinationNonRedemptionAttestation({
			reservation: reservationOf(),
			dstEpoch: HANDOFF,
			dstAuthorityChain: honest,
			signers: quorumOf(council),
		});
		expect(sourceAbortReservation(source, { ...retiredRefusal, nonRedemption })).toMatchObject({ status: "aborted" });
	});

	it("a handoff learned while finalizing binds the destination half", () => {
		const { source, destination } = halves(new Map());
		const receipt = mintDestinationRedemptionReceipt({
			reservation: reservationOf(),
			dstEpoch: HANDOFF,
			dstAuthorityChain: honest,
			signers: quorumOf(council),
		});
		expect(sourceFinalizeReservation(source, receipt, DST.pin)).toMatchObject({ status: "finalized" });
		const rolledBack = chainFor("dst", []);
		const resolved = verifyAuthorityChain(rolledBack, DST.pin, HANDOFF);
		if (!resolved.ok) throw new Error(resolved.reason);
		const forged = { ...shieldToBob, sourceAuthorityChain: rolledBack, verifiedSourceAuthority: resolved.state };
		expect(destinationRedeemVerifiedCert(destination, forged)).toEqual({
			status: "rejected",
			reason: "authority-handoff-superseded",
		});
	});

	it("keeps the longer history of either half, and later handoffs reach both", () => {
		const bob = halves();
		const longer = extractObservedAuthorityHandoffs(chainFor("dst", [HANDOFF, 6]));
		bob.source.observedPeerHandoffs.set(DST.objectId, longer);
		redeemShield(bob);
		syncObservedPeerHandoffs(bob.source, bob.destination);
		syncObservedPeerHandoffs(bob.source, bob.destination);
		expect(bob.destination.observedPeerHandoffs).toEqual(new Map([[DST.objectId, longer]]));
		expect(bob.source.observedPeerHandoffs).toBe(bob.destination.observedPeerHandoffs);
	});

	it("refuses to link contradictory memories or different objects, and changes nothing", () => {
		const fork = extractObservedAuthorityHandoffs(forkFor("dst", [], HANDOFF));
		const bob = halves();
		redeemShield(bob);
		const other = "inventory-c:other";
		bob.destination.observedPeerHandoffs.set(other, fork);
		bob.source.observedPeerHandoffs.set(DST.objectId, fork);
		expect(() => syncObservedPeerHandoffs(bob.source, bob.destination)).toThrow("contradict each other");
		expect(bob.source.observedPeerHandoffs).toEqual(new Map([[DST.objectId, fork]]));
		expect(bob.destination.observedPeerHandoffs.get(DST.objectId)).toEqual(remembered.get(DST.objectId));

		const shared = new Map([[DST.objectId, fork]]);
		const bytes = serializeDestinationSagaShard(bob.destination);
		expect(() => deserializeDestinationSagaShard(bytes, { observedPeerHandoffs: shared })).toThrow("contradict");
		expect(shared).toEqual(new Map([[DST.objectId, fork]]));

		expect(() => syncObservedPeerHandoffs(bob.source, destinationWith())).toThrow("belong to different objects");
		const own = new Map([[SRC.objectId, fork]]);
		expect(() => createSourceSagaShard({ objectId: SRC.objectId, observedPeerHandoffs: own })).toThrow(
			"invalid observedPeerHandoffs"
		);
	});
});

describe("Track S S3: reentrant certificate verification", () => {
	const attestInput = {
		reservation: reservationOf(),
		dstAuthorityChain: chainFor("dst", []),
		signers: quorumOf(must(DST.terms[0])),
	};

	it("a tombstone recorded during verification wins over the redemption", () => {
		const destination = destinationWith();
		const result = destinationRedeemVerifiedCert(destination, payloadOf(reservationOf()), () => {
			expect(destinationRecordNonRedemptionAndAttest(destination, attestInput).ok).toBe(true);
			return { ok: true };
		});
		expect(result).toEqual({ status: "rejected", reason: "tombstoned-non-redeemed" });
		expect(destination.nonRedemptionTombstones.size).toBe(1);
		expect(destination.redeemedByKey.size).toBe(0);
		expect(destination.ownedAssets.size).toBe(0);
		expect(deserializeDestinationSagaShard(serializeDestinationSagaShard(destination))).toEqual(destination);
	});

	it("a redemption made during verification is not made twice", () => {
		for (const [nested, expected] of [
			[reservationOf(), { status: "duplicate" }],
			[reservationOf({ recipient: "carol" }), { status: "rejected", reason: "nonce-already-redeemed" }],
			[reservationOf({ nonce: "n-1", recipient: "carol" }), { status: "rejected", reason: "asset-already-owned" }],
		] as const) {
			const destination = destinationWith();
			const result = destinationRedeemVerifiedCert(destination, payloadOf(reservationOf()), () => {
				expect(destinationRedeemVerifiedCert(destination, payloadOf(nested))).toEqual({ status: "redeemed" });
				return { ok: true };
			});
			expect(result).toEqual(expected);
			expect([...destination.ownedAssets]).toEqual([["sword", nested.recipient]]);
			expect(destination.redeemedByKey.size).toBe(1);
		}
	});

	it("a handoff observed during verification applies to the certificate being verified", () => {
		const destination = destinationWith();
		const chain = chainFor("src", [2]);
		const resolved = verifyAuthorityChain(chain, SRC.pin, 2);
		if (!resolved.ok) throw new Error(resolved.reason);
		const underB = { srcEpoch: 2, verifiedSourceAuthority: resolved.state, sourceAuthorityChain: chain };
		const byRetiredA = { ...payloadOf(reservationOf()), srcEpoch: 2, sourceAuthorityChain: chainFor("src", []) };
		const result = destinationRedeemVerifiedCert(destination, byRetiredA, () => {
			const other = { ...payloadOf(reservationOf({ assetId: "shield", nonce: "n-1" })), ...underB };
			expect(destinationRedeemVerifiedCert(destination, other)).toEqual({ status: "redeemed" });
			return { ok: true };
		});
		expect(result).toEqual({ status: "rejected", reason: "authority-handoff-superseded" });
		expect(destination.ownedAssets.has("sword")).toBe(false);
	});
});

describe("Track S S3: source reserve", () => {
	it("accepts exactly the operation references S2 can certify", () => {
		const reserveWith = (opRef: string): { source: SourceSagaShardState; result: unknown } => {
			const source = createSourceSagaShard({ objectId: SRC.objectId, assets: [["sword", "alice"]] });
			return { source, result: sourceReserveAsset(source, reservationOf(), opRef) };
		};
		const leaf = (opRef: string): Uint8Array =>
			encodeTransferOpLeaf({ srcObjectId: SRC.objectId, epoch: 0, opRef, reservation: reservationOf() });
		const [longest, tooLong] = ["o".repeat(128), "o".repeat(129)];

		const { source, result } = reserveWith(longest);
		expect(result).toMatchObject({ ok: true, record: { opRef: longest } });
		expect(leaf(longest)).toBeInstanceOf(Uint8Array);
		const bytes = serializeSourceSagaShard(source);
		expect(deserializeSourceSagaShard(bytes)).toEqual(source);

		expect(reserveWith(tooLong).result).toEqual({ ok: false, reason: "invalid-op-ref" });
		expect(() => leaf(tooLong)).toThrow("invalid-op-ref");
		const root = decodeCanonical(bytes) as { reservations: Record<string, unknown>[] };
		const altered = { ...root, reservations: [{ ...root.reservations[0], opRef: tooLong }] };
		expect(() => deserializeSourceSagaShard(encodeCanonical(altered))).toThrow("invalid opRef");
	});

	it("rejects invalid reserves without touching the shard", () => {
		const source = createSourceSagaShard({ objectId: SRC.objectId, assets: [["sword", "alice"]] });
		const before = serializeSourceSagaShard(source);
		const cases: readonly (readonly [Partial<TransferReservation>, string])[] = [
			[{ assetId: "shield" }, "asset-not-active"],
			[{ owner: "bob" }, "owner-mismatch"],
			[{ ttlEpochs: 0 }, "invalid-ttl-epochs"],
			[{ ttlEpochs: 1.5 }, "invalid-ttl-epochs"],
			[{ dstObjectId: SRC.objectId }, "src-equals-dst"],
			[{ srcObjectId: "elsewhere" }, "wrong-source-object"],
			[{ nonce: "a\0b" }, "invalid-nonce"],
			[{ metadataDigest: "xyz" }, "invalid-metadata-digest"],
		];
		for (const [change, reason] of cases) {
			expect(sourceReserveAsset(source, reservationOf(change), "op:1")).toEqual({ ok: false, reason });
		}
		expect(sourceReserveAsset(source, reservationOf(), "")).toEqual({ ok: false, reason: "invalid-op-ref" });
		expect(serializeSourceSagaShard(source)).toEqual(before);
	});
});

describe("Track S S3: destination ledger", () => {
	const attestInput = {
		reservation: reservationOf(),
		dstAuthorityChain: chainFor("dst", []),
		signers: quorumOf(must(DST.terms[0])),
	};

	it("redeems once and then refuses to attest non-redemption, across compaction and restart", () => {
		let destination = destinationWith();
		expect(destinationRedeemVerifiedCert(destination, payloadOf(reservationOf()))).toEqual({ status: "redeemed" });
		destinationAdvanceEpoch(destination);
		expect(destinationCompactUpToEpoch(destination, 0)).toEqual({ ok: true, prunedUpToEpoch: 0 });
		destination = deserializeDestinationSagaShard(serializeDestinationSagaShard(destination));
		expect(destinationRedeemVerifiedCert(destination, payloadOf(reservationOf()))).toEqual({ status: "duplicate" });
		expect(destinationRecordNonRedemptionAndAttest(destination, attestInput)).toEqual({
			ok: false,
			reason: "already-redeemed",
		});
		expect([...destination.ownedAssets]).toEqual([["sword", "bob"]]);
		expect(destination.nonRedemptionTombstones.size).toBe(0);
	});

	it("tombstones once and then refuses to redeem, across compaction and restart", () => {
		let destination = destinationWith();
		expect(destinationRecordNonRedemptionAndAttest(destination, attestInput)).toMatchObject({
			ok: true,
			alreadyTombstoned: false,
		});
		destinationAdvanceEpoch(destination);
		destinationCompactUpToEpoch(destination, 0);
		destination = deserializeDestinationSagaShard(serializeDestinationSagaShard(destination));
		expect(destinationRecordNonRedemptionAndAttest(destination, attestInput)).toMatchObject({
			ok: true,
			alreadyTombstoned: true,
			attestation: { dstEpoch: 1 },
		});
		expect(destinationRedeemVerifiedCert(destination, payloadOf(reservationOf()))).toEqual({
			status: "rejected",
			reason: "tombstoned-non-redeemed",
		});
		expect(destination.ownedAssets.size).toBe(0);
	});

	it("records no tombstone when the quorum cannot attest", () => {
		const destination = destinationWith();
		expect(() =>
			destinationRecordNonRedemptionAndAttest(destination, { ...attestInput, signers: quorumOf(MALLORY) })
		).toThrow("quorum");
		expect(destination.nonRedemptionTombstones.size).toBe(0);
	});

	it("rejects payloads it must not mint from and leaves them redeemable", () => {
		const destination = destinationWith();
		const good = payloadOf(reservationOf());
		const elsewhere = reservationOf({ dstObjectId: "elsewhere" });
		const cases: readonly (readonly [VerifiedTransferPayload, string])[] = [
			[payloadOf(elsewhere), "wrong-destination"],
			[{ ...good, reservationDigest: ZERO_DIGEST }, "reservation-digest-mismatch"],
			[{ ...good, srcEpoch: -1 }, "invalid-src-epoch"],
			[{ ...good, verifiedSourceAuthority: { ...SRC_AUTHORITY, objectId: "elsewhere" } }, "source-authority-mismatch"],
			[
				{ ...good, cert: { srcObjectId: SRC.objectId, epoch: 7 } as VerifiedTransferPayload["cert"] & object },
				"cert-payload-mismatch",
			],
		];
		for (const [payload, reason] of cases) {
			expect(destinationRedeemVerifiedCert(destination, payload)).toEqual({ status: "rejected", reason });
		}
		expect(destinationRedeemVerifiedCert(destination, good, () => ({ ok: false, reason: "bad" }))).toEqual({
			status: "rejected",
			reason: "cert-invalid:bad",
		});
		expect(destination.redeemedByKey.size).toBe(0);
		expect(destinationRedeemVerifiedCert(destination, good)).toEqual({ status: "redeemed" });

		// The same nonce for another payload, and another transfer of an asset already held here.
		const reused = payloadOf(reservationOf({ recipient: "mallory" }));
		expect(destinationRedeemVerifiedCert(destination, reused)).toMatchObject({ reason: "nonce-already-redeemed" });
		const second = payloadOf(reservationOf({ nonce: "n-1" }));
		expect(destinationRedeemVerifiedCert(destination, second)).toMatchObject({ reason: "asset-already-owned" });
	});

	it("rejects a certificate whose seal was altered", () => {
		const { record } = reserved({ sealed: true });
		const cert = must(sealCertificates(0, [record], chainFor("src", []))[0]);
		const tampered: SagaCert = { ...cert, sealCert: { ...cert.sealCert, aclDigest: "1".repeat(64) } };
		const destination = destinationWith();
		expect(destinationRedeemVerifiedCert(destination, certPayload(tampered), certVerifier(tampered))).toEqual({
			status: "rejected",
			reason: "cert-invalid:seal-signature-invalid:invalid-quorum-signature",
		});
		expect(destinationRedeemVerifiedCert(destination, certPayload(cert), certVerifier(cert))).toEqual({
			status: "redeemed",
		});
	});
});

describe("Track S S3: pruning guard", () => {
	const reservationReceipt = mintDestinationRedemptionReceipt({ ...GENESIS_PROOF, reservation: reservationOf() });

	it("blocks the epoch of an unreconciled reserve until finalize or abort", () => {
		const settlements: readonly ((source: SourceSagaShardState) => unknown)[] = [
			(source): unknown => sourceFinalizeReservation(source, reservationReceipt, DST.pin),
			(source): unknown =>
				sourceAbortReservation(source, {
					reservationDigest: reservationReceipt.reservationDigest,
					nonRedemption: mintDestinationNonRedemptionAttestation({ ...GENESIS_PROOF, reservation: reservationOf() }),
					pinnedDstTrust: DST.pin,
				}),
		];
		for (const settleReserve of settlements) {
			let { source } = reserved({ sealed: true });
			const { reservationDigest } = reservationReceipt;
			sourceSealEpoch(source);
			const blocked = {
				allowPrune: false,
				reason: "unreconciled-reserve-in-epoch",
				blockedEpoch: 0,
				blockingReservationDigests: [reservationDigest],
				unreconciledReserveEpochs: [0],
			};
			expect(sourceCanPruneEpoch(source, 0)).toEqual(blocked);
			expect(sourceCanPruneEpoch(source, 1).allowPrune).toBe(true);
			expect(sourceCompactUpToEpoch(source, 1)).toEqual({
				ok: false,
				reason: "unreconciled-reserve-in-epoch",
				decision: blocked,
			});
			expect(source.prunedEpochs.size).toBe(0);
			source = deserializeSourceSagaShard(serializeSourceSagaShard(source));
			expect(sourceCanPruneEpoch(source, 0)).toEqual(blocked);

			expect(settleReserve(source)).toMatchObject({ ok: true });
			expect(sourceCompactUpToEpoch(source, 1)).toEqual({ ok: true, prunedEpochs: [0, 1] });
			expect(sourceCompactUpToEpoch(source, 2)).toEqual({ ok: false, reason: "epoch-not-sealed" });
			// Settlement stays idempotent and the nonce stays burnt after its epoch is gone.
			source = deserializeSourceSagaShard(serializeSourceSagaShard(source));
			expect(settleReserve(source)).toMatchObject({ ok: true });
			expect(source.usedNonces.has("n-0")).toBe(true);
		}
	});

	it("blocks compaction for an open reserve whose epoch is not recorded as sealed", () => {
		const { source, record } = reserved({ sealed: true });
		sourceSealEpoch(source);
		source.sealedEpochs.delete(0);
		for (const upToEpoch of [0, 1]) {
			expect(sourceCompactUpToEpoch(source, upToEpoch)).toMatchObject({
				ok: false,
				reason: "unreconciled-reserve-in-epoch",
				decision: { allowPrune: false, blockedEpoch: 0, blockingReservationDigests: [record.reservationDigest] },
			});
		}
		expect(source.prunedEpochs.size).toBe(0);
		expect(source.escrowedReservations.size).toBe(1);
	});

	it("evaluates epochs and ranges over reserved records only", () => {
		const { record } = reserved({ sealed: true });
		const at = (reserveEpoch: number, phase: SagaReservationRecord["phase"], digit: string): SagaReservationRecord => ({
			...record,
			reserveEpoch,
			phase,
			reservationDigest: digit.repeat(64),
		});
		const records = [at(7, "reserved", "7"), at(3, "reserved", "b"), at(3, "reserved", "a"), at(5, "aborted", "5")];
		expect(unreconciledReserveEpochs(records)).toEqual([3, 7]);
		expect(evaluateSourceEpochPruning(records, 5)).toEqual({ allowPrune: true, unreconciledReserveEpochs: [3, 7] });
		expect(evaluateSourceRangePruning(records, 4, 6).allowPrune).toBe(true);
		expect(evaluateSourceRangePruning(records, 0, 3)).toEqual({
			allowPrune: false,
			reason: "unreconciled-reserve-in-epoch",
			blockedEpoch: 3,
			blockingReservationDigests: ["a".repeat(64), "b".repeat(64)],
			unreconciledReserveEpochs: [3, 7],
		});
		expect(evaluateSourceRangePruning(records, 4, 7)).toMatchObject({ allowPrune: false, blockedEpoch: 7 });
		expect(
			evaluateSourceRangePruning(
				records.map((r) => ({ ...r, phase: "finalized" })),
				0,
				9
			).allowPrune
		).toBe(true);
		for (const epoch of [Number.NaN, -1, 0.5]) expect(() => evaluateSourceEpochPruning(records, epoch)).toThrow();
		expect(() => evaluateSourceRangePruning(records, 4, 3)).toThrow();
	});

	it("rejects snapshots that drop or change an unreconciled reserve", () => {
		const { source, record } = reserved({ sealed: true });
		const before = sourceReservations(source);
		const restored = deserializeSourceSagaShard(serializeSourceSagaShard(source));
		expect(() => {
			assertSnapshotPreservesUnreconciledReserves(before, sourceReservations(restored));
		}).not.toThrow();
		const { sealedAtEpoch: _, ...unsealed } = record;
		const bad: readonly (readonly [readonly SagaReservationRecord[], string])[] = [
			[[], "dropped"],
			[[{ ...record, phase: "aborted" }], "changed phase"],
			[[unsealed], "changed sealedAtEpoch"],
			[[{ ...record, reservation: reservationOf({ recipient: "mallory" }) }], "changed recipient"],
			[[record, record], "repeats"],
		];
		for (const [snapshot, message] of bad) {
			expect(() => {
				assertSnapshotPreservesUnreconciledReserves(before, snapshot);
			}).toThrow(message);
		}
		expect(() => {
			assertSnapshotPreservesUnreconciledReserves([{ ...record, phase: "finalized" }], []);
		}).not.toThrow();
	});
});

describe("Track S S3: snapshots", () => {
	type Raw = Record<string, unknown>;
	const edit = (bytes: Uint8Array, change: (root: Raw) => Raw): Uint8Array =>
		encodeCanonical(change(decodeCanonical(bytes) as Raw));

	it("round-trips byte-identically", () => {
		const { source } = reserved({ sealed: true });
		const sourceBytes = serializeSourceSagaShard(source);
		expect(deserializeSourceSagaShard(sourceBytes)).toEqual(source);
		expect(serializeSourceSagaShard(deserializeSourceSagaShard(sourceBytes))).toEqual(sourceBytes);
		const destination = destinationWith({ epoch: 2 });
		destinationRedeemVerifiedCert(destination, payloadOf(reservationOf()));
		destinationRecordNonRedemptionAndAttest(destination, {
			reservation: reservationOf({ nonce: "n-1", assetId: "shield" }),
			dstAuthorityChain: chainFor("dst", []),
			signers: quorumOf(must(DST.terms[0])),
		});
		const destinationBytes = serializeDestinationSagaShard(destination);
		expect(deserializeDestinationSagaShard(destinationBytes)).toEqual(destination);
	});

	it("refuses source snapshots that would release, lose or duplicate an escrow", () => {
		const bytes = serializeSourceSagaShard(reserved({ sealed: true }).source);
		const record = must(((decodeCanonical(bytes) as Raw).reservations as Raw[])[0]);
		const { sealedAtEpoch: _, ...unsealed } = record;
		const changes: readonly (readonly [Raw, string])[] = [
			[{ reservations: [unsealed] }, "missing its seal"],
			[{ activeAssets: [["sword", "alice"]] }, "second location"],
			[{ prunedEpochs: [[0, 0]] }, "unreconciled reserve lies in a pruned epoch"],
			[{ usedNonces: [] }, "nonce"],
			[{ reservations: [record, record] }, "nonce"],
			[{ reservations: [{ ...record, reservationDigest: ZERO_DIGEST }] }, "digest"],
			[{ objectId: DST.objectId }, "another source"],
			[{ version: 2 }, "version"],
		];
		for (const [change, message] of changes) {
			expect(() => deserializeSourceSagaShard(edit(bytes, (root) => ({ ...root, ...change })))).toThrow(message);
		}
		expect(() => deserializeDestinationSagaShard(bytes)).toThrow("kind");
	});

	it("refuses source snapshots in which a finalized asset is still held", () => {
		const { source, record } = reserved({ sealed: true });
		const receipt = mintDestinationRedemptionReceipt({ ...GENESIS_PROOF, reservation: record.reservation });
		expect(sourceFinalizeReservation(source, receipt, DST.pin).ok).toBe(true);
		const bytes = serializeSourceSagaShard(source);
		expect(deserializeSourceSagaShard(bytes)).toEqual(source);
		const finalized = must(((decodeCanonical(bytes) as Raw).reservations as Raw[])[0]);
		// The same asset under another nonce; its digest sorts before or after the finalized one depending on the nonce.
		const again = (phase: string, nonce: string): Raw => {
			const reservation = reservationOf({ nonce });
			return { ...finalized, phase, reservation, reservationDigest: sagaReservationDigest(reservation) };
		};
		expect(() =>
			deserializeSourceSagaShard(edit(bytes, (root) => ({ ...root, activeAssets: [["sword", "alice"]] })))
		).toThrow("finalized asset has a second location");
		for (const nonce of ["n-1", "n-2", "n-3", "n-4"]) {
			for (const [phase, message] of [
				["reserved", "finalized asset is still in escrow"],
				["finalized", "finalized asset has a second location"],
			] as const) {
				for (const reservations of [
					[finalized, again(phase, nonce)],
					[again(phase, nonce), finalized],
				]) {
					const altered = edit(bytes, (root) => ({ ...root, reservations, usedNonces: ["n-0", nonce] }));
					expect(() => deserializeSourceSagaShard(altered)).toThrow(message);
				}
			}
		}
		// An aborted transfer returned the asset, so it may precede the finalized one.
		const altered = edit(bytes, (root) => ({
			...root,
			reservations: [again("aborted", "n-1"), finalized],
			usedNonces: ["n-0", "n-1"],
		}));
		expect(deserializeSourceSagaShard(altered).terminalReservations.size).toBe(2);
	});

	it("refuses destination snapshots whose ledger and ownership disagree", () => {
		const destination = destinationWith();
		destinationRedeemVerifiedCert(destination, payloadOf(reservationOf()));
		const bytes = serializeDestinationSagaShard(destination);
		const entry = must(((decodeCanonical(bytes) as Raw).redeemed as Raw[])[0]);
		const reservation = reservationOf({ nonce: "n-1" });
		const second = { ...entry, reservation, reservationDigest: sagaReservationDigest(reservation) };
		const changes: readonly (readonly [Raw, string])[] = [
			[{ ownedAssets: [] }, "not owned by its recipient"],
			[{ ownedAssets: [["sword", "mallory"]] }, "not owned by its recipient"],
			[{ ownedAssets: [["shield", "bob"]] }, "not owned by its recipient"],
			[{ redeemed: [entry, second] }, "redeemed by two transfers"],
			[{ redeemed: [entry, entry] }, "redemption entry"],
		];
		for (const [change, message] of changes) {
			expect(() => deserializeDestinationSagaShard(edit(bytes, (root) => ({ ...root, ...change })))).toThrow(message);
		}
	});

	it("refuses a sealed reserve whose epoch is not recorded as sealed", () => {
		const { source, record } = reserved({ sealed: true });
		sourceSealEpoch(source);
		const open = serializeSourceSagaShard(source);
		const receipt = mintDestinationRedemptionReceipt({ ...GENESIS_PROOF, reservation: record.reservation });
		sourceFinalizeReservation(source, receipt, DST.pin);
		for (const bytes of [open, serializeSourceSagaShard(source)]) {
			for (const sealedEpochs of [[], [[1, 1]]]) {
				const altered = edit(bytes, (root) => ({ ...root, sealedEpochs }));
				expect(() => deserializeSourceSagaShard(altered)).toThrow("not recorded as sealed");
			}
		}
	});

	it("restores 500,000 sealed and compacted epochs from two intervals", () => {
		const EPOCHS = 500_000;
		const source = createSourceSagaShard({ objectId: SRC.objectId, assets: [["sword", "alice"]] });
		for (let epoch = 0; epoch < EPOCHS; epoch++) sourceSealEpoch(source);
		const compacted = sourceCompactUpToEpoch(source, EPOCHS - 1);
		expect(compacted.ok && compacted.prunedEpochs.length).toBe(EPOCHS);

		const started = performance.now();
		const bytes = serializeSourceSagaShard(source);
		const restored = deserializeSourceSagaShard(bytes);
		expect(performance.now() - started).toBeLessThan(1000);

		expect(decodeCanonical(bytes)).toMatchObject({
			sealedEpochs: [[0, EPOCHS - 1]],
			prunedEpochs: [[0, EPOCHS - 1]],
		});
		expect(bytes.byteLength).toBeLessThan(1024);
		expect(restored.currentEpoch).toBe(EPOCHS);
		for (const epochs of [restored.sealedEpochs, restored.prunedEpochs]) {
			expect(epochs.size).toBe(EPOCHS);
			expect(epochs.has(0) && epochs.has(EPOCHS - 1) && !epochs.has(EPOCHS)).toBe(true);
		}
		expect(serializeSourceSagaShard(restored)).toEqual(bytes);
	});

	it("restores a ledger that holds more items than the codec decodes by default", { timeout: 60_000 }, () => {
		const TRANSFERS = 40_000;
		const assetIds = Array.from({ length: TRANSFERS }, (_, i) => `asset-${i}`);
		const source = createSourceSagaShard({
			objectId: SRC.objectId,
			assets: assetIds.map((assetId) => [assetId, "alice"] as const),
		});
		for (const assetId of assetIds) {
			const result = sourceReserveAsset(source, reservationOf({ assetId, nonce: assetId }), "op:1");
			if (!result.ok) throw new Error(result.reason);
		}
		sourceSealEpoch(source);
		const bytes = serializeSourceSagaShard(source);
		expect(() => decodeCanonical(bytes)).toThrow("item limit");
		const restored = deserializeSourceSagaShard(bytes);
		expect(restored.escrowedReservations.size).toBe(TRANSFERS);
		expect(Buffer.compare(serializeSourceSagaShard(restored), bytes)).toBe(0);
	});

	it("accepts only the one shortest interval encoding, and only of past epochs", () => {
		const source = createSourceSagaShard({ objectId: SRC.objectId, currentEpoch: 3 });
		sourceSealEpoch(source);
		sourceSealEpoch(source);
		source.currentEpoch = 9;
		sourceSealEpoch(source);
		const bytes = serializeSourceSagaShard(source);
		const gapped = [
			[3, 4],
			[9, 9],
		];
		expect((decodeCanonical(bytes) as Raw).sealedEpochs).toEqual(gapped);
		expect(deserializeSourceSagaShard(bytes)).toEqual(source);
		const huge = Number.MAX_SAFE_INTEGER;
		const cases: readonly (readonly [Raw, string])[] = [
			[{ sealedEpochs: [3, 4, 9] }, "not an array"],
			[{ sealedEpochs: [[3]] }, "not a pair"],
			[{ sealedEpochs: [[4, 3]] }, "not sorted, disjoint and maximal"],
			[{ sealedEpochs: [...gapped].reverse() }, "not sorted, disjoint and maximal"],
			[
				{
					sealedEpochs: [
						[3, 3],
						[4, 4],
					],
				},
				"not sorted, disjoint and maximal",
			],
			[
				{
					sealedEpochs: [
						[3, 5],
						[5, 6],
					],
				},
				"not sorted, disjoint and maximal",
			],
			[{ sealedEpochs: [[-1, 4]] }, "not an epoch"],
			[{ sealedEpochs: [[3, 4.5]] }, "not an epoch"],
			[{ sealedEpochs: [[3, 10]] }, "not in the past"],
			[{ prunedEpochs: [[5, 5]] }, "never sealed"],
			// A few bytes must not make the reader allocate without bound.
			[{ currentEpoch: huge, sealedEpochs: [[0, huge - 1]] }, "too many epochs"],
		];
		for (const [change, message] of cases) {
			expect(() => deserializeSourceSagaShard(edit(bytes, (root) => ({ ...root, ...change })))).toThrow(message);
		}
	});

	it("refuses snapshots whose observed peer handoffs are missing or do not form a chain", () => {
		const peer = "peer";
		const [first, second] = extractObservedAuthorityHandoffs(chainFor("dst", [3, 6]));
		const links = [must(first), must(second)] as const;
		const source = createSourceSagaShard({ objectId: SRC.objectId });
		const destination = destinationWith();
		for (const state of [source, destination]) state.observedPeerHandoffs.set(peer, links);
		const shards = [
			[SRC.objectId, serializeSourceSagaShard(source), deserializeSourceSagaShard, source],
			[DST.objectId, serializeDestinationSagaShard(destination), deserializeDestinationSagaShard, destination],
		] as const;
		const change = (index: 0 | 1, fields: Partial<Record<keyof ObservedAuthorityHandoff, unknown>>): unknown[] =>
			links.map((link, i) => (i === index ? { ...link, ...fields } : link));
		const handoffCases: readonly (readonly [unknown, string])[] = [
			[[], "no handoffs"],
			["x", "not an array"],
			[[null], "not a record"],
			[[links[1], links[0]], "do not form a chain"],
			[change(0, { fromAuthorityEpoch: -1 }), "not an epoch"],
			[change(0, { effectiveEpoch: "3" }), "not an epoch"],
			[change(0, { effectiveEpoch: 0 }), "do not form a chain"],
			[change(1, { fromAuthorityEpoch: 4 }), "do not form a chain"],
			[change(1, { previousAuthorityDigest: ZERO_DIGEST }), "do not form a chain"],
			[change(1, { nextAuthorityDigest: "xyz" }), "digest"],
			[change(0, { previousAuthorityDigest: null }), "digest"],
		];
		for (const [ownId, bytes, restore, state] of shards) {
			expect(restore(bytes)).toEqual(state);
			const withPeers = (observedPeerHandoffs: unknown): Uint8Array =>
				edit(bytes, (root) => ({ ...root, observedPeerHandoffs }));
			for (const [handoffs, message] of handoffCases) {
				expect(() => restore(withPeers([{ objectId: peer, handoffs }]))).toThrow(message);
			}
			const entry = { objectId: peer, handoffs: links };
			expect(() => restore(withPeers([entry, entry]))).toThrow("observed peer objectId");
			expect(() => restore(withPeers([{ ...entry, objectId: ownId }]))).toThrow("observed peer objectId");
			expect(() => restore(withPeers([{ ...entry, objectId: "" }]))).toThrow("observed peer objectId");
			const without = edit(bytes, ({ observedPeerHandoffs: _forgotten, ...root }) => root);
			expect(() => restore(without)).toThrow("observedPeerHandoffs is not an array");
		}
	});

	it("refuses a destination snapshot holding both outcomes for one transfer", () => {
		const destination = destinationWith();
		destinationRedeemVerifiedCert(destination, payloadOf(reservationOf()));
		const tombstone = {
			srcObjectId: SRC.objectId,
			nonce: "n-0",
			reservationDigest: sagaReservationDigest(reservationOf()),
			tombstonedAtEpoch: 0,
		};
		const bytes = edit(serializeDestinationSagaShard(destination), (root) => ({ ...root, tombstones: [tombstone] }));
		expect(() => deserializeDestinationSagaShard(bytes)).toThrow("both redeemed and tombstoned");
	});
});
