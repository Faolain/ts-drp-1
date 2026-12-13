import { readFileSync, mkdirSync, mkdtempSync, copyFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir, cpus } from "node:os";
import { fileURLToPath } from "node:url";
import { stripTypeScriptTypes } from "node:module";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
const baselineRoot = process.env.DRP_WAVE4_BASELINE;
const scratch = baselineRoot ? undefined : mkdtempSync(join(tmpdir(), "drp-compare-"));
const dir = scratch ?? ".";
const source = "packages/ephemeral/src/";
const names = ["aoi-delta.ts", "aoi-projection.ts"];
const load = (root, i, extra="") => {
  const code = stripTypeScriptTypes(readFileSync(join(root, source, names[i]),"utf8")) + extra;
  return import("data:text/javascript;base64,"+Buffer.from(code).toString("base64"));
};
if (!baselineRoot) mkdirSync(join(dir,source), { recursive:true });
const [base, oldSender] = await Promise.all(names.map((_,i)=>load(baselineRoot || ".",i)));
let candidate, newSender;
try {
  if (!baselineRoot) {
    for (const file of names) copyFileSync(source+file,join(dir,source,file));
    for (const patch of ["nearest","projection"]) execFileSync("git",["apply","--no-index",fileURLToPath(new URL("./"+patch+".patch",import.meta.url))],{cwd:dir});
  }
  candidate=await load(dir,0,"\nexport {distanceResidual};");
  newSender=await load(dir,1);
} finally { if (scratch) rmSync(scratch,{recursive:true,force:true}); }
const seed = 0x191ea5;
let state = seed;
function rnd(){state = (Math.imul(1664525,state)+1013904223)>>>0; return state;}
let maxError=0;
for(let i=0;i<1_000_000;i++) {
 const dx=rnd(),dy=rnd();
 const approx=dx*dx+dy*dy, error=candidate.distanceResidual(dx,dy,approx);
 assert.equal(BigInt(approx)+BigInt(error),BigInt(dx)**2n+BigInt(dy)**2n);
 maxError=Math.max(maxError,Math.abs(error));
}
const select=base.selectAoiEntityDeltas, pick=candidate.selectAoiEntityDeltas;
const scalar=()=>((rnd()>>>8)%6===0 ? (rnd() & 1 ? 2147483647 : -2147483648) : rnd()|0);
function input(mode, n, sequence){
 const movingY=sequence%2;
 const entities=Array.from({length:n},(_,i)=>{
  const entityId=i+1;
  if(mode==="E4-04") return {entityId,sequence,x:entityId<=31 ? 0 : entityId===32 ? -100 : entityId===33 ? 100 : 1000+entityId*4,y:movingY};
  if(mode==="E4-02") return {entityId,sequence,x:i,y:0};
  if(mode==="extreme") return {entityId,sequence,x:scalar(),y:scalar()};
  if(mode==="reverse") return {entityId,sequence,x:n-i,y:0};
  return {entityId,sequence,x:(rnd()>>>12)%2001-1000,y:(rnd()>>>12)%2001-1000};
 });
 return {entities,maxEntities:32,observerX:mode==="E4-04" ? (sequence<300?-1:1) : 0,observerY:mode==="E4-04"?movingY:0,radius:mode==="E4-02"?64:mode==="extreme"?4294967295:mode==="reverse"?n:mode==="sparse"?20:2000};
}
const sender=mod=>mod.createAoiProjectionSender({generation:7,maxPayloadBytes:1024});
const a=sender(oldSender),b=sender(newSender);
for(let seq=0;seq<10000;seq++) {
 const sample = seq<600 ? input("E4-04",128,seq) : input(seq%3?"extreme":"dense", (rnd()>>>8)%148,seq);
 if(seq>=600) {
   sample.maxEntities=1+(rnd()>>>27);
   if(seq%3){sample.observerX=scalar();sample.observerY=scalar();sample.radius=rnd();}
   if(seq%5===0)sample.entities.reverse();
 }
 const left=select(sample),right=pick(sample);
 assert.deepEqual(right,left);
 assert(Object.isFrozen(right)&&right.every(x=>Object.isFrozen(x)));
 assert.deepEqual(b.encode({entities:right,sequence:seq}),a.encode({entities:left,sequence:seq}));
}
const median=xs=>[...xs].sort((a,b)=>a-b)[Math.floor(xs.length/2)];
let sink=0;
function run(label,count,make) {
 const [before,after]=[false,true].map(make);
 function time(f){const t=performance.now();for(let i=0;i<count;i++) sink+=f(i); return (performance.now()-t)*1000/count;}
 for(let i=0;i<4;i++){time(before);time(after);}
 const pairs=Array.from({length:15},(_,i)=>i%2?[time(before),time(after)]:[time(after),time(before)].reverse());
 const ratios=pairs.map(([a,b])=>a/b);
 return {label,count,baseUs:median(pairs.map(a=>a[0])),newUs:median(pairs.map(a=>a[1])),medianRatio:median(ratios),wins:ratios.filter(x=>x>1).length,pairsUs:pairs};
}
const cases=[];
for (const [mode,n,count] of [["E4-02",34,1800],["E4-04",128,900],["dense",1024,110],["sparse",1024,110],["reverse",1024,110],["extreme",1024,110],["dense",8192,14]]) {
 const xs=Array.from({length:16},(_,i)=>input(mode,n,i));
 cases.push(run(mode+" select n="+n,count,fast=>{
   const fn=fast?pick:select;
   return i=>fn(xs[i&15]).length;
 }));
}
const frames=Array.from({length:600},(_,i)=>input("E4-04",128,i));
const picked=frames.map(x=>select(x));
for(const kind of ["encode","all"]) cases.push(run("E4-04 "+kind,600,fast=>{
 const fn=fast?pick:select, tx=sender(fast?newSender:oldSender);
 let sequence=0;
 return i=>tx.encode({entities:kind==="all"?fn(frames[i]):picked[i],sequence:sequence++})[0].length;
}));
console.log(JSON.stringify({node:process.version,platform:process.platform,cpu:cpus()[0].model,seed,distances:1000000,maxError,outputsAndPackets:10000,cases,sink},null,2));
