import type { V3RoomSuccessorOffer } from "@ts-drp/example-v3-room";
import { describe, expect, it, vi } from "vitest";

import { announceArenaSuccessor } from "./rollover";

const offer = Object.freeze({
	exactCanonicalCommitQcBytes: new Uint8Array([1]),
	exactCanonicalCutValueBytes: new Uint8Array([2]),
	exactCanonicalSnapshotManifestBytes: new Uint8Array([3]),
	exactCanonicalTrustStateRecordBytes: new Uint8Array([4]),
}) satisfies V3RoomSuccessorOffer;

describe("manual Arena rollover", () => {
	it("publishes the serving once before adoption finishes and joins the tail", async () => {
		const tail = Promise.withResolvers<undefined>();
		const published = Promise.withResolvers<undefined>();
		const publish = vi.fn(() => {
			published.resolve(undefined);
			return Promise.resolve();
		});
		const exportCreatorSuccessor = vi.fn(() => Promise.resolve(offer));
		const done = vi.fn();
		const task = announceArenaSuccessor(
			{
				adoptCreatorSuccessor(options) {
					options?.onServing?.(offer);
					return tail.promise;
				},
				exportCreatorSuccessor,
			},
			{ publish },
			7
		).then(done);
		await published.promise;
		expect(done).not.toHaveBeenCalled();
		expect(publish).toHaveBeenCalledWith(offer, 7);
		tail.resolve(undefined);
		await task;
		expect(exportCreatorSuccessor).not.toHaveBeenCalled();
		expect(publish).toHaveBeenCalledTimes(1);
	});

	it("exports after adoption if no serving was offered", async () => {
		const calls: string[] = [];
		await announceArenaSuccessor(
			{
				adoptCreatorSuccessor() {
					calls.push("adopt");
					return Promise.resolve();
				},
				exportCreatorSuccessor() {
					calls.push("export");
					return Promise.resolve(offer);
				},
			},
			{
				publish() {
					calls.push("publish");
					return Promise.resolve();
				},
			},
			1
		);
		expect(calls).toEqual(["adopt", "export", "publish"]);
	});

	it("keeps a failed publication joined to adoption", async () => {
		const tail = Promise.withResolvers<undefined>();
		const sent = Promise.withResolvers<undefined>();
		const failed = vi.fn();
		const task = announceArenaSuccessor(
			{
				adoptCreatorSuccessor(options) {
					options?.onServing?.(offer);
					return tail.promise;
				},
				exportCreatorSuccessor() {
					return Promise.resolve(offer);
				},
			},
			{
				publish() {
					sent.resolve(undefined);
					return Promise.reject(new Error("publication failed"));
				},
			},
			3
		).catch(failed);
		await sent.promise;
		expect(failed).not.toHaveBeenCalled();
		tail.resolve(undefined);
		await task;
		expect(failed).toHaveBeenCalledWith(new Error("publication failed"));
	});
});
