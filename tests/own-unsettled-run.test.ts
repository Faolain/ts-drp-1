import { encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { generateKeyPairSync, sign } from "node:crypto";
import { expect, it } from "vitest";

import { deriveCreatorAuthorSettlementFrontier } from "../packages/node/src/creator-close.js";
import { scanOwnFences } from "../packages/node/src/v3-live.js";

// A member that fell behind gets its unsettled changes back only where the creator's signed frontier proves that
// they were never accepted: one given back although it was accepted would be said twice. In the epoch of a member's
// first changes no author fence helps, so the proof is the author's first unsettled run (v3-live
// firstUnsettledOwnRun). These tests go through every small history of one author, with the creator's own frontier
// rule, and ask whether the run ever contains an accepted row.

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const author = Buffer.from(publicKey.export({ format: "der", type: "spki" }).subarray(-32)).toString("hex");
const scope = { author, objectId: "own-unsettled-run" };
type Store = Parameters<typeof scanOwnFences>[0];
type Commit = Readonly<{ authorSequence: number }>;

const signedRows = new Map<string, Commit>();
function signedRow(authorSequence: number, epoch: number, fence: boolean): Commit {
	const key = `${authorSequence}/${epoch}/${fence}`;
	const known = signedRows.get(key);
	if (known !== undefined) return known;
	const canonicalPreimageBytes = encodeCanonical({
		anchor: String(epoch + 1).repeat(64),
		author,
		authorSequence,
		dependencies: [String(epoch + 1).repeat(64)],
		epoch,
		kind: "drp-vertex",
		logicalTime: authorSequence + 1,
		objectId: scope.objectId,
		operation: fence
			? { action: "$drp.author-fence.v1", fenceSequence: authorSequence, version: 1 }
			: { action: "message", text: String(authorSequence) },
		protocolMajor: 3,
	});
	const digest = hashDomain("ts-drp/vertex/v3", canonicalPreimageBytes);
	const envelope = { canonicalPreimageBytes, digest, signature: new Uint8Array(sign(null, digest, privateKey)) };
	const record = { authorSequence, envelope, scope };
	const commit = { authorSequence, envelope, issuedRecord: record, outboxEntry: record };
	signedRows.set(key, commit);
	return commit;
}

/** The author's own rows as its device keeps them. */
const storeOf = (rows: readonly Commit[]): Store =>
	({
		readIssued: (_scope: unknown, sequence: number) =>
			Promise.resolve(rows.find((row) => row.authorSequence === sequence) ?? null),
		readOutboxPage: ({ afterKey }: { afterKey?: readonly [string, string, number] }) =>
			Promise.resolve(
				rows
					.filter((row) => afterKey === undefined || row.authorSequence > afterKey[2])
					.map((commit) => ({ commit, publishState: "published" }))
			),
	}) as unknown as Store;

const ROWS = 5;
const EPOCHS = 3;

interface History {
	/** The epoch of each row, by sequence. */
	readonly epochs: readonly number[];
	readonly fences: readonly boolean[];
	/** How many of each epoch's rows the creator accepted before it closed the epoch: always its first ones. */
	readonly accepted: readonly number[];
}

function* histories(): Generator<History> {
	const epochsOf = function* (chosen: readonly number[]): Generator<readonly number[]> {
		if (chosen.length === ROWS) return yield chosen;
		for (let epoch = chosen.at(-1) ?? 0; epoch < EPOCHS; epoch++) yield* epochsOf([...chosen, epoch]);
	};
	for (const epochs of epochsOf([])) {
		const sizes = Array.from({ length: EPOCHS }, (_, epoch) => epochs.filter((value) => value === epoch).length);
		for (let mask = 0; mask < 2 ** ROWS; mask++) {
			const fences = epochs.map((_, sequence) => (mask & (1 << sequence)) !== 0);
			for (let a = 0; a <= sizes[0]; a++)
				for (let b = 0; b <= sizes[1]; b++)
					for (let c = 0; c <= sizes[2]; c++) yield { epochs, fences, accepted: [a, b, c] };
		}
	}
}

/** What the creator accepted, and the frontier that it signs after it closed every epoch. */
function creatorOf({ epochs, fences, accepted }: History): { admitted: boolean[]; through: number | null } {
	const admitted = epochs.map((epoch, sequence) => sequence - epochs.indexOf(epoch) < accepted[epoch]);
	let through: number | null = null;
	for (let epoch = 0; epoch < EPOCHS; epoch++) {
		const slots = new Map(
			epochs.flatMap((value, sequence) =>
				value === epoch && admitted[sequence] ? [[sequence, String(sequence)] as const] : []
			)
		);
		through = deriveCreatorAuthorSettlementFrontier({
			author,
			issuanceAuthor: "creator",
			admissionEpoch: 0,
			boundary: through,
			slots,
			duplicate: false,
			vertices: new Map(
				[...slots].map(([sequence, digest]) => [
					digest,
					{
						operation: fences[sequence]
							? { action: "$drp.author-fence.v1", fenceSequence: sequence, version: 1 }
							: { action: "message" },
					},
				])
			),
		})[2];
	}
	return { admitted, through };
}

it("the first unsettled run never contains a row that the creator accepted, in any small history", async () => {
	const seen = { histories: 0, proven: 0, acceptedBehindTheRun: 0 };
	for (const history of histories()) {
		const { admitted, through } = creatorOf(history);
		const rows = history.epochs.map((epoch, sequence) => signedRow(sequence, epoch, history.fences[sequence]));
		const run = await (await scanOwnFences(storeOf(rows), scope)).unsettledRun(through);
		seen.histories++;
		const from = (through ?? -1) + 1;
		if (from === ROWS) {
			expect(run).toBeUndefined();
			continue;
		}
		// The whole rest of that epoch, and nothing of the next one.
		expect(run).toMatchObject({
			epoch: history.epochs[from],
			through: history.epochs.lastIndexOf(history.epochs[from]),
		});
		const last = run?.through ?? -1;
		for (let sequence = from; sequence <= last; sequence++) {
			if (admitted[sequence]) expect.fail(`accepted row ${sequence} in the run of ${JSON.stringify(history)}`);
			seen.proven++;
		}
		// Why the run ends with its epoch: rows behind it can have been accepted.
		if (admitted.some((value, sequence) => value && sequence > last)) seen.acceptedBehindTheRun++;
	}
	expect(seen.histories).toBeGreaterThan(5_000);
	expect(seen.proven).toBeGreaterThan(0);
	expect(seen.acceptedBehindTheRun).toBeGreaterThan(0);
}, 120_000);

it("the run ends before a row that is missing or does not authenticate", async () => {
	const rows = [0, 1, 2, 3].map((sequence) => signedRow(sequence, 0, false));
	const runOf = async (kept: readonly Commit[], through: number | null = null): Promise<unknown> =>
		(await scanOwnFences(storeOf(kept), scope)).unsettledRun(through);
	expect(await runOf(rows)).toMatchObject({ epoch: 0, through: 3 });
	expect(await runOf(rows, 1)).toMatchObject({ epoch: 0, through: 3 });
	expect(await runOf(rows.filter((_, sequence) => sequence !== 2))).toMatchObject({ epoch: 0, through: 1 });
	expect(await runOf(rows.slice(1))).toBeUndefined();
	// Row 2 claims the run's epoch, but its author never signed that.
	const claimed = signedRow(2, 1, false) as Commit & { envelope: { digest: Uint8Array; signature: Uint8Array } };
	const { canonicalPreimageBytes } = (
		signedRow(2, 0, false) as typeof claimed & { envelope: { canonicalPreimageBytes: Uint8Array } }
	).envelope;
	const envelope = { ...claimed.envelope, canonicalPreimageBytes };
	const record = { authorSequence: 2, envelope, scope };
	const forged = { authorSequence: 2, envelope, issuedRecord: record, outboxEntry: record };
	expect(await runOf([rows[0], rows[1], forged, rows[3]])).toMatchObject({ epoch: 0, through: 1 });
});
