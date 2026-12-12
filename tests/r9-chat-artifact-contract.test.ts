/* eslint-disable @typescript-eslint/explicit-function-return-type -- Native prepared-runtime fixture inference is retained. */
import { openTrustedBlueprintCatalog } from "@ts-drp/blueprint-catalog";
import { encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { prepareBlueprintAdmission, prepareBlueprintRuntime } from "@ts-drp/protocol-v3";
import { applyPreparedBlueprintOperation } from "@ts-drp/protocol-v3/blueprint-application";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

import { shippingChatCatalogDirectory } from "./fixtures/native-catalog.js";
import { shippingChatGenesis } from "./fixtures/shipping-chat-admission.js";
import {
	captureShippingChatCapacityState,
	restoreShippingChatCapacityState,
	shippingChatCapacityStateBytes,
} from "../examples/chat/src/v3-chat-capacity.js";

// Compiler/runtime component only. A syntax build's placeholder receipt is NOT
// trusted catalog material or native shipping-room acceptance.
const alice = "a".repeat(64),
	bob = "b".repeat(64);
const genesis = restoreShippingChatCapacityState(shippingChatGenesis([alice, bob]).exactCanonicalGenesisStateBytes);
const send = (id = "immutable-1", text = "棋 ♟ café", displayTimeMs = 1791662400000) => ({
	action: "message",
	clientOperationId: id,
	displayTimeMs,
	text,
});
let runtime: Awaited<ReturnType<typeof prepareBlueprintRuntime>>;
let blueprintDigest: string;
const directories = new Set<string>();
afterAll(() => {
	for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});
function compilerOutput() {
	const directory = process.env.SHIPPING_CHAT_BUNDLE_DIR;
	if (directory !== undefined) {
		return {
			canonicalBlueprintPackageBytes: new Uint8Array(readFileSync(join(directory, "package.bin"))),
			exactArtifactBytes: new Uint8Array(readFileSync(join(directory, "artifact.mjs"))),
		};
	}
	const catalog = openTrustedBlueprintCatalog({ catalogDirectory: shippingChatCatalogDirectory(directories) });
	const [digest] = catalog.blueprintDigests;
	if (digest === undefined || catalog.blueprintDigests.length !== 1) throw new TypeError("expected v3 Chat catalog");
	return catalog.resolve(digest);
}
beforeAll(async () => {
	const { canonicalBlueprintPackageBytes: packageBytes, exactArtifactBytes } = compilerOutput();
	blueprintDigest = Buffer.from(hashDomain("ts-drp/blueprint-admission/v3", packageBytes)).toString("hex");
	const admission = prepareBlueprintAdmission({
		canonicalBlueprintPackageBytes: packageBytes,
		expectedBlueprintDigest: blueprintDigest,
	});
	runtime = await prepareBlueprintRuntime({
		preparedBlueprintAdmission: admission,
		canonicalBlueprintPackageBytes: packageBytes,
		expectedBlueprintDigest: blueprintDigest,
		exactArtifactBytes,
	});
});
const apply = (state: unknown, operation = send(), author = alice) =>
	applyPreparedBlueprintOperation({
		expectedBlueprintDigest: blueprintDigest,
		preparedBlueprintRuntime: runtime,
		state,
		operation,
		executionContext: { author },
	});

it("compiled reducer derives sender solely from authenticated execution context and retains signed time/text", () => {
	const result = apply(genesis);
	expect(result.state).toEqual({
		...genesis,
		messages: [{ author: alice, clientOperationId: "immutable-1", displayTimeMs: 1791662400000, text: "棋 ♟ café" }],
	});
	expect(() => apply(genesis, { ...send(), author: bob } as ReturnType<typeof send>)).toThrow();
	expect(() => apply(genesis, send(), "transport-peer-is-not-an-author")).toThrow();
});
it("compiled exact retry preserves one effect before and after exact snapshot restoration", () => {
	const first = apply(genesis).state;
	const retry = apply(first).state;
	expect(shippingChatCapacityStateBytes(retry)).toEqual(shippingChatCapacityStateBytes(first));
	const snapshot = restoreShippingChatCapacityState(shippingChatCapacityStateBytes(first));
	expect(shippingChatCapacityStateBytes(apply(snapshot).state)).toEqual(shippingChatCapacityStateBytes(first));
	expect(captureShippingChatCapacityState(apply(snapshot, send("independent-2")).state).messages).toHaveLength(2);
});
it("compiled conflicting time/text refuses without modifying complete source state", () => {
	const first = apply(genesis).state;
	const exact = shippingChatCapacityStateBytes(first);
	expect(() => apply(first, send("immutable-1", "altered"))).toThrow();
	expect(() => apply(first, send("immutable-1", "棋 ♟ café", 1791662400001))).toThrow();
	expect(shippingChatCapacityStateBytes(first)).toEqual(exact);
});
it("identical sends by distinct authenticated authors remain distinct and order permutations have identical complete state bytes", () => {
	const forward = apply(apply(genesis).state, send(), bob).state;
	const reverse = apply(apply(genesis, send(), bob).state).state;
	expect(captureShippingChatCapacityState(forward).messages).toHaveLength(2);
	expect(encodeCanonical(forward)).toEqual(encodeCanonical(reverse));
});
it("compiled application batch preserves sender/time and exact duplicate effect semantics", () => {
	const operation = {
		action: "applicationBatch",
		batch: {
			version: 1,
			entries: [
				{ logicalTime: 1, operation: send() },
				{ logicalTime: 2, operation: send() },
			],
		},
	};
	const result = applyPreparedBlueprintOperation({
		expectedBlueprintDigest: blueprintDigest,
		preparedBlueprintRuntime: runtime,
		state: genesis,
		operation,
		executionContext: { author: bob },
	});
	expect(result.state).toEqual({
		...genesis,
		messages: [{ author: bob, clientOperationId: "immutable-1", displayTimeMs: 1791662400000, text: "棋 ♟ café" }],
	});
	expect(result.output).toHaveLength(2);
});
