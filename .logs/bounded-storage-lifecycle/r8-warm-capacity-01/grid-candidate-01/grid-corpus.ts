import { ed25519 } from "@noble/curves/ed25519.js";
import { encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { BlueprintStateMachine } from "@ts-drp/compaction/blueprint-fold";
import { prepareBlueprintAdmission, prepareBlueprintRuntime } from "@ts-drp/protocol-v3";
import { createV3ZoneApplication } from "../../../../examples/grid/src/v3-zone.js";

// The exact deterministic key and ordinary payload corpus used by the genuine
// Grid endurance fixture. This module owns harness inputs, never native facts.
export const GRID_MEMBERS = 64;
export function gridSeed(index: number): Uint8Array {
  if (!Number.isSafeInteger(index) || index < 0 || index >= GRID_MEMBERS) throw new TypeError("Grid index invalid");
  const seed = new Uint8Array(32);
  seed[0] = 121;
  seed[1] = index + 1;
  return seed;
}
export function gridCorpus(peerPrefix: string) {
  const members = Object.freeze(Array.from({ length: GRID_MEMBERS }, (_, order) => Object.freeze({
    author: Buffer.from(ed25519.getPublicKey(gridSeed(order))).toString("hex"),
    order,
    peerId: `${peerPrefix}-${order}`,
  })));
  return Object.freeze({ members, application: createV3ZoneApplication(members, members[0]!.peerId, members[0]!.author) });
}
export function gridOperation(index: number, epoch: number) {
  gridSeed(index);
  if (!Number.isSafeInteger(epoch) || epoch < 0) throw new TypeError("Grid epoch invalid");
  return Object.freeze({ action: "placeBlock", id: `writer-${String(index).padStart(2, "0")}`, kind: "stone", x: epoch, y: index });
}

export type CapacityWorkload = Readonly<{
  operationsPerEpoch: number;
  idCharacters: number;
  initialBlocks: number;
  mix: "updates" | "growth" | "mixed";
  payloadIsolation?: "paired-updates";
  proofOverflowStress?: "foreign-current-census-v1" | "foreign-current-census-domain-v1";
}>;
export function capacityWorkload(raw?: string): CapacityWorkload {
  const input = raw === undefined ? { operationsPerEpoch: 4, idCharacters: 24, initialBlocks: 4, mix: "updates" } : JSON.parse(raw);
  if (input === null || typeof input !== "object"
    || !["idCharacters,initialBlocks,mix,operationsPerEpoch", "idCharacters,initialBlocks,mix,operationsPerEpoch,payloadIsolation", "idCharacters,initialBlocks,mix,operationsPerEpoch,proofOverflowStress"].includes(Object.keys(input).sort().join())
    || !Number.isSafeInteger(input.operationsPerEpoch) || input.operationsPerEpoch < 4 || input.operationsPerEpoch > 8192
    || !Number.isSafeInteger(input.idCharacters) || input.idCharacters < 24 || input.idCharacters > 1024
    || !Number.isSafeInteger(input.initialBlocks) || input.initialBlocks < 4 || input.initialBlocks > 1024
    || !["updates", "growth", "mixed"].includes(input.mix)
    || Object.hasOwn(input, "payloadIsolation") && (input.payloadIsolation !== "paired-updates"
      || input.mix !== "updates" || input.initialBlocks % 2 !== 0 || ![24, 1024].includes(input.idCharacters))
    || Object.hasOwn(input, "proofOverflowStress") && (!["foreign-current-census-v1","foreign-current-census-domain-v1"].includes(input.proofOverflowStress)
      || input.mix !== "updates" || input.initialBlocks !== 4 || input.idCharacters !== 24 || input.operationsPerEpoch !== 4))
    throw new TypeError("capacity workload invalid");
  return Object.freeze(input);
}
// One opt-in negative uses a legal shipped field, never altered protocol caps.
// All signed bodies remain retained; the projected world has one new ID.
export function proofOverflowOperation(index: number, epoch: number, ordinal: number, workload: CapacityWorkload) {
  const domainValid=workload.proofOverflowStress==="foreign-current-census-domain-v1";
  if (!domainValid&&workload.proofOverflowStress!=="foreign-current-census-v1" || ![1, 2, 3].includes(index)
    || !Number.isSafeInteger(epoch) || epoch < 3 || !Number.isSafeInteger(ordinal) || ordinal < 0 || ordinal >= (domainValid?16:5))
    throw new TypeError("proof overflow stress address invalid");
  gridSeed(index);
  return Object.freeze({ action: "placeBlock", id: blockId(0, domainValid?16384:57344), kind: "stone", x: epoch * 8192 + ordinal, y: index });
}
// Pure substrate prerequisite, not signature/admission/storage authority. The
// ORIGINAL bounded state machine validates BOTH every intermediate state and
// each output, using the shipped catalog/artifact and deterministic corpus.
export async function proofOverflowDomainPreflight(peerPrefix:string,workload:CapacityWorkload) {
  if(workload.proofOverflowStress!=="foreign-current-census-domain-v1")throw new TypeError("domain preflight requires explicit corrected corpus");
  const {application,members}=gridCorpus(peerPrefix),blueprintDigest=application.catalog.blueprintDigests[0];
  if(blueprintDigest===undefined||application.migration===undefined)throw new TypeError("original Grid blueprint material missing");
  const resolved=await application.catalog.resolve(blueprintDigest);
  const prepared=await prepareBlueprintRuntime({canonicalBlueprintPackageBytes:resolved.canonicalBlueprintPackageBytes,expectedBlueprintDigest:blueprintDigest,exactArtifactBytes:resolved.exactArtifactBytes,preparedBlueprintAdmission:prepareBlueprintAdmission({canonicalBlueprintPackageBytes:resolved.canonicalBlueprintPackageBytes,expectedBlueprintDigest:blueprintDigest})});
  const initial=application.migration.canonicalStateBytes(application.projectAcceptedOperations({authenticatedBase:undefined,currentEpochOperations:[]}));
  const machine=new BlueprintStateMachine({exactCanonicalInitialStateBytes:initial,expectedBlueprintDigest:blueprintDigest,expectedInitialStateDigest:Buffer.from(hashDomain("ts-drp/state/v3",initial)).toString("hex"),preparedBlueprintRuntime:prepared});
  const widths:{phase:string;author:string;stateBytes:number;outputBytes:number;operationBytes:number}[]=[];
  const apply=(phase:string,index:number,operation:unknown)=>{
    const member=members[index];if(member===undefined)throw new TypeError("original member missing");
    const output=machine.apply(operation,{author:member.author});
    widths.push({phase,author:member.author,stateBytes:machine.snapshot().exactCanonicalStateBytes.byteLength,outputBytes:encodeCanonical(output).byteLength,operationBytes:encodeCanonical(operation).byteLength});
  };
  for(let index=0;index<4;index++)apply("bootstrap",index,application.bootstrapOperation);
  for(const [ordinal,block] of initialCapacityBlocks(workload).entries())apply("initial",ordinal%4,{action:"placeBlock",...block});
  for(let epoch=1;epoch<=2;epoch++)for(let ordinal=0;ordinal<4;ordinal++)apply("measured-prefix",ordinal%4,capacityOperation(ordinal%4,epoch,ordinal,workload));
  for(let index=0;index<4;index++)apply("final-continuation-prefix",index,capacityOperation(index,3,index,workload));
  const schedule=[1,1,1,1,1,1,2,2,2,2,2,3,3,3,3,3];
  for(const [ordinal,index] of schedule.entries())apply("domain-valid-foreign-stress",index,proofOverflowOperation(index,3,ordinal,workload));
  apply("same-application-payload-after-healthy-rollover",0,capacityOperation(0,3,0,workload));
  return {kind:"ORIGINAL_BLUEPRINT_STATE_DOMAIN_PREFLIGHT",blueprintDigest,artifactDigest:resolved.artifactDigest,originalStateAndOutputMaxBytes:32768,initialBytes:initial.byteLength,maximumStateBytes:Math.max(...widths.map(row=>row.stateBytes)),maximumOutputBytes:Math.max(...widths.map(row=>row.outputBytes)),widths,result:"PASS",qualification:"Pure original BlueprintStateMachine validates all intermediate state/output encodings. Prepared artifact/catalog correctness remains trusted; no native authentication, storage currency, reservation, capacity or maintenance progress claim."};
}
function blockId(number: number, characters: number): string {
  const suffix = number.toString(36).padStart(8, "0");
  const stem = "block:sector:";
  return stem + "a".repeat(characters - stem.length - suffix.length) + suffix;
}
export function initialCapacityBlocks(workload: CapacityWorkload) {
  const paired = workload.payloadIsolation === "paired-updates";
  // Both payload endpoints start from exactly the same ordinary prepared world.
  // Each pair has one short and one long ID and identical initial coordinates;
  // updating either side changes operation bytes, not retained block count or
  // the encoded width of its coordinate replacement.
  return Array.from({ length: workload.initialBlocks }, (_, index) => Object.freeze({
    id: blockId(index, paired ? index % 2 === 0 ? 24 : 1024 : workload.idCharacters),
    kind: "stone", x: paired ? Math.floor(index / 2) : index, y: 0,
  }));
}
export function capacityOperation(index: number, epoch: number, ordinal: number, workload: CapacityWorkload) {
  gridSeed(index);
  if (![epoch, ordinal].every(value => Number.isSafeInteger(value) && value >= 0)) throw new TypeError("capacity operation address invalid");
  const grows = workload.mix === "growth" || workload.mix === "mixed" && ordinal % 4 === 0;
  const block = workload.payloadIsolation === "paired-updates"
    ? (ordinal % (workload.initialBlocks / 2)) * 2 + (workload.idCharacters === 24 ? 0 : 1)
    : grows ? workload.initialBlocks + epoch * workload.operationsPerEpoch + ordinal : ordinal % workload.initialBlocks;
  return Object.freeze({ action: "placeBlock", id: blockId(block, workload.idCharacters), kind: "stone", x: epoch * 8192 + ordinal, y: index });
}
