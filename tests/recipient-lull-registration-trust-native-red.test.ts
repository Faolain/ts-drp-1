/* eslint-disable @typescript-eslint/explicit-function-return-type -- Native room helpers retain fixture types. */
import type { SnapshotChunkProtocolPort } from "@ts-drp/network/snapshot-transfer";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

import { installEnvironment, nodeHostFor } from "./fixtures/track-m-apps/app-long-room.js";
import { openRole } from "./fixtures/track-m-apps/long-room-core.js";
import type { RoleEndpoint } from "./fixtures/track-m-apps/long-room-driver.js";
import { createNodeRoomHeadAuthority } from "../packages/storage-node/src/room-head.js";

// RED first (decision row 233): a member's received-turnover pass consumes its registration's current
// trust, as the creator's lull does, instead of deriving that trust with a preliminary acquisition
// outside the hold.
//
// Before: the pass knows no trust when it reconciles. It reads the whole retained closed source a
// first time outside the hold (acquireCreatorForwardPromotionSource) only to derive the trust its
// sealed hold is already bound to, re-observes the protected roles before and again under the native
// exclusions, and only then runs the complete protected acquisition. Measured per pass (Grid trace,
// member only, 1x, 9 passes per leg): about 680 ms CPU, two closed-data acquisitions, roughly 120 ms
// of role-certificate reads and 28 ms of role observation.
//
// After: the pass hands its registration's trust (the capability that binds its close hold) to the
// reconciliation. The complete protected acquisition inside the hold must expose that same latest
// epoch and anchor, or the pass refuses (chain-invalid); the hold's lifetime is re-checked before
// commit (recipient-lull-registration-trust.qnt: the trust used equals the trust the derive path
// relies on, at every commit).
//
// Observable: each reconciliation's native-preparation decision (detached or declined) reports the
// epoch of the trust the reconciliation holds. Before, a member's reconcile held none (epoch absent).
// The member's lulls still settle and its installs after a settled lull still skip the turnover.
// Native Node host (every lull pass reconciles; the browser default's retention ledger decides most
// of its passes without one), Grid's app and roles: canvas, the member a Writer.
const EPOCHS = 6;

const track = {
	rooms: new Set<{ close(): Promise<void> }>(),
	heads: new Set<{ close(): Promise<void> }>(),
	ports: new Set<SnapshotChunkProtocolPort>(),
};
const directories: string[] = [];
afterEach(async () => {
	await Promise.allSettled([...track.rooms].map((room) => room.close()));
	await Promise.allSettled([...track.heads].map((head) => head.close()));
	await Promise.allSettled([...track.ports].map((port) => port.close()));
	track.rooms.clear();
	track.heads.clear();
	track.ports.clear();
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

type Settle = { epoch: number; passes: number; settled: boolean };

it("a member's lull pass reconciles with its registration's trust (native, canvas writer)", async () => {
	const events: Readonly<Record<string, unknown>>[] = [];
	const restore = await installEnvironment("node", (event) => events.push(event));
	const directory = mkdtempSync(join(tmpdir(), "recipient-lull-registration-trust-"));
	directories.push(directory);
	const options = {
		app: "canvas" as const,
		host: "node" as const,
		recipient: "writer" as const,
		creatorLull: false,
		epochs: EPOCHS,
		moves: 1,
	};
	const env = {
		host: nodeHostFor("node", directory),
		unique: directory,
		track,
		openFloor: (role: string) =>
			createNodeRoomHeadAuthority({
				filename: join(directory, `${role}-external-floor.sqlite`),
				initialization: { kind: "create" as const },
			}),
		// Every lull here is the test's own, each measured from its own events.
		scheduledLull: false as const,
	};
	try {
		const creator = await openRole(options, 0, env);
		const member = await openRole(options, 1, { ...env, relay: (request) => creator.dispatch(request) });
		const cursor: (number | null)[] = [null, null];
		const flush = async (from: RoleEndpoint, to: RoleEndpoint, key: 0 | 1) => {
			const rows = await from.published(cursor[key]);
			const last = rows.at(-1);
			if (last === undefined) return;
			await to.receive(rows);
			cursor[key] = last.authorSequence;
		};
		const observed: { epoch: number; lull: string; settle: Settle[]; reconcile: unknown[]; install: string[] }[] = [];
		for (let epoch = 0; epoch < EPOCHS; epoch++) {
			await creator.issue(epoch, 0);
			await flush(creator, member, 0);
			await member.issue(epoch, 0);
			await flush(member, creator, 1);
			await creator.seal(epoch);
			await creator.adopt();
			const offer = (await creator.exportOffer()).offer;
			const installFrom = events.length;
			await member.install(offer);
			const install = events
				.slice(installFrom)
				.filter((event) => event.kind === "recipient-received-turnover")
				.map((event) => String(event.outcome));
			await creator.lull();
			const lullFrom = events.length;
			const lull = await member.lull();
			const window = events.slice(lullFrom);
			observed.push({
				epoch: epoch + 1,
				lull: lull.kind,
				settle: window
					.filter((event) => event.kind === "recipient-lull-turnover-settle")
					.map((event) => event as unknown as Settle),
				reconcile: window
					.filter((event) => event.phase === "reconcile" && String(event.kind).startsWith("closed-native-preparation-"))
					.map((event) => event.epoch ?? null),
				install,
			});
			process.stdout.write(`RECIPIENT_LULL_REGISTRATION_TRUST ${JSON.stringify(observed.at(-1))}\n`);
		}
		await member.close();
		await creator.close();
		const steady = observed.filter((record) => record.epoch >= 3);
		for (const record of steady) {
			expect(record.lull, `lull of epoch ${record.epoch}`).toBe("maintained");
			expect(record.settle, `settling of epoch ${record.epoch}`).toHaveLength(1);
			expect(record.settle[0]?.settled, `settled at epoch ${record.epoch}`).toBe(true);
			expect(record.reconcile.length, `reconciliations in the lull of epoch ${record.epoch}`).toBeGreaterThan(0);
			// RED: before row 233 a member's reconcile held no trust (epoch absent).
			expect(record.reconcile, `trust held by each reconciliation of the lull of epoch ${record.epoch}`).toEqual(
				record.reconcile.map(() => record.epoch)
			);
		}
		for (const record of steady.slice(1))
			expect(record.install, `install of epoch ${record.epoch}`).not.toContain("ran");
	} finally {
		restore();
	}
}, 900_000);
