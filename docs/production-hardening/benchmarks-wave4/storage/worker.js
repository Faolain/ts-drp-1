import {createOpfsBrowserRoomAheDurableStore,createOpfsBrowserRoomLiveJournalStore} from './index.ts';
import {acquireOpfsRoomSession} from './room-database.ts';
import {digestBlob} from '@ts-drp/storage';
import {encodeCanonical,decodeCanonical,hashDomain} from '@ts-drp/canonical';
import {createLiveJournalMaterial} from '../../../../tests/fixtures/phase-3a1b-p4/live-journal-contract.ts';
const check=(ok,reason)=>{if(!ok) throw Error('check failed '+JSON.stringify(reason))};
const result=r=>{check(r.ok,r);return r.value};
const hex=d=>Array.from(d,b=>b.toString(16).padStart(2,'0')).join('');
const gid=i=>i.toString(16).padStart(64,'0');
async function bench({useWal,databaseName,counts,blobSize,verify}) {
  self.useWal=useWal;
  self.Buffer={from:bytes=>({toString:format=>{check(format==="hex","fixture hex only");return hex(bytes)}})};
  const m=createLiveJournalMaterial(), {objectId}=m;
  delete self.Buffer;
  let stats;
  const proto=FileSystemSyncAccessHandle.prototype;
  for(const key of ['flush','write','truncate']) {
    const orig=proto[key];
    proto[key]=function(...args) {
      if(!stats)return orig.apply(this,args);
      const before=performance.now();
      const r=orig.apply(this,args);
      stats[key]++;
      if(key==='flush')stats.flushMs+=performance.now()-before;
      if(key==='write')stats.writeBytes+=r;
      return r;
    }
  }
  const start=performance.now();
  const session=await acquireOpfsRoomSession(databaseName);
  const db=session.db;
  check(db.synchronous===2 && db.prepare('PRAGMA locking_mode').get().locking_mode==='exclusive','durability');
  const ahe=await createOpfsBrowserRoomAheDurableStore({databaseName});
  const journal=await createOpfsBrowserRoomLiveJournalStore({databaseName});
  const stage=ahe[Symbol.for('ts-drp.storage-browser.aheCommitStagedGenerationBatch')];
  const install=bytes=>({objectId,exactCanonicalAnchorPreimageBytes:bytes,detachedAnchorSignature:m.signature,exactCanonicalParametersCarrierBytes:m.parametersBytes});
  const elapsedOpen=performance.now()-start;
  const originalExec=db.exec;
  db.exec=function(sql){const r=originalExec.call(db,sql);if(stats && /^COMMIT/i.test(sql))stats.commits++;return r};
  const rows=[];
  if(!verify){
    result(await journal.installGenesis(install(m.anchorBytes)));
    let head={kind:'none',objectId}, last=m.anchorDigest;
    const anchor=decodeCanonical(m.anchorBytes);
    for(let epoch=1;epoch<=counts;epoch++){
      const bytes=encodeCanonical({epoch,state:new Uint8Array(blobSize).fill(epoch)});
      const digest=result(digestBlob(bytes)), generationId=gid(epoch);
      const anchorBytes=encodeCanonical({...anchor,epoch,previousAnchor:last,cutDigest:'5'.repeat(64)});
      last=hex(hashDomain('ts-drp/epoch-anchor/v3',anchorBytes));
      stats={commits:0,flush:0,write:0,writeBytes:0,truncate:0,flushMs:0};
      const t=performance.now();
      result(await stage({objectId,generationId,baseExpectedHead:head,closure:[{digest,byteLength:bytes.length}],blobs:[{digest,bytes}],promotedDigests:[digest]}));
      const f1=stats.flush;
      head=result(await ahe.swapHead({objectId,generationId,expectedHead:head})).head;
      const f2=stats.flush;
      result(await journal.installEpochAnchor(install(anchorBytes)));
      rows.push({...stats,ms:performance.now()-t,stage:f1,swap:f2-f1,journal:stats.flush-f2});
      stats=undefined;
    }
  }
  const recovered=result(await ahe.recoverActiveGeneration(objectId));
  check(recovered.kind==='active' && recovered.head.generationId===gid(counts),recovered);
  check(db.prepare('PRAGMA integrity_check').get().integrity_check==='ok','integrity');
  check(db.prepare('PRAGMA foreign_key_check').all().length===0,'fk');
  check(db.prepare('SELECT count(*) AS n FROM journal_scopes').get().n===counts+1,'journal');
  const tables=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND (name LIKE 'ahe_%' OR name LIKE 'journal_%') ORDER BY name").all();
  const hash=async data=>hex(new Uint8Array(await crypto.subtle.digest('SHA-256',data)));
  const state={};
  for(const {name} of tables){
    const records=db.prepare('SELECT * FROM '+name).all();
    for(const record of records)for(const col in record)if(record[col] instanceof Uint8Array)record[col]=await hash(record[col]);
    state[name]=records.map(r=>JSON.stringify(r)).sort();
  }
  const digest=await hash(new TextEncoder().encode(JSON.stringify(state)));
  const base={mode:db.journalMode,digest,elapsedOpen};
  if(verify){
    await ahe.close();await journal.close();session.releaseRef();
    return base;
  }
  const totals=Object.fromEntries(Object.keys(rows[0]).map(k=>[k,rows.reduce((sum,r)=>sum+r[k],0)]));
  const sorted=rows.map(r=>r.ms).sort((a,b)=>a-b);
  // Ensure a failed late promotion cannot leave a partial staged generation.
  const bytes=encodeCanonical({epoch:counts+1,state:'fail'}),digest2=result(digestBlob(bytes));
  const failed=await stage({objectId,generationId:gid(counts+1),baseExpectedHead:recovered.head,closure:[{digest:digest2,byteLength:bytes.length}],blobs:[{digest:digest2,bytes}],promotedDigests:['f'.repeat(64)]});
  check(!failed.ok && failed.failedStepKind==='promoteReference',failed);
  // Force a spill during an open, multi-table transaction. Parent terminates this Worker without close or rollback.
  db.exec('PRAGMA cache_size=5; BEGIN IMMEDIATE; DELETE FROM journal_scopes; DELETE FROM ahe_promotions; DELETE FROM ahe_generations;');
  check(db.prepare('SELECT count(*) AS n FROM journal_scopes').get().n===0,'delete');
  return {...base,totals,p50:sorted[Math.ceil(counts*.5)-1],p95:sorted[Math.ceil(counts*.95)-1],max:sorted.at(-1),flushByEpoch:rows.map(r=>r.flush)};
}
self.onmessage=e=>bench(e.data).then(v=>self.postMessage(v),error=>self.postMessage({error:String(error.code)+' '+String(error)+' '+error.stack}));
