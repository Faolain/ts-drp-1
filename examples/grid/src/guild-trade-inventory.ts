import { ed25519 } from "@noble/curves/ed25519.js";
import { compareBytes, encodeCanonical } from "@ts-drp/canonical";
import { verifyArchiveIndexEntry } from "@ts-drp/compaction";
import { createOutcomeCommitOperation, type OutcomeApproval } from "@ts-drp/outcome-commit";
import {
	assertGlobalAssetConservation,
	BilateralInventoryTradeCoordinator as Coordinator,
	type DestinationNonRedemptionAttestation,
	type DestinationRedemptionReceipt,
	type InventoryTransferCert,
	PlayerInventoryObject,
	type SagaReservationRecord,
} from "@ts-drp/sharding";

import { keys, type Player } from "./guild-trade-world";

const sword = "sword-1",
	shield = "shield-2",
	gem = "gem-3";
export const assets = [sword, shield, gem];
const terms = {
	tradeId: "town-swap",
	ttlEpochs: 8,
	offers: [
		{ assetId: sword, nonce: "sword-swap" },
		{ assetId: shield, nonce: "shield-swap" },
	],
} as const;
const signers = [[keys.Alice], [keys.Bob]] as const;

function inventory(ownerId: Player, ids: string[]): PlayerInventoryObject {
	return new PlayerInventoryObject(
		ownerId,
		keys[ownerId].publicKey,
		ids.map((assetId) => ({
			assetId,
			ownerId,
			kind: assetId.split("-")[0],
			quantity: 1,
			originObjectId: "forge",
			metadataDigest: "a".repeat(64),
		}))
	);
}

function match(a: unknown, b: unknown): void {
	if (compareBytes(encodeCanonical(a), encodeCanonical(b)) !== 0) throw new Error("Inconsistent inventory proof");
}

type Receipts = readonly [DestinationRedemptionReceipt, DestinationRedemptionReceipt];
export type TradeEvent =
	| { kind: "offer" | "accept"; approval: OutcomeApproval }
	| { kind: "sword" | "shield" | "archive" | "late"; cert: InventoryTransferCert }
	| { kind: "settle"; receipts: Receipts }
	| { kind: "reserve"; record: SagaReservationRecord }
	| { kind: "attest" | "abort"; proof: DestinationNonRedemptionAttestation }
	| { kind: "redeem"; receipt: DestinationRedemptionReceipt }
	| { kind: "prune" };

const actions = {
	offer: "Alice",
	accept: "Bob",
	sword: "Alice",
	shield: "Bob",
	settle: "Alice",
	reserve: "Alice",
	attest: "Bob",
	abort: "Alice",
	late: "Alice",
	archive: "Alice",
	redeem: "Bob",
	prune: "Alice",
} as const;
export type Action = keyof typeof actions;
interface Progress {
	next: Action[];
	status: string;
	offer?: OutcomeApproval;
	sword?: InventoryTransferCert;
	receipts?: Receipts;
	record?: SagaReservationRecord;
	proof?: DestinationNonRedemptionAttestation;
	late?: InventoryTransferCert;
	archive?: InventoryTransferCert;
	receipt?: DestinationRedemptionReceipt;
}

export interface Checkpoint {
	pair: Uint8Array;
	owned: Uint8Array;
	progress: Progress;
}

export class Inventories {
	Alice = inventory("Alice", [sword, gem]);
	Bob = inventory("Bob", [shield]);
	progress: Progress = { next: ["offer", "reserve", "archive"], status: "Ready" };
	private trade: Coordinator;

	constructor(
		readonly me: Player,
		saved?: Checkpoint
	) {
		if (saved) {
			[this.Alice, this.Bob] = Coordinator.restorePair(saved.pair, [this.Alice.pin, this.Bob.pin]);
			match(this[me].serialize(), saved.owned);
			this.progress = saved.progress;
		}
		this.trade = new Coordinator(this.Alice, this.Bob, terms);
	}

	checkpoint(): Checkpoint {
		return {
			pair: Coordinator.checkpointPair(this.Alice, this.Bob),
			owned: this[this.me].serialize(),
			progress: this.progress,
		};
	}

	counts(): ReadonlyMap<string, number> {
		const counts = assertGlobalAssetConservation([this.Alice, this.Bob]);
		if (counts.size !== assets.length || assets.some((id) => counts.get(id) !== 1)) throw new Error("Supply mismatch");
		return counts;
	}

	can(kind: Action, player = this.me): boolean {
		return actions[kind] === player && this.progress.next.includes(kind);
	}

	// Resume protocol replies from the committed phase, including after a reload.
	reply(): Action | undefined {
		return (["shield", "settle"] as const).find((action) => this.can(action));
	}

	private idle(status: string): void {
		const p = this.progress;
		p.status = status;
		p.next = [];
		if (!p.offer) p.next.push("offer");
		if (!p.archive) {
			p.next.push("archive");
			if (!p.record) p.next.push("reserve");
		}
	}

