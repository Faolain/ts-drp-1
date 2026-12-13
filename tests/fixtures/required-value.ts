/**
 * Require a value supplied by test setup or a verified lookup.
 * @param value - The fixture value to check.
 * @returns The present value.
 */
export function requiredValue<T>(value: T): NonNullable<T> {
	if (value === undefined || value === null) throw new Error("Expected a fixture value");
	return value;
}
