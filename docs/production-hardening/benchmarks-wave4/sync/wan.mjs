// In-memory source experiment, no workspace file writes.
// node --experimental-import-meta-resolve --experimental-strip-types wan.mjs /path/to/checkout
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createRequire} from 'node:module';
import {performance} from 'node:perf_hooks';
import assert from 'node:assert/strict';
const root = resolve(process.argv[2] || '.');
const esbuild = createRequire(resolve(root,'package.json'))('esbuild');
const url = p => pathToFileURL(resolve(root,p)).href;
const sv = await import(url('packages/node/src/internal/author-sequence-vector.ts'));
const {Message,MessageType}=await import(url('packages/types/dist/src/index.js'));
const {streamPair}=await import(import.meta.resolve('@libp2p/utils',url('packages/network/dist/src/direct-sessions.js')));
// Compile the exact current sources, resolving their imports against built packages.
async function load(file, change = s=>s) {
  const source = change(readFileSync(resolve(root,file),'utf8'));
  const base = url(file.replace('/src/', '/dist/src/').replace(/\.ts$/,'.js'));
  let {code}=esbuild.transformSync(source,{format:'esm',target:'esnext',loader:'ts'});
  code=code.replace(/from "([^"]+)"/g, (_,p)=>'from '+JSON.stringify(import.meta.resolve(p,base)));
  return import('data:text/javascript;base64,'+Buffer.from(code).toString('base64'));
}
// Demo ONLY on a pinned same-class RT stream. For production, require a negotiated
// single-session capability and byte budget, and keep legacy/mixed-class sends serial.
function window4(s) {
  const start=s.indexOf('for (const batch of diff.batches) {');
  const end=s.indexOf('// Capture epoch-retirement cancellation',start);
  assert.ok(start>0 && end>start);
  const old=s.slice(start,end).trim();
  const body=old.slice(old.indexOf('{')+1,-1).replace(/deltaSendFailed = true;\s*break;/,'deltaSendFailed = true;');
  assert.ok(body.includes('acknowledged: true') && !body.includes('break;'));
  return s.slice(0,start)+`
  const sendOne = async batch => {${body}};
  for (let i=0; i<diff.batches.length;) {
    if (registration.closed || diff.signal?.aborted) return;
    const group = [];
    let budget = 32 * 1024;
    while (i < diff.batches.length && group.length < 4) {
      const batch = diff.batches[i];
      const size = batch.envelopes.reduce((n,bytes)=>n+bytes.length+4,128);
      if (group.length && (size>8192 || size>budget)) break;
      group.push(batch);
      i++;
      budget -= size;
      if (size>8192) break;
    }
    const done=await Promise.allSettled(group.map(sendOne));
    if(done.some(r=>r.status==='rejected')) deltaSendFailed=true;
    if(deltaSendFailed) break;
  }
  `+s.slice(end);
}
const {DirectMessageSessions} = await load('packages/network/src/direct-sessions.ts');
const {NodeRoomNetworkAdapter:Serial}=await load('packages/node/src/room-network.ts');
const {NodeRoomNetworkAdapter:Windowed}=await load('packages/node/src/room-network.ts', window4);
const anchor='b'.repeat(64);
const acl=Array.from({length:32},(_,i)=>i.toString(16).padStart(64,'0'));
const full=acl.flatMap((author,i)=>Array.from({length:8},(_,seq)=>{
  const envelopeBytes = new Uint8Array(256);
  envelopeBytes[0]=i; envelopeBytes[1]=seq;
  return {author,authorSequence:seq,envelopeBytes,digest:(8*i+seq).toString(16).padStart(64,'0')};
}));
const held=full.filter(e=>e.authorSequence===0||e.authorSequence===3);
const vector=(entries,kind)=>sv.buildAuthorSequenceVector({epochAnchorDigest:anchor,authors:acl,heldVertices:entries,kind,
  heldSequencesByAuthor:new Map(acl.map(a=>[a,entries.filter(e=>e.author===a).map(e=>e.authorSequence)]))});
const ask=vector(held,'ask'), reply=vector(full,'reply');
const plan=sv.diffAuthorSequenceVector({localAnchorDigest:anchor,localAuthors:acl,localVertices:full,
  maxVerticesPerBatch:16,remoteSv:ask});
