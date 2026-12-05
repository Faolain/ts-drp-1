/** Canonicality-reporting decode over the SAME internal codec. An exact result
 * lets a caller skip its re-encode comparison; anything else keeps it. The
 * resumable walker accepts exactly the exact inputs, in bounded steps.
 * canonicalWidth and canonicalValuesEqual answer the encoder's length and the
 * byte equality of two encodings, with the encoder's exact refusals, without
 * producing bytes when none are needed. */
export {
	canonicalValuesEqual,
	canonicalWidth,
	createCanonicalWalker,
	decodeCanonicalExactness,
	type CanonicalExactDecoding,
	type CanonicalWalkEvent,
	type CanonicalWalker,
	type CanonicalWalkerOptions,
	type CanonicalWalkKind,
} from "./internal/codec.js";
