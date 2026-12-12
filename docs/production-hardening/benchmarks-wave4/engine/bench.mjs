import {createHash} from 'node:crypto'
import {strict as assert} from 'node:assert'
import {performance} from 'node:perf_hooks'
function clock(){
  if(!process.env.CPU)return performance.now()
  const t=process.threadCpuUsage()
  return (t.user+t.system)/1000
}
console.log(process.env.CPU?'main thread CPU milliseconds':'elapsed milliseconds')
import {harness,baselineSource,source,CausalityIndex} from './harness.mjs'
import {withRanks} from './candidate.mjs'
const original=harness(baselineSource ?? source), candidate=harness(baselineSource ? source : withRanks(source))
const hex=(v)=>createHash('sha256').update(String(v)).digest('hex')
const obj=hex('room'), anchor=hex('anchor')
const empty=Object.freeze({objectId:obj,hash:anchor,kind:'drp-epoch-anchor',epoch:3,dependencies:[]})
function data(n,lanes,seed,merges=0,mode='round'){
  const out=[],heads=Array(lanes).fill(anchor)
  let r=seed+12345
  const rnd=()=>{r=(Math.imul(1664525,r)+1013904223)>>>0;return r}
  for(let i=0;i<n;i++){
    const j=mode==='random'?rnd()%lanes:i%lanes
    const deps=merges && i>0 && i%merges===0 ? [...new Set(heads)].filter(v=>v!==anchor) : [heads[j]]
    const hash=mode==='reverse'?(n-i).toString(16).padStart(64,'0'):hex(seed+'-'+i)
    out.push(Object.freeze({objectId:obj,kind:'drp-vertex',epoch:3,hash,dependencies:deps.sort(),anchor,operation:{op:'move',dx:1,dy:2,actor:j}}))
    if(merges && i>0 && i%merges===0)heads.fill(hash); else heads[j]=hash
  }
  return out
}
function setup(api,vs,seedCount=0,control=false){
  const reg={closeVertices:new Map([[anchor,empty]]),controlVertices:new Set(),graphVersion:0,payload:{provenance:{objectId:obj,epoch:3,anchorDigest:anchor},parameters:{maxEpochBytes:16777216,maxEpochVertices:8192}}}
  reg.index=new CausalityIndex(reg.closeVertices,[anchor])
  function append(v){reg.index.append(v.hash,v);reg.closeVertices.set(v.hash,v);reg.graphVersion++}
  for(let i=0;i<seedCount;i++){
    append(vs[i]);if(control&&i%17===0)reg.controlVertices.add(vs[i].hash)
  }
  const plane=api.newPlane(reg)
  let since=api.tail({plane}).cursor
  function extend(a,b){for(let i=a;i<b;i++)append(vs[i]);const reply=api.tail({plane,since});since=reply.cursor;return reply}
  return {reg,extend,snapshot:()=>api.snapshot(reg)}
}
function verify(){
  let checks=0,vertices=0,ranks=0,full=0
  globalThis.__projectionOrderDeltaCheck=({equal})=>{assert.equal(equal,true);full++}
  try{
    for(let seed=1;seed<=40;seed++){
      const n=130+((seed*233)%440),lanes=1+seed%16
      const vs=data(n,lanes,seed,seed%3===0 ? 49:0,seed%2?'random':'round')
      const initial=seed%4===0?100:0
      const a=setup(original,vs,initial,true),b=setup(candidate,vs,initial,true)
      for(let i=initial;i<n;){
        const j=Math.min(n,i+1+(seed*7+i*13)%66)
        const ta=a.extend(i,j),tb=b.extend(i,j)
        assert(ta.continued&&tb.continued);assert.equal(tb.size,ta.size)
        assert.deepEqual(tb.inserted,ta.inserted);assert.deepEqual(tb.inserted,vs.slice(i,j).map(v=>v.hash))
        const expected=a.snapshot()
        assert.deepEqual(b.snapshot(),expected);assert(Object.isFrozen(b.snapshot()))
        for(let k=0;k<expected.length;k++){assert.equal(tb.rank(expected[k]),k);assert.equal(ta.rank(expected[k]),k);ranks++}
        assert.equal(tb.rank(anchor),undefined);assert.equal(tb.rank('unknown'),undefined)
        checks++;vertices+=j-i;i=j
      }
    }
  } finally {delete globalThis.__projectionOrderDeltaCheck}
  for(const [n,lanes,mode] of [[4096,64,'round'],[1024,1024,'reverse'],[6000,128,'round'],[4095,1,'round']]){
    const vs=data(n,lanes,79,0,mode), b=setup(candidate,vs)
    let tail
    for(let i=0;i<n;i++){tail=b.extend(i,i+1);assert(tail.continued);vertices++}
    const {reg}=b
    const expected=original.full(reg.payload,reg.closeVertices,reg.controlVertices,reg.index).order.digests
    assert.deepEqual(b.snapshot(),expected)
    for(let i=0;i<n;i++){assert.equal(tail.rank(expected[i]),i);ranks++}checks++;full++
  }
  console.log({checks,vertices,ranks,full})
}
const fallback=!!process.env.MATERIALIZE
function timed(api,vs,batch=1){
  const b=setup(api,vs)
  let sum=0,shifted=0,tail,materialized=0,previousLast
  const t=clock()
  for(let i=0;i<vs.length;i+=batch){
    tail=b.extend(i,Math.min(i+batch,vs.length));if(!tail.continued) throw Error('fallback')
    let last=previousLast===undefined?-1:tail.rank(previousLast),highest=last,late=false
    for(const h of tail.inserted){
      const k=tail.rank(h);sum+=k;shifted+=tail.size-k-1
      if(fallback){if(k<=last)late=true;if(k>highest){highest=k;previousLast=h}}
    }
    if(late){const reply=[...b.snapshot()];materialized+=reply.length;previousLast=reply.at(-1);sum+=reply.length}
  }
  const snapshot=b.snapshot()
  const elapsed=clock()-t
  return {elapsed,sum,shifted,snapshot,materialized}
}
const sorted=v=>v.slice().sort((a,b)=>a-b)
const median=v=>sorted(v)[Math.floor(v.length/2)]
function run(n,lanes,merges=0,batch=1){
  const vs=data(n,lanes,91,merges),a=[],b=[]
  let shifted,materialized
  for(let i=-1;i<Number(process.env.TRIALS??7);i++){
    const results= i%2===0 ? [timed(original,vs,batch),timed(candidate,vs,batch)] : [timed(candidate,vs,batch),timed(original,vs,batch)].reverse()
    const [old,proposed]=results
    assert.deepEqual(old.snapshot,proposed.snapshot);assert.equal(old.sum,proposed.sum)
    if(i>=0){a.push(old.elapsed);b.push(proposed.elapsed)}shifted=old.shifted;materialized=old.materialized
  }
  console.log(JSON.stringify({n,lanes,merges,batch,shifted,materialized,old_ms:+median(a).toFixed(2),new_ms:+median(b).toFixed(2),speedup:+(median(a)/median(b)).toFixed(2),a:a.map(x=>+x.toFixed(2)),b:b.map(x=>+x.toFixed(2))}))
}
console.log(process.version,process.platform,process.arch)
if(!process.env.SKIP_CHECKS)verify()
if(!process.env.CHECKS_ONLY){
  for(let i=0;i<4;i++){const vs=data(500,16,i);timed(original,vs);timed(candidate,vs)}
  if(fallback){run(1023,32);run(4095,64);run(4095,16,64)}else{run(400,64);run(1023,32);run(4095,64);run(4095,16,64);run(4095,1);run(4095,64,0,32)}
}
