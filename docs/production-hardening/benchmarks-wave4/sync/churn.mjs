// Changing peer subsets before read() ever materializes all contributions.
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import assert from 'node:assert/strict';
import {createIndex} from './index.mjs';
const root=resolve(process.argv[2]||'.');
const sv=await import(pathToFileURL(resolve(root,'packages/node/src/internal/author-sequence-vector.ts')));
const hex=i=>createHash('sha256').update(String(i)).digest('hex');
const anchor=hex('w5');
const authors=Array.from({length:256},(_,i)=>hex(i)).sort();
const rows=authors.flatMap((author,i)=>Array.from({length:4},(_,authorSequence)=>Object.freeze({
  author,authorSequence,digest:hex('row'+(i*4+authorSequence)),envelopeBytes:Uint8Array.of(i,authorSequence)
})));
const ix=createIndex(sv,anchor,authors);
const admitted=[];
const build=local=>{
  const held=new Map(authors.map(a=>[a,[]]));
  for(const row of local) held.get(row.author).push(row.authorSequence);
  return sv.buildAuthorSequenceVector({authors,epochAnchorDigest:anchor,heldSequencesByAuthor:held,heldVertices:local});
};
let comparisons=0;
for(let i=0;i<rows.length;++i) {
  const row=rows[(i*619)%rows.length];
  ix.append(row);
  admitted.push(row);
  if (i%32!==31) continue;
  for(const m of [13,3,5,17]) {
    const remoteSv=build(admitted.filter((r,j)=>(j+i)%m<2));
    const got=ix.diff(remoteSv);
    const expected=sv.diffAuthorSequenceVector({localAnchorDigest:anchor,localAuthors:authors,localVertices:admitted,remoteSv});
    assert.deepEqual(got,expected);
    ++comparisons;
  }
}
assert.deepEqual(ix.read(),build(admitted));
console.log(JSON.stringify({outOfOrderAppends:admitted.length,comparisons,failures:0}));
if (global.gc) {
  const kept=[];
  const used=()=>{global.gc();global.gc();return process.memoryUsage().heapUsed};
  const group=()=>{for(let i=0;i<16;i++) {
    const index=createIndex(sv,anchor,authors,rows);
    index.read();
    kept.push(index);
  }};
  group();
  const a=used();group();const b=used();group();const c=used();
  console.log(JSON.stringify({roughExtraHeapBytesPer1024RowIndex:[(b-a)/16,(c-b)/16],retainedIndexes:kept.length}));
}
