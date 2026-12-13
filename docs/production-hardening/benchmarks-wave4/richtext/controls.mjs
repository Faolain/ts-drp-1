import * as A from './baseline/core.mjs'
import * as D from './full/core.mjs'
import assert from 'node:assert/strict'
import {readFileSync,writeFileSync} from 'node:fs'
const patched=readFileSync('full/core.mjs','utf8')
const mutate=async (name,old,change,example)=>{
  assert.equal(patched.split(old).length,2)
  const src='./full/mut-'+name+'.mjs'
  writeFileSync(src,patched.replace(old,change))
  const mutant=await import(src)
  const before=example(A), real=example(D), broken=example(mutant)
  assert.deepEqual(before,real)
  assert.notDeepEqual(before,broken)
  console.log(JSON.stringify({mutantKilled:name,before,broken}))
}
await mutate('endpoint','!pending.prior.positions.includes(pending.pos)','true',m=>{
 let s=m.createRichTextState('abcd')
 s=m.applyRichTextOperation(s,m.buildAddMarkOp(s,'A',0,1,3,'bold',undefined,'none'))
 m.resolveRichTextMarks(s)
 return m.resolveRichTextMarks(m.applyRichTextOperation(s,m.buildInsertOp(s,'B',0,1,'X')))
})
await mutate('missing-anchor','check.complete && check.positions.length','check.positions.length',m=>{
 let s=m.createRichTextState('abcde')
 const delayed=m.buildInsertOp(s,'x',0,3,'+')
 const future=m.applyRichTextOperation(s,delayed)
 s=m.applyRichTextOperation(s,m.buildAddMarkOp(future,'y',0,3,6,'bold'))
 m.resolveRichTextMarks(s)
 return m.resolveRichTextMarks(m.applyRichTextOperation(s,delayed))
})
await mutate('equal-start','spans[cursor].start < last','spans[cursor].start <= last',m=>{
 let s=m.createRichTextState('abcd')
 s=m.applyRichTextOperation(s,m.buildAddMarkOp(s,'A',0,1,3,'bold'))
 const next=m.applyRichTextOperation(s,m.buildAddMarkOp(s,'B',1,1,3,'italic'))
 return m.richTextDeltaToProseMirrorSteps(s,next)
})
let schedules=0
for(const policy of ['none','both','after','before'])for(const p of [0,1,2,3,4]){
 let common=A.createRichTextState('abcd')
 common=A.applyRichTextOperation(common,A.buildAddMarkOp(common,'w',11,1,3,'italic',undefined,policy))
 const ops=['A','B','C'].map(a=>A.buildInsertOp(common,a,23,p,a))
 let reference
 for(const order of ['012','021','102','120','201','210']){
  let x=common,y=Object.freeze({...common})
  for(const d of order){
   assert.deepEqual(A.resolveRichTextMarks(x),D.resolveRichTextMarks(y))
   x=A.applyRichTextOperation(x,ops[d]);y=D.applyRichTextOperation(y,ops[d])
   assert.deepEqual(x,y)
   assert.deepEqual(A.resolveRichTextMarks(x),D.resolveRichTextMarks(y))
  }
  const result=[x,A.resolveRichTextMarks(x)]
  reference??=result
  assert.deepEqual(reference,result)
  schedules++
 }
}
console.log(JSON.stringify({schedules}))
