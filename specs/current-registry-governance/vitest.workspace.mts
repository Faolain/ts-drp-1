import { defineWorkspace } from "vitest/config";

// Run the proposed D110c contract in isolation. Most of its cases require
// the prospective governance evaluator described in this directory.
export default defineWorkspace([
	{
		test: { include: ["tests/protocol-v3-current-registry-contract-d110c-red.test.ts"] },
	},
]);