	// Each browser maintains a complete pair for the atomic coordinator. Replay
	// the same signed transition on the other replica, checking its commitments
	// before publishing a checkpoint. Never splice two single-player snapshots.
	async transition(kind: Action, sender: Player, incoming?: TradeEvent): Promise<TradeEvent> {
		if (!this.can(kind, sender)) throw new Error("Unexpected trade step " + kind);
		const p = this.progress;
		const { Alice: a, Bob: b, trade } = this;
		let event: TradeEvent;
		switch (kind) {
			case "offer":
			case "accept": {
				const prepared = trade.prepare();
				const key = keys[sender];
				const approval =
					incoming && "approval" in incoming
						? incoming.approval
						: { signer: key.author, signature: ed25519.sign(prepared.registeredDigest, key.secretKey) };
				if (
					approval.signer !== key.author ||
					!ed25519.verify(approval.signature, prepared.registeredDigest, key.publicKey)
				)
					throw new Error("Invalid approval");
				if (kind === "offer") {
					p.offer = approval;
					p.next = ["accept"];
					p.status = "Waiting for Bob to co-sign";
				} else {
					if (!p.offer) throw new Error("Missing offer");
					trade.reserve(createOutcomeCommitOperation({ prepared, approvals: [p.offer, approval] }));
					p.next = ["sword"];
					p.status = "Co-signed · both reserved";
				}
				event = { kind, approval };
				break;
			}
			case "sword": {
				await a.sealEpoch(signers[0]);
				const cert = a.mintTransferCert("sword-swap");
				p.sword = incoming?.kind === "sword" ? incoming.cert : cert;
				p.next = ["shield"];
				p.status = "Sword sealed · waiting for shield";
				event = { kind, cert };
				break;
			}
			case "shield": {
				if (!p.sword) throw new Error("Missing sword proof");
				await b.sealEpoch(signers[1]);
				const cert = trade.certificates()[1];
				const pair = [p.sword, incoming?.kind === "shield" ? incoming.cert : cert] as const;
				p.receipts = trade.redeem(pair, signers);
				this.counts();
				match(trade.redeem(pair, signers), p.receipts);
				p.next = ["settle"];
				p.status = "Redeemed · duplicate idempotent";
				event = { kind, cert };
				break;
			}
			case "settle": {
				if (!p.receipts) throw new Error("Missing swap receipts");
				trade.finalize(incoming?.kind === "settle" ? incoming.receipts : p.receipts);
				this.idle("Swap finalized · duplicate idempotent");
				event = { kind, receipts: p.receipts };
				break;
			}
			case "reserve": {
				p.record = a.reserve(gem, b.pin, "delayed", 5);
				await a.sealEpoch(signers[0]);
				if (!incoming) p.late = a.mintTransferCert("delayed");
				p.next = ["attest"];
				p.status = "Gem sealed · certificate held by Alice";
				event = { kind, record: p.record };
				break;
			}
			case "attest": {
				if (!p.record) throw new Error("Missing reservation");
				const proof = b.attestNonRedemption(p.record, signers[1]);
				p.proof = incoming?.kind === "attest" ? incoming.proof : proof;
				p.next = ["abort"];
				p.status = "Non-redemption tombstone recorded";
				event = { kind, proof };
				break;
			}
			case "abort": {
				if (!p.proof) throw new Error("Missing non-redemption attestation");
				a.abort(p.proof);
				p.next = ["late"];
				p.status = "Aborted · gem reclaimed";
				event = { kind, proof: p.proof };
				break;
			}
			case "late": {
				const cert = incoming?.kind === "late" ? incoming.cert : p.late;
				if (!cert) throw new Error("Missing late cert");
				if (incoming) {
					try {
						b.redeem(cert, a.pin, signers[1]);
						throw new Error("Late redemption succeeded");
					} catch (error) {
						if (!(error instanceof Error && error.message === "redemption conflicts with tombstone")) throw error;
					}
					this.idle("tombstoned-non-redeemed");
				} else this.idle("Late certificate sent");
				event = { kind, cert };
				break;
			}
			case "archive": {
				const epoch = a.epoch;
				a.reserve(gem, b.pin, "archived", 8);
				await a.sealEpoch(signers[0]);
				// archiveEpoch runs produceClosedEpochArchive + appendArchiveIndex
				// and seals the resulting archiveIndexRoot in the next epoch.
				await a.archiveEpoch(epoch, signers[0]);
				const cert = a.mintTransferCert("archived");
				try {
					a.pruneEpoch(epoch);
					throw new Error("Unreconciled epoch pruned");
				} catch (error) {
					if (!(error instanceof Error && error.message === "unreconciled-reserve-in-epoch")) throw error;
				}
				p.archive = incoming?.kind === "archive" ? incoming.cert : cert;
				p.status = "ROLLBACK_PINNED · unreconciled-reserve-in-epoch";
				p.next = ["redeem"];
				event = { kind, cert };
				break;
			}
			case "redeem": {
				const proof = p.archive?.cutProof;
				if (
					!p.archive ||
					proof?.mode !== "archived" ||
					!verifyArchiveIndexEntry(
						proof.exactCanonicalArchiveIndexEntryBytes,
						proof.archiveIndexInclusionProof,
						proof.archiveRootSealCert.archiveIndexRoot
					)
				)
					throw new Error("Invalid archive inclusion");
				const receipt = b.redeem(p.archive, a.pin, signers[1]);
				p.receipt = incoming?.kind === "redeem" ? incoming.receipt : receipt;
				p.status = "Archive redeemed · awaiting finalization";
				p.next = ["prune"];
				event = { kind, receipt };
				break;
			}
			case "prune":
				if (!p.receipt || !p.archive) throw new Error("Missing archive settlement");
				a.finalize(p.receipt);
				this.counts();
				a.pruneEpoch(p.archive.epoch);
				this.idle("Finalized · compaction unblocked · epoch pruned");
				event = { kind };
				break;
		}
		if (incoming) match(event, incoming);
		this.counts();
		return event;
	}
}
