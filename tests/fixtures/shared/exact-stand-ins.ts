// Source-extraction harnesses evaluate original function bodies with an explicit binding map. Since
// fix/minimum-encodes, those bodies measure with canonicalWidth and compare with canonicalValuesEqual
// (@ts-drp/canonical/exact) where they used to encode for a length or encode both sides to compare. A harness that
// binds the real codec binds the real exact primitives; a harness that binds an observing encode stand-in (to count
// encodes) binds these, which measure through that stand-in exactly as the bodies did before, so every count it
// keeps means what it meant.

type Encode = (value: unknown, limits?: never) => Uint8Array;

/**
 * @param encode - The harness's encode stand-in.
 * @returns canonicalWidth and canonicalValuesEqual measured through `encode`.
 */
export function exactStandIns(encode: (value: unknown, limits?: any) => Uint8Array): {
	canonicalWidth: (value: unknown, limits?: unknown) => number;
	canonicalValuesEqual: (left: unknown, right: unknown, limits?: unknown) => boolean;
} {
	const run = encode as Encode;
	return {
		canonicalWidth: (value, limits) => run(value, limits as never).byteLength,
		canonicalValuesEqual: (left, right, limits) =>
			Buffer.compare(Buffer.from(run(left, limits as never)), Buffer.from(run(right, limits as never))) === 0,
	};
}
