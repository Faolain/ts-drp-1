import {readFileSync} from 'node:fs'
for(const o of readFileSync(process.argv[2]??'final.jsonl','utf8').trim().split('\n').filter(Boolean).map(JSON.parse)){
 if(!o.outputs){console.log(o);continue}
 console.log(o.name,...Object.entries(o.outputs).map(([k,v])=>[k,v.wallMedian,v.cpuMedian,(o.outputs.baseline.cpuMedian/v.cpuMedian).toFixed(2),v.cpu.filter((x,i)=>x<o.outputs.baseline.cpu[i]).length]))
}
