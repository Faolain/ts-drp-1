import type { V3RoomAcceptedOperation, V3RoomProjectionFoldInput, V3RoomProjectionInput } from "@ts-drp/node/v3-room";
import { applyPreparedBlueprintOperationShared } from "@ts-drp/protocol-v3/blueprint-application";

type BlueprintInput = Parameters<typeof applyPreparedBlueprintOperationShared>[0];

/**
 * The shipping Chat formats' projection and its fold step (P1, docs/realtime-latency/tracks/51-p1-projection-fold).
 *
 * The projection restores the epoch's base, applies every operation through the blueprint reducer in the room's
 * order (skipping `acl` rows) and finishes by re-capturing the state through its canonical bytes. It is a left fold
 * over the operations, so the step continues that same computation: it starts from the reducer state the projection
 * ended with (kept beside the projection; or, for a projection it did not produce, the state the projection's own
 * fields encode, which the finishing capture proves equal) and finishes the same way. So
 * fold(project(base, a), b) = project(base, a ++ b), it throws exactly where the full projection would (a reducer
 * refusal or a capture refusal of the same state), and it mutates nothing: the reducer clones its input, or, for a
 * shared-state artifact (row 183), the library holds an adopted, frozen state and copies only what the reducer made.
 * @param input - The format's reducer runtime, genesis state, base restore, finishing capture and state reader.
 * @returns The projection and the fold step.
 */
export function shippingChatProjector<Projection extends object>(
	input: Readonly<{
		blueprintDigest: string;
		runtime: BlueprintInput["preparedBlueprintRuntime"];
		genesis: unknown;
		restore(bytes: Uint8Array): unknown;
		/** Re-captures the reducer state through its canonical bytes into the frozen projection. */
		finish(state: unknown, epoch: number): Projection;
		/**
		 * P2 (optional): the same capture continued from a projection this format produced, encoding only what that
		 * projection's capture did not prove. It returns what `finish(state, epoch)` returns and throws where it
		 * throws.
		 */
		continueFinish?(prior: Projection, state: unknown, epoch: number): Projection;
		/** The reducer state a projection's own fields encode, and the epoch it was projected for. */
		stateOf(projection: Projection): unknown;
		epochOf(projection: Projection): number;
	}>
): Readonly<{
	project(projection: V3RoomProjectionInput): Projection;
	fold(step: V3RoomProjectionFoldInput<Projection>): Projection;
}> {
	const reducerStates = new WeakMap<Projection, unknown>();
	const apply = (initial: unknown, rows: readonly V3RoomAcceptedOperation[]): unknown => {
		let state = initial;
		for (const row of rows) {
			if (row.operation.action === "acl") continue;
			state = applyPreparedBlueprintOperationShared(
				{
					expectedBlueprintDigest: input.blueprintDigest,
					preparedBlueprintRuntime: input.runtime,
					state,
					operation: row.operation,
					executionContext: { author: row.author },
				},
				{ crossCheck: persistentDebug() }
			).state;
		}
		return state;
	};
	const finish = (state: unknown, epoch: number, prior?: Projection): Projection => {
		const projection =
			prior === undefined || input.continueFinish === undefined
				? input.finish(state, epoch)
				: input.continueFinish(prior, state, epoch);
		reducerStates.set(projection, state);
		return projection;
	};
	return Object.freeze({
		project: (projection: V3RoomProjectionInput): Projection =>
			finish(
				apply(
					projection.authenticatedBase === undefined
						? input.genesis
						: input.restore(projection.authenticatedBase.exactCanonicalApplicationStateBytes),
					projection.currentEpochOperations
				),
				projection.authenticatedBase?.epoch ?? 0
			),
		fold: (step: V3RoomProjectionFoldInput<Projection>): Projection => {
			const own = reducerStates.has(step.projection);
			const state = own ? reducerStates.get(step.projection) : input.stateOf(step.projection);
			// Only a projection this projector produced continues its capture; any other is captured in full.
			return finish(apply(state, step.operations), input.epochOf(step.projection), own ? step.projection : undefined);
		},
	});
}

/**
 * The shared blueprint path's debug cross-check (TS_DRP_DEBUG_BLUEPRINT_PERSISTENT=1), read here by the application and
 * passed to the library explicitly: the library's public entry reads no ambient state.
 * @returns Whether every shared step also runs the clone path and compares.
 */
function persistentDebug(): boolean {
	const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
	return env?.TS_DRP_DEBUG_BLUEPRINT_PERSISTENT === "1";
}
