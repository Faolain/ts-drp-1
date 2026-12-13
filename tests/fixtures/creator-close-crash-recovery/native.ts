/* eslint-disable @typescript-eslint/explicit-function-return-type -- Native probe inference. */
// Shared cases and helpers of tests/creator-close-crash-recovery-native.part*.test.ts: the suite is split into part
// files (tests moved unchanged) so each fits one 10-minute Test Packages shard (row 271).

import { readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";

import { createShippingChatWindowGenesisStateBytes } from "../../../examples/chat/src/v3-chat-window.js";
import { isV3RoomClosePendingRefusal } from "../../../packages/node/src/v3-room.js";
import { chatSharesRoomFixture, required } from "../chat-membership-shares/room.js";

// The CREATOR dies by SIGKILL immediately AFTER a real SQLite COMMIT inside its
// own epoch close, at each committed boundary of the close. A separate recover
// fork reopens the SAME directory. The creator must recover to exactly one of:
// the sealed epoch adopted, or the epoch unsealed with its admitted work intact;
// either way the room continues, one more epoch seals and adopts, a fresh issue
// is accepted, and no record the creator had accepted is lost. No native write,
// signature, verifier or transaction is mocked.
//   close-scope-open: the close's own snapshot quarantine scope INSERT (before
//     any seal vote; the original scratch control's edge).
//   seal-<phase>: the seal actor's durable evidence record reaching <phase>
//     (packages/seal/src/creator.ts: close_evidence_committed ... successor_completed).
//   close-scope-retained: the close's snapshot scope reaching recovery retention.
//   close-head: the close's staged successor generation head in the AHE store
//     (sealEpoch then returns "successor-pending-adoption").
//   adoption-floor-pending / adoption-head / adoption-floor-stable: the
//     adoption's first external room-head floor commit, its AHE head commit, and
//     its second floor commit.
export const INNER = process.env.RUN_CREATOR_CLOSE_CRASH === "1";
// The part file that holds the inner test every SIGKILL case forks (`vitest run <it>` with RUN_CREATOR_CLOSE_CRASH=1).
export const INNER_TEST_FILE = fileURLToPath(
	new URL("../../creator-close-crash-recovery-native.part1.test.ts", import.meta.url)
);
export const SEAL_PHASES = [
	"evidence-committed",
	"prepare-voted",
	"prepared",
	"commit-voted",
	"commit-qc-committed",
	"finalized",
] as const;
export const EDGES = [
	"close-scope-open",
	"close-scope-retained",
	...SEAL_PHASES.map((phase) => `seal-${phase}` as const),
	"close-head",
	"adoption-floor-pending",
	"adoption-head",
	"adoption-floor-stable",
] as const;
export type Edge = (typeof EDGES)[number];
// Warm seals before the fatal close. Three: the fatal close at epoch 3 fills the
// four-scope recovery pool and its retry's capacity check meets the retained
// scope. Five (steady state): readiness maintenance retires the classified
// scope after every adoption, so the reopened creator's readiness turnover
// itself meets the interrupted close's retained scope.
export const WARM_SEALS = Number(process.env.CREATOR_CLOSE_CRASH_WARM ?? 3);
export const STEADY_EDGES = ["close-scope-retained", ...SEAL_PHASES.map((phase) => `seal-${phase}` as const)] as const;
// Offered: after reopen and BEFORE the interrupted close retries, the creator
// is offered its own new work and a member's append. Neither may enter the
// interrupted epoch's state: each is refused retryably or deferred, the retry
// completes on the exact same scope and incarnation, and the offered work is
// accepted once reissued after the retry.
export const OFFERED = [
	["close-scope-open", 3],
	["close-scope-retained", 3],
	["seal-prepared", 3],
	["seal-finalized", 3],
	["close-scope-retained", 5],
	["seal-finalized", 5],
] as const;
// Genesis (zero warm seals): the creator dies inside the room's FIRST close
// (epoch 0 to 1). Its reopen is the genesis plane, not a successor's durable
// reopen, so the interrupted close must be detected on that path too.
export const GENESIS_EDGES = [
	"close-scope-open",
	"close-scope-retained",
	...SEAL_PHASES.map((phase) => `seal-${phase}` as const),
] as const;
export const GENESIS_OFFERED = ["close-scope-open", "close-scope-retained", "seal-prepared", "seal-finalized"] as const;
export const CASES = [
	...EDGES.map((edge) => [edge, 3, ""] as const),
	...STEADY_EDGES.map((edge) => [edge, 5, ""] as const),
	...OFFERED.map(([edge, warm]) => [edge, warm, " with work offered before the retry"] as const),
	...GENESIS_EDGES.map((edge) => [edge, 0, ""] as const),
	...GENESIS_OFFERED.map((edge) => [edge, 0, " with work offered before the retry"] as const),
];
// A retryable refusal of a creator issue while its interrupted close is on disk.
export const RETRYABLE_REFUSAL = /close-pending/;

export type CloseScopeRow = {
	object_id: string;
	epoch: number;
	anchor: string;
	manifest_digest: string;
	incarnation: string;
};
/**
 * Every native snapshot scope row at `epoch` in the directory (identity and incarnation).
 * @param directory - The crash directory.
 * @param epoch - The interrupted close's epoch.
 * @returns The rows, ordered.
 */
export const closeScopes = (directory: string, epoch: number): CloseScopeRow[] =>
	readdirSync(directory)
		.filter((name) => name.endsWith(".drp-snapshot-quarantine-v1.sqlite"))
		.sort()
		.flatMap((name) => {
			const database = new DatabaseSync(join(directory, name), { readOnly: true });
			try {
				return database
					.prepare(
						"SELECT object_id, epoch, anchor, manifest_digest, incarnation FROM snapshot_scopes_v2 WHERE epoch = ? ORDER BY object_id, anchor, manifest_digest"
					)
					.all(epoch) as CloseScopeRow[];
			} finally {
				database.close();
			}
		});

/**
 *
 * @param clientOperationId
 */
export const message = (clientOperationId: string) => ({
	action: "message",
	clientOperationId,
	displayTimeMs: 1_791_662_400_000,
	text: clientOperationId,
});

/**
 *
 * @param directory
 * @param localSelectors
 */
export const fixture = (
	directory: string,
	localSelectors?: Readonly<Record<number, { slot: number; incarnation: number }>>
) =>
	chatSharesRoomFixture({
		directory,
		members: ["genesis"],
		format: "window",
		localMembers: [1],
		...(localSelectors === undefined ? {} : { localSelectors }),
		genesisStateBytes: createShippingChatWindowGenesisStateBytes,
	});

export type Fixture = Awaited<ReturnType<typeof fixture>>;
export type Peer = Awaited<ReturnType<Fixture["open"]>>;

/**
 *
 * @param peer
 */
export const texts = (peer: Peer) => peer.room.projection().messages.map((entry) => entry.clientOperationId);
// The room's current epoch: genesis (0) carries no successor authority.
/**
 *
 * @param peer
 */
export const epochOf = (peer: Peer) => peer.room.authority()?.epoch ?? 0;
/**
 *
 * @param peer
 * @param text
 */
export const count = (peer: Peer, text: string) => texts(peer).filter((entry) => entry === text).length;
/**
 *
 * @param row
 * @param row.commit
 * @param row.commit.envelope
 * @param row.commit.envelope.digest
 */
export const digestOf = (row: { commit: { envelope: { digest: Uint8Array } } }) =>
	Buffer.from(row.commit.envelope.digest).toString("hex");

// Delivers every member row above `after` to the creator; returns the last delivered sequence.
/**
 *
 * @param f
 * @param creator
 * @param after
 */
export const deliver = async (f: Fixture, creator: Peer, after: number | null) => {
	const rows = await f.issuedAfter(1, after);
	if (rows.length === 0) return after;
	expect(await creator.receive(rows, 1)).toBe(true);
	return required(rows.at(-1)).commit.authorSequence;
};

// `warm` sealed and adopted epochs, each with one creator and one member message.
/**
 *
 * @param f
 * @param creator
 * @param member
 * @param warm
 */
export const warmRoom = async (f: Fixture, creator: Peer, member: Peer, warm: number) => {
	const accepted: string[] = [];
	let delivered: number | null = null;
	for (let seal = 0; seal < warm; seal++) {
		await creator.room.issue(message(`creator-${seal}`));
		accepted.push(`creator-${seal}`);
		await member.room.issue(message(`member-${seal}`));
		delivered = await deliver(f, creator, delivered);
		accepted.push(`member-${seal}`);
		expect((await creator.room.sealEpoch()).ok).toBe(true);
		await creator.room.adoptCreatorSuccessor();
		await f.install(member);
	}
	return { accepted, delivered };
};

// The interrupted close must complete on its own (no harness sealEpoch) within this bound.
export const AUTO_RETRY_BOUND_MS = 90_000;

/**
 * Waits until the session's own retry of its interrupted close of
 * `epochBefore` has sealed and adopted (the creator's epoch advances), with
 * no harness sealEpoch. Fails past the bound.
 * @param creator - The creator.
 * @param epochBefore - The interrupted close's epoch.
 * @returns Milliseconds until the adopted successor was observed.
 */
export const awaitAutoRetry = async (creator: Peer, epochBefore: number) => {
	const started = performance.now();
	while (epochOf(creator) === epochBefore) {
		if (performance.now() - started > AUTO_RETRY_BOUND_MS)
			throw new Error(
				`the interrupted close of epoch ${epochBefore} did not complete on its own within ${AUTO_RETRY_BOUND_MS} ms`
			);
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	expect(epochOf(creator)).toBe(epochBefore + 1);
	return Math.round(performance.now() - started);
};

export type CreatorOffer =
	| { accepted: true; epoch: number }
	| { accepted: false; reason: string; closePending: boolean };
/**
 * Offers the creator's own new work now. It either is refused with the
 * retryable close-pending refusal, or is accepted only once the interrupted
 * close has adopted (never into the interrupted epoch).
 * @param creator - The creator.
 * @returns The settled outcome and the epoch it settled in.
 */
export const offerCreatorWork = (creator: Peer): Promise<CreatorOffer> =>
	creator.room.issue(message("creator-offered")).then(
		() => ({ accepted: true as const, epoch: epochOf(creator) }),
		(error: unknown) => ({
			accepted: false as const,
			reason: String(error),
			// The stable marker callers use to wait (the session retries the close itself).
			closePending: isV3RoomClosePendingRefusal(error),
		})
	);

/**
 * While the creator's interrupted close of `epochBefore` is on disk (or its
 * own retry is under way), a member's append is offered; with the creator's
 * offer, neither may enter that epoch. With NO harness sealEpoch, the session
 * retries the close itself: it must complete within the bound on the exact
 * scope and incarnation `scopesBefore` and adopt; both offered items are then
 * accepted (the creator's reissued if refused), each exactly once.
 * @param f - The room fixture.
 * @param creator - The creator.
 * @param member - The member.
 * @param directory - The room directory.
 * @param epochBefore - The interrupted close's epoch.
 * @param delivered - The last member sequence delivered to the creator.
 * @param scopesBefore - The interrupted close's scope rows before the retry.
 * @param creatorOffer - The creator's offer, made as early as the case allows.
 * @returns The new delivered sequence and the measured outcome.
 */
export const offerThenAutoRetry = async (
	f: Fixture,
	creator: Peer,
	member: Peer,
	directory: string,
	epochBefore: number,
	delivered: number | null,
	scopesBefore: CloseScopeRow[],
	creatorOffer: Promise<CreatorOffer>
) => {
	expect(scopesBefore).toHaveLength(1);
	const offered = await creatorOffer;
	if (offered.accepted)
		expect(offered.epoch, "the creator admitted work into the interrupted epoch").toBe(epochBefore + 1);
	else {
		expect(offered.reason).toMatch(RETRYABLE_REFUSAL);
		expect(offered.closePending).toBe(true);
	}
	// A member's append, offered to the creator while (or right after) the close retries.
	// Sync before sending: the reopened member confirmed the creator's statement when it opened.
	// If the creator's own retry had already adopted the next epoch by then, the statement names
	// another epoch, so the member is not current and its append is held until its install: it
	// signs nothing in the interrupted epoch. Otherwise it signs there and the creator refuses it.
	const heldUntilInstall = member.room.localIssueCurrency?.() === "not-yet-current";
	const memberAppend = member.room.issue(message("member-offered"));
	memberAppend.catch(() => undefined); // awaited below; a refusal fails the test there
	let memberRows: Awaited<ReturnType<Fixture["issuedAfter"]>> = [];
	let receivedBeforeInstall = false;
	if (heldUntilInstall)
		expect(await f.issuedAfter(1, delivered), "a member that is not current signs nothing").toEqual([]);
	else {
		await memberAppend;
		memberRows = await f.issuedAfter(1, delivered);
		expect(memberRows).toHaveLength(1);
		receivedBeforeInstall = await creator.receive(memberRows, 1, 5_000);
		expect(receivedBeforeInstall, "the creator admitted a member append signed in the interrupted epoch").toBe(false);
	}
	if (!offered.accepted) expect(texts(creator)).not.toContain("creator-offered");
	expect(texts(creator)).not.toContain("member-offered");
	// No harness sealEpoch: the session's own retry completes the close.
	const retryMs = await awaitAutoRetry(creator, epochBefore);
	expect(closeScopes(directory, epochBefore)).toEqual(scopesBefore);
	// The member's install of the retry's successor carries a signed row forward as a new row, or
	// makes the member current and so signs its held append in the new epoch.
	await f.install(member);
	await memberAppend;
	const carried = await f.issuedAfter(1, delivered);
	expect(carried.length).toBeGreaterThan(0);
	if (!heldUntilInstall) expect(digestOf(required(carried.at(-1)))).not.toBe(digestOf(required(memberRows[0])));
	if (!offered.accepted) await creator.room.issue(message("creator-offered"));
	const nextDelivered = await deliver(f, creator, delivered);
	expect(count(creator, "creator-offered")).toBe(1);
	expect(count(creator, "member-offered")).toBe(1);
	return {
		delivered: nextDelivered,
		outcome: {
			creatorOffer: offered,
			receivedBeforeInstall,
			retryMs,
			heldUntilInstall,
			refusedRow:
				memberRows[0] === undefined
					? null
					: { sequence: memberRows[0].commit.authorSequence, digest: digestOf(memberRows[0]) },
			carriedRows: carried.map((row) => ({ sequence: row.commit.authorSequence, digest: digestOf(row) })),
			scopesBefore,
		},
	};
};

// In-process close failure, no process death: the first native write after the
// fatal close's scope reaches recovery retention fails (an injected storage
// error). The SAME session must not admit ordinary work into that epoch: its own
// new work and a member's append are refused retryably (the same close-pending
// gate as a reopen), and with NO further harness sealEpoch the session retries
// the close itself on the exact scope. "Once": only that write fails. Control,
// "persistent": that same write keeps failing for a window; the session's own
// retries back off (growing gaps, bounded count) and never admit work, then
// complete once the failure clears.
export const IN_PROCESS = [
	[0, "once"],
	[3, "once"],
	[5, "once"],
	[3, "persistent"],
] as const;
export const PERSISTENT_WINDOW_MS = 12_000;
