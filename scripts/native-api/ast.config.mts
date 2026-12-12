import { createRequire } from "node:module";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "../..");
const classic = createRequire(resolve(root, "package.json")).resolve("typescript");
const native = resolve(import.meta.dirname, "ast-adapter.mts");

export default {
	root,
	test: {
		fileParallelism: false,
		workspace: [classic, native].map((replacement) => ({
			root,
			resolve: { alias: [{ find: /^typescript$/, replacement }] },
			test: {
				setupFiles: replacement === native ? [native] : [],
				name: replacement === classic ? "classic" : "native",
				include: [
					"packages/ephemeral/tests/aoi-delta-e4-01-red.test.ts",
					"packages/canonical/tests/phase-0a-contract.test.ts",
					"packages/network/tests/unreliable-webrtc-e3-01-red.test.ts",
					"tests/cold-discovery-room-callsite.test.ts",
					"packages/node/tests/t3-predecessor-custody-before-admission.test.ts",
				],
			},
		})),
	},
};
