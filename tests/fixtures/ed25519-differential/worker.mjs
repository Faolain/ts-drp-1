/* eslint-disable @typescript-eslint/explicit-function-return-type, jsdoc/require-jsdoc, jsdoc/require-param, jsdoc/require-returns -- plain Node ESM evidence fixture (no TypeScript syntax); its shapes are checked by the differential test */
// One worker of the ts-drp-ed25519-acceptance-v2 differential: its share of the static vectors (index % workers), its
// share of the generated malleations, and its slice of the fuzz, all checked against the product wrapper, which it
// imports from source (Node strips the TypeScript types). Posts its tally.
import { parentPort, workerData } from "node:worker_threads";

import { check, newTally } from "./checks.mjs";
import {
	adversarialCase,
	edgeCases,
	fuzzCase,
	malleations,
	RFC8032,
	signInput,
	wycheproof,
	zip215,
} from "./corpus.mjs";

const { worker, workers, fuzzStart, fuzzCount, adversarialEvery, malleationKeys, productUrl, nobleUrl } = workerData;
const product = await import(productUrl);
const { ed25519 } = await import(nobleUrl);
const tally = newTally();
const statics = [...RFC8032, ...wycheproof(), ...signInput(), ...zip215(), ...edgeCases()];
for (let index = worker; index < statics.length; index += workers) check(tally, statics[index], ed25519, product);
for (const c of malleations(malleationKeys)) check(tally, c, ed25519, product);
for (let index = fuzzStart; index < fuzzStart + fuzzCount; index++)
	check(
		tally,
		index % adversarialEvery === adversarialEvery - 1 ? adversarialCase(index) : fuzzCase(index),
		ed25519,
		product
	);
parentPort.postMessage({ tally, nativeFastPath: product.ed25519NativeFastPathAvailable(), statics: statics.length });
