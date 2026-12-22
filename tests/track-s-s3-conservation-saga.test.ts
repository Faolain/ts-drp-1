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
	type EpochSealCert,
	mintAuthorityHandoffLink,
	mintEpochSealCert,
	type ObjectTrustPin,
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
	chain: AuthorityChain
): SagaCert[] {
	if (records.length === 0) return [];
	const governance = activeGovernance(SRC, chain, sealedEpoch);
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
	compactSource: typeof sourceCompactUpToEpoch;
	compactDestination: typeof destinationCompactUpToEpoch;
}

const REAL_SAGA: Saga = {
	releaseOnExpiry: () => [],
	redeem: destinationRedeemVerifiedCert,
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
type Message = { readonly to: Side } & (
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
					return {};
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
					return this.deliverCert(message.cert);
				case "attest-request":
					return this.deliverAttestRequest(message.reservation);
				case "receipt": {
					const result = sourceFinalizeReservation(this.source, message.body, DST.pin);
					this.count(`receipt: ${result.ok ? result.status : result.reason}`);
					return {
						events:
							result.ok && result.status === "finalized" ? [this.event("finalized", result.record.reservation)] : [],
					};
				}
				case "attestation":
				case "requester-abort": {
					const result = sourceAbortReservation(this.source, {
						reservationDigest: message.body.reservationDigest,
						ownerPublicKey: ALICE.publicKey,
						pinnedDstTrust: DST.pin,
						...(message.type === "attestation" ? { nonRedemption: message.body } : { requesterAbort: message.body }),
					});
					this.count(`${message.type}: ${result.ok ? result.status : result.reason}`);
					return {
						events: result.ok && result.status === "aborted" ? [this.event("aborted", result.record.reservation)] : [],
					};
				}
			}
		});
	}

	deliverCert(cert: SagaCert): Effects {
		const result = this.saga.redeem(this.destination, certPayload(cert), certVerifier(cert));
		this.count(`redeem: ${result.status === "rejected" ? result.reason : result.status}`);
		if (result.status === "rejected") return {};
		const { reservation } = cert.record;
		return {
			events: result.status === "redeemed" ? [this.event("redeemed", reservation)] : [],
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
			return {};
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

	check(): Failure | null {
		this.prefixes++;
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
		{ weight: 16, arbitrary: fc.constantFrom(...OPS.slice(4)) }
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
		const holds = fc.property(arbitrarySchedule(12), (schedule) => {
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
		});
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
			title: "tombstone, compact, redeem",
			breaks: ["I4"],
			// Network after `expire`: [cert, attest-request].
			schedule: [
				step("reserve"),
				step("seal"),
				step("expire"),
				step("deliver", 1),
				step("compact-dst"),
				step("deliver"),
			],
			realEffects: ["reserved", "tombstoned"],
		},
		{
			saga: "destination compaction drops tombstones",
			title: "tombstone, abort, compact, redeem",
			breaks: ["I1", "I3", "I4"],
			schedule: [
				step("reserve"),
				step("seal"),
				step("expire"),
				step("deliver", 1),
				step("deliver", 1),
				step("compact-dst"),
				step("deliver"),
			],
			realEffects: ["reserved", "tombstoned", "aborted"],
		},
		{
			saga: "source prunes an epoch with an unreconciled reserve",
			title: "the escrowed asset vanishes",
			breaks: ["I1", "I3"],
			schedule: [step("reserve"), step("seal"), step("compact-src")],
			realEffects: ["reserved"],
		},
	];

	it.each(COUNTEREXAMPLES)("$saga: $title", ({ saga, breaks, schedule, realEffects }) => {
		const failure = runSteps(new World(BROKEN_SAGAS[saga]), schedule);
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
			expect(shrunk.length).toBe(Math.min(...committed));
			expect(runSteps(new World(REAL_SAGA), shrunk)).toBeNull();
		}
	);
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
				[
					{ signatures: [{ ...must(first), signature: flipped }, must(second)] },
					"quorum-invalid:invalid-quorum-signature",
				],
				[{ dstAuthorityChain: chainFor("dst", []) }, "authority-epoch-mismatch"],
				[{ dstAuthorityChain: chainFor("src", []) }, "authority-chain-invalid:object-id-mismatch"],
				[{ dstAuthorityChain: {} as AuthorityChain }, "authority-chain-malformed"],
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

describe("Track S S3: source reserve", () => {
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
			[{ prunedEpochs: [0] }, "pruned epoch"],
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
