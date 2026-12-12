import {createHash} from 'node:crypto'
import {strict as assert} from 'node:assert'
import {performance} from 'node:perf_hooks'
function clock(){
  if(!process.env.CPU)return performance.now()
  const t=process.threadCpuUsage()
  return (t.user+t.system)/1000
}
console.log(process.env.CPU?'main thread CPU milliseconds':'elapsed milliseconds')
import {harness,baselineSource,source} from './harness.mjs'
import {withFold} from './candidate.mjs'
const original=harness(baselineSource ?? source),candidate=harness(baselineSource ? source : withFold(source))
const hex=(v)=>createHash('sha256').update(String(v)).digest('hex')
const obj=hex('room'), anchor=hex('anchor')
const empty=Object.freeze({objectId:obj,hash:anchor,kind:'drp-epoch-anchor',epoch:3,dependencies:[]})
const real=!!process.env.BLUEPRINT
const machine=real ? (await import('./blueprint.mjs')).base : {fork(){return {applied:[],apply(op,context){this.applied.push(op.id,context.author)}}}}
function fixture(n,lanes,seed,merges,ctrl){
  const vertices=new Map([[anchor,empty]]),authors=new Map(),charges=new Map([[anchor,128]])
  const reg={controlVertices:new Set(),payload:{provenance:{objectId:obj,epoch:3,anchorDigest:anchor},parameters:{maxEpochBytes:16777216,maxEpochVertices:8192}}}
  const heads=Array(lanes).fill(anchor)
  for(let i=0;i<n;i++){
    const j=i%lanes, merge=merges && i>0 && i%merges===0
    const deps=merge?[...new Set(heads)].filter(v=>v!==anchor):[heads[j]]
    const hash=hex(seed+'-'+i),control=ctrl>0 && i%ctrl===0
    if(control) reg.controlVertices.add(hash)
    vertices.set(hash,Object.freeze({objectId:obj,kind:'drp-vertex',epoch:3,hash,dependencies:deps.reverse(),anchor,operation:Object.freeze(real && !control ? {action:'add_mul',add:i%7+1,multiplier:i%17===0?-1:1} : {op:control?'causalJoin':'move',id:i,dx:1,dy:2,actor:j})}))
    authors.set(hash,{author:hex('w'+j)});charges.set(hash,320+64*deps.length)
    if(merge)heads.fill(hash);else heads[j]=hash
  }
  return [reg,machine,vertices,authors,charges]
}
const read=(api,input)=>real ? api.fold(...input)?.snapshot() : api.fold(...input)?.applied
function verify(){
  let ok=0,bad=0
  for(let i=1;i<=64;i++){
    const input=fixture(4+i*3,1+i%16,i,i%3===0 ? 0 : 41,i%2===0 ? 0 : i%11+2)
    const expected=read(original,input); assert(expected);assert.deepEqual(read(candidate,input),expected);ok++
    const [reg,,vertices,authors,charges]=input
    const [,v,w]=[...vertices.values()]
    switch(i%8){
      case 0:reg.payload.parameters.maxEpochBytes=16;break
      case 1:charges.delete(v.hash);break
      case 2:reg.payload.parameters.maxEpochVertices=2;break
      case 3:authors.clear();break
      case 4:vertices.set(w.hash,{...w,dependencies:[anchor,v.hash]});break
      case 5:vertices.set(v.hash,{...v,dependencies:[v.hash]});break
      case 6:reg.controlVertices.add(hex('missing'));break
      case 7:vertices.set(v.hash,{...v,dependencies:[hex('missing')]});break
    }
    assert.equal(read(original,input),undefined);assert.equal(read(candidate,input),undefined);bad++
  }
  console.log({matchedFolds:ok,matchedRejections:bad})
}
function run(n,lanes,merge,ctrl){
  const input=fixture(n,lanes,501,merge,ctrl), a=[],b=[]
  const expected=read(original,input);assert(expected)
  const timed=(api)=>{const t=clock();const got=read(api,input);const dt=clock()-t;assert.deepEqual(got,expected);return dt}
  for(let i=-1;i<Number(process.env.TRIALS??7);i++){
    const [x,y]=i%2===0?[timed(original),timed(candidate)]:[timed(candidate),timed(original)].reverse()
    if(i>=0){a.push(x);b.push(y)}
  }
  const med=v=>v.slice().sort((a,b)=>a-b)[Math.floor(v.length/2)]
  console.log(JSON.stringify({n,lanes,merge,ctrl,old_ms:+med(a).toFixed(2),new_ms:+med(b).toFixed(2),speedup:+(med(a)/med(b)).toFixed(2),a:a.map(x=>+x.toFixed(2)),b:b.map(x=>+x.toFixed(2))}))
}
console.log(process.version,process.platform,process.arch, {real})
verify()
if(process.env.SMALL){run(1023,16,64,0);run(1023,16,64,64)}else {run(400,16,64,0);run(1023,32,0,0);run(4095,16,64,0);run(4095,16,64,64)}
