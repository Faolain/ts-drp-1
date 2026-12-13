import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, test } from "vitest";

import { anchorMaterial } from "../../../tests/fixtures/journal-anchor-read/material.js";
import { createNodeV3RoomStorageHost } from "../src/v3-room-host.js";

// Durability E, decision row 200 (approved by the owner 2026-12-04 (durability E; B and D under standing
// rule #28)). RED: the room host's live journal runs its native transactions on the JS thread, so a commit
// (and its fsync) or a native lock wait blocks the event loop. Only public package surfaces are used, so
// this file runs unchanged on the base (cand/int7-c8), where both tests fail, and on the slice, where the
// journal lives in the durable worker. Model: packages/storage-node/formal/durable-off-thread.qnt.

const directories: string[] = [];
afterAll(async () => {
	for (const directory of directories) await rm(directory, { recursive: true, force: true });
});
const material = anchorMaterial(0);
const append = (
	sequence: number
): Readonly<{
	scope: typeof material.scope;
	sourceKind: "local-issued";
	author: string;
	authorSequence: number;
	vertexDigest: string;
}> => ({
	scope: material.scope,
	sourceKind: "local-issued" as const,
	author: "creator",
	authorSequence: sequence,
	vertexDigest: sequence.toString(16).padStart(64, "0"),
});
async function roomJournal(label: string): Promise<{
	journal: Awaited<ReturnType<ReturnType<typeof createNodeV3RoomStorageHost>["openJournal"]>>;
	file: string;
}> {
	const root = await mkdtemp(join(tmpdir(), `ts-drp-durable-red-${label}-`));
	directories.push(root);
	const host = createNodeV3RoomStorageHost({ directory: root, initialization: () => "create" });
	const journal = await host.openJournal("room");
	const installed = await journal.installGenesis(material.install);
	if (!installed.ok) throw new Error(`fixture refused: ${JSON.stringify(installed)}`);
	// The host's private filesystem address of the journal file.
	const file = `${join(
		root,
		`${createHash("sha256")
			.update(JSON.stringify(["journal", "room"]))
			.digest("hex")}.sqlite`
	)}.drp-live-journal-v1.sqlite`;
	return { journal, file };
}
function committedRows(filename: string): number {
	const raw = new DatabaseSync(filename, { readOnly: true });
	try {
		return Number((raw.prepare("SELECT count(*) AS n FROM accepted_entries").get() as { n: number }).n);
	} finally {
		raw.close();
	}
}

describe("RED (row 200): the room host's journal never runs a native transaction on the JS thread", () => {
	test("an append has not committed when the call returns (the commit runs elsewhere); it has once it resolves", async () => {
		const { journal, file } = await roomJournal("visibility");
		expect(committedRows(file)).toBe(0);
		const appended = journal.appendAccepted(append(0));
		// Inline, BEGIN..COMMIT (and its fsync) already ran inside this call, on this thread.
		expect(committedRows(file), "rows committed synchronously inside the call").toBe(0);
		expect(await appended).toMatchObject({ ok: true, journalSequence: 0 });
		expect(committedRows(file), "resolved means committed").toBe(1);
		await journal.close();
	});

	test("another process holding the journal's writer lock does not stall this thread's timers", async () => {
		const { journal, file } = await roomJournal("lock");
		// A second process holds the native writer for 400 ms (busy_timeout is 1000 ms, so the append waits
		// it out). Inline, SQLite's busy handler sleeps the JS thread for the whole wait.
		const holder = spawn(
			process.execPath,
			[
				"--no-warnings",
				"-e",
				`const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync(process.argv[1]);d.exec("BEGIN IMMEDIATE");process.stdout.write("held\\n");const t=Date.now();while(Date.now()-t<400){}d.exec("ROLLBACK");d.close();`,
				file,
			],
			{ stdio: ["ignore", "pipe", "inherit"] }
		);
		await new Promise<void>((resolve, reject) => {
			holder.stdout.once("data", () => resolve());
			holder.once("error", reject);
		});
		const gaps: number[] = [];
		let last = performance.now();
		const timer = setInterval(() => {
			const now = performance.now();
			gaps.push(now - last);
			last = now;
		}, 5);
		const started = performance.now();
		const result = await journal.appendAccepted(append(0));
		const elapsed = performance.now() - started;
		clearInterval(timer);
		await new Promise<void>((resolve) => (holder.exitCode !== null ? resolve() : holder.once("exit", () => resolve())));
		expect(result).toMatchObject({ ok: true });
		expect(elapsed, "the append waited for the other process's writer").toBeGreaterThanOrEqual(200);
		expect(gaps.length, "timer ticks while the append waited").toBeGreaterThanOrEqual(20);
		expect(Math.max(...gaps), "largest timer gap (ms) while the append waited on the native lock").toBeLessThan(100);
		await journal.close();
	});
});
