import eslint from "@eslint/js";
import importPlugin from "eslint-plugin-import";
import jsdoc from "eslint-plugin-jsdoc";
import prettier from "eslint-plugin-prettier";
import unusedImports from "eslint-plugin-unused-imports";
import vitest from "eslint-plugin-vitest";
import globals from "globals";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { configs, parser as tsparser, plugin, config as tsLintConfig } from "typescript-eslint";

// emitArtifact in blueprint-toolchain adds the reducer exports from the sibling
// manifest after parsing. Check those references here, where ESLint sees only
// the authoring source. Unlisted helpers still have to be used in the source.
const reducerBindings = {
	meta: {
		type: "problem",
		schema: [],
		messages: { missing: "blueprint.json references missing reducer function '{{name}}'." },
	},
	create(context) {
		return {
			Program(node) {
				const manifest = join(dirname(context.physicalFilename), "blueprint.json");
				const { operations } = JSON.parse(readFileSync(manifest, "utf8"));
				const functions = new Set(
					node.body
						.filter((statement) => statement.type === "FunctionDeclaration")
						.flatMap((fn) => (fn.id ? [fn.id.name] : []))
				);
				for (const { reducerBinding: name } of operations) {
					if (!functions.has(name)) context.report({ node, messageId: "missing", data: { name } });
					else context.sourceCode.markVariableAsUsed(name, node);
				}
			},
		};
	},
};

const publicationBoundaryRules = {
	"no-restricted-globals": ["error", "structuredClone", "Buffer"],
	"no-restricted-properties": [
		"error",
		{ object: "JSON", property: "parse", message: "Serialization is outside publication." },
		{ object: "JSON", property: "stringify", message: "Serialization is outside publication." },
		{ object: "globalThis", property: "structuredClone", message: "Copies use the measured leaf." },
	],
	"no-restricted-syntax": [
		"error",
		{ selector: "ImportExpression", message: "Dynamic acquisition is forbidden in publication." },
		{
			selector: "CallExpression[callee.name=/^(eval|require|Function)$/]",
			message: "Dynamic acquisition is forbidden in publication.",
		},
	],
};

const trackP2aExactSourceFixtures = [
	"tests/fixtures/track-p2-a/date-controls/blueprint.ts",
	"tests/fixtures/track-p2-a/forward-counter/blueprint.ts",
	"tests/fixtures/track-p2-a/literal-controls/blueprint.ts",
	"tests/fixtures/track-p2-ab-operation-abi/blueprint.ts",
];
const trackP2aExactArtifactFixtures = [
	"tests/fixtures/track-p2-a/date-controls/artifact.mjs",
	"tests/fixtures/track-p2-a/forward-counter/artifact.mjs",
	"tests/fixtures/track-p2-ab-operation-abi/artifact.mjs",
];
const trackP2cExactSourceFixtures = [
	"tests/fixtures/track-p2-c/ambientBad.ts",
	"tests/fixtures/track-p2-c/intrinsicMutation.ts",
	"tests/fixtures/track-p2-c/moduleGlobalDrift.ts",
	"tests/fixtures/track-p2-c/noncanonicalIntermediate.ts",
	"tests/fixtures/track-p2-c/sparseIntermediate.ts",
	"tests/fixtures/track-p2-c/thenable.ts",
];
const trackP2cExactArtifactFixtures = [
	"tests/fixtures/track-p2-c/ambientBad.mjs",
	"tests/fixtures/track-p2-c/intrinsicMutation.mjs",
	"tests/fixtures/track-p2-c/moduleGlobalDrift.mjs",
	"tests/fixtures/track-p2-c/noncanonicalIntermediate.mjs",
	"tests/fixtures/track-p2-c/primary.mjs",
	"tests/fixtures/track-p2-c/sparseIntermediate.mjs",
	"tests/fixtures/track-p2-c/thenable.mjs",
];
const trackP2cHarnessFixtures = ["tests/fixtures/track-p2-c/child-preload.mjs"];
const trackP2eExactSourceFixtures = ["tests/fixtures/track-p2-e/message-register/blueprint.ts"];
const trackP2eExactArtifactFixtures = ["tests/fixtures/track-p2-e/message-register/artifact.mjs"];
const trackP2eHarnessFixtures = ["tests/fixtures/track-p2-e/build-synthetic-bundle.mjs"];
// Byte-pinned compiled blueprint artifacts and catalog-pinned authoring sources verified by
// tests/blueprint-runtime-profile-rebuild.test.ts and tests/phase-3h-chat-zone-migration-red.test.ts.
const pinnedBlueprintPrettierExclusions = [
	"examples/chat/capacity-blueprint/blueprint.ts",
	"examples/chat/shares-v6-blueprint/blueprint.ts",
	"examples/grid/blueprint/blueprint.ts",
	"packages/blueprints/blueprint/canvas/blueprint.ts",
];
// Plain-ESM Node test harness fixtures shadowed by sibling .d.mts files in tsconfig.eslint.json.
const siblingDtsShadowedMjsFixtures = [
	"packages/storage-node/tests/fixtures/phase-3a1b-p4-node-preload.mjs",
	"packages/storage-node/tests/fixtures/phase-3a1b-p4-node-sql-classifier.mjs",
];

