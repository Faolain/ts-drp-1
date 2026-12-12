import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
	createCreatorCloseAuthenticationReplay,
	CREATOR_CLOSE_AUTHENTICATION_REPLAY_LIMITS,
} from "../src/internal/creator-close-authentication-replay.js";

// Track 49 seal source reuse: the close-scoped authentication replay. A later acquisition of the same close
// takes an earlier acquisition's opener result only for an identical input: bytes compared in full against a
// private copy, scalars equal, genuine capabilities the same object. Anything else is a miss and the opener
// runs. The opener here is a deterministic pure function of a source closure (its rows' exact bytes) and a
// nominal trust, counted per call; the nominal registry is a write-once WeakSet like the real ones.

const genuine = new WeakSet<object>();
function mintTrust(epoch: number): object {
	const trust = Object.freeze({ objectId: "creator:x", currentEpoch: epoch, currentAnchorDigest: "a".repeat(64) });
	genuine.add(trust);
	return trust;
}
const nominal = (value: object): boolean => genuine.has(value);

function sourceRows(seed: number): {
	candidates: { ref: { digest: string; byteLength: number }; bytes: Uint8Array }[];
} {
	const candidates = [0, 1, 2].map((index) => {
		const bytes = Uint8Array.from({ length: 48 }, (_, offset) => (seed * 31 + index * 7 + offset) & 0xff);
		return { ref: { digest: createHash("sha256").update(bytes).digest("hex"), byteLength: bytes.byteLength }, bytes };
	});
	return { candidates };
}

/** A pure opener: authenticates the rows against the trust; mints a fresh successor trust on success. */
function createOpener(): {
	open(input: {
		trust: object;
		closure: ReturnType<typeof sourceRows>;
	}):
		| Readonly<{ ok: false; reason: "SOURCE_INVALID" }>
		| Readonly<{ ok: true; trust: object; derived: Uint8Array<ArrayBuffer> }>;
	calls(): number;
} {
	let calls = 0;
	const open = (input: {
		trust: object;
		closure: ReturnType<typeof sourceRows>;
	}):
		| Readonly<{ ok: false; reason: "SOURCE_INVALID" }>
		| Readonly<{ ok: true; trust: object; derived: Uint8Array<ArrayBuffer> }> => {
		calls++;
		const valid =
			nominal(input.trust) &&
			input.closure.candidates.every(
				(candidate) => createHash("sha256").update(candidate.bytes).digest("hex") === candidate.ref.digest
			);
		if (!valid) return Object.freeze({ ok: false as const, reason: "SOURCE_INVALID" });
		return Object.freeze({
			ok: true as const,
			trust: mintTrust(7),
			derived: Uint8Array.from(input.closure.candidates[0].bytes),
		});
	};
	return { open, calls: (): number => calls };
}

