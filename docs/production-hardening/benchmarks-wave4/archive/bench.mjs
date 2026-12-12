// Run from a built ts-drp checkout with node /path/to/bench.mjs
import { readFileSync, writeFileSync, mkdirSync, symlinkSync, mkdtempSync, copyFileSync, readdirSync, rmSync, cpSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { cpus } from 'node:os';
import { strict as assert } from 'node:assert';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(process.argv[2] || '.');
const ts = createRequire(join(root,'package.json'))('typescript');
const scratch = mkdtempSync(join(here,'run-'));
const useCore = process.argv.includes('--core');
const baselineRoot = process.env.DRP_WAVE4_BASELINE;
if (useCore && baselineRoot) throw Error('--core applies only to the prototype');
process.on('exit',()=>rmSync(scratch,{recursive:true,force:true}));
const paths = ['canonical/src/internal/codec.ts', 'canonical/src/exact.ts', 'canonical/src/index.ts', 'compaction/src/archive-columnar.ts', 'compaction/src/archive.ts'];
async function prepare(which){
  const dir = join(scratch,which);
  const input = which === 'base' && baselineRoot ? resolve(baselineRoot) : root;
  const src = join(dir,'packages');
  const modules = join(dir,'node_modules');
  mkdirSync(join(modules,'@ts-drp'),{recursive:true});
  symlinkSync(join(root,'packages/compaction/node_modules/@noble'),join(modules,'@noble'));
  symlinkSync(join(root,'packages/protocol-v3'),join(modules,'@ts-drp/protocol-v3'));
  for (const pkg of ['compaction','canonical']){
    const base = join(root,'packages',pkg);
    const out = join(src,pkg);
    mkdirSync(join(out,'dist/src'),{recursive:true});
    copyFileSync(join(base,'package.json'),join(out,'package.json'));
    symlinkSync(out,join(modules,'@ts-drp',pkg));
    for(const name of readdirSync(join(base,'dist/src'))){
      if(name.endsWith('.js') && !paths.includes(pkg+'/src/'+name.replace(/\.js$/,'.ts'))){
        symlinkSync(join(base,'dist/src',name),join(out,'dist/src',name));
      }
    }
  }
  for(const path of paths){
    mkdirSync(dirname(join(src,path)),{recursive:true});
    copyFileSync(join(input,'packages',path),join(src,path));
  }
  const accel='compaction/src/wasm-accelerator';
  cpSync(join(input,'packages',accel),join(src,accel),{recursive:true});
  if(which === 'candidate' && !baselineRoot){
    execFileSync('git',['apply','--no-index',join(here,useCore?'core.patch':'archive.patch')],{cwd:dir});
    if(!useCore){
      symlinkSync(join(root,'node_modules/.bin'),join(modules,'.bin'));
      symlinkSync(join(root,'node_modules/assemblyscript'),join(modules,'assemblyscript'));
      execFileSync(process.execPath,[join(src,accel,'build-wasm.mjs')],{cwd:dir,stdio:'inherit',env:{...process.env,TMPDIR:scratch}});
    }
  }
  for(const path of [...paths,accel+'/index.ts',accel+'/bulk-wasm-bytes.ts']){
    const file = join(src,path);
    const compiled = ts.transpileModule(readFileSync(file,'utf8'),{fileName:file,compilerOptions:{target:ts.ScriptTarget.ES2015,module:ts.ModuleKind.ESNext}});
    const dest = join(src,path.replace('/src/','/dist/src/').replace(/\.ts$/,'.js'));
    mkdirSync(dirname(dest),{recursive:true});
    writeFileSync(dest,compiled.outputText);
  }
  const load = part => import(pathToFileURL(join(src,part)));
  return {
    ...await load('compaction/dist/src/archive.js'),
    ...await load('compaction/dist/src/archive-columnar.js'),
    ...await load('compaction/dist/src/wasm-accelerator/index.js'),
    ...await load('canonical/dist/src/index.js'),
    ...await load('canonical/dist/src/exact.js'),
  };
}
const [a,b] = [await prepare('base'),await prepare('candidate')];
console.log({node:process.version,cpu:cpus()[0].model,arch:process.arch,typescript:ts.version,commit:process.env.DRP_ARCHIVE_REVISION || execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim()});
const limits = {maxSegmentBytes:1048576,maxRecordsPerSegment:1000,chunkBytes:524288,maxChunks:8,maxSegments:32};
const objectId = 'creator-1m:phase7a-chat-1m-v2-columnar';
const hash = (domain,bytes) => Buffer.from(a.hashDomain(domain,bytes)).toString('hex');
const ss = new Uint8Array(64);
function fixture(epoch=0,mixed=false,n=1000,segment=0){
  const anchor = hash('ts-drp/epoch-anchor/v3',a.encodeCanonical({objectId,epoch}));
  let dependency = anchor;
  const records = [];
  for(let i=0;i<n;i++){
    const seq = segment*1000+i;
    const ordinal = epoch*5000+seq;
    const operation = mixed ? {value:i%2?Math.PI:-i, nested:[{text:'hola 👋 '+i, obj:new Map([[1,3],[2,4]])},new Uint8Array([1,2,3]),new Set([true,123])], typed:new Float64Array([1,2.5])} : {action:'message',clientOperationId:'m'+ordinal,displayTimeMs:1791662400000+ordinal,text:'archived chat message #'+ordinal+' (epoch '+epoch+')'};
    const author = mixed ? '作者'+(i%16) : 'aa'.repeat(32);
    const authorSequence = mixed && i%3===1 ? Number.MAX_SAFE_INTEGER : seq;
    const logicalTime = mixed && i%5===1 ? Number.MAX_SAFE_INTEGER : seq+1;
    const dependencies = mixed && i>2 ? [dependency,anchor,'42'.repeat(32)].sort() : [dependency];
    const vertex = {kind:'drp-vertex',protocolMajor:3,objectId,epoch,anchor,author,authorSequence,logicalTime,dependencies,operation};
    if(mixed && i%7===1) vertex.settlementSource = {x:'📎'};
    const exactCanonicalPreimageBytes = a.encodeCanonical(vertex);
    const vertexDigest = hash('ts-drp/vertex/v3',exactCanonicalPreimageBytes);
    records.push({ordinal,vertexDigest,exactCanonicalPreimageBytes,detachedSignature:ss});
    dependency = vertexDigest;
  }
  const args = {objectId,epoch,records,limits};
  const seg = a.buildArchiveSegmentV2(args);
  assert.deepEqual(b.buildArchiveSegmentV2(args),seg);
  const input = {exactCanonicalDescriptorBytes:seg.exactCanonicalDescriptorBytes,expectedSegmentDigest:seg.segmentDigest,limits,chunks:new Map([[seg.chunks[0].digest,seg.chunks[0].bytes]])};
  const direct = {contentChunk:seg.chunks[0].bytes,signatureChunk:seg.chunks[1].bytes,objectId,epoch,startOrdinal:records[0].ordinal,recordCount:n,maxDecompressedBytes:limits.maxSegmentBytes,expectedAnchor:anchor};
  const expected = a.readArchiveSegmentContentOnly(input,{expectedAnchor:anchor});
  const actual = b.readArchiveSegmentContentOnly(input,{expectedAnchor:anchor});
  assert.deepEqual(actual,expected);
  assert.deepEqual(b.decodeColumnarArchiveSegmentChunks(direct).records,records);
  assert.equal(actual.allAnchorsMatch,true);
  assert.equal(b.readArchiveSegmentContentOnly(input,{expectedAnchor:'ff'.repeat(32)}).allAnchorsMatch,false);
  assert.equal(new Set(actual.records.map(r=>r.exactCanonicalPreimageBytes.buffer)).size,n);
  return {args,input,direct};
}
const jobs = [fixture(0),fixture(100),fixture(199,false,1000,4)];
const varied = fixture(17,true);
let sink = 0;
function bench(name,args,call,loops=2,pairs=17){
  const rows = [[],[]];
  const cpu = [[],[]];
  const clock = typeof process !== 'undefined' && process.threadCpuUsage;
  for(let round=-6;round<pairs;round++){
    for(const index of (round&1) ? [1,0] : [0,1]){
      const mod = index ? b : a;
      const cpuStart = clock && clock();
      const start = performance.now();
      for(let j=0;j<loops;j++){
        sink ^= call(mod,args[(round+6+j)%args.length]);
      }
      const elapsed = (performance.now()-start)/loops;
      if(round>=0 && clock){
        const used = clock(cpuStart);
        cpu[index].push((used.user+used.system)/loops/1000);
      }
      if(round>=0) rows[index].push(elapsed);
    }
  }
  function q(v,p=.5){ const sorted=[...v].sort((x,y)=>x-y);return +sorted[Math.floor((sorted.length-1)*p)].toFixed(4); }
  const ratios = rows[0].map((x,i)=>x/rows[1][i]);
  if(clock){
    const cr=cpu[0].map((x,i)=>x/cpu[1][i]);
    console.log(JSON.stringify({name:name+' thread CPU',loops,pairs,baselineMs:q(cpu[0]),candidateMs:q(cpu[1]),pairedMedian:q(cr),pairedQ1:q(cr,.25),pairedQ3:q(cr,.75),wins:cr.filter(x=>x>1).length,rows:cpu}));
  }
  console.log(JSON.stringify({name,loops,pairs,baselineMs:q(rows[0]),candidateMs:q(rows[1]),pairedMedian:q(ratios),pairedQ1:q(ratios,.25),pairedQ3:q(ratios,.75),wins:ratios.filter(x=>x>1).length,rows}));
}
for (const [name,inputs] of [['chat',jobs],['varied',[varied]]]){
  bench(name+' readArchiveSegmentContentOnly',inputs,(m,t)=>m.readArchiveSegmentContentOnly(t.input,{expectedAnchor:t.direct.expectedAnchor}).records.at(-1).vertexDigest.charCodeAt(0));
}
console.log('sink',sink);
function payload(input){
  let offset = 17;
  while(input[offset++]>=128){}
  return input.subarray(offset);
}
const archived = jobs.concat([varied]).map(job=>{
  const bytes = payload(job.direct.contentChunk);
  const raw = Uint8Array.from(inflateRawSync(bytes));
  assert.deepEqual(b.inflateRawBoundedPure(bytes,raw.length),raw);
  return {bytes,raw};
});
console.log('wire + raw sizes and BTYPE',archived.map(({bytes,raw})=>[bytes.length,raw.length,bytes[0]>>1&3]));
bench('chat inflateRawBoundedPure',archived.slice(0,3),(m,t)=>m.inflateRawBoundedPure(t.bytes,t.raw.length).length,8);
bench('varied inflateRawBoundedPure',archived.slice(3),(m,t)=>m.inflateRawBoundedPure(t.bytes,t.raw.length).length,8);
let seed=0x57564535;
function random(n) {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return (seed>>>0)%n;
}
function mutate(data,mode){
  const out = Uint8Array.from(data);
  if(mode===0) return out;
  if(mode===1) return out.slice(0,random(out.length));
  if(mode===2) return Uint8Array.from([...out,random(256)]);
  for(let i=0;i<(mode===3 ? 1:3);i++) out[random(out.length)] ^= 1 << random(8);
  return out;
}
const counters = {exact:[0,0],deflate:[0,0],segment:[0,0]};
function outcome(fn){
  try {return {ok:true,value:fn()};} catch(error){return {ok:false,name:error.name,message:error.message};}
}
const seeds = [
  {}, {msg:'abc',when:1791662400123}, {bom:'\uFEFFbad'}, {'\uFEFFbad':null},
  {x:[Number.MAX_SAFE_INTEGER,-Number.MAX_SAFE_INTEGER,Math.PI,null,true,false]},
  {'😀':'𝄞'},
  {big:new Map([[1,'a'],[2,'b']]),set:new Set(['α','β']),b:new Uint8Array([0,127,128,255])},
  {a:new Float32Array([1,0.25]),b:new Int32Array([-1,2]),c:new Uint32Array([42]),d:new Float64Array([0.125])},
  {u:'x'.repeat(128),a:[-1,-8192,8191,8192,2**48,2**49,2**50]},
  {['__proto__']:{constructor:true}},null,7,[1],new Map()
].map(x=>a.encodeCanonical(x));
seeds.push(Uint8Array.of(8,1,5,1,97,3,128,0),Uint8Array.of(8,1,5,1,97,5,2,192,128),Uint8Array.from([8,1,5,1,97,...Array(129).fill([7,1]).flat(),0]));
for(let i=0;i<10000;i++){
  const bytes = mutate(seeds[i%seeds.length],random(6));
  const ref = outcome(()=>a.decodeCanonicalExactness(bytes,{maxBytes:1048576,maxDepth:128,maxItems:1000000}));
  const valid = ref.ok && ref.value.exact && ref.value.value!==null && typeof ref.value.value==='object' && Object.getPrototypeOf(ref.value.value)===null;
  const exact = baselineRoot ? outcome(()=>b.scanCanonicalFieldSlices(bytes,[],[])?.exact).value === true : b.isExactCanonicalObject(bytes);
  assert.equal(exact,valid,'canonical exactness '+i+' '+Buffer.from(bytes).toString('hex'));
  counters.exact[+valid]++;
}
const corpora = [new Uint8Array(0),new Uint8Array(1),new Uint8Array(1024).fill(65),Uint8Array.from({length:131072},(_,i)=>i%251),Uint8Array.from({length:1024},()=>random(256)),Uint8Array.from({length:2048},()=>random(8))];
const streams = [];
for (const raw of corpora) {
  for(const bytes of [a.deflateRawPure(raw),...[{strategy:4},{level:0},{level:6}].map(opts=>Uint8Array.from(deflateRawSync(raw,opts)))]){
    assert.deepEqual(a.inflateRawBoundedPure(bytes,raw.length),raw);
    assert.deepEqual(b.inflateRawBoundedPure(bytes,raw.length),raw);
    if(raw.length>0) assert.throws(()=>b.inflateRawBoundedPure(bytes,raw.length-1),RangeError);
    if(raw.length<8192) streams.push({raw,bytes});
  }
}
for(let i=0;i<4000;i++){
  const {raw,bytes} = streams[random(streams.length)];
  const data = mutate(bytes,random(6));
  const cap = random(4)===0 ? Math.max(0,raw.length-1) : raw.length;
  const trial=m=>outcome(()=>m.inflateRawBoundedPure(data,cap));
  const expected=trial(a);
  assert.deepEqual(trial(b),expected,'inflate differential '+i);
  counters.deflate[+expected.ok]++;
}
for(const mixed of [false,true]){
  const {direct} = fixture(8,mixed,12);
  const body = payload(direct.contentChunk);
  const header = direct.contentChunk.slice(0,direct.contentChunk.length-body.length);
  const raw = inflateRawSync(body);
  for(let i=0;i<500;i++){
    const changed = mutate(raw,3+random(2));
    const compressed = deflateRawSync(changed);
    const contentChunk = Uint8Array.from([...header,...compressed]);
    const trial=m=>outcome(()=>m.decodeColumnarArchiveContentChunk({...direct,contentChunk}));
    const expected=trial(a);
    assert.deepEqual(trial(b),expected,'segment differential '+i);
    counters.segment[+expected.ok]++;
  }
}
console.log('Differential counts [rejected or inexact, accepted]',JSON.stringify(counters));
if(!useCore){
  const bytes=Uint8Array.from({length:8193},()=>random(256));
  const sizes=[...Array.from({length:256},(_,i)=>i+1),511,512,513,1023,1024,1025,4095,4096,4097,8191,8192];
  for(const n of sizes){
    const preimage=bytes.slice(0,n);
    assert.equal(b.digestReconstructedVertexWasm(preimage),hash('ts-drp/vertex/v3',preimage));
  }
  assert.equal(b.digestReconstructedVertexWasm(new Uint8Array()),null);
  assert.equal(b.digestReconstructedVertexWasm(bytes),null);
  console.log('WASM vertex hash lengths passed',sizes.length,'plus 0 and 8193 fallback');
}
if (process.argv.includes('--browser')) {
  const localRequire = createRequire(join(root,'package.json'));
  const esbuild = localRequire('esbuild');
  const {chromium} = localRequire('@playwright/test');
  const sources = [];
  for(const which of ['base','candidate']){
    const resolveDir = join(scratch,which,'packages/compaction/dist/src');
    const script = esbuild.buildSync({
      stdin:{contents:'export {readArchiveSegmentContentOnly} from "./archive.js"; export {inflateRawBoundedPure} from "./archive-columnar.js"',resolveDir},
      globalName: which, write:false, bundle:true, format:'iife', target:'es2020', platform:'browser',
    });
    sources.push(script.outputFiles[0].text);
  }
  const browser = await chromium.launch({headless:true,...(process.env.CHROMIUM_PATH ? {executablePath:process.env.CHROMIUM_PATH} : {})});
  try{
    const page = await browser.newPage();
    console.log('Chromium',browser.version());
    page.on('console', msg=>console.log(msg.text()));
    for(const content of sources) await page.addScriptTag({content});
    await page.addScriptTag({content:'var a=base,b=candidate,sink=0;'+bench.toString()+payload.toString()});
    await page.evaluate(({fixtures,limits})=>{
      if(typeof process!=='undefined')throw Error('native process unexpectedly present');
      const testCases = fixtures.map(f=>{
        const bytes=Uint8Array.from(f.chunk);
        const input = {limits,expectedSegmentDigest:f.digest,exactCanonicalDescriptorBytes:Uint8Array.from(f.descriptor),chunks:new Map([[f.key,bytes]])};
        const options={expectedAnchor:f.anchor};
        const left = base.readArchiveSegmentContentOnly(input,options);
        const right = candidate.readArchiveSegmentContentOnly(input,options);
        if(!left.allAnchorsMatch || !right.allAnchorsMatch || left.records.length!==1000 || right.records.length!==1000) throw Error('anchor or record count');
        left.records.forEach((x,i)=>{
          const y=right.records[i],z=x.exactCanonicalPreimageBytes,w=y.exactCanonicalPreimageBytes;
          if(x.vertexDigest!==y.vertexDigest || x.vertexDigest!==f.digests[i] || x.ordinal!==y.ordinal || z.length!==w.length || z.some((v,j)=>v!==w[j])) throw Error('record '+i);
        });
        const deflated=payload(bytes);
        const rawLength=f.rawLength;
        const leftRaw=base.inflateRawBoundedPure(deflated,rawLength);
        const rightRaw=candidate.inflateRawBoundedPure(deflated,rawLength);
        if(leftRaw.length!==rawLength || rightRaw.length!==rawLength || leftRaw.some((v,j)=>v!==rightRaw[j])) throw Error('inflate');
        return {input,options,deflated,rawLength};
      });
      bench('Chromium chat readArchiveSegmentContentOnly',testCases.slice(0,3),(m,t)=>m.readArchiveSegmentContentOnly(t.input,t.options).records.at(-1).vertexDigest.charCodeAt(0),2);
      bench('Chromium varied readArchiveSegmentContentOnly',testCases.slice(3),(m,t)=>m.readArchiveSegmentContentOnly(t.input,t.options).records.at(-1).vertexDigest.charCodeAt(0),2);
      bench('Chromium chat inflateRawBoundedPure',testCases.slice(0,3),(m,t)=>m.inflateRawBoundedPure(t.deflated,t.rawLength).length,12);
      console.log('Chromium compared 4000 preimages, digests and ordinals. Sink '+sink);
    },{fixtures:jobs.concat([varied]).map(({args,input,direct},i)=>({chunk:Array.from(direct.contentChunk),descriptor:Array.from(input.exactCanonicalDescriptorBytes),digest:input.expectedSegmentDigest,key:[...input.chunks.keys()][0],digests:args.records.map(r=>r.vertexDigest),anchor:direct.expectedAnchor,rawLength:archived[i].raw.length})),limits});
  } finally {
    await browser.close();
  }
}
