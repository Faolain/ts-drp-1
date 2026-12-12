// Run from the built workspace root. No repository writes. Override FF_BIN, CH_BIN for alternative builds.
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { readFileSync,existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const frames=Number(process.argv[2]??240);
assert(Number.isInteger(frames)&&frames>0);
const root = process.cwd(), src = join(root, 'packages/storage-browser/src/opfs-sqlite');
const req = createRequire(join(root,'package.json'));
const {chromium} = req('@playwright/test');
const {firefox}=req(process.env.FF_DRIVER??'@playwright/test');
const wasm = readFileSync(createRequire(join(src, 'engine.ts')).resolve('@sqlite.org/sqlite-wasm/sqlite3.wasm'));
const entry = readFileSync(new URL('worker.js', import.meta.url), 'utf8');
const build = await req('esbuild').build({
    stdin:{contents:entry,resolveDir:src,sourcefile:'probe.js'}, bundle:true, format:'esm',
    platform:'browser', target:'es2022', write:false, plugins:[{name:'wal',setup(b){
      b.onLoad({filter:/opfs-sqlite\/engine\.ts$/}, ({path})=>{
        const text = readFileSync(path,'utf8');
        const start=text.indexOf('rawDb.exec("PRAGMA foreign_keys = ON;");');
        const end=text.indexOf('rawDb.exec("PRAGMA journal_size_limit',start);
        assert(start>0 && end>start);
        const original=text.slice(start,end);
        const alt='rawDb.exec("PRAGMA locking_mode = EXCLUSIVE; PRAGMA foreign_keys = ON; PRAGMA cache_size = -16384; PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = '+frames+';");';
        return {contents:text.replace(original,'if (self.useWal) {'+alt+'} else {'+original+'}'),loader:'ts'};
      });
    }}]
});
const server=createServer((request,response)=>{
  const [type,bytes] = request.url==='/sqlite3.wasm' ? ['application/wasm', wasm] :
    request.url==='/worker.js' ? ['text/javascript', build.outputFiles[0].contents] :
    ['text/html','<!doctype html><title>OPFS probe</title>'];
  response.writeHead(200,{'Content-Type':type});response.end(bytes);
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const counts = Number(process.argv[3]??process.env.N ?? 30), blobSize = Number(process.argv[4]??process.env.BYTES ?? 4096);
const paths={firefox:process.env.FF_BIN??join(homedir(),'Library/Caches/ms-playwright/firefox-1555/firefox/Nightly.app/Contents/MacOS/firefox'),chromium:process.env.CH_BIN??join(homedir(),'Library/Caches/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-mac-arm64/chrome-headless-shell')};
try {
for(const name of (process.env.BROWSERS??'firefox,chromium').split(',')){
  const type={firefox,chromium}[name];
  const browser=await type.launch({headless:true,executablePath:existsSync(paths[name])?paths[name]:undefined});
  try {
    const page=await browser.newPage();
    page.on('pageerror',err=>console.error(err)); page.on('console',m=>{if(m.type()==='error') console.error(m.text())});
    await page.goto('http://127.0.0.1:'+server.address().port);
    const run=(input)=>page.evaluate(async input=>{
        const worker = new Worker('/worker.js',{type:'module'});
        try{return await new Promise((resolve,reject)=>{
            const t=setTimeout(()=>reject(Error('timeout')),45000);
            worker.onmessage=e=>{clearTimeout(t);e.data.error?reject(Error(e.data.error)):resolve(e.data)};
            worker.onerror=e=>{clearTimeout(t);reject(Error(e.message))};
            worker.postMessage(input);
        })} finally {worker.terminate()}
    },input);
    console.log(JSON.stringify({name,version:browser.version(),frames,counts,blobSize}));
    let reference;
    for(const [i,mode] of Array.from(process.env.ORDER??'abba').entries()) {
        const useWal=mode==='b', databaseName=name+'-'+i;
        const input={useWal,databaseName,counts,blobSize};
        const written=await run(input);
        assert.equal(written.mode,useWal?'wal':'persist');
        reference??=written.digest;
        assert.equal(written.digest,reference);
        console.log(JSON.stringify({i,...written}));
        for(const checkWal of [useWal,!useWal,useWal]){
            let verified;
            for(let retry=0;retry<8;retry++){
                try { verified=await run({...input,useWal:checkWal,verify:true});break }
                catch(e){if(!String(e).includes('LOCK_CONTENTION')||retry===7) throw e;await new Promise(r=>setTimeout(r,100))}
            }
            assert.equal(verified.digest,reference);
            assert.equal(verified.mode,checkWal?'wal':'persist');
            console.log(JSON.stringify({i,verify:true,...verified}));
        }
    }
  } finally {await browser.close()}
}
} finally {server.close()}