describe("creator close authentication replay", () => {
	it("replays an unchanged source's opener in the later acquisition: one authentication, same capability, private bytes", () => {
		const replay = createCreatorCloseAuthenticationReplay(nominal);
		const opener = createOpener();
		const trust = mintTrust(6);
		const first = replay.begin("recovery role transfer:5");
		const original = first.open("recovery-source-trust", opener.open, { trust, closure: sourceRows(1) });
		first.end(true);
		const second = replay.begin("recovery role transfer:5");
		const replayed = second.open("recovery-source-trust", opener.open, { trust, closure: sourceRows(1) });
		second.end(true);
		expect(opener.calls()).toBe(1);
		expect(replayed).toEqual(original);
		expect(replayed).not.toBe(original);
		expect(Object.isFrozen(replayed)).toBe(true);
		if (!original.ok || !replayed.ok) throw new Error("unexpected refusal");
		expect(replayed.trust).toBe(original.trust);
		expect(replayed.derived).not.toBe(original.derived);
		// The handed-out bytes are a copy: changing them reaches neither the record nor the next handout.
		original.derived.fill(0);
		replayed.derived.fill(1);
		const third = replay.begin("recovery role transfer:5");
		const again = third.open("recovery-source-trust", opener.open, { trust, closure: sourceRows(1) });
		third.end(true);
		expect(opener.calls()).toBe(1);
		expect(again.ok && again.derived).toEqual(sourceRows(1).candidates[0].bytes);
	});

	it("a source row mutated between the two acquisitions is a miss and is authenticated afresh", () => {
		const replay = createCreatorCloseAuthenticationReplay(nominal);
		const opener = createOpener();
		const trust = mintTrust(6);
		const rows = sourceRows(2);
		const first = replay.begin("recovery role transfer:5");
		const before = first.open("recovery-source-trust", opener.open, { trust, closure: rows });
		first.end(true);
		expect(before.ok).toBe(true);
		// One byte of one stored row changes (its reference is unchanged): the same caller objects, mutated in place.
		rows.candidates[1].bytes[17] ^= 0x01;
		const second = replay.begin("recovery role transfer:5");
		const after = second.open("recovery-source-trust", opener.open, { trust, closure: rows });
		second.end(true);
		expect(opener.calls()).toBe(2);
		expect(after).toEqual({ ok: false, reason: "SOURCE_INVALID" });
	});

	it("misses for an equal-looking but different capability, another opener, another lane, and after a failure or the close", () => {
		const opener = createOpener();
		const trust = mintTrust(6);
		const run = (setup: (replay: ReturnType<typeof createCreatorCloseAuthenticationReplay>) => void): void => {
			const replay = createCreatorCloseAuthenticationReplay(nominal);
			const first = replay.begin("recovery role transfer:5");
			first.open("recovery-source-trust", opener.open, { trust, closure: sourceRows(3) });
			first.end(true);
			setup(replay);
		};
		const calls = opener.calls();
		run((replay) => {
			const second = replay.begin("recovery role transfer:5");
			second.open("recovery-source-trust", opener.open, { trust: mintTrust(6), closure: sourceRows(3) });
			second.end(true);
		});
		run((replay) => {
			const second = replay.begin("recovery role transfer:5");
			second.open("checkpoint-trust", opener.open, { trust, closure: sourceRows(3) });
			second.end(true);
		});
		run((replay) => {
			const second = replay.begin("promotion:5");
			second.open("recovery-source-trust", opener.open, { trust, closure: sourceRows(3) });
			second.end(true);
		});
		run((replay) => {
			const failed = replay.begin("recovery role transfer:5");
			failed.end(false);
			const second = replay.begin("recovery role transfer:5");
			second.open("recovery-source-trust", opener.open, { trust, closure: sourceRows(3) });
			second.end(true);
		});
		run((replay) => {
			replay.dispose();
			const second = replay.begin("recovery role transfer:5");
			second.open("recovery-source-trust", opener.open, { trust, closure: sourceRows(3) });
			second.end(true);
		});
		// Each scenario: one authentication in the first acquisition and a fresh one in the second.
		expect(opener.calls() - calls).toBe(10);
	});

	it("hands out per occurrence, never across a different count, and runs inputs it cannot compare", () => {
		const replay = createCreatorCloseAuthenticationReplay(nominal);
		const opener = createOpener();
		const trust = mintTrust(6);
		const first = replay.begin("recovery role transfer:5");
		const a = first.open("recovery-source-trust", opener.open, { trust, closure: sourceRows(4) });
		const b = first.open("recovery-source-trust", opener.open, { trust, closure: sourceRows(4) });
		first.end(true);
		expect(a.ok && b.ok && a.trust !== b.trust).toBe(true);
		const second = replay.begin("recovery role transfer:5");
		const a2 = second.open("recovery-source-trust", opener.open, { trust, closure: sourceRows(4) });
		const b2 = second.open("recovery-source-trust", opener.open, { trust, closure: sourceRows(4) });
		const c2 = second.open("recovery-source-trust", opener.open, { trust, closure: sourceRows(4) });
		second.end(true);
		expect(opener.calls()).toBe(3);
		expect(a2.ok && a.ok && a2.trust === a.trust).toBe(true);
		expect(b2.ok && b.ok && b2.trust === b.trust).toBe(true);
		expect(c2.ok && a.ok && b.ok && c2.trust !== a.trust && c2.trust !== b.trust).toBe(true);
		// A class instance or an accessor is not plain data: the opener runs.
		class Rows {
			readonly candidates = sourceRows(4).candidates;
		}
		const third = replay.begin("recovery role transfer:5");
		third.open("recovery-source-trust", opener.open, { trust, closure: new Rows() });
		const accessor = {
			get candidates(): { ref: { digest: string; byteLength: number }; bytes: Uint8Array }[] {
				return sourceRows(4).candidates;
			},
		};
		third.open("recovery-source-trust", opener.open, { trust, closure: accessor });
		third.end(true);
		expect(opener.calls()).toBe(5);
	});

	it("an opener taking a charging custody runs and charges on every acquisition; only its pure inner opener is answered", () => {
		const replay = createCreatorCloseAuthenticationReplay(nominal);
		const opener = createOpener();
		const trust = mintTrust(6);
		let charged = 0,
			outerRuns = 0;
		const custody = {
			charge: (bytes: Uint8Array): boolean => {
				charged += bytes.byteLength;
				return true;
			},
		};
		const acquire = ():
			| Readonly<{ ok: false; reason: "SOURCE_INVALID" }>
			| Readonly<{ ok: true; trust: object; derived: Uint8Array<ArrayBuffer> }>
			| undefined => {
			const session = replay.begin("recovery role transfer:5");
			const outer = (input: {
				custody: typeof custody;
				closure: ReturnType<typeof sourceRows>;
			}):
				| Readonly<{ ok: false; reason: "SOURCE_INVALID" }>
				| Readonly<{ ok: true; trust: object; derived: Uint8Array<ArrayBuffer> }>
				| undefined => {
				outerRuns++;
				for (const candidate of input.closure.candidates) if (!input.custody.charge(candidate.bytes)) return undefined;
				return session.open("inner-checkpoint-trust", opener.open, { trust, closure: input.closure });
			};
			const result = session.open("readback-job", outer, { custody, closure: sourceRows(6) });
			session.end(true);
			return result;
		};
		const first = acquire(),
			second = acquire();
		expect([outerRuns, charged, opener.calls()]).toEqual([2, 2 * 3 * 48, 1]);
		expect(second).toEqual(first);
		expect(second?.ok && first?.ok && second.trust === first.trust).toBe(true);
	});

	it("an overlapping acquisition runs every opener itself and the replay stays bounded", () => {
		const replay = createCreatorCloseAuthenticationReplay(nominal);
		const opener = createOpener();
		const trust = mintTrust(6);
		const first = replay.begin("recovery role transfer:5");
		first.open("recovery-source-trust", opener.open, { trust, closure: sourceRows(5) });
		first.end(true);
		const second = replay.begin("recovery role transfer:5");
		const overlapping = replay.begin("recovery role transfer:5");
		overlapping.open("recovery-source-trust", opener.open, { trust, closure: sourceRows(5) });
		overlapping.end(true);
		second.open("recovery-source-trust", opener.open, { trust, closure: sourceRows(5) });
		second.end(true);
		expect(opener.calls()).toBe(2);
		expect(CREATOR_CLOSE_AUTHENTICATION_REPLAY_LIMITS.maxRecords).toBeLessThanOrEqual(256);
	});

	it("randomized: a later acquisition is answered without the opener exactly when its input is identical", () => {
		let seed = 11;
		const random = (n: number): number => {
			seed = (seed * 1103515245 + 12345) % 2 ** 31;
			return seed % n;
		};
		const trusts = [mintTrust(1), mintTrust(2)];
		for (let round = 0; round < 400; round++) {
			const replay = createCreatorCloseAuthenticationReplay(nominal);
			const opener = createOpener();
			const left = { trust: trusts[random(2)], closure: sourceRows(random(3)) };
			const right = { trust: trusts[random(2)], closure: sourceRows(random(3)) };
			if (random(2) === 0) right.closure.candidates[random(3)].bytes[random(48)] ^= 1 << random(8);
			const first = replay.begin("lane");
			const expected = opener.open(right);
			const calls = opener.calls();
			first.open("opener", opener.open, left);
			first.end(true);
			const second = replay.begin("lane");
			const answered = second.open("opener", opener.open, right);
			second.end(true);
			const identical =
				left.trust === right.trust &&
				left.closure.candidates.every(
					(candidate, index) =>
						Buffer.compare(candidate.bytes, right.closure.candidates[index].bytes) === 0 &&
						candidate.ref.digest === right.closure.candidates[index].ref.digest
				);
			expect(opener.calls() - calls).toBe(identical ? 1 : 2);
			expect(answered.ok).toBe(expected.ok);
			if (answered.ok && expected.ok) expect(answered.derived).toEqual(expected.derived);
		}
	});
});
