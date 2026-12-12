import path from "node:path";
import { existsSync } from "node:fs";
import { defineConfig, type UserConfig } from "vite";
import tsconfigPaths from "vite-tsconfig-paths";

import { DurationShardSequencer } from "./scripts/vitest-shard-sequencer.mjs";

const __dirname = import.meta.dirname;
// The Test Packages workflow runs this suite as a matrix of shards: each job sets TEST_SHARD=<index>/<count>
// and writes a blob report that carries its test results and its part of the coverage. The workflow's coverage
// job merges every shard's blob (`vitest --merge-reports`) and checks the whole-suite coverage threshold once,
// as a single run did. Unset, the suite runs whole with Vitest's default reporters. A shard leaves out the
// long-test files (scripts/vitest-shard-weights.json `longFiles`), which the Long Tests workflow runs instead.
// Inside a test worker (VITEST_WORKER_ID is set) TEST_SHARD is ignored: a test that spawns its own
// `vitest run <file>` inherits the variable, and must not run as a shard of itself or write over this shard's blob.
const testShard = process.env.VITEST_WORKER_ID === undefined ? process.env.TEST_SHARD || undefined : undefined;
const shardReporters = ["default", "blob", ...(process.env.GITHUB_ACTIONS === "true" ? ["github-actions"] : [])];

const config = defineConfig({
	plugins: [
		{
			name: "current-native-source-routing",
			enforce: "pre",
			resolveId(id: string, importer?: string) {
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
			"@ts-drp/validation/message": path.resolve(__dirname, "packages/validation/src/schemas/message.ts"),
			"@ts-drp/validation/errors": path.resolve(__dirname, "packages/validation/src/errors.ts"),
			"@ts-drp/validation": path.resolve(__dirname, "packages/validation/src/index.ts"),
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
			"packages/compaction/tests/order-exhaustive.test.ts",
			"packages/node/tests/anti-entropy.test.ts",
			"packages/node/tests/applied-vertex-lookup.test.ts",
			"packages/node/tests/async-drp.test.ts",
			"packages/node/tests/async-observer-containment-0q-c-red.test.ts",
			"packages/node/tests/attestation-budget.test.ts",
			"packages/node/tests/authenticated-boundary-corrective-b1-b4-red.test.ts",
			"packages/node/tests/authenticated-commit-packaging-1o-g-corrective-red.test.ts",
			"packages/node/tests/authenticated-commit-rejected-handler-1o-g-corrective-red.test.ts",
			"packages/node/tests/authenticated-object-ingress-1e-red.test.ts",
			"packages/node/tests/authn-residuals.test.ts",
			"packages/node/tests/browser/fixtures/blueprint-fold.page.ts",
			"packages/node/tests/compact-history-observer-1i-b-red.test.ts",
			"packages/node/tests/concrete-execution-capability-1e-red.test.ts",
			"packages/node/tests/connect-object-genesis.test.ts",
			"packages/node/tests/core-heads-sync-1n-b-red.test.ts",
			"packages/node/tests/custom-id-permissioned-default-1l-red.test.ts",
			"packages/node/tests/fetch-state-amplification.test.ts",
			"packages/node/tests/fetch-state-miss.test.ts",
			"packages/node/tests/fetch-state-serialized-seam-1d-i-red.test.ts",
			"packages/node/tests/finality-sync-retention-0k-a.test.ts",
			"packages/node/tests/handler-missing-object.test.ts",
			"packages/node/tests/handlers.test.ts",
			"packages/node/tests/helpers/compact-history-scale-1i-b.ts",
			"packages/node/tests/helpers/observer-mode-scale.ts",
			"packages/node/tests/initial-sync.test.ts",
			"packages/node/tests/interval-discovery.test.ts",
			"packages/node/tests/invalid-vertex-budget-1k-red.test.ts",
			"packages/node/tests/node-object-finality-config.test.ts",
			"packages/node/tests/node.bench.ts",
			"packages/node/tests/node.test.ts",
			"packages/node/tests/object-store.test.ts",
			"packages/node/tests/permissioned-default-1l-red.test.ts",
			"packages/node/tests/permissionless-acl-auth.test.ts",
			"packages/node/tests/post-commit-publication-0q-b2-red.test.ts",
			"packages/node/tests/proptest/multi-node-convergence.test.ts",
			"packages/node/tests/proptest/spawn.ts",
			"packages/node/tests/proptest/spawn-scaling.test.ts",
			"packages/node/tests/rejected-boundary-consumers-0q-b3-red.test.ts",
			"packages/node/tests/sync-aggregate-acceptance-1n-d-red.test.ts",
			"packages/node/tests/sync-aggregate-egress-entitlement-1o-b-red.test.ts",
			"packages/node/tests/sync-bounded-codec-state-1n-c-red.test.ts",
			"packages/node/tests/sync-branch-cut-retention-1o-e-red.test.ts",
			"packages/node/tests/sync-clock-pending-provenance-1n-a-red.test.ts",
			"packages/node/tests/sync-exact-retained-hash-ingress-1o-d-red.test.ts",
			"packages/node/tests/sync-ledger-resource-governance-1o-a-red.test.ts",
			"packages/node/tests/sync-lockup/e2e-lockup.test.ts",
			"packages/node/tests/sync-lockup/queue-lockup.test.ts",
			"packages/node/tests/sync-lockup/sync-livelock.test.ts",
			"packages/node/tests/sync-no-progress-corrective-1n-a-red.test.ts",
			"packages/node/tests/sync-pair-capacity-1o-f-ii-red.test.ts",
			"packages/node/tests/sync-peerless-negotiated-egress-1n-c-red.test.ts",
			"packages/node/tests/sync-perf-contract.test.ts",
			"packages/node/tests/sync-productive-peer-fairness-1o-g-red.test.ts",
			"packages/node/tests/sync-reciprocity-attempt-neutrality-1n-b-red.test.ts",
			"packages/node/tests/sync-recovery.test.ts",
			"packages/node/tests/sync-request-attempt-lifecycle-1n-b-red.test.ts",
			"packages/node/tests/sync-retry-owner-provenance-1n-d-i-red.test.ts",
			"packages/node/tests/sync-state-heap-recharacterization-1o-f-ii-red.test.ts",
			"packages/node/tests/sync-state-retention-1o-c-red.test.ts",
			"packages/node/tests/sync-unmanaged-restore-1n-d-i-red.test.ts",
			"packages/node/tests/update-batch-cap.test.ts",
			"packages/node/tests/utils.test.ts",
			"packages/node/tests/validation.test.ts",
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