/** @type {import("typescript-eslint").ConfigArray} */
const config = tsLintConfig(
	{
		ignores: [
			"**/.env",
			"**/.DS_Store",
			"**/.gitignore",
			"**/.prettierignore",
			"**/.vscode/*",
			"**/node_modules/*",
			"**/dist/*",
			"**/docs/*",
			"**/doc/*",
			"**/bundle/*",
			"**/coverage/*",
			"packages/protocol-v2/conformance/ahe-reference/**",
			// Gitignored historical agent logs (10k+ review/run artifacts, never product or test code).
			"**/.logs/**",
			// SHA-256 byte-pinned v1 snapshot-transfer fixtures (packages/storage-node/tests/snapshot-recovery-owner-red.test.ts).
			"packages/storage-browser/tests/fixtures/legacy-snapshot-transfer.mjs",
			"packages/storage-node/tests/fixtures/legacy-snapshot-transfer.mjs",
			"**/.network-spike-raw/*",
			"**/.tldr/*",
			"**/flamegraph.*",
			"**/tsconfig.tsbuildinfo",
			"**/benchmark-output.txt",
			"**/*.log",
			"**/*_pb.js",
			"**/*_pb.ts",
			"eslint.config.mjs",
		],
	},
	eslint.configs.recommended,
	configs.strict,
	importPlugin.flatConfigs.recommended,
	importPlugin.flatConfigs.typescript,
	jsdoc.configs["flat/recommended-typescript"],
	{
		settings: {
			"import/resolver": {
				typescript: {},
			},
		},
		plugins: {
			"@typescript-eslint": plugin,
			"prettier": prettier,
			"unused-imports": unusedImports,
			"vitest": vitest,
			jsdoc,
		},
		languageOptions: {
			parser: tsparser,
			parserOptions: {
				ecmaVersion: 2021,
				sourceType: "module",
				tsconfigRootDir: import.meta.dirname,
				// The lint program lists the lintable sources and leaves build outputs out (dist, coverage, ...):
				// the root tsconfig has no include, so its program also parsed every built dist file.
				project: "./tsconfig.eslint.json",
			},
			globals: {
				...globals.node,
				...globals.es2021,
			},
		},
		rules: {
			"prettier/prettier": ["error", { printWidth: 120 }],
			"@typescript-eslint/no-unused-vars": [
				"error",
				{
					args: "all",
					varsIgnorePattern: "_",
					argsIgnorePattern: "_",
					caughtErrors: "all",
					caughtErrorsIgnorePattern: "_",
				},
			],
			"@typescript-eslint/no-explicit-any": "error",
			"@typescript-eslint/explicit-module-boundary-types": "off",
			"@typescript-eslint/no-dynamic-delete": "off",
			"@typescript-eslint/no-inferrable-types": "off",
			"@typescript-eslint/no-floating-promises": "error",
			"@typescript-eslint/consistent-type-exports": "error",
			"@typescript-eslint/no-misused-promises": "error",
			"@typescript-eslint/explicit-function-return-type": "error",
			"@typescript-eslint/await-thenable": "error", // disallows awaiting a value that is not a "Thenable"
			"@typescript-eslint/return-await": ["error", "in-try-catch"], // require awaiting thenables returned from try/catch
			"@typescript-eslint/method-signature-style": ["error", "method"], // enforce method signature style
			// cf: the doc https://typescript-eslint.io/rules/require-await/ say to disable it
			"require-await": "off",
			"@typescript-eslint/require-await": "error",
			"@typescript-eslint/consistent-type-imports": [
				"error",
				{
					prefer: "type-imports",
					fixStyle: "inline-type-imports",
				},
			],
			"no-unused-vars": "off",
			"unused-imports/no-unused-imports": "error",
			"prefer-const": "error",
			"import/order": [
				"error",
				{
					"groups": [["builtin", "external", "internal"]],
					"newlines-between": "always",
					"alphabetize": {
						order: "asc",
						caseInsensitive: true,
					},
				},
			],
			"sort-imports": [
				"error",
				{
					ignoreCase: true,
					ignoreDeclarationSort: true, // Keep `import/order` sorting statements
					ignoreMemberSort: false, // Enforce sorting within named imports
					allowSeparatedGroups: true,
				},
			],
			"import/no-unresolved": ["error", { ignore: ["@libp2p/pubsub-peer-discovery"] }],
			"import/no-cycle": "error",
			"import/no-self-import": "error",
			"import/no-duplicates": "error",
			"import/no-named-default": "error",
			"import/no-webpack-loader-syntax": "error",
			"jsdoc/require-jsdoc": [
				"warn",
				{
					require: {
						ArrowFunctionExpression: true,
						ClassDeclaration: true,
						ClassExpression: true,
						FunctionDeclaration: true,
						FunctionExpression: true,
						MethodDefinition: true,
					},
					publicOnly: true,
				},
			],
		},
	},
	{
		files: ["packages/compaction/src/**/*.ts", "packages/protocol-v2/src/**/*.ts"],
		rules: {
			"no-restricted-globals": [
				"error",
				{
					name: "structuredClone",
					message: "Consensus state must use deepCloneCanonical.",
				},
				{
					name: "Buffer",
					message: "Consensus bytes must use Uint8Array and explicit-endian DataView operations.",
				},
			],
			"no-restricted-properties": [
				"error",
				{
					object: "globalThis",
					property: "structuredClone",
					message: "Consensus state must use deepCloneCanonical.",
				},
			],
		},
	},
	{
		files: ["packages/object/src/publication/publisher.ts"],
		rules: {
			...publicationBoundaryRules,
			"no-restricted-imports": [
				"error",
				{
					paths: [
						{ name: "es-toolkit", message: "Publication copies must use PublicationCapability." },
						{ name: "@msgpack/msgpack", message: "Publication equality must use PublicationCapability." },
						{ name: "node:v8", message: "Serialization is outside publication." },
						{ name: "@ts-drp/utils/serialization", message: "Decode-capable serialization is outside publication." },
						{
							name: "@ts-drp/utils/serialization/equality",
							message: "Publication equality must use PublicationCapability.",
						},
						{ name: "../state-materialize.js", message: "Publication may depend only on the sink-free state store." },
					],
				},
			],
		},
	},
	{
		files: ["packages/object/src/publication/copy-capability.ts", "packages/object/src/state-payload.ts"],
		rules: {
			...publicationBoundaryRules,
			"no-restricted-imports": [
				"error",
				{
					paths: [
						{ name: "@msgpack/msgpack", message: "The capability uses the encode-only equality export." },
						{ name: "node:v8", message: "The capability cannot acquire a round-trip codec." },
						{ name: "@ts-drp/utils", message: "The capability imports only the equality subpath." },
						{ name: "@ts-drp/utils/serialization", message: "Decode-capable serialization is outside publication." },
					],
				},
			],
		},
	},
	{
		files: ["packages/object/src/state-store.ts"],
		rules: {
			...publicationBoundaryRules,
			"no-restricted-imports": [
				"error",
				{
					paths: [
						{ name: "es-toolkit", message: "The publication store does not copy values." },
						{ name: "@msgpack/msgpack", message: "The publication store does not serialize values." },
						{ name: "node:v8", message: "The publication store does not serialize values." },
						{ name: "@ts-drp/utils", message: "The publication store has no utility runtime dependency." },
						{ name: "@ts-drp/utils/serialization", message: "Serialization is outside the store." },
						{
							name: "@ts-drp/utils/serialization/equality",
							message: "Equality belongs only in the capability.",
						},
					],
				},
			],
		},
	},
	{
		files: ["packages/utils/src/serialization/equality.ts"],
		rules: {
			...publicationBoundaryRules,
			"no-restricted-imports": [
				"error",
				{
					paths: [
						{ name: "es-toolkit", message: "Equality does not copy values." },
						{ name: "node:v8", message: "Equality is encode-only." },
						{ name: "@ts-drp/utils/serialization", message: "Equality cannot acquire decoding." },
						{
							name: "@msgpack/msgpack",
							importNames: ["decode"],
							message: "Equality is encode-only.",
						},
					],
				},
			],
		},
	},
	{
		files: ["tests/fixtures/phase-0j-a/**/*.{ts,mjs}"],
		rules: {
			"@typescript-eslint/explicit-function-return-type": "off",
			"jsdoc/require-jsdoc": "off",
		},
	},
	{
		files: [
			"examples/**/blueprint.ts",
			"packages/blueprints/blueprint/**/blueprint.ts",
			"tests/fixtures/r11-native-games/**/blueprint.ts",
		],
		plugins: { blueprint: { rules: { "reducer-bindings": reducerBindings } } },
		rules: { "blueprint/reducer-bindings": "error" },
	},
	{
		files: trackP2aExactSourceFixtures,
		rules: {
			"@typescript-eslint/no-unused-vars": "off",
		},
	},
	{
		files: trackP2aExactArtifactFixtures,
		rules: {
			"@typescript-eslint/explicit-function-return-type": "off",
			"prettier/prettier": "off",
		},
	},
	{
		files: trackP2cExactSourceFixtures,
		rules: {
			"@typescript-eslint/explicit-function-return-type": "off",
			"@typescript-eslint/no-unused-vars": "off",
		},
	},
	{
		files: trackP2cExactArtifactFixtures,
		rules: {
			"@typescript-eslint/explicit-function-return-type": "off",
			"prettier/prettier": "off",
		},
	},
	{
		files: trackP2cHarnessFixtures,
		rules: {
			"@typescript-eslint/explicit-function-return-type": "off",
		},
	},
	// The generated P2 artifact modules have no imports. Keep typed linting
	// for the CLI checks without rebuilding the entire workspace per artifact.
	{
		files: ["tests/fixtures/track-p2-*/**/artifact.mjs"],
		languageOptions: {
			parserOptions: {
				project: "./tsconfig.eslint-artifacts.json",
			},
		},
	},
	{
		files: trackP2eExactSourceFixtures,
		rules: {
			"@typescript-eslint/no-unused-vars": "off",
		},
	},
	{
		files: trackP2eExactArtifactFixtures,
		rules: {
			"@typescript-eslint/explicit-function-return-type": "off",
			"prettier/prettier": "off",
		},
	},
	{
		files: trackP2eHarnessFixtures,
		rules: {
			"@typescript-eslint/explicit-function-return-type": "off",
			"jsdoc/require-param": "off",
			"jsdoc/require-returns": "off",
		},
	},
	{
		files: ["tests/fixtures/track-p2-a/checkjs-bad-shape.js"],
		rules: {
			"jsdoc/check-tag-names": "off",
		},
	},
	{
		files: pinnedBlueprintPrettierExclusions,
		rules: {
			"prettier/prettier": "off",
		},
	},
	{
		files: siblingDtsShadowedMjsFixtures,
		...configs.disableTypeChecked,
	},
	{
		files: ["packages/storage-node/tests/fixtures/phase-3a1b-p4-node-sql-classifier.mjs"],
		rules: {
			"@typescript-eslint/explicit-function-return-type": "off",
		},
	},
	{
		files: ["examples/threejs-arena/**/*.{ts,tsx,mts,js,mjs}"],
		languageOptions: {
			parserOptions: {
				project: "./examples/threejs-arena/tsconfig.json",
			},
		},
	},
	{
		files: ["packages/protocol-v2/{src,tests}/**/*.{ts,tsx,mts}"],
		languageOptions: {
			parserOptions: {
				project: "./packages/protocol-v2/tsconfig.json",
			},
		},
	}
);

export default config;
