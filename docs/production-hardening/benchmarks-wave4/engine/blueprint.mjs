import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
const {BlueprintStateMachine}=await import(resolve('packages/compaction/dist/src/blueprint-fold.js'))
const {prepareBlueprintAdmission,prepareBlueprintRuntime}=await import(resolve('packages/protocol-v3/dist/src/public.js'))
const {encodeCanonical,hashDomain}=await import(resolve('packages/canonical/dist/src/index.js'))
const hex=bytes=>Buffer.from(bytes).toString('hex')
const canonicalBlueprintPackageBytes=encodeCanonical(JSON.parse(readFileSync('tests/fixtures/phase-4a-v3/blueprint-package.json')))
const expectedBlueprintDigest=hex(hashDomain('ts-drp/blueprint-admission/v3',canonicalBlueprintPackageBytes))
const preparedBlueprintAdmission=prepareBlueprintAdmission({canonicalBlueprintPackageBytes,expectedBlueprintDigest})
const preparedBlueprintRuntime=await prepareBlueprintRuntime({canonicalBlueprintPackageBytes,expectedBlueprintDigest,preparedBlueprintAdmission,exactArtifactBytes:new Uint8Array(readFileSync('tests/fixtures/phase-4a-v3/application-blueprint.mjs'))})
const exactCanonicalInitialStateBytes=encodeCanonical({map:{},set:[],total:1})
const expectedInitialStateDigest=hex(hashDomain('ts-drp/state/v3',exactCanonicalInitialStateBytes))
export const base=new BlueprintStateMachine({exactCanonicalInitialStateBytes,expectedInitialStateDigest,expectedBlueprintDigest,preparedBlueprintRuntime})
