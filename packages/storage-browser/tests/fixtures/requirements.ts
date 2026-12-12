/**
 * Fail before exercising a fixture that lacks a required value.
 * @param value - The fixture value to check.
 * @param label - Name of the required value for failure diagnostics.
 * @returns The checked value.
 */
export function required<T>(value: T | undefined | null, label: string): T {
	if (value === undefined || value === null) throw new Error(`Missing ${label}`);
	return value;
}

/**
 * Narrow optional store methods without detaching them from their receiver.
 * @param owner - Store under test.
 * @param keys - Method names that the test will exercise.
 */
export function requireMethods<T extends object, K extends keyof T>(
	owner: T,
	...keys: K[]
): asserts owner is T & Required<Pick<T, K>> {
	for (const key of keys) if (typeof owner[key] !== "function") throw new Error(`Missing ${String(key)}`);
}
