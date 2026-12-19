import { expect, test, vi } from "vitest";
import { DRPNetworkNode } from "../src/node.js";

const runtime = vi.hoisted(() => ({ isBrowser: true, isWebWorker: false }));
vi.mock("wherearewe", async (original) => ({
	...(await original<typeof import("wherearewe")>()),
	get isBrowser() {
		return runtime.isBrowser;
	},
	get isWebWorker() {
		return runtime.isWebWorker;
	},
}));

const install = vi.hoisted(() =>
	vi.fn((_config: object) => {
		throw new Error("captured mesh options");
	})
);
vi.mock("@libp2p/gossipsub", async (original) => ({
	...(await original<typeof import("@libp2p/gossipsub")>()),
	gossipsub: install,
}));

async function config(node: DRPNetworkNode): Promise<object> {
	await expect(node.start()).rejects.toThrow("captured mesh options");
	return install.mock.calls.at(-1)![0];
}

test("installs the bounded browser and worker mesh and preserves relay, seed and Node settings", async () => {
	const mesh = { D: 4, Dlo: 3, Dhi: 6, Dout: 2, Dlazy: 4, Dscore: 2 };
	expect(await config(new DRPNetworkNode({}))).toMatchObject(mesh);
	expect(await config(new DRPNetworkNode({ seed: true }))).toMatchObject({ D: 0, Dlo: 0, Dhi: 0, Dout: 0 });
	expect(await config(new DRPNetworkNode({ relay_service: { enabled: true } }))).not.toHaveProperty("D");
	runtime.isBrowser = false;
	runtime.isWebWorker = true;
	expect(await config(new DRPNetworkNode({}))).toMatchObject(mesh);
	runtime.isWebWorker = false;
	expect(await config(new DRPNetworkNode({}))).not.toHaveProperty("D");
});
