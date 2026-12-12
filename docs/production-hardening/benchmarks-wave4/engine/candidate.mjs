import { readFileSync } from 'node:fs'
export function withRanks(source) {
  const start=source.indexOf('type ApplicationProjectionOrderMemo =')
  const end=source.indexOf('export type V3SpeculativeIngressResult',start)
  let part=source.slice(start,end)
  function sub(a,b){
    const n=part.replace(a,b)
    if (n===part) throw new Error('Source drift: '+a)
    part=n
  }
  sub('digests: string[];\n\t\tranks: Map<string, number>;', 'ranks: ProjectionRanks;')
  sub('projected, digests: order, ranks','projected, ranks')
  sub('ReflectApply(MapPrototypeGet, ranks, [dependency]) as number | undefined','ranks.rank(dependency)')
  sub(/let at = last \+ 1;[\s\S]*?\[order\[position\] as string, position\]\);/,'ranks.insertAfter(last, digest);')
  sub('const equal =','const order = ranks.snapshot();\n\t\tconst equal =')
  sub(/digests,\s+ranks: new IntrinsicMap\(digests.map\(\(digest, position\) => \[digest, position\] as const\)\),/,'ranks: new ProjectionRanks(digests),')
  sub('[...derived.digests]','derived.ranks.snapshot()')
  sub('size: derived.digests.length','size: ranks.length')
  sub('ReflectApply(MapPrototypeGet, ranks, [digest]) as number | undefined','ranks.rank(digest)')
  return source.slice(0,start)+readFileSync(new URL('./blocks.ts', import.meta.url),'utf8')+'\n'+part+source.slice(end)
}
export function withFold(source) {
  const start=source.indexOf('function foldApplicationProjection(')
  const end=source.indexOf('\n}',start)+2
  let part=source.slice(start,end)
  function sub(a,b){
    const n=part.replace(a,b)
    if (n===part) throw new Error('Source drift: '+a)
    part=n
  }
  sub('let projection: ReturnType<typeof deriveApplicationProjectionOrder>;', 'let digests: readonly string[];\n\tlet projected = vertices;')
  sub('const index = new CausalityIndex(vertices, topologicalOrder(vertices, anchorDigest), {', 'const order = topologicalOrder(vertices, anchorDigest);\n\t\tconst index = new CausalityIndex(vertices, order, {')
  sub(/projection = deriveApplicationProjectionOrder\([\s\S]*?\);/,`const controls = new IntrinsicSet(registration.controlVertices);
		if (controls.size === 0) {
			// The input was just validated, including dependency antichains. Without controls
			// projection changes only dependency array order, which Kahn and apply do not observe.
			digests = order;
		} else {
			const projection = deriveApplicationProjectionOrder(registration.payload, vertices, controls, index);
			if (projection === undefined) return undefined;
			digests = projection.order.digests;
			projected = projection.vertices;
		}`)
  sub('\n\tif (projection === undefined) return undefined;', '')
  sub('for (const hash of topologicalOrder(projection.vertices, anchorDigest))', 'for (const hash of digests)')
  sub('const vertex = projection.vertices.get(hash);','const vertex = projected.get(hash);')
  return source.slice(0,start)+part+source.slice(end)
}
