import { existsSync } from "node:fs";
import path from "node:path";
import { defineConfig, type UserConfig } from "vite";
import tsconfigPaths from "vite-tsconfig-paths";

import { DurationShardSequencer, StaleWeightReporter } from "./scripts/vitest-shard-sequencer.mjs";

const __dirname = import.meta.dirname;
// The Test Packages workflow runs this suite as a matrix of shards: each job sets TEST_SHARD=<index>/<count>
// and writes a blob report that carries its test results and its part of the coverage. The workflow's coverage
// job merges every shard's blob (`vitest --merge-reports`) and checks the whole-suite coverage threshold once,
// as a single run did. Unset, the suite runs whole with Vitest's default reporters. A shard leaves out the
// long-test files (scripts/vitest-shard-weights.json `longFiles`), which the Long Tests workflow runs instead.
// Inside a test worker (VITEST_WORKER_ID is set) TEST_SHARD is ignored: a test that spawns its own
// `vitest run <file>` inherits the variable, and must not run as a shard of itself or write over this shard's blob.
const testShard = process.env.VITEST_WORKER_ID === undefined ? process.env.TEST_SHARD || undefined : undefined;
const shardReporters = [
	"default",
	"blob",
	...(process.env.GITHUB_ACTIONS === "true" ? ["github-actions", new StaleWeightReporter()] : []),
];

