/**
 * Copies a list in a random order.
 * @param items - List that stays as it is.
 * @param random - Numbers in [0, 1).
 * @returns The same items, every order equally likely.
 */
export function shuffled<Item>(items: readonly Item[], random: () => number): Item[] {
	const result = [...items];
	for (let last = result.length - 1; last > 0; last -= 1) {
		const pick = Math.floor(random() * (last + 1));
		[result[last], result[pick]] = [result[pick] as Item, result[last] as Item];
	}
	return result;
}
