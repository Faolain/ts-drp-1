interface RoomOwner {
	close(): Promise<void>;
}

interface WorkerConnection extends RoomOwner {
	call(name: "close"): Promise<void>;
}

interface IdentityLease {
	release(): void;
}

function reportFailures(failures: unknown[]): void {
	if (failures.length === 1) throw failures[0];
	if (failures.length > 1) {
		// The worker error codec carries the cause across the boundary even
		// when it cannot carry the entire list of cleanup failures.
		throw new AggregateError(failures, "The room could not finish closing.", { cause: failures[0] });
	}
}

/**
 * Join every owner before reporting a failed save or cleanup.
 * @param room - Session responsible for the final save.
 * @param migration - Host migration controller, when enabled.
 * @param head - Room head owned by this application.
 */
export async function closeV3RoomOwners(
	room: RoomOwner | undefined,
	migration: RoomOwner | undefined,
	head: RoomOwner | undefined
): Promise<void> {
	const results = await Promise.allSettled([room, migration, head].map(async (owner) => owner?.close()));
	reportFailures(results.flatMap((result) => (result.status === "rejected" ? [result.reason] : [])));
}

/**
 * A page can close explicitly and again on unload. Join the same result,
 * including when the room rejects before its transport has stopped.
 * @param close - Room close or its worker RPC. Worker termination alone cannot report save errors.
 * @param stop - Stop the node or worker before releasing the page's identity.
 * @returns The page's terminal close operation.
 */
export function createV3RoomShutdown(close: () => Promise<void>, stop: () => Promise<void>): () => Promise<void> {
	let closing: Promise<void> | undefined;
	const shutdown = async (): Promise<void> => {
		const failures: unknown[] = [];
		for (const step of [close, stop]) {
			try {
				await step();
			} catch (error) {
				failures.push(error);
			}
		}
		reportFailures(failures);
	};
	return () => (closing ??= shutdown());
}

/**
 * The worker termination handshake reports that the worker stopped. Use the
 * room's close command first so the page also receives the save result.
 * @param worker - Live page connection.
 * @param identity - Identity lease held while the worker can still sign.
 * @returns The page's terminal close operation.
 */
export function createV3RoomWorkerShutdown(worker: WorkerConnection, identity: IdentityLease): () => Promise<void> {
	return createV3RoomShutdown(
		() => worker.call("close"),
		async () => {
			await worker.close();
			identity.release();
		}
	);
}
