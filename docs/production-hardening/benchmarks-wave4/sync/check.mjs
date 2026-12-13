import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import {performance} from 'node:perf_hooks';
import assert from 'node:assert/strict';
const live = process.argv[4] === 'live';
const {createIndex} = await import(live ? '../implementation/sync.mjs' : process.argv[4]==='first' ? './index-first.mjs' : './index.mjs');
const cpu = !!process.env.THREAD_CPU;

const root = resolve(process.argv[2] || '.');
const sv = await import(pathToFileURL(resolve(root, 'packages/node/src/internal/author-sequence-vector.ts')));
const digest = label => createHash('sha256').update(label).digest('hex');
const anchor = digest('w4-wan-sv-v2-anchor');
const authors = Array.from({length:1024}, (_,i) => digest('author'+i)).sort();
const item = (author, authorSequence, salt = '') => {
  const hash = digest(author+'-'+authorSequence+'-'+salt);
  const bytes = new Uint8Array(220);
  bytes.set(Buffer.from(hash, 'hex'));
  return Object.freeze({author, authorSequence, digest:hash, envelopeBytes:bytes});
};
const entries = (acl, count) => acl.flatMap(a => Array.from({length: count}, (_,i)=>item(a,i)));
function build(acl, local, kind = 'ask', maxGapRanges = 256) {
  const heldSequencesByAuthor = new Map();
  for (const entry of local) {
    let seqs = heldSequencesByAuthor.get(entry.author);
    if (!seqs) heldSequencesByAuthor.set(entry.author, seqs = []);
    seqs.push(entry.authorSequence);
  }
  return sv.buildAuthorSequenceVector({authors:acl,epochAnchorDigest:anchor,
    heldSequencesByAuthor, heldVertices: local, kind, maxGapRanges});
}
const diff = (acl, local, remoteSv, options) => sv.diffAuthorSequenceVector({
  localAnchorDigest:anchor, localAuthors:acl, localVertices:local, remoteSv, ...options});
