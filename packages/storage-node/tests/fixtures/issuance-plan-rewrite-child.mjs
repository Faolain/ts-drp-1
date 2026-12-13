import { issuanceCrashCheckpoints } from "./issuance-crash-checkpoints.mjs";
import { durableIssuancePruningMaintenanceForStore } from "../../../issuance-store/src/maintenance.js";
import { createNodeDurableIssuanceStore } from "../../src/issuance.js";

const [primaryFilename, objectId, edge] = process.argv.slice(2);
const checkpoints = issuanceCrashCheckpoints.install(edge, [
	{ pattern: /^UPDATE settlement_plans\b/u, before: "before-plan-write", after: "after-plan-write" },
	{ pattern: /^UPDATE retirement_controls\b/u, after: "after-control-write" },
	{ pattern: /^INSERT INTO retirement_plan_before\b/u, after: "after-plan-before-write" },
]);

try {
	const store = createNodeDurableIssuanceStore({ primaryFilename });
	const read = await durableIssuancePruningMaintenanceForStore(store).acquireRetirementControl({ objectId });
	checkpoints.arm();
	await read.commitPrepared();
	throw new Error("requested crash edge was not reached");
} catch (error) {
	process.send({ kind: "child-error", message: error?.stack ?? String(error) });
	process.exitCode = 1;
}
