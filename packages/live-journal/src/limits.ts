import { AHE_BOUNDED_READ_LIMITS, LOCAL_WORKLOAD_CAPACITY } from "@ts-drp/storage";

// Native journal capacity is separate from cumulative proof/AHE-reader budgets.
// maxScopes bounds authenticated protected
// scopes/eligible prefixes; complete physical headers use the native row-work
// ceiling and image bytes, never the AHE generation count as a header policy.
export const LIVE_JOURNAL_RETIREMENT_LIMITS = Object.freeze({
	maxScopes: AHE_BOUNDED_READ_LIMITS.maxObjectGenerations,
	maxRows: LOCAL_WORKLOAD_CAPACITY.journalRows,
	maxImageBytes: LOCAL_WORKLOAD_CAPACITY.journalImageBytes,
});