const config = defineConfig({
	plugins: [
		{
			name: "current-native-source-routing",
			enforce: "pre",
			resolveId(id: string, importer?: string): string | undefined {
				if (!importer || !id.startsWith(".") || !id.endsWith(".js")) return;
				const source = path.resolve(path.dirname(importer), id.slice(0, -3) + ".ts");
				if (source.startsWith(__dirname + "/") && existsSync(source)) return source;
			},
		},
		tsconfigPaths({
			// Frozen evidence is not a current TypeScript project. Preserve it, but
			// do not crawl its intentionally partial historical configurations.
			skip: (directory) => path.basename(directory) === ".logs",
		}),
	],
	resolve: {
		alias: {
			"@ts-drp/protocol-v3/internal/owned-signing-request": path.resolve(
				__dirname,
				"packages/protocol-v3/src/internal/owned-signing-request.ts"
			),
			"@ts-drp/protocol-v3/internal/creator-source-expiry": path.resolve(
				__dirname,
				"packages/protocol-v3/src/internal/creator-source-expiry.ts"
			),
			"@ts-drp/storage/snapshot-transfer": path.resolve(__dirname, "packages/storage/src/snapshot-transfer.ts"),
			"@ts-drp/network/snapshot-transfer": path.resolve(__dirname, "packages/network/src/snapshot-transfer.ts"),
			// A string alias also matches subpaths, so each one must come before the package root.
			"@ts-drp/example-v3-room/shutdown": path.resolve(__dirname, "examples/v3-room/src/shutdown.ts"),
			"@ts-drp/example-v3-room/worker-observation": path.resolve(
				__dirname,
				"examples/v3-room/src/worker-observation.ts"
			),
			"@ts-drp/example-v3-room": path.resolve(__dirname, "examples/v3-room/src/index.ts"),
			"@ts-drp/protocol-v3/internal/creator-forward-promotion": path.resolve(
				__dirname,
				"packages/protocol-v3/src/internal/creator-forward-promotion.ts"
			),
			"@ts-drp/protocol-v3/internal/received-vertex-authentication": path.resolve(
				__dirname,
				"packages/protocol-v3/src/internal/received-vertex-authentication.ts"
			),
			"@ts-drp/protocol-v3/creator-author-issuance-frontiers": path.resolve(
				__dirname,
				"packages/protocol-v3/src/creator-author-issuance-frontiers.ts"
			),
			"@ts-drp/protocol-v3/settlement-profile": path.resolve(
				__dirname,
				"packages/protocol-v3/src/settlement-profile.ts"
			),
			"@ts-drp/protocol-v3/room-parameters": path.resolve(__dirname, "packages/protocol-v3/src/room-parameters.ts"),
			"@ts-drp/control-plane/creator-trust-checkpoint-advance": path.resolve(
				__dirname,
				"packages/control-plane/src/creator-trust-checkpoint-advance.ts"
			),
			"@ts-drp/keychain/rotation": path.resolve(__dirname, "packages/keychain/src/rotation.ts"),
			"@ts-drp/keychain/internal/browser-seal": path.resolve(__dirname, "packages/keychain/src/browser-seal-port.ts"),
			"@ts-drp/keychain/finality": path.resolve(__dirname, "packages/keychain/src/finality.ts"),
			"@ts-drp/keychain": path.resolve(__dirname, "packages/keychain/src/index.ts"),
			"@ts-drp/network/seal": path.resolve(__dirname, "packages/network/src/seal.ts"),
			"@ts-drp/node/creator-close": path.resolve(__dirname, "packages/node/src/creator-close.ts"),
			"@ts-drp/node/multisigner-close": path.resolve(__dirname, "packages/node/src/multisigner-close.ts"),
			"@ts-drp/node/cooperative-work": path.resolve(__dirname, "packages/node/src/internal/cooperative-work.ts"),
			"@ts-drp/node/creator-adoption": path.resolve(__dirname, "packages/node/src/creator-adoption.ts"),
			"@ts-drp/node/creator-adoption-activate": path.resolve(
				__dirname,
				"packages/node/src/creator-adoption-activate.ts"
			),
			"@ts-drp/node/creator-adoption-recover": path.resolve(__dirname, "packages/node/src/creator-adoption-recover.ts"),
			"@ts-drp/node/internal/creator-adoption-recover": path.resolve(
				__dirname,
				"packages/node/src/internal/creator-adoption-recover.ts"
			),
			"@ts-drp/node/creator-adoption-stage": path.resolve(__dirname, "packages/node/src/creator-adoption-stage.ts"),
			"@ts-drp/node/snapshot-transfer": path.resolve(__dirname, "packages/node/src/snapshot-transfer.ts"),
			"@ts-drp/node/creator-seal": path.resolve(__dirname, "packages/node/src/creator-seal.ts"),
			"@ts-drp/node/v3-live": path.resolve(__dirname, "packages/node/src/v3-live.ts"),
			"@ts-drp/node/v3-room": path.resolve(__dirname, "packages/node/src/v3-room.ts"),
			"@ts-drp/node/v3-room-host": path.resolve(__dirname, "packages/node/src/v3-room-host.ts"),
			"@ts-drp/node/applications/canvas": path.resolve(__dirname, "packages/node/src/applications/canvas.ts"),
			"@ts-drp/node/rpc/v3-daemon": path.resolve(__dirname, "packages/node/src/rpc/v3-daemon.ts"),
			"@ts-drp/seal/creator": path.resolve(__dirname, "packages/seal/src/creator.ts"),
			"@ts-drp/sharding/authority-chain": path.resolve(__dirname, "packages/sharding/src/authority-chain.ts"),
			"@ts-drp/sharding": path.resolve(__dirname, "packages/sharding/src/index.ts"),
			"@ts-drp/seal/internal/creator-close-intent": path.resolve(
				__dirname,
				"packages/seal/src/internal/creator-close-intent.ts"
			),
			"@ts-drp/storage-browser/seal-evidence": path.resolve(__dirname, "packages/storage-browser/src/seal-evidence.ts"),
			"@ts-drp/protocol-v3/internal/creator-anchor-signing-request": path.resolve(
				__dirname,
				"packages/protocol-v3/src/internal/creator-anchor-signing-request.ts"
			),
			"@ts-drp/protocol-v3/internal/creator-issuance-retirement-signing-request": path.resolve(
				__dirname,
				"packages/protocol-v3/src/internal/creator-issuance-retirement-signing-request.ts"
			),
			"@ts-drp/protocol-v3/internal/seal-signing-request": path.resolve(
				__dirname,
				"packages/protocol-v3/src/internal/seal-signing-request.ts"
			),
			"@ts-drp/protocol-v3/internal/seal-authority-identity": path.resolve(
				__dirname,
				"packages/protocol-v3/src/internal/seal-authority-identity.ts"
			),
			"@ts-drp/protocol-v3/creator-checkpoint": path.resolve(
				__dirname,
				"packages/protocol-v3/src/creator-checkpoint.ts"
			),
			"@ts-drp/protocol-v3/creator-close": path.resolve(__dirname, "packages/protocol-v3/src/creator-close.ts"),
			"@ts-drp/protocol-v3/creator-issuance-retirement": path.resolve(
				__dirname,
				"packages/protocol-v3/src/creator-issuance-retirement.ts"
			),
			"@ts-drp/protocol-v3/seal": path.resolve(__dirname, "packages/protocol-v3/src/seal.ts"),
			"@ts-drp/storage-browser/seal-vote": path.resolve(__dirname, "packages/storage-browser/src/seal-vote.ts"),
			"@ts-drp/storage-browser/seal-signing": path.resolve(__dirname, "packages/storage-browser/src/seal-signing.ts"),
			"@ts-drp/seal/internal/storage-port": path.resolve(__dirname, "packages/seal/src/storage-port.ts"),
			"@ts-drp/seal/pacemaker": path.resolve(__dirname, "packages/seal/src/pacemaker.ts"),
			"@ts-drp/seal": path.resolve(__dirname, "packages/seal/src/index.ts"),
			"@ts-drp/test-utils/shadow-comparison": path.resolve(__dirname, "packages/test-utils/src/shadow-comparison.ts"),
			"@ts-drp/test-utils/shadow-runner": path.resolve(__dirname, "packages/test-utils/src/shadow-runner.ts"),
			"@ts-drp/test-utils/shadow-telemetry": path.resolve(__dirname, "packages/test-utils/src/shadow-telemetry.ts"),
			"@ts-drp/canonical/domain-hash-stream": path.resolve(__dirname, "packages/canonical/src/domain-hash-stream.ts"),
			"@ts-drp/compaction/blueprint-fold": path.resolve(__dirname, "packages/compaction/src/blueprint-fold.ts"),
			"@ts-drp/compaction/blueprint-snapshot": path.resolve(__dirname, "packages/compaction/src/blueprint-snapshot.ts"),
			"@ts-drp/compaction/snapshot-stream": path.resolve(__dirname, "packages/compaction/src/snapshot-stream.ts"),
			"@ts-drp/protocol-v3/author-authorization": path.resolve(
				__dirname,
				"packages/protocol-v3/src/author-authorization.ts"
			),
			"@ts-drp/protocol-v3/blueprint-application": path.resolve(
				__dirname,
				"packages/protocol-v3/src/blueprint-application.ts"
			),
			"@ts-drp/protocol-v3/latched-acl": path.resolve(__dirname, "packages/protocol-v3/src/latched-acl.ts"),
			"@ts-drp/protocol-v3/snapshot-transfer": path.resolve(__dirname, "packages/protocol-v3/src/snapshot-transfer.ts"),
			"@ts-drp/protocol-v3/instrumentation": path.resolve(__dirname, "packages/protocol-v3/src/instrumentation.ts"),
			"@ts-drp/protocol-v3/registry/registry-v1.json": path.resolve(
				__dirname,
				"packages/protocol-v3/registry/registry-v1.json"
			),
			"@ts-drp/protocol-v3": path.resolve(__dirname, "packages/protocol-v3/src/public.ts"),
			"@ts-drp/routing-node/constants": path.resolve(__dirname, "packages/routing-node/src/constants.ts"),
			"@ts-drp/control-plane/creator-trust-advance": path.resolve(
				__dirname,
				"packages/control-plane/src/creator-trust-advance.ts"
			),
			"@ts-drp/control-plane": path.resolve(__dirname, "packages/control-plane/src/index.ts"),
			"@ts-drp/errors": path.resolve(__dirname, "packages/errors/src/index.ts"),
			"@ts-drp/membership": path.resolve(__dirname, "packages/membership/src/index.ts"),
			"@ts-drp/network": path.resolve(__dirname, "packages/network/src/index.ts"),
			"@ts-drp/relay-policy": path.resolve(__dirname, "packages/relay-policy/src/index.ts"),
			"@ts-drp/rendezvous": path.resolve(__dirname, "packages/rendezvous/src/index.ts"),
			"@ts-drp/routing-browser": path.resolve(__dirname, "packages/routing-browser/src/index.ts"),
			"@ts-drp/routing-node": path.resolve(__dirname, "packages/routing-node/src/index.ts"),
			"@ts-drp/test-utils": path.resolve(__dirname, "packages/test-utils/src/index.ts"),
			"@ts-drp/utils/serialization/equality": path.resolve(__dirname, "packages/utils/src/serialization/equality.ts"),
			"@ts-drp/utils/serialization": path.resolve(__dirname, "packages/utils/src/serialization/index.ts"),
		},
	},
	test: {
		// Compiled `.js` beside a `.ts` would run instead of it inside bundled fixtures.
		globalSetup: ["./scripts/check-shadowed-sources.mjs"],
		shard: testShard,
		reporters: testShard === undefined ? [] : shardReporters,
		// Shards are packed by measured file duration, and every run starts its longest files first.
		sequence: { sequencer: DurationShardSequencer },
		// `docs/` carries vendored review bundles that ship their own `node:test`
		// suites. Vitest cannot run them, and globbing them turns the repo suite red
		// for reasons unrelated to `packages/`.
		exclude: [
			"**/node_modules",
			"**/.logs/**",
			"**/e2e",
			"**/dist",
			"**/conformance/**",
			"**/.stryker-tmp/**",
			"docs/**",
			// `node:test` suites: Vitest finds no suite in them; the Node Test Files workflow runs them with `node --test`.
			"tests/forward-promotion-authority-red.test.mts",
			"tests/forward-promotion-capture-regression.test.mts",
			"tests/signed-anchor-close-regression-browser.test.mts",
			"tests/signed-anchor-close-regression-node.test.mts",
			// The unimplemented D110c redesign expects a RED result. Its opt-in
			// workspace and verification instructions live in specs/current-registry-governance.
			"tests/protocol-v3-current-registry-contract-d110c-red.test.ts",
			// Historical tests exercise activation owners retired by slice 6d.
			// The originals remain recoverable; current/mixed controls stay active.
			"packages/object/tests/**",
			"packages/node/tests/async-drp.test.ts",
			"packages/node/tests/browser/fixtures/blueprint-fold.page.ts",
			"packages/node/tests/fetch-state-miss.test.ts",
			"packages/node/tests/handler-missing-object.test.ts",
			"packages/node/tests/sync-perf-contract.test.ts",
			"packages/node/tests/sync-state-heap-recharacterization-1o-f-ii-red.test.ts",
			"packages/node/tests/update-batch-cap.test.ts",
			"tests/protocol-v3-independent-reference-vectors-n1prime-c.test.ts",
		],
		coverage: {
			enabled: true,
			reporter: ["text", "lcov", "json-summary", "json"],
			include: ["packages/**/*.{ts,tsx}"],
			exclude: ["**/node_modules/**", "**/__tests__/**", "**/tests/**", "**/proto/**", "**/dist/**", "**/version.ts"],
			thresholds: { lines: 70 },
			// One shard's coverage is only part of the suite's: the merge run checks the threshold above.
			...(testShard === undefined ? {} : { thresholds: {} }),
		},
		testTimeout: 10000,
	} as NonNullable<UserConfig["test"]> & { shard?: string },
});

export const workspaceAliases = Object.freeze({ ...(config.resolve?.alias as Record<string, string>) });

export default config;
