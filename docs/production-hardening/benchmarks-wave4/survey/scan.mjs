// Run at the checkout root. This uses the TypeScript parser and a pinned git tree.
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {execFileSync} from 'node:child_process';
const ts=createRequire(resolve('package.json'))('typescript');
const sha=process.argv[2]??"c126606d9cb00406d42c5c4dbff29b8c5cdcbf1c";
const paths=execFileSync('git',['ls-tree','-r','--name-only',sha,'--'],{encoding:'utf8'}).trimEnd().split('\n').filter(p=>!p.startsWith('.logs/') && /\.(?:[mc]?[jt]sx?|as)$/.test(p)&&!p.endsWith('.d.ts'));
const blobs=execFileSync('git',['cat-file','--batch'],{input:paths.map(p=>sha+':'+p+'\n').join(''),maxBuffer:200*1024*1024});
let at=0;
const rx=/^(?:find|findIndex|some|every|includes|indexOf|lastIndexOf|filter|sort|toSorted|slice|splice|shift|unshift)$/;
const callbacks=/^(?:forEach|map|flatMap|filter|some|every|find|findIndex|reduce|reduceRight|sort)$/;
const loop=n=>ts.isForOfStatement(n)||ts.isForInStatement(n)||ts.isForStatement(n)||ts.isWhileStatement(n)||ts.isDoStatement(n);
const method=n=>ts.isCallExpression(n)&&ts.isPropertyAccessExpression(n.expression)?n.expression.name.text:'';
const output=[];
for(const path of paths) {
 const e=blobs.indexOf(10,at),header=blobs.toString('utf8',at,e),bytes=Number(header.split(' ')[2]);
 if(!Number.isSafeInteger(bytes))throw Error(path);
 const body=blobs.toString('utf8',e+1,e+1+bytes); at=e+2+bytes;
 const source=ts.createSourceFile(path,body,ts.ScriptTarget.Latest,false,path.endsWith('x')?ts.ScriptKind.TSX:ts.ScriptKind.TS);
 const kind=path.endsWith('.as')?'assembly':/^(?:packages|examples)\/[^/]+\/src\//.test(path)?'src':/\/tests?\/|\/e2e\/|\.(test|spec|pw)\./.test(path)?'test':'other';
 const hits={};
 function record(n,key){(hits[key]??=[]).push(source.getLineAndCharacterOfPosition(n.getStart(source)).line+1);}
 function visit(n,depth=0,callback=false){
   if(ts.isFunctionLike(n)&&!callback)depth=0;
   const fn=method(n);
   if(depth&&ts.isAwaitExpression(n))record(n,'await');
   if(depth&&rx.test(fn))record(n,fn);
   if(depth&&loop(n))record(n,'nestedLoop');
   ts.forEachChild(n,c=>{
     const cb=callbacks.test(fn)&&(ts.isArrowFunction(c)||ts.isFunctionExpression(c));
     visit(c,depth+Number(loop(n)||cb),cb);
   });
 }
 visit(source);
 output.push({path,kind,lines:source.getLineAndCharacterOfPosition(body.length).line+Number(!body.endsWith('\n')),parseDiagnostics:source.parseDiagnostics.length,hits});
}
console.log(JSON.stringify({sha,ts:ts.version,files:output}));
