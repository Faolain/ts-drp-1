import { afterEach, expect, it } from "vitest";

import { closeLongRooms, runLongRoom } from "./fixtures/canvas-chat-lull/node-long-room.js";

// Delta program A1b (decision row 130, packages/node/formal/creator-ordinary-consumed-drain.qnt). A creator's
// ordinary quote (its own issue or an admitted Writer row) is sized incrementally from the prepared
// ordinary source; the full (cold) composition is for the epoch's fence and for what the ordinary path
// cannot size. Every continued step of the creator's split lull (row 118) ends with the readiness capture
// (row 122), and that capture sees the lull's journal drain complete but held. The first move after the
// step consumes the drain, and before row 130 the source then refused every later move in that step (it
// compared a draining journal for exact equality), so they composed cold, 3 of them per mature epoch.
//
// The bar: in a maintained lull epoch the creator composes once, for the fence; every other quote takes
// the ordinary path. The readiness capture per step is an interim (a full cold capture, about 100 ms; a
// delta capture is slice A1c). Reported per epoch: each lull move's acceptance time after its arrival
// (the first one separately), the lull's length and the process CPU time over it.

const EPOCHS = Number(process.env.LULL_BACKLOG_EPOCHS ?? 6);
const MATURE_FROM = 4;
// Observation only: the moves' arrival after the lull's retirement selection, per epoch (epoch % length).
const DELAYS = (process.env.LULL_BACKLOG_DELAYS ?? "")
	.split(",")
	.filter((value) => value !== "")
	.map(Number);

afterEach(async () => {
	Reflect.deleteProperty(globalThis, "__warmProofEvent");
	expect(await closeLongRooms()).toEqual([]);
}, 300_000);

type Quote = Readonly<{
	epoch: number;
	path: string;
	planEffect: string | null;
	received: boolean;
	ms: number;
}>;
type Capture = Readonly<{ epoch: number; step: string; ms: number; ok: boolean; prepared?: boolean }>;

it("a maintained lull epoch composes once, for the fence; the moves between its steps take the ordinary path", async () => {
	const quotes: Quote[] = [];
	const captures: Capture[] = [];
	Reflect.set(globalThis, "__warmProofEvent", (event: Readonly<Record<string, unknown>>) => {
		if (event.kind === "creator-issuance-quote") quotes.push(event as unknown as Quote);
		if (event.kind === "recovery-pool-lull-capture") captures.push(event as unknown as Capture);
	});
	const run = await runLongRoom({
		app: "chat",
		host: "node",
		recipient: "writer",
		bound: "shipped",
		epochs: EPOCHS,
		moves: 2,
		lullMoves: 2,
		lullLocalAfter: "delivery",
		...(DELAYS.length === 0 ? {} : { lullDeliveryDelaysMs: DELAYS }),
	});
	const perEpoch = [...new Set(quotes.map((quote) => quote.epoch))]
		.sort((a, b) => a - b)
		.map((epoch) => {
			const of = quotes.filter((quote) => quote.epoch === epoch);
			const cold = of.filter((quote) => quote.path === "cold" && quote.planEffect === null);
			const steps = captures.filter((capture) => capture.epoch === epoch && capture.step !== "between");
			const between = captures.filter((capture) => capture.epoch === epoch && capture.step === "between");
			const ingress = run.epochs.find((record) => record.epoch === epoch);
			const moves = ingress?.lullIngress?.acceptedMs ?? [];
			return {
				epoch,
				quotes: of.length,
				compositions: of.filter((quote) => quote.path === "cold").length,
				coldOrdinary: cold.length,
				quoteMs: Math.round(of.reduce((sum, quote) => sum + quote.ms, 0)),
				coldOrdinaryMs: Math.round(cold.reduce((sum, quote) => sum + quote.ms, 0)),
				captures: steps.length,
				captureMs: Math.round(steps.reduce((sum, capture) => sum + capture.ms, 0)),
				betweenMs: between.map((capture) => Math.round(capture.ms)),
				betweenPrepared: between.every((capture) => capture.ok && capture.prepared === true),
				// The moves' arrival after the lull's retirement selection (LULL_BACKLOG_DELAYS).
				delay: ingress?.lullIngress?.deliveryDelayMs ?? 0,
				// The moves arrived while the lull still ran (false: after it settled).
				duringLull: ingress?.lullIngress?.pendingAtDelivery ?? null,
				// Each lull move's acceptance after its arrival, in acceptance order (the first move first).
				moveMs: moves.map((ms) => Math.round(ms)),
				lullMs: Math.round(ingress?.latency.creatorLull ?? 0),
				lullCpuMs: ingress?.lullIngress?.lullCpuMs == null ? null : Math.round(ingress.lullIngress.lullCpuMs),
				lullSteps: ingress?.lullIngress?.lullStepsAfterDelivery ?? null,
			};
		});
	const lulls = run.epochs.map((record) => ({ epoch: record.epoch, lull: record.lulls.creator }));
	console.info("LULL_BACKLOG_QUOTES", JSON.stringify({ lulls, perEpoch }));
	expect(run.epochs).toHaveLength(EPOCHS);
	const mature = perEpoch.filter((record) => record.epoch >= MATURE_FROM);
	// Not vacuous: the mature epochs quote moves between lull steps.
	expect(mature.length).toBeGreaterThan(0);
	expect(mature.every((record) => record.quotes > 2)).toBe(true);
	expect(mature.map((record) => [record.epoch, record.coldOrdinary])).toEqual(
		mature.map((record) => [record.epoch, 0])
	);
	// Every capture between steps yields a prepared source.
	expect(mature.every((record) => record.betweenPrepared)).toBe(true);
}, 900_000);
