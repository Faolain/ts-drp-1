// From a built checkout run node --import tsx path/to/run.mjs [--live].
// Create a sibling pair for the variant to preserve the repository root for spawned workers.
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
const prefix=resolve('scripts/production-hardening')+'/';
const runtime='r10-sharded-runtime.mjs', entry='phase-6c-r-64writer-endurance.mjs';
const suffix=randomUUID();
const tempEntry=prefix+suffix+entry,tempRuntime=prefix+suffix+runtime;
const src=readFileSync(prefix+runtime,'utf8');
const changed=src.replace('indices.push(cursor++);','indices.push(extra === 0 ? 1 + shard + offset * writerShards : cursor++);');
assert.notEqual(changed,src);
writeFileSync(tempRuntime,changed,{flag:'wx'});
try {
 writeFileSync(tempEntry,readFileSync(prefix+entry,'utf8').replace('./'+runtime,'./'+suffix+runtime),{flag:'wx'});
 try {
 const a=await import(pathToFileURL(prefix+entry)),b=await import(pathToFileURL(tempEntry));
 for (const shards of [7,3]){
  const highest=(api,n)=>{
   const parts=api.partitionWriterIndices(64,shards);
   assert.deepEqual(parts.flat().sort((a,b)=>a-b),Array.from({length:63},(_,i)=>i+1));
   return Array.from({length:63},(_,epoch)=>{
    const cohort=new Set(Array.from({length:n},(_,i)=>1+(epoch*8+i)%63));
    return Math.max(...parts.map(xs=>xs.filter(x=>cohort.has(x)).length));
   });
  };
  for(const n of [2,8]) {
   const before=highest(a,n),after=highest(b,n);
   assert(after.every(x=>x===Math.ceil(n/shards)));
   console.log(JSON.stringify({shards,n,before,after}));
  }
 }
 if(process.argv.includes('--live')){
   let semantic;
   for(const leg of process.env.ORDER??'abba'){
     const start=performance.now();
     const options={epochs:5,restartEvery:2,storageLayout:'room-database',writerShards:7,writers:64,installConcurrency:2,verbose:true};
     const z=await (leg==='a'?a:b).runR10Sharded(options);
     const wallMs=performance.now()-start;
     const {semanticDigest,digestMismatches,proofExhaustions,totalOfflineCohortReturns,totalDisplacedRecovered,totalMovesAdmitted,peakOrdinaryProofBytes,peakMaintenanceProofBytes,creatorRestarts,latenciesMs,sharded}=z;
     assert.equal(sharded.childProcessSummary.orphanCount,0);
     assert.equal(sharded.childProcessSummary.cleanExitCount,8);
     assert.equal(digestMismatches+proofExhaustions,0);
     assert.equal(totalOfflineCohortReturns,40);assert.equal(totalDisplacedRecovered,10);assert.equal(totalMovesAdmitted,384);
     console.log(JSON.stringify({leg,options,wallMs,semanticDigest,digestMismatches,proofExhaustions,totalOfflineCohortReturns,totalDisplacedRecovered,totalMovesAdmitted,peakOrdinaryProofBytes,peakMaintenanceProofBytes,creatorRestarts,latenciesMs,processes:sharded.childProcessSummary,series:z.rawLatencySeries.installWaveLatenciesMs,world:z.epochRecords.map(r=>r.worldDigest)}));
     semantic??=semanticDigest;
     console.error('semanticDigest matches first?',semanticDigest===semantic);
   }
 }
 }finally{ unlinkSync(tempEntry); }
}finally{ unlinkSync(tempRuntime); }
