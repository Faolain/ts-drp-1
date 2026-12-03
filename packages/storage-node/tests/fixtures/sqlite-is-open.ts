import type { DatabaseSync } from "node:sqlite";

/**
 * `DatabaseSync#isOpen` (Node 22.15 and later). The runtime the suites run on (Node 22.23) has it, but the
 * lockfile's `@types/node` (22.14) does not declare it, so tests read it through this one typed accessor
 * instead of widening the `node:sqlite` typings for the product code. A runtime without the getter fails
 * loudly here rather than reading `undefined` as "closed" and leaking the connection.
 * @param database - A raw fixture connection.
 * @returns Whether the connection is open.
 */
export function sqliteIsOpen(database: DatabaseSync): boolean {
	const open: unknown = Reflect.get(database, "isOpen");
	if (typeof open !== "boolean") throw new TypeError("SQLITE_IS_OPEN_UNAVAILABLE");
	return open;
}
