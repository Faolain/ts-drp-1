import assert from 'node:assert/strict'
import {readFileSync,writeFileSync} from 'node:fs'
const counted=async v=>{
 const src=readFileSync(v+'/core.mjs','utf8')
 const target='function sameMarkSpan(a, b) {'
 assert.equal(src.split(target).length,2)
 writeFileSync(v+'/matches.mjs','export let calls=0;export const reset=()=>{calls=0};\n'+src.replace(target,target+'calls++;'))
 return import('./'+v+'/matches.mjs')
}
const A=await counted('baseline'), E=await counted('adapter')
for(const n of [64,256,512,1024]){
 let s=E.createRichTextState('abcdefgh'.repeat(n))
 for(let i=0;i<n;i++)s=E.applyRichTextOperation(s,E.buildAddMarkOp(s,'A',i,8*i+1,8*i+6,'bold'))
 const next=E.applyRichTextOperation(s,E.buildInsertOp(s,'B',0,4*n+3,'X'))
 A.reset();E.reset()
 const prev=A.richTextDeltaToProseMirrorSteps(s,next), now=E.richTextDeltaToProseMirrorSteps(s,next)
 assert.deepEqual(prev,now)
 assert.equal(A.calls,n*(n+1)/2)
 assert.equal(E.calls,n)
 console.log(JSON.stringify({n,baselineSameMarkSpanCalls:A.calls,adapterSameMarkSpanCalls:E.calls,steps:prev.length}))
}
