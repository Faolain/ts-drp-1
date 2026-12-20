import { ISSUANCE_RETIREMENT_LIMITS } from "@ts-drp/issuance-store/maintenance";
import { LIVE_JOURNAL_RETIREMENT_LIMITS } from "@ts-drp/live-journal";
import { AHE_BOUNDED_READ_LIMITS } from "@ts-drp/storage";

/** A pinned Grid roster has up to 256 entries. Ordinary application batches retain their smaller item budget. */
export const CREATOR_BOOTSTRAP_LIMITS = Object.freeze({ maxBytes: 65_536, maxDepth: 8, maxItems: 4_096 });

/** Issuance has its own native reader. AHE blob unions remain subject to their independent storage contract. */
export function creatorIssuanceUnionBytes(members: number): number {
	return members > 64 ? ISSUANCE_RETIREMENT_LIMITS.maxBytes : AHE_BOUNDED_READ_LIMITS.maxUnionBytes;
}

/** Large rosters (>64 writers) retain a bounded journal observation carrier up to the journal's own image limit. */
export function creatorJournalCarrierBytes(largeRoom: boolean): number {
	return largeRoom ? LIVE_JOURNAL_RETIREMENT_LIMITS.maxImageBytes : AHE_BOUNDED_READ_LIMITS.maxUnionBytes;
}

/** The largest settlement roster has four times the legacy writer count. */
export const LARGE_ROOM_ORDINARY_PROOF_BYTES = 3_932_160;

/** Aggregate across the complete rollover lifetime. Native image limits still apply individually. */
export const LARGE_ROOM_MAINTENANCE_PROOF_BYTES = 8_388_608;
