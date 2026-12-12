// Source-extraction harnesses evaluate original function bodies with an explicit binding map. Since
// fix/minimum-encodes, those bodies measure with canonicalWidth / closedRetirementWidth and compare with
// canonicalValuesEqual (@ts-drp/canonical/exact) where they used to encode for a length or encode both sides to
// compare, and write a row's bytes with encodeCanonicalSized. A harness that binds an observing encode stand-in (to count encodes) gets these primitives measured
// through that stand-in, exactly as the bodies measured before, so every count it keeps means what it meant; a
// harness without one gets the real primitives.
import { canonicalValuesEqual, canonicalWidth, encodeCanonicalSized } from "@ts-drp/canonical/exact";

type Encode = typeof encodeCanonicalSized;

/**
 * @param encode - The harness's encode stand-in.
 * @returns canonicalWidth and canonicalValuesEqual measured through `encode`, and encodeCanonicalSized as `encode`.
 */
export function exactStandIns(encode: Encode): {
	canonicalWidth(value: unknown, limits?: Parameters<Encode>[1]): number;
	canonicalValuesEqual(left: unknown, right: unknown, limits?: Parameters<Encode>[1]): boolean;
	encodeCanonicalSized(value: unknown, limits?: Parameters<Encode>[1]): Uint8Array;
} {
	return {
		canonicalWidth: (value, limits) => encode(value, limits).byteLength,
		canonicalValuesEqual: (left, right, limits) =>
			Buffer.compare(Buffer.from(encode(left, limits)), Buffer.from(encode(right, limits))) === 0,
		encodeCanonicalSized: (value, limits) => encode(value, limits),
	};
}

const extended = new WeakMap<object, Record<string, unknown>>();

/**
 * The binding map with the exact primitives the bodies may name (see the module comment), each defined only where
 * the map does not already bind it: canonicalWidth and canonicalValuesEqual through the map's encodeCanonical (else
 * the real ones), closedRetirementWidth through its closedRetirementBytes. The same map always gives the same
 * object, so `Object.keys` and `Object.values` of it agree.
 * @param bindings - The harness's binding map.
 * @returns The extended map.
 */
export function withExactStandIns<T extends Record<string, unknown>>(bindings: T): T {
	const known = extended.get(bindings);
	if (known !== undefined) return known as T;
	const encode = bindings.encodeCanonical as Encode | undefined;
	const closed = bindings.closedRetirementBytes as Encode | undefined;
	const derived: Record<string, unknown> =
		encode === undefined ? { canonicalWidth, canonicalValuesEqual, encodeCanonicalSized } : exactStandIns(encode);
	if (closed !== undefined) derived.closedRetirementWidth = (value: unknown): number => closed(value).byteLength;
	for (const name of Object.keys(derived)) if (Object.hasOwn(bindings, name)) delete derived[name];
	const result = { ...derived, ...bindings };
	extended.set(bindings, result);
	return result as T;
}
