import type { V3RoomStorageHost } from "@ts-drp/node/v3-room-host";
import { createHash } from "node:crypto";
import { join } from "node:path";

import { awaitNativeWriterFree } from "../../packages/storage-node/src/internal/native-writer-gate.js";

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
	if (!(await awaitNativeWriterFree(file, 10_000))) throw new Error(`DELIVERY_WRITER_HELD ${name}`);
	return host.openIssuance(name);
}
