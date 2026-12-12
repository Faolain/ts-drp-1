/** Canonicality-reporting decode over the SAME internal codec. An exact result
 * lets a caller skip its re-encode comparison; anything else keeps it. The
 * resumable walker accepts exactly the exact inputs, in bounded steps.
 * canonicalWidth and canonicalValuesEqual answer the encoder's length and the
 * byte equality of two encodings, with the encoder's exact refusals, without
 * producing bytes when none are needed. encodeCanonicalSized writes the encoder's
 * bytes into one buffer of the measured width (no pooled writer grows). */
export {
	canonicalValuesEqual,
	canonicalWidth,
	createCanonicalWalker,
	decodeCanonicalExactness,
	encodeCanonicalFragment,
	encodeCanonicalSized,
	getCanonicalEncodedFragmentBytes,
	scanCanonicalFields,
	scanCanonicalFieldSlices,
	type CanonicalEncodedFragment,
	type CanonicalExactDecoding,
	type CanonicalFieldScanOptions,
	type CanonicalWalkEvent,
	type CanonicalWalker,
	type CanonicalWalkerOptions,
	type CanonicalWalkKind,
	type DecodeCanonicalExactnessOptions,
	type EncodeCanonicalFragmentOptions,
} from "./internal/codec.js";
