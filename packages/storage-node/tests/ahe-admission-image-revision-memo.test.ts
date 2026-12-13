import {
	type AheDurableStore,
	digestBlob,
	type ExpectedHead,
	type GenerationId,
	parseGenerationId,
	parseStorageObjectId,
	type StorageObjectId,
} from "@ts-drp/storage";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";

import { createSqliteAheDurableStore } from "../src/index.js";

// Delta program OQ2 (formal/revision-proven-read-memo.qnt). Every creator quote reads the AHE retirement
// admission image once. The image changes only when the AHE file does (adoption, retirement, a control write),
// never with an ordinary move, yet before OQ2 each read loaded the control row, the head and the whole admission
// census, which grows with the retained generations (0.4 ms per move at epoch 0, 1.2-1.8 ms at mature epochs).
// The bar: a move's admission image read executes no row statement when the AHE file is unchanged, flat across
// epochs; any change reads again and the answer is always the committed image.
//
// Counted: native statement executions (StatementSync all/get/iterate/run) other than the connection revision
// read itself.

type Method = "all" | "get" | "iterate" | "run";
const METHODS: readonly Method[] = ["all", "get", "iterate", "run"];

interface Counter {
	count(): number;
	stop(): void;
}

function counter(): Counter {
	const prototype = StatementSync.prototype as unknown as Record<Method, (...args: unknown[]) => unknown>;
	const originals = new Map<Method, (...args: unknown[]) => unknown>(METHODS.map((name) => [name, prototype[name]]));
	let executed = 0;
	for (const [name, original] of originals) {
		prototype[name] = function (this: StatementSync, ...args: unknown[]): unknown {
			if (!this.sourceSQL.includes("pragma_data_version")) executed++;
			return Reflect.apply(original, this, args);
		};
	}
	return {
		count: (): number => executed,
		stop(): void {
			for (const [name, original] of originals) prototype[name] = original;
		},
	};
}

interface AdmissionReader {
	readRetirementAdmissionImage(
		objectId: StorageObjectId
	): Promise<Readonly<{ ok: true; value: unknown }> | Readonly<{ ok: false; reason: string }>>;
}
type Store = AheDurableStore & AdmissionReader;

const directories: string[] = [];
const stores: Store[] = [];
afterEach(async () => {
	for (const store of stores.splice(0)) await store.close();
	for (const selected of directories.splice(0)) rmSync(selected, { force: true, recursive: true });
});

function must<T>(result: Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; reason?: unknown }>): T {
	if (!result.ok) throw new TypeError(`admission image fixture failed: ${String(result.reason)}`);
	return result.value;
}

const OBJECT = must(parseStorageObjectId(`admission-memo:${"a".repeat(32)}`));
const generation = (letter: string): GenerationId => must(parseGenerationId(letter.repeat(64)));

function open(filename: string): Store {
	const store = createSqliteAheDurableStore({ filename }) as Store;
	stores.push(store);
	return store;
}

function file(): string {
	const selected = mkdtempSync(join(tmpdir(), "ts-drp-ahe-admission-memo-"));
	directories.push(selected);
	return join(selected, "store.sqlite");
}

async function adopt(store: AheDurableStore, generationId: GenerationId, head: ExpectedHead): Promise<ExpectedHead> {
	const payload = new TextEncoder().encode(`payload:${generationId}`);
	const digest = must(digestBlob(payload));
	must(
		await store.beginGeneration({
			baseExpectedHead: head,
			closure: [{ byteLength: payload.byteLength, digest }],
			generationId,
			objectId: OBJECT,
		})
	);
	must(await store.putCachedBlob({ bytes: payload, digest, generationId, objectId: OBJECT }));
	must(await store.promoteReference({ digest, generationId, objectId: OBJECT }));
	must(await store.completeGeneration({ generationId, objectId: OBJECT }));
	return must(await store.swapHead({ expectedHead: head, generationId, objectId: OBJECT })).head;
}

const image = async (store: Store): Promise<string> =>
	JSON.stringify(must(await store.readRetirementAdmissionImage(OBJECT)));

it("a move's admission image read executes no row statement on an unchanged AHE file, flat across epochs", async () => {
	const store = open(file());
	let head: ExpectedHead = { kind: "none", objectId: OBJECT };
	const perEpoch: { epoch: number; firstRead: number; perMove: number }[] = [];
	let previous: string | undefined;
	for (const [epoch, letter] of ["a", "b", "c", "d"].entries()) {
		head = await adopt(store, generation(letter), head);
		const census = counter();
		let first: string, firstRead: number;
		const moves: number[] = [];
		try {
			first = await image(store);
			firstRead = census.count();
			for (let move = 0; move < 4; move++) {
				const before = census.count();
				expect(await image(store)).toBe(first);
				moves.push(census.count() - before);
			}
		} finally {
			census.stop();
		}
		expect(first).not.toBe(previous);
		previous = first;
		perEpoch.push({ epoch, firstRead, perMove: Math.max(...moves) });
	}
	console.info("AHE_ADMISSION_IMAGE_READS", JSON.stringify(perEpoch));
	for (const { firstRead } of perEpoch) expect(firstRead).toBeGreaterThan(0);
	expect(perEpoch.map(({ perMove }) => perMove)).toEqual([0, 0, 0, 0]);
});

it("any change reads again and the answer is the committed image", async () => {
	const filename = file();
	const store = open(filename);
	let head = await adopt(store, generation("a"), { kind: "none", objectId: OBJECT });
	const before = await image(store);
	// Another connection commits a stray (unreferenced) blob: the revision moves, the admission image does not.
	const stray = new TextEncoder().encode("stray blob");
	const raw = new DatabaseSync(filename);
	try {
		const inserted = raw.prepare("INSERT INTO blobs(digest,bytes) VALUES (?,?)").run(must(digestBlob(stray)), stray);
		expect(inserted.changes).toBe(1);
	} finally {
		raw.close();
	}
	const census = counter();
	let other: string;
	try {
		other = await image(store);
		expect(census.count()).toBeGreaterThan(0);
	} finally {
		census.stop();
	}
	expect(other).toBe(before);
	// An own commit changes the image.
	head = await adopt(store, generation("b"), head);
	const own = await image(store);
	expect(own).not.toBe(other);
	expect(head.kind).toBe("present");
	// A new connection to the same file reads the committed image.
	await store.close();
	stores.splice(stores.indexOf(store), 1);
	const reopened = open(filename);
	const census2 = counter();
	try {
		expect(await image(reopened)).toBe(own);
		expect(census2.count()).toBeGreaterThan(0);
	} finally {
		census2.stop();
	}
});
