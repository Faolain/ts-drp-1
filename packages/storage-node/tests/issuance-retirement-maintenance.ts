import type { DurableIssuanceStore } from "@ts-drp/issuance-store";
import {
	type DurableIssuancePruningMaintenance,
	durableIssuancePruningMaintenanceForStore,
} from "@ts-drp/issuance-store/maintenance";

type RetirementMaintenance = DurableIssuancePruningMaintenance &
	Required<Pick<DurableIssuancePruningMaintenance, "acquireRetirementControl" | "readBoundedRecoveryCensus">>;

function supportsRetirement(owner: DurableIssuancePruningMaintenance | undefined): owner is RetirementMaintenance {
	return typeof owner?.acquireRetirementControl === "function" && typeof owner.readBoundedRecoveryCensus === "function";
}

/**
 * Checks the retirement capabilities on the store's original maintenance object.
 * @param store - The SQLite or IndexedDB store under test.
 * @returns The same maintenance object with the retirement methods checked.
 */
export function retirementMaintenanceForStore(store: DurableIssuanceStore): RetirementMaintenance {
	const owner = durableIssuancePruningMaintenanceForStore(store);
	if (!supportsRetirement(owner)) throw new TypeError("issuance retirement maintenance is unavailable");
	return owner;
}
