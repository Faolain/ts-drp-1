import * as A from './baseline/core.mjs'
import * as B from './copy/core.mjs'
import * as C from './candidate/core.mjs'
import * as D from './full/core.mjs'
import * as E from './adapter/core.mjs'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import os from 'node:os'
const names=['baseline','copy','copyProjection','all','adapter']
const all=[A,B,C,D,E]
const authors=Array.from({length:8},(_,i)=>String(i+1).repeat(64))
const types=['bold','italic','underline','strike','code','link','comment']
const expand=['after','before','both','none']
const attrs=(t,i)=>t==='link'?{href:'https://example.org/'+i%5}:t==='comment'?{commentId:'c'+i%3}:undefined
const seed=0x14b5eed
function rng(s=seed){return n=>{s^=s<<13;s^=s>>>17;s^=s<<5;return (s>>>0)%n}}
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex')
const apply=(m,s,o)=>m.applyRichTextOperation(s,o)
const runs=(n)=>{let s=B.createRichTextState('');for(let i=0;i<n;i++) s=apply(B,s,B.buildInsertOp(s,authors[i%8],4*i,4*i,'word'));assert.equal(s.runs.length,n);return s}
const marked=(n)=>{let s=B.createRichTextState('abcdefgh'.repeat(n));for(let i=0;i<n;i++)s=apply(B,s,B.buildAddMarkOp(s,authors[i%8],i,8*i+1,8*i+6,types[i%5],undefined,i===0?'both':expand[i%4]));assert.equal(B.resolveRichTextMarks(s).length,n);return s}
const rounds=+(process.env.ROUNDS||9)
console.log(JSON.stringify({node:process.version,v8:process.versions.v8,arch:process.arch,platform:process.platform,load:os.loadavg(),rounds,seed}))
function trial(name,fixture,mode,n,variants) {
 const outputs={}
 const repeat=(v,n)=>{
   const m=all[v],rand=rng()
   let s=Object.freeze({...fixture}), check=0,last=[]
   m.getRichTextVisibleLength(s)
   if(mode==='resolve'||mode==='pm'||mode==='edge'||mode==='pmMark')m.resolveRichTextMarks(s)
   let cursor=Math.floor(m.getRichTextVisibleLength(s)/16)*8+3
   const cpu0=process.threadCpuUsage(), start=performance.now()
   for(let i=0;i<n;i++){
    const len=m.getRichTextVisibleLength(s)
    const pos=rand(len-4)
    const a=authors[0], seq=100000+i
    const o=mode==='del'?m.buildDeleteOp(s,a,seq,pos,pos+1):
      mode==='mark'||mode==='pmMark'?m.buildAddMarkOp(s,a,seq,pos,pos+2,types[i%5]):
      m.buildInsertOp(s,a,seq,mode==='ins'?pos:mode==='end'?len:mode==='edge'?1:cursor++,'Q')
    const next=apply(m,s,o)
    if(mode==='resolve'||mode==='edge') last=m.resolveRichTextMarks(next)
    if(mode==='pm'||mode==='pmMark') last=m.richTextDeltaToProseMirrorSteps(s,next)
    check+=last.length
    s=next
   }
   const time=(performance.now()-start)*1000/n, cpu=process.threadCpuUsage(cpu0)
   const digest=hash([s,last,check])
   return {time: +time.toFixed(2), cpu: +((cpu.user+cpu.system)/n).toFixed(2),digest}
 }
 const med=a=>a.slice().sort((a,b)=>a-b)[a.length>>1]
 let expected
 for(const v of variants){outputs[names[v]]={wall:[],cpu:[]};repeat(v,n);repeat(v,n)}
 for(let r=0;r<rounds;r++)for(const v of r%2?[...variants].reverse():variants){
   const {time,cpu,digest}=repeat(v,n)
   expected??=digest
   assert.equal(digest,expected)
   outputs[names[v]].wall.push(time);outputs[names[v]].cpu.push(cpu)
 }
 for(const o of Object.values(outputs)){o.wallMedian=med(o.wall);o.cpuMedian=med(o.cpu)}
 console.log(JSON.stringify({name,n,outputs,expected}))
}
if(!process.env.ONLY_FUZZ){
 const frag=runs(1449),fmt=marked(512)
 trial('append-1',runs(1),'end',512,[0,1])
 trial('insert-random-1449',frag,'ins',256,[0,1])
 trial('delete-random-1449',frag,'del',256,[0,1])
 trial('append-1449',frag,'end',256,[0,1])
 trial('addMark-512',fmt,'mark',256,[0,1])
 trial('insert+resolve-512',fmt,'resolve',48,[0,1,2])
 trial('endpoint+resolve-512',fmt,'edge',32,[0,2])
 trial('insert+PM-512',fmt,'pm',8,[0,4,3])
 trial('mark+PM-512',fmt,'pmMark',6,[0,4,3])
 const fmt2=marked(1024)
 trial('insert+PM-1024',fmt2,'pm',4,[0,4,3])
}
if (!process.env.SKIP_FUZZ) await import('./fuzz.mjs')