let seed = 0x14d0001;
function draw(n) {
  seed = (Math.imul(seed,1664525) + 1013904223) >>> 0;
  return Math.floor(seed / 4294967296 * n);
}
function shuffle(a) {
  for (let i = a.length - 1; i > 0; --i) {
    const j = draw(i+1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
let plans=0, vectors=0, batches=0, deltas=0, fallbacks=0;
function checkPlan(idx, acl, local, remote, options={}) {
  const wire = sv.encodeAuthorSequenceVector(remote);
  const decoded = sv.decodeAuthorSequenceVector(wire);
  assert.ok(decoded);
  const ref = diff(acl,local,decoded,options);
  const actual = idx.diff(decoded, options);
  assert.deepEqual(actual,ref);
  ++plans;
  if (ref.mode === 'delta') ++deltas;
  else ++fallbacks;
  for (let j=0; j<ref.batches.length; ++j) {
    assert.deepEqual(sv.encodeAuthorSvDeltaBatch(actual.batches[j]),
      sv.encodeAuthorSvDeltaBatch(ref.batches[j]));
    ++batches;
  }
}
function checkRead(idx, acl, local, kind) {
  const expected = build(acl,local,kind);
  const actual = idx.read(kind);
  assert.deepEqual(actual,expected);
  assert.deepEqual(sv.encodeAuthorSequenceVector(actual),sv.encodeAuthorSequenceVector(expected));
  actual.coveredDigestFingerprint.fill(0xff);
  assert.deepEqual(idx.read(kind),expected);
  ++vectors;
}
function verify() {
  const acl = authors.slice(0,2), base = entries(acl,3);
  const subsets = Array.from({length:64},(_,mask) => base.filter((_,i) => (mask >> i)&1));
  const remotes = subsets.map(set => build(acl,set));
  for (const local of subsets) {
    const idx = createIndex(sv,anchor,acl,local);
    checkRead(idx, acl,local,'ask');
    for (const remote of remotes) checkPlan(idx,acl,local,remote);
  }
  const pool = entries(authors.slice(0,12),12);
  for (let t=0; t<550; ++t) {
    const n = 1+draw(12), acl = authors.slice(0,n);
    const universe = pool.slice(0,12*n);
    const local = shuffle(universe.filter(() => draw(4)!==0));
    const remote = shuffle(universe.filter(() => draw(5)<3));
    if (t%7===0) local.push(item(acl[0], Number.MAX_SAFE_INTEGER));
    if (t%11===0) remote.push(item(acl[0], Number.MAX_SAFE_INTEGER-1));
    const p = draw(local.length+1);
    const idx = createIndex(sv,anchor,acl,local.slice(0,p));
    checkRead(idx,acl,local.slice(0,p),'ask');
    const r = build(acl,remote,t%2 ? 'ask' : 'reply',draw(6));
    checkPlan(idx,acl,local.slice(0,p),r);
    for (let i=p; i<local.length; ++i) idx.append(local[i]);
    checkRead(idx,acl,local,'reply');
    const options = {maxVerticesPerBatch:1+draw(32),maxBatchBytes:310+draw(2200)};
    checkPlan(idx,acl,local,r,options);
    const same = build(acl,local);
    checkPlan(idx,acl,local,same);
    checkPlan(idx,acl,local,{...same,coveredDigestFingerprint:undefined});
    const corrupt = {...same,truncated:true,coveredDigestFingerprint:same.coveredDigestFingerprint.slice()};
    corrupt.coveredDigestFingerprint[draw(8)] ^= 1;
    checkPlan(idx,acl,local,corrupt);
    checkPlan(idx,acl,local,build(acl,local.filter(() => draw(20)!==0),'ask',draw(6)),options);
  }
  const big = authors.slice(0,256);
  const fragmented = entries(big,8).filter(e => e.authorSequence % 2);
  const ix = createIndex(sv,anchor,big,fragmented);
  assert.equal(ix.read().truncated, true);
  checkRead(ix,big,fragmented,'ask');
  checkPlan(ix,big,fragmented,build(big,fragmented));
  const good = build(acl,base);
  for (const local of [
    [...base,base[0]], [...base,item(base[0].author,0,'fork')],
    [...base,{...base[0], authorSequence:100}], [...base,item('unknown',22)],
    [...base,item(acl[0],-1)], [{...base[0],digest:'bad'}]
  ]) checkPlan(createIndex(sv,anchor,acl,local),acl,local,good);
  const ix2 = createIndex(sv,anchor,acl,base);
  checkPlan(ix2,acl,base,{...good,epochAnchorDigest:digest('next')});
  checkPlan(ix2,acl,base,{...good,highSeqs:[3,3,1]});
  checkPlan(ix2,acl,base,good,{equivocatingAuthors:new Set([acl[1]])});
  checkPlan(ix2,acl,base,{...good,highSeqs:[Number.MAX_SAFE_INTEGER],gaps:[
    {authorIndex:0,startSeq:0,length:Number.MAX_SAFE_INTEGER-1}]});
  checkPlan(ix2,acl,base,{...good,highSeqs:[Number.MAX_SAFE_INTEGER],gaps:[
    {authorIndex:0,startSeq:3,length:Number.MAX_SAFE_INTEGER-3}]});
  console.log(JSON.stringify({seed:'0x14d0001', plans,vectors,batches,deltas,fallbacks,errors:0}));
}

let guard = 0;
function measure(f, n) {
  const start = cpu ? process.threadCpuUsage() : performance.now();
  for (let i=0; i<n; ++i) guard += f(i);
  if (cpu) { const dt=process.threadCpuUsage(start); return (dt.user+dt.system)/n; }
  return (performance.now()-start)*1000/n;
}
const median = values => values.sort((a,b)=>a-b)[values.length>>1];
const fmt = v => +v.toFixed(2);
function bench(label,ref,test,n=4,m=n) {
  measure(ref,Math.min(n,4)); measure(test,Math.min(m,16));
  const a=[],b=[];
  for (let i=0;i<7;++i) {
    if (i%2) {b.push(measure(test,m)); a.push(measure(ref,n));}
    else {a.push(measure(ref,n)); b.push(measure(test,m));}
  }
  const x=median(a), y=median(b);
  console.log(JSON.stringify({label, baseline_us:fmt(x), indexed_us:fmt(y), speedup:fmt(x/y), n, m}));
}
function score(p) {return p.missingVertices.length+p.batches.length+Number(p.remoteAhead);}
function run() {
  console.log(JSON.stringify({node:process.version,arch:process.arch,platform:process.platform,clock:cpu?'thread CPU':'wall',units:'median microseconds / operation, 7 alternating blocks'}));
  for (const [n,k] of [[32,8],[128,4],[256,4]]) {
    const acl = authors.slice(0,n), rows = entries(acl,k);
    const remoteFull = build(acl,rows);
    const remoteEmpty = build(acl,[]);
    const held = (e) => n===32 ? e.authorSequence===0 || e.authorSequence===3 : e.authorSequence < k-1;
    const remotePartial = build(acl,rows.filter(held));
    const remotes = Array.from({length:16},(_,i) => build(acl,rows.filter((_,j)=>(j+13*i)%53!==0)));
    const idx = createIndex(sv,anchor,acl,rows);
    for (const r of [remoteFull,remoteEmpty,remotePartial,...remotes]) checkPlan(idx,acl,rows,r);
    const cold = r => score(createIndex(sv,anchor,acl,rows).diff(r));
    const base = r => score(diff(acl,rows,r));
    const warm = r => score(idx.diff(r));
    const prefix=n+'x'+k+' ';
    bench(prefix+'cold-full',()=>base(remoteFull),()=>cold(remoteFull),4);
    bench(prefix+'cold-empty',()=>base(remoteEmpty),()=>cold(remoteEmpty),16);
    bench(prefix+'cold-partial',()=>base(remotePartial),()=>cold(remotePartial),4);
    bench(prefix+'warm-full',()=>base(remoteFull),()=>warm(remoteFull),4,live ? 8 : 160);
    bench(prefix+'warm-partial',()=>base(remotePartial),()=>warm(remotePartial),4,live ? 8 : 48);
    bench(prefix+'warm-vary1in53',i=>base(remotes[i%16]),i=>warm(remotes[i%16]),16,live ? 16 : 160);
    bench(prefix+'warm-read-encode',()=>sv.encodeAuthorSequenceVector(build(acl,rows)).length,
      ()=>sv.encodeAuthorSequenceVector(idx.read()).length,4,live ? 8 : 160);
    bench(prefix+'fanout16-incl-cold',()=>{
      let total=0; for (const r of remotes) total+=base(r); return total;
    },()=>{
      const index=createIndex(sv,anchor,acl,rows);
      let total=0; for (const r of remotes) total+=score(index.diff(r)); return total;
    },1,2);
    if (n!==256) continue;
    const start=rows.length-16;
    const changing = Array.from({length:16},(_,i)=> build(acl,rows.slice(0,start+i+1)));
    bench(prefix+'append16-incl-cold',()=>{
      let total=0; const local=rows.slice(0,start);
      for (let i=0;i<16;++i) {
        local.push(rows[start+i]);
        total+=score(diff(acl,local,changing[i]))+sv.encodeAuthorSequenceVector(build(acl,local)).length;
      }
      return total;
    },()=>{
      let total=0; const index=createIndex(sv,anchor,acl,rows.slice(0,start));
      for (let i=0;i<16;++i) {
        index.append(rows[start+i]);
        total+=score(index.diff(changing[i]))+sv.encodeAuthorSequenceVector(index.read()).length;
      }
      return total;
    },1,2);
  }
  console.log(JSON.stringify({guard}));
}
if (process.argv[3]!=='bench') verify();
if (process.argv[3]!=='verify') run();
