import { afterEach, expect, it } from "vitest";

import {
	type AppKind,
	closeLongRooms,
	type EpochRecord,
	type RecipientMode,
	runLongRoom,
} from "./fixtures/canvas-chat-lull/node-long-room.js";

// Track 50: pool turnover off the rollover path in continued play
// (docs/realtime-latency/tracks/50-turnover-off-close/DESIGN.md).
//
// Grid continued play (app mode, 30 epochs) turned the recovery pool over inside 12 to 18 of 30
// creator closes, 2.2 to 3.8 s each, and twice queued a seal about 7.5 s behind the creator's
// lull. A turnover leaves 5 AHE generations and every close adds 2, so one lull buys exactly
// one clean close: the turnover stays off the close only with one lull per close (the
// per-epoch scheduled lull the shipped browser binding turns on). A seal the rollover policy
// requests while that lull runs is admitted behind the whole lull in the lifecycle FIFO,
// including the passes and the readiness capture it does not need.
//
// Driven on the default Node SQLite host with each shipped composition, unmodified, through
// genuine seal, adoption, export, install and both roles' lulls (tests/fixtures/canvas-chat-lull/).
// Counted from the creator's proof events: "creator-close-inline-turnover" (a close turned the
// pool over inside itself) and "recovery-pool-lull-step" (a lull boundary started, and whether a
// close admitted there would be clean).

const EPOCHS = 10;
// From here the bounded pool is mature: the first maintained lull ran (epoch 4 at the latest on
// every composition here), and every later close would otherwise reach the close's own capacity
// or scope trigger. Earlier epochs are reported, not asserted.
const MATURE_FROM = 5;

afterEach(async () => {
	expect(await closeLongRooms()).toEqual([]);
}, 300_000);

const inlineTurnovers = (record: EpochRecord): number =>
	record.windows.seal.kinds["creator-close-inline-turnover"] ?? 0;

const summaryOf = (epochs: readonly EpochRecord[]): string =>
	JSON.stringify(
		epochs.map((record) => ({
			epoch: record.epoch,
			lull: record.lulls.creator,
			inline: inlineTurnovers(record),
			sealRetirement: record.windows.seal.retirementSelections,
			lullRetirement: record.windows.lull.retirementSelections,
			seal: Math.round(record.latency.seal),
			lullMs: Math.round(record.latency.creatorLull),
			...(record.sealRace === undefined ? {} : { race: record.sealRace }),
		}))
	);

it.each<[AppKind, RecipientMode]>([
	["canvas", "receive-only"],
	["chat", "writer"],
])(
	"the shipped %s creator (with a %s recipient) lulling once per close runs no pool turnover inside a close",
	async (app, recipient) => {
		const run = await runLongRoom({
			app,
			host: "node",
			recipient,
			bound: "shipped",
			epochs: EPOCHS,
			moves: 2,
			lullMoves: 0,
		});
		const summary = summaryOf(run.epochs);
		console.log("CREATOR_LULL_PER_CLOSE", app, summary);
		expect(run.epochs, summary).toHaveLength(EPOCHS);
		// Not vacuous: the lulls maintain the pool on every mature epoch.
		const maintained = run.epochs.filter(
			(record) => record.epoch >= MATURE_FROM && record.lulls.creator === "maintained"
		);
		expect(maintained.length, summary).toBeGreaterThanOrEqual(EPOCHS - MATURE_FROM);
		expect(
			run.epochs
				.filter((record) => record.epoch >= MATURE_FROM && inlineTurnovers(record) !== 0)
				.map((record) => record.epoch),
			`closes that turned the pool over inline: ${summary}`
		).toEqual([]);
	},
	1_800_000
);

it("a seal requested inside the creator's lull waits for no lull boundary its close does not need", async () => {
	// The continued-play race: the explicit maintenance step runs after every second rollover and
	// the policy's next rollover arrives while the creator's lull still runs. The seal is
	// requested from the lull's first retirement selection, so a pass is in flight.
	const run = await runLongRoom({
		app: "canvas",
		host: "node",
		recipient: "receive-only",
		bound: "shipped",
		epochs: EPOCHS,
		moves: 2,
		lullMoves: 0,
		lullEvery: 2,
		lullRacesSeal: true,
	});
	const summary = summaryOf(run.epochs);
	console.log("CREATOR_LULL_SEAL_RACE", summary);
	expect(run.epochs, summary).toHaveLength(EPOCHS);
	// Not vacuous: on mature epochs the racing lull had entered a retirement pass and was still
	// running when the seal was requested.
	const raced = run.epochs.filter(
		(record) =>
			record.epoch >= MATURE_FROM &&
			record.sealRace !== undefined &&
			record.sealRace.entered &&
			record.sealRace.pendingAtRequest
	);
	expect(raced.length, summary).toBeGreaterThanOrEqual(2);
	// The bounded slice: the seal waits for the step in flight and for the passes that make its
	// close clean, never for a lull boundary that starts once its close is already clean.
	expect(
		raced
			.filter((record) => record.sealRace?.cleanStepsAfterRequest !== 0)
			.map((record) => ({ epoch: record.epoch, steps: record.sealRace?.cleanStepKinds })),
		`seals that waited behind lull work their close did not need: ${summary}`
	).toEqual([]);
	// And the close it waited for turns nothing over, nor does the next one.
	expect(
		raced
			.filter((record) => record.sealRace?.sealInlineTurnovers !== 0 || record.sealRace.sealSelections !== 0)
			.map((record) => record.epoch),
		`raced seals that turned the pool over inline: ${summary}`
	).toEqual([]);
	expect(
		raced
			.map((record) => run.epochs.find((next) => next.epoch === record.epoch + 1))
			.filter((next): next is EpochRecord => next !== undefined && inlineTurnovers(next) !== 0)
			.map((next) => next.epoch),
		`closes after a raced lull that turned the pool over inline: ${summary}`
	).toEqual([]);
}, 1_800_000);
