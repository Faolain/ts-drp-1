// The canonical codec count seam alone (perf-counts/counts.ts re-exports it). It imports nothing at runtime, so a
// test can build its vi.mock("@ts-drp/canonical") replacement from it without loading the durable host's module
// graph (which imports @ts-drp/canonical) while that mock is being created.
import type * as Canonical from "@ts-drp/canonical";

/** Receives one key per counted call. */
export type CanonicalCountListener = (key: string) => void;

/**
 * The @ts-drp/canonical module replacement for vi.mock, counting encodes and decodes.
 * @param importOriginal - vi.mock's importOriginal.
 * @param bump - Receives canonical.encode / canonical.decode per call.
 * @returns The original module with counted encodeCanonical and decodeCanonical.
 */
export async function countingCanonical(
	importOriginal: <T>() => Promise<T>,
	bump: CanonicalCountListener
): Promise<typeof Canonical> {
	const original = await importOriginal<typeof Canonical>();
	return {
		...original,
		encodeCanonical: (...args: Parameters<typeof original.encodeCanonical>): Uint8Array<ArrayBufferLike> => {
			bump("canonical.encode");
			return original.encodeCanonical(...args);
		},
		decodeCanonical: (...args: Parameters<typeof original.decodeCanonical>): unknown => {
			bump("canonical.decode");
			return original.decodeCanonical(...args);
		},
	};
}
