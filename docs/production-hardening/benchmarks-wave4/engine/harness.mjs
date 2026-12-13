import {createRequire} from 'node:module'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
const req=createRequire(resolve('package.json'))
const {transformSync}=req('esbuild')
const canonical=await import(resolve('packages/canonical/dist/src/exact.js'))
const linear=await import(resolve('packages/compaction/dist/src/linearize.js'))
export const source=readFileSync('packages/node/src/v3-live.ts','utf8')
export const baselineSource=process.env.DRP_WAVE4_BASELINE
  ? readFileSync(resolve(process.env.DRP_WAVE4_BASELINE,'packages/node/src/v3-live.ts'),'utf8')
  : undefined
export function harness(s){
  const chunk=(from,to)=>{const i=s.indexOf(from),j=s.indexOf(to,i+1);if(i<0||j<0)throw new Error(from);return s.slice(i,j)}
  const fn=(name)=>{const i=s.indexOf('function '+name+'('),j=s.indexOf('\n}',i+1);if(i<0||j<0) throw new Error(name);return s.slice(i,j+2)}
  const program=[
    chunk('const ArrayIsArray =','const DRP_ERROR_BRAND ='),chunk('const DIGEST_HEX =',';')+';',
    ...['isObject','isDigestHex','nextCapturedMapIterator','copyCloseVertices'].map(fn),
    chunk('function projectedApplicationDependencies(','export type V3SpeculativeIngressResult'),
    fn('foldApplicationProjection'),
    'const v3HandleRegistrations = new WeakMap(); const currentRegistration = () => true; const noteRoomOrderWork = () => {};',
    `return {tail:readV3ApplicationProjectionOrderTail, full:deriveApplicationProjectionOrder, fold:foldApplicationProjection, newPlane(reg){const plane={}; v3HandleRegistrations.set(plane,reg);return plane},snapshot(reg){const memo=currentApplicationProjectionOrderMemo(reg);return materializedApplicationProjectionOrder(reg,memo).order.digests}}`
  ].join('\n').replaceAll('export ','')
  const js=transformSync(program,{loader:'ts',target:'es2022'}).code
  return new Function('CausalityIndex','topologicalOrder','canonicalWidth',js)(linear.CausalityIndex,linear.topologicalOrder,canonical.canonicalWidth)
}
export const {CausalityIndex,topologicalOrder}=linear