assert.equal(plan.batches.length,12);
function delayData(stream,oneWay) {
  // The libp2p fixture's built-in delay serializes chunks. Add independent
  // propagation latency at each endpoint so bandwidth and RTT are distinct.
  const onData=stream.onData.bind(stream);
  stream.onData = bytes => setTimeout(()=>{if (stream.status==='open') onData(bytes);},oneWay);
}
async function trial(Adapter, rtt, fault='none') {
  let released=0, sent=0, active=0, peak=0, control, finish;
  const completion=new Promise(resolve=>{finish=resolve});
  const received=[], batches=[], channels=[], controller=new AbortController();
  const recvNet={peerId:'joiner',getAllPeers:()=>['creator'],subscribe(){},unsubscribe(){},gossipTopicFor(){}};
  const receiver=new Serial(recvNet,{close(){}});
  const open=adapter=>adapter.open('creator:14d000112233445566778899aabbccdd','creator',async()=>{},()=>{});
  const dest=open(receiver);
  dest.setIngressHandler('sv',()=>{},m=>{received.push(m.data);});
  let inAdmission=0, peakAdmission=0, admitted=0;
  dest.setAuthorSequenceVectorSync({read:()=>ask, diff:()=>{throw new Error('unexpected reverse diff')},
    async admitEnvelope(m) {
      ++inAdmission;
      peakAdmission=Math.max(peakAdmission,inAdmission);
      received.push(m.data);
      await new Promise(resolve=>setTimeout(resolve,1));
      --inAdmission; ++admitted;
    }
  });
  const inbound=new DirectMessageSessions(async frame=>{
    const msg=Message.decode(frame);
    const batch=sv.decodeAuthorSvDeltaBatch(msg.data);
    batches.push(batch.batchIndex);
    assert.ok(receiver.route(msg));
  });
  const outbound=new DirectMessageSessions(async()=>{});
  const conn=Object.assign(new EventTarget(),{status:'open',remotePeer:'joiner',
    async newStream(protocol){
      assert.ok(protocol.endsWith('/rt'));
      const [a,b]=await streamPair({delay:0,protocol,capacity:64});
      delayData(a,rtt/2);delayData(b,rtt/2);
      channels.push(inbound.serve(b,{remotePeer:'creator'},'rt'));
      return a;
    }
  });
  const net={peerId:'creator',getAllPeers:()=>['joiner'],subscribe(id){control=id},unsubscribe(){},gossipTopicFor(){},
    async sendMessage(peer,msg,opts) {
      assert.equal(peer,'joiner');
      assert.equal(opts.acknowledged,true);
      const i=sent++; active++; peak=Math.max(peak,active);
      try {
        if (fault==='fail' && i===1) throw new Error('synthetic send failure');
        if (fault==='abort' && i===1) setTimeout(()=>controller.abort(),1);
        await outbound.send(conn,Message.encode(msg).finish(),opts);
      } finally {active--}
    }
  };
  const sender=new Adapter(net,{close(){}});
  const src=open(sender);
  src.setAuthorSequenceVectorSync({read:()=>reply,diff:()=>({...plan,signal:controller.signal,
    release(){released++;finish({active,ms:performance.now()-start});}})});
  const msg=Message.create({type:MessageType.MESSAGE_TYPE_CUSTOM,objectId:control,
    sender:'joiner',data:sv.encodeAuthorSequenceVector(ask)});
  const deadline=AbortSignal.timeout(5000);
  const start=performance.now();
  try {
    assert.ok(sender.route(msg));
    const result=await Promise.race([completion,new Promise((_,reject)=>deadline.addEventListener('abort',()=>reject(new Error('timeout'))))]);
    assert.equal(result.active,0);
    if(fault==='none') {
      assert.equal(sent,12);
      assert.ok(peakAdmission<=8 && peakAdmission>0);
      assert.equal(admitted,192);
      assert.deepEqual(batches,Array.from({length:12},(_,i)=>i));
      assert.deepEqual(received,plan.missingVertices.map(e=>e.envelopeBytes));
      assert.equal(channels.length,1);
      assert.equal(peak,Adapter===Serial?1:4);
    } else assert.ok(sent<=4);
    return {ms:+result.ms.toFixed(1),peak,sent,received:received.length,released};
  } finally {
    await Promise.all([src.close(),dest.close()]);
    outbound.closeAll();inbound.closeAll();
    await Promise.all(channels);
    assert.equal(released,1);
  }
}
const count=Number(process.argv[3]||3);
await trial(Serial,50); await trial(Windowed,50);
for (const rtt of [50,100,200]) {
  const a=[],b=[];
  for(let i=0;i<count;i++) {
    for(const Adapter of (i%2 ? [Windowed,Serial] : [Serial,Windowed])) {
      const result=await trial(Adapter,rtt);
      (Adapter===Serial?a:b).push(result.ms);
    }
  }
  const mid=x=>x.slice().sort((a,b)=>a-b)[x.length>>1];
  console.log(JSON.stringify({rtt,serial_ms:a,window4_ms:b,ratio:+(mid(a)/mid(b)).toFixed(2),received:192,orderedFrames:12}));
}
for(const fault of ['fail','abort']) console.log(JSON.stringify({fault,...await trial(Windowed,50,fault)}));
