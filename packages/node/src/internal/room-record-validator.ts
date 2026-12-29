import {
	type RecordValidationContext,
	type RecordValidationResult,
	RecordValidator,
	ROOM_NAMESPACE_PREFIX,
} from "@ts-drp/rendezvous";

import { yieldToHost } from "./cooperative-work.js";

/** Let transport callbacks run between room-directory record checks. */
export class RoomRecordValidator extends RecordValidator {
	/**
	 * Registry and ensemble validation can otherwise run a batch of signature
	 * checks in one microtask drain. Yield before reading each room record so
	 * the validator checks cancellation and expiry in the resumed task.
	 * @param input - Untrusted candidate from the directory.
	 * @param context - Original admission, namespace and deadline signal.
	 * @returns The underlying validator's decision.
	 */
	override async validate(input: unknown, context: RecordValidationContext): Promise<RecordValidationResult> {
		if (typeof context.expectedNamespace === "string" && context.expectedNamespace.startsWith(ROOM_NAMESPACE_PREFIX)) {
			context.signal.throwIfAborted();
			await yieldToHost("foreground");
		}
		return super.validate(input, context);
	}
}
