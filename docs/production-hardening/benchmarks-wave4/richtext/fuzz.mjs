import * as A from './baseline/core.mjs'
import {readFileSync,writeFileSync} from 'node:fs'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
const input=readFileSync('full/core.mjs','utf8')
assert(input.includes('return translateProjection(state, pending);'))
writeFileSync('full/counted.mjs', 'export let hits = 0, attempts = 0;\n'+input.replace('return translateProjection(state, pending);', 'return (hits++,translateProjection(state, pending));').replace('projectedInserts.delete(state);','attempts++;projectedInserts.delete(state);'))
const D=await import('./full/counted.mjs')
const digest=createHash('sha256')
let tested=0,epochs=0,displaced=0,duplicates=0,concurrent=0,branches=0, bounded=0
const compare=(x,y)=>{assert.equal(JSON.stringify(x),JSON.stringify(y))}
function step(pair,make,op=null) {
 const [a,b]=pair
 const oa=op??make(A,a), ob=op??make(D,b)
 compare(oa,ob)
 const before=JSON.stringify(b)
 const ma=A.resolveRichTextMarks(a), mb=D.resolveRichTextMarks(b)
 compare(ma,mb)
 const x=A.applyRichTextOperation(a,oa), y=D.applyRichTextOperation(b,ob)
 compare(x,y)
 assert.equal(JSON.stringify(b),before)
 assert(Object.isFrozen(y)&&Object.isFrozen(y.runs)&&Object.isFrozen(y.markOps))
 const marks=A.resolveRichTextMarks(x), cand=D.resolveRichTextMarks(y)
 compare(marks,cand)
 assert(Object.isFrozen(cand)&&cand.every(Object.isFrozen))
 assert.equal(A.getRichTextVisibleText(x),D.getRichTextVisibleText(y))
 assert.equal(A.getRichTextTombstoneCount(x),D.getRichTextTombstoneCount(y))
 compare(A.richTextDeltaToProseMirrorSteps(a,x,{docOffset:1}),D.richTextDeltaToProseMirrorSteps(b,y,{docOffset:1}))
 digest.update(JSON.stringify([oa,marks]))
 tested++
 return [x,y]
}
const newPair=t=>[A.createRichTextState(t),D.createRichTextState(t)]
const marks=['bold','italic','underline','strike','code','link','comment']
const policies=['before','after','both','none']
const seed=0x1414beef
let s=seed
const rand=n=>{s^=s<<13;s^=s>>>17;s^=s<<5;return(s>>>0)%n}
const attr=(type,i)=>type==='link'?{href:'https://example.org/'+i%5}:type==='comment'?{commentId:'m'+i%7}:undefined
const writers=Array.from({length:8},(_,i)=>String(i+1).repeat(64))
const chars=['a','p','🌍','xy','ç','⛅','漢','\n']
for(let e=0;e<12;e++) {
 let pair=newPair('The quick 🦆 jumped over the brown fox. '.repeat(2)), saved,late
 for(let i=0;i<200;i++){
   const [a]=pair, len=A.getRichTextVisibleLength(a), pos=rand(len+1), end=Math.min(len,pos+rand(6))
   const author=writers[rand(8)],seq=i*8, t=marks[rand(7)], policy=policies[rand(4)], text=chars[rand(chars.length)]
   let roll=rand(100)
   const op=len<14||roll<46?(m,d)=>m.buildInsertOp(d,author,seq,pos,text):
    roll<61?(m,d)=>m.buildDeleteOp(d,author,seq,pos,end):
    roll<70?(m,d)=>m.buildReplaceRangeOp(d,author,seq,pos,end,text):
    roll<90?(m,d)=>m.buildAddMarkOp(d,author,seq,pos,end,t,attr(t,i),policy):
    (m,d)=>m.buildRemoveMarkOp(d,author,seq,pos,end,t,i%2?attr(t,i):undefined)
   if(i%40===0){saved=pair}
   pair=step(pair,op)
   if(i%30===7){pair=step(pair,null,op(A,a));duplicates++}
   if(i%20===2){pair=step(pair,null,A.buildInsertOp(a,'Z',seq,pos,'✔'));concurrent++}
   if(i%40===33){step(saved,(m,d)=>m.buildInsertOp(d,'fork',seq,pos,'B'));branches++}
   if(i%100===98)late=A.buildInsertOp(a,'offline',seq,pos,'雪')
   if(i%100===99){pair=step(pair,null,{action:'compactEpoch'});epochs++;pair=step(pair,null,late);displaced++}
 }
}
// Every ordered pair of nonempty intervals over abc, all expansion policies,
// older link, newer link, each of the four insertion gaps, on the same retained parent.
for(let a=0;a<3;a++)for(let b=a+1;b<=3;b++)for(let c=0;c<3;c++)for(let d=c+1;d<=3;d++)
for(const p of policies)for(const q of policies){
 let pair=newPair('abc')
 pair=step(pair,(m,s)=>m.buildAddMarkOp(s,'A',0,a,b,'link',{href:'X'},p))
 pair=step(pair,(m,s)=>m.buildAddMarkOp(s,'B',1,c,d,'link',{href:'Y'},q))
 for(let i=0;i<=3;i++){step(pair,(m,s)=>m.buildInsertOp(s,'A',5,i,'🌍'));bounded++}
}
// Active mark before its referenced insertion. A missing anchor cannot be reused.
let pair=newPair('abcdef')
const delayed=A.buildInsertOp(pair[0],'x',0,3,'x')
const extended=A.applyRichTextOperation(pair[0],delayed)
pair=step(pair,null,A.buildAddMarkOp(extended,'y',0,3,7,'bold'))
step(pair,null,delayed)
assert(D.hits>0&&D.attempts>D.hits)
console.log(JSON.stringify({tested,seed,bounded,epochs,displaced,duplicates,concurrent,branches,hits:D.hits,attempts:D.attempts,sha256:digest.digest('hex')}))
