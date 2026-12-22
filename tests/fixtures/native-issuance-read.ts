import { decodeCanonical } from "@ts-drp/canonical";
import {
	captureIssuanceRetirementControl,
	type DurableIssuanceRetirementControl,
	issuanceRetirementControlKind,
} from "@ts-drp/issuance-store/maintenance";
import type { V3RoomStorageHost } from "@ts-drp/node/v3-room-host";
import { createHash } from "node:crypto";
import { join } from "node:path";

import { nativeWriterWaits } from "../../packages/storage-node/src/internal/native-writer-gate.js";

/**
 * Open a second connection for delivery or a census. A lull or issue job can hold
 * this writer across host turns. A synchronous SQLite busy wait would block its
 * release on this same thread, so wait at the native gate, then open immediately.
 * @param host - The fixture's native read host.
 * @param directory - The host's database directory.
 * @param name - The room's issuance database name.
 * @param layout - The room's configured SQLite layout.
 * @returns A connection the caller must close.
 */
export async function openIssuanceForRead(
	host: V3RoomStorageHost,
	directory: string,
	name: string,
	layout: "legacy-six-store" | "room-database" = "legacy-six-store"
): ReturnType<V3RoomStorageHost["openIssuance"]> {
	const room = layout === "room-database";
	const key = createHash("sha256")
		.update(JSON.stringify([room ? "room-database" : "issuance", name]))
		.digest("hex");
	const file = join(directory, `${key}.sqlite${room ? ".issuance.rsv.lock" : ".drp-issuance-v1.sqlite"}`);
	const expired = (): Error => new Error(`DELIVERY_WRITER_HELD ${name}`);
	for (const wait of nativeWriterWaits(file, 10_000, expired)) await wait;
	return host.openIssuance(name);
}

/**
 * Several owners write to retirement_controls. Select the issuance owner's
 * exact version from its preparations, including controls carrying a floor epoch.
 * @param bytes - The native statement's record argument.
 * @returns The validated issuance control, or undefined for a different owner.
 */
export function issuanceRetirementWrite(bytes: Uint8Array): DurableIssuanceRetirementControl | undefined {
	const record = decodeCanonical(bytes) as { kind?: unknown; active?: unknown; completed?: unknown };
	return record.kind === issuanceRetirementControlKind(record.active, record.completed)
		? captureIssuanceRetirementControl(record)
		: undefined;
}
