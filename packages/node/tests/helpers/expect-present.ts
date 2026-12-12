/**
 * Verify a fixture value before using it in the test.
 * @param value - The value returned by the fixture.
 */
export function assertPresent<T>(value: T): asserts value is NonNullable<T> {
	if (value === null || value === undefined) throw new Error("Expected a fixture value, received " + String(value));
}

/**
 * Read a required result from an optional lookup.
 * @param value - The result of the lookup.
 * @returns The result after checking that it is present.
 */
export function expectPresent<T>(value: T): NonNullable<T> {
	assertPresent(value);
	return value;
}
