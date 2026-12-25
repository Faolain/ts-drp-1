import { describe, expect, it } from "vitest";

import { createV3RoomWorkerReservations } from "../examples/v3-room/src/worker.js";

/**
 * A worker-hosted room holds its native read reservations through page-owned handles. When the worker
 * stops, those reservations must go with it, as a dead process's native locks do: otherwise the
 * external authority stays locked for every other writer (the creator's next issue fails "database is
 * locked").
 */
function fakeAuthority(): Readonly<{
	authority: Record<string, unknown>;
	released: string[];
	acquired: string[];
}> {
	const released: string[] = [];
	const acquired: string[] = [];
	let next = 0;
	const authority = {
		initialization: "reopen",
		read: (): Promise<string> => Promise.resolve("read"),
		acquireNativeReadReservation: (): Promise<{ check(): Promise<void>; release(): Promise<void> }> => {
			const id = `r${next++}`;
			acquired.push(id);
			return Promise.resolve({
				check: (): Promise<void> => Promise.resolve(),
				release: (): Promise<void> => {
					released.push(id);
					return Promise.resolve();
				},
			});
		},
	};
	return { authority, released, acquired };
}

type Reservation = { check(): Promise<void>; release(): Promise<void> };
type Authority = {
	initialization: string;
	read(): Promise<string>;
	acquireNativeReadReservation(input: unknown): Promise<Reservation>;
};

describe("room worker: a stopped worker's native read reservations", () => {
	it("releases every reservation the worker still holds, once, and none it released", async () => {
		const { authority, released, acquired } = fakeAuthority();
		const reservations = createV3RoomWorkerReservations();
		const factory = reservations.wrap((_context: unknown) => authority as never);
		const wrapped = (await factory({})) as unknown as Authority;
		expect(wrapped.initialization).toBe("reopen");
		await expect(wrapped.read()).resolves.toBe("read");
		const first = await wrapped.acquireNativeReadReservation({ scope: "s" });
		const second = await wrapped.acquireNativeReadReservation({ scope: "s" });
		await first.release();
		expect(reservations.held).toBe(1);
		await reservations.releaseAll();
		expect(acquired).toEqual(["r0", "r1"]);
		expect(released).toEqual(["r0", "r1"]);
		expect(reservations.held).toBe(0);
		// A late release from the stopped worker's handle releases nothing twice.
		await second.release();
		await reservations.releaseAll();
		expect(released).toEqual(["r0", "r1"]);
	});

	it("releases a reservation the authority was still granting when the worker stopped", async () => {
		const { authority, released } = fakeAuthority();
		let grant = (): void => undefined;
		const granted = new Promise<void>((resolve) => (grant = resolve));
		const slow = {
			...authority,
			acquireNativeReadReservation: async (): Promise<unknown> => {
				await granted;
				return (authority.acquireNativeReadReservation as () => Promise<unknown>)();
			},
		};
		const reservations = createV3RoomWorkerReservations();
		const wrapped = (await reservations.wrap((_context: unknown) => slow as never)({})) as unknown as Authority;
		const reservation = wrapped.acquireNativeReadReservation({ scope: "s" });
		let stopped = false;
		const release = reservations.releaseAll().then(() => (stopped = true));
		await new Promise((resolve) => setTimeout(resolve, 0));
		// The room may not open again yet: the lock is still on its way.
		expect(stopped).toBe(false);
		grant();
		await release;
		await reservation;
		expect(released).toEqual(["r0"]);
		expect(reservations.held).toBe(0);
	});

	it("waits for a release already in progress", async () => {
		let finish = (): void => undefined;
		const finished = new Promise<void>((resolve) => (finish = resolve));
		let releases = 0;
		const authority = {
			acquireNativeReadReservation: (): Promise<unknown> =>
				Promise.resolve({
					release: (): Promise<void> => {
						releases++;
						return finished;
					},
				}),
		};
		const reservations = createV3RoomWorkerReservations();
		const wrapped = (await reservations.wrap((_context: unknown) => authority as never)({})) as unknown as Authority;
		await wrapped.acquireNativeReadReservation({ scope: "s" });
		// The page releases when the worker stops and again, awaited, before it opens the room again.
		void reservations.releaseAll();
		let reopened = false;
		const reopen = reservations.releaseAll().then(() => (reopened = true));
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(reopened).toBe(false);
		finish();
		await reopen;
		expect(releases).toBe(1);
	});

	it("releases a retirement control, and works with the frozen objects the stores return", async () => {
		const released: string[] = [];
		const lock = (name: string): object =>
			Object.freeze({
				imageDigest: name,
				release: (): Promise<void> => {
					released.push(name);
					return Promise.resolve();
				},
			});
		const authority = Object.freeze({
			initialization: Object.freeze({ kind: "reopen" }),
			read: (): Promise<string> => Promise.resolve("read"),
			acquireNativeReadReservation: (): Promise<object> => Promise.resolve(lock("reservation")),
			acquireRetirementControl: (): Promise<object> => Promise.resolve(lock("control")),
		});
		const reservations = createV3RoomWorkerReservations();
		const wrapped = (await reservations.wrap((_context: unknown) => authority as never)({})) as unknown as Authority & {
			acquireRetirementControl(input: unknown): Promise<Reservation & { imageDigest: string }>;
		};
		expect(wrapped.initialization).toEqual({ kind: "reopen" });
		expect(Object.keys(wrapped)).toEqual(Object.keys(authority));
		await expect(wrapped.read()).resolves.toBe("read");
		await wrapped.acquireNativeReadReservation({ scope: "s" });
		expect((await wrapped.acquireRetirementControl({ scope: "s" })).imageDigest).toBe("control");
		expect(reservations.held).toBe(2);
		await reservations.releaseAll();
		expect(released.sort()).toEqual(["control", "reservation"]);
	});

	it("keeps an authority without native reservations unchanged", async () => {
		const reservations = createV3RoomWorkerReservations();
		const plain = { initialization: "create", read: (): Promise<string> => Promise.resolve("plain") };
		const wrapped = (await reservations.wrap((_context: unknown) => plain as never)({})) as unknown as {
			initialization: string;
			read(): Promise<string>;
			acquireNativeReadReservation?: unknown;
		};
		expect(wrapped.acquireNativeReadReservation).toBeUndefined();
		await expect(wrapped.read()).resolves.toBe("plain");
		await reservations.releaseAll();
	});
});
