/* From checkout root, after pnpm install and building blueprints, run node <path>/bench.cjs.
 * Optionally set BROWSER=firefox or BROWSER_EXE=/path/to/local/headless-shell. No checkout writes. */
const { readFileSync, existsSync, globSync } = require("node:fs");
const { join } = require("node:path");
const { homedir } = require("node:os");
const { execFileSync } = require("node:child_process");
const local = require("node:module").createRequire(join(process.cwd(), "package.json"));
const esbuild = local("esbuild");
const engine = process.env.BROWSER || "chromium";
const browserType = local(process.env.PLAYWRIGHT_CORE || "@playwright/test")[engine];
const dir = join(process.cwd(), "examples/richtext-editor/src");
const baselineRoot = process.env.DRP_WAVE4_BASELINE;
const source = readFileSync(join(dir, "richtext-editor-surface.ts"), "utf8");
const baseline = baselineRoot ? readFileSync(join(baselineRoot, "examples/richtext-editor/src/richtext-editor-surface.ts"), "utf8") : source;
const css = readFileSync(join(dir,"styles.css"), "utf8");
const patch = readFileSync(join(__dirname, "editor.patch"), "utf8");
// Strict in-memory unified diff. Match every removed line and all surrounding context.
function apply(source, patch) {
  const lines = source.split("\n"), result = [];
  let line = 0;
  for (const row of patch.trimEnd().split("\n").slice(2)) {
    const match = /^@@ -(\d+)/.exec(row);
    if (match) {
      const next = Number(match[1]) - 1;
      result.push(...lines.slice(line, next));
      line = next;
      continue;
    }
    if (row[0] !== "+" && lines[line++] !== row.slice(1)) throw Error("Patch mismatch at " + line);
    if (row[0] !== "-") result.push(row.slice(1));
  }
  return [...result, ...lines.slice(line)].join("\n");
}
function bundle(source, globalName) {
  return esbuild.buildSync({
    stdin: { contents: source + "\nexport { sliceTextByMarks };\n", loader: "ts", resolveDir: dir },
    bundle: true, write: false, platform: "browser", format: "iife", globalName,
  }).outputFiles[0].text;
}
const before = bundle(baseline, "before"), after = bundle(baselineRoot ? source : apply(baseline,patch), "after");
function pickExecutable() {
  if (process.env.BROWSER_EXE) return process.env.BROWSER_EXE;
  if (process.platform !== "darwin" || existsSync(browserType.executablePath())) return;
  const pattern = engine === "chromium" ? "chromium_headless_shell-*/chrome-headless-shell-*/chrome-headless-shell" : "firefox-*/firefox/Nightly.app/Contents/MacOS/firefox";
  return globSync(join(homedir(),"Library/Caches/ms-playwright",pattern)).sort().at(-1);
}
async function test() {
  const browser = await browserType.launch({headless:true,executablePath:pickExecutable()});
  try {
    const page = await browser.newPage({viewport:{width:1024,height:720}});
    const errors = [];
    page.on("pageerror", err => errors.push(String(err)));
    await page.setContent('<style>'+css+'</style><main style="width:760px"></main>');
    await page.addScriptTag({content:before});
    await page.addScriptTag({content:after});
    const info = {revision:process.env.DRP_ARCHIVE_REVISION || execFileSync("git",["rev-parse","HEAD"],{encoding:"utf8"}).trim(),platform:process.platform,arch:process.arch,node:process.version,engine,version:browser.version()};
    const result = await page.evaluate(forceLayout => {
      let seed = 1514;
      const rand = n => (seed = (Math.imul(seed,1664525) + 1013904223) >>> 0) % n;
      const types = ["bold","italic","underline","strike","code","link","comment"];
      function span(start,end,i) {
        const markType = types[i%7];
        const attrs = markType==="link" ? {href:"https://example.org/"+i} : markType==="comment" ? {commentId:"id"+i} : undefined;
        return {start,end,markType,...(attrs?{attrs}:{})};
      }
      const eq = (a,b,what) => {
        if (JSON.stringify(a)!==JSON.stringify(b)) throw Error("Mismatch: "+what+" before="+JSON.stringify(a).slice(0,100)+" after="+JSON.stringify(b).slice(0,100));
      };
      function fixture(n) {
        const text = "Alpha beta zeta ".repeat(n);
        const marks = Array.from({length:n},(_,i)=>span(i*16,i*16+5,i));
        return {text,marks};
      }
      function state(text,marks,epoch=0) {
        return {version:1,epoch,base:{epoch,text,marks},runs:[],markOps:[],maxLamport:0};
      }
      function peers(n,len,t=0,select=true) {
        return new Map(Array.from({length:n},(_,i)=>{
          const sender = "P"+i;
          const anchor = (Math.floor(len * (i+.5) / n) + t * 17) % Math.max(1,len);
          const head = anchor + (!select || i%2===0 ? 0 : (i%4===1 ? 4 : -4));
          return [sender,{sender,name:"Peer"+i,color:"#55bb77",epoch:0,anchor,head,resolvedAnchor:anchor,resolvedHead:head}];
        }));
      }
      function mount(api) {
        const parent = document.querySelector("main");
        parent.innerHTML = '<div class="editor-stage"><div class="cursor-overlay" aria-hidden="true"></div><div class="editor-surface" spellcheck="false" contenteditable="true"></div></div>';
        const editorEl = parent.querySelector(".editor-surface"), cursorOverlayEl = parent.querySelector(".cursor-overlay");
        const steps=[], changes=[];
        const surface = api.createRichTextSurface({editorEl,cursorOverlayEl,onLocalSteps:s=>steps.push(s),onSelectionChange:s=>changes.push(s)});
        const render = ({text,marks},epoch=0)=>surface.render(state(text,marks,epoch),text,marks);
        function paint(p) {
          surface.renderRemoteCursors(p);
          void cursorOverlayEl.lastElementChild?.offsetHeight; // flush final style + layout on both paths
        }
        return {editorEl,cursorOverlayEl,surface,render,paint,steps,changes};
      }
      window.w5 = {mount,fixture,peers};
      const counts={segments:0,dom:0};
      for(let i=0;i<2500;i++) {
        const text = "a🎨b\n\r\nΩé".repeat(11).slice(0,rand(95));
        const marks = Array.from({length:rand(23)},(_,j)=>{
          const a = rand(text.length+1), b = rand(text.length+1);
          if(i%4===0) return span(a-3,b+3,j);
          return span(Math.min(a,b),Math.max(Math.min(a,b)+1,Math.max(a,b)),j);
        });
        if(i%4!==0) marks.sort((a,b)=>a.start-b.start);
        eq(before.sliceTextByMarks(text,marks),after.sliceTextByMarks(text,marks),"slice "+i);
        counts.segments++;
      }
      function sequence(api,doc) {
        const {editorEl:ed,cursorOverlayEl:ov,surface:s,steps,changes,render,paint}=mount(api);
        render(doc);
        ed.focus({preventScroll:true});
        const result = [ed.innerHTML];
        const path = node => {
          const out=[];
          while(node && node!==ed) {
            out.push(Array.from(node.parentNode.childNodes).indexOf(node));
            node=node.parentNode;
          }
          return out;
        };
        const capture = () => {
          document.dispatchEvent(new Event("selectionchange"));
          const sel=window.getSelection();
          result.push([path(sel.anchorNode),sel.anchorOffset,path(sel.focusNode),sel.focusOffset,s.getSelection()]);
        };
        for(let offset=0;offset<=doc.text.length;offset++) {
          s.setSelection(offset,doc.text.length-offset); capture();
        }
        ed.contentEditable="true";
        paint(peers(7,doc.text.length,1));
        result.push(ov.innerHTML);
        const first=document.createTreeWalker(ed,NodeFilter.SHOW_TEXT).nextNode();
        if(first) {
          ed.dispatchEvent(new CompositionEvent("compositionstart"));
          first.nodeValue="a\n"+first.nodeValue;
          s.setSelection(2,3); capture();
          paint(peers(3,doc.text.length,2)); result.push(ov.innerHTML);
          render({text:doc.text+"!",marks:doc.marks},1);
          ed.dispatchEvent(new CompositionEvent("compositionend"));
          result.push(steps,changes);
        }
        ed.innerHTML="<p>Hi</p><div><br>there</div>";
        s.setSelection(1,4); capture();
        paint(peers(4,6)); result.push(ov.innerHTML);
        s.destroy();
        return result;
      }
      const timings=[];
      const quant=(xs,q)=>+xs.slice().sort((a,b)=>a-b)[Math.ceil(q*xs.length)-1].toFixed(4);
      for(const n of [64,512,1024]) {
        const doc=fixture(n), epochs=[doc,{text:doc.text+"x",marks:doc.marks}];
        const frames=Array.from({length:15},(_,i)=>peers(32,doc.text.length,i));
        const single=Array.from({length:15},(_,i)=>peers(1,doc.text.length,i));
        const cases=[
          ["slice", n===64 ? 128 : n===512 ? 8 : 4, (api,x,i)=>{window.sink=api.sliceTextByMarks(doc.text,doc.marks).length;}],
          ["render", n===64 ? 12 : n===512 ? 6 : 3, (api,x,i)=>{x.render(epochs[i%2]);if(forceLayout) void x.editorEl.offsetHeight;}],
          ["cursor1", 12, (api,x,i)=>x.paint(single[i%15])],
          ["cursor32", n===64 ? 3 : 1, (api,x,i)=>x.paint(frames[i%15])]
        ];
        for(const [kind,iters,op] of cases) {
          const samples = [[],[]];
          const snapshots=[];
          for(let pass=0;pass<2;pass++) for(const v of pass?[1,0]:[0,1]) {
            const api=[before,after][v], x=mount(api);
            x.render(doc);
            for(let i=0;i<3;i++) op(api,x,i);
            for(let r=0;r<7;r++) {
              const start=performance.now();
              for(let j=0;j<iters;j++) op(api,x,3+r*iters+j);
              samples[v].push((performance.now()-start)/iters);
            }
            snapshots[v]=[x.editorEl.innerHTML,x.cursorOverlayEl.innerHTML,x.surface.getSelection()];
            x.surface.destroy();
          }
          eq(snapshots[0],snapshots[1],kind+" final state");
          const [a,b] = samples.map(xs=>quant(xs,.5));
          timings.push({n,kind,iters,medianMs:[a,b],speedup:+(a/b).toFixed(2),samplesMs:samples.map(xs=>xs.map(t=>+t.toFixed(4)))});
        }
      }
      for(let i=0;i<36;i++) {
        const doc = i===0?{text:"",marks:[]} : i===1?{text:"🪶\r\nabc\n",marks:[span(0,2,4)]} : fixture(i%5+1);
        if(i>3) {
          for(let j=0;j<6;j++) {
            const a=rand(doc.text.length), b=rand(doc.text.length);
            doc.marks.push(span(Math.min(a,b),Math.max(a,b)+1,rand(7)));
          }
          doc.marks.sort((a,b)=>a.start-b.start);
        }
        eq(sequence(before,doc),sequence(after,doc),"DOM "+i); counts.dom++;
      }
      function replay(api, focused, tail) {
        const {editorEl:ed, cursorOverlayEl:ov, render, paint, surface:s} = mount(api);
        let doc = fixture(14);
        const result=[];
        render(doc);
        if(focused) ed.focus({preventScroll:true});
        const identity=[];
        for(let i=0;i<160;i++){
          s.setSelection(i%doc.text.length,(doc.text.length-i%doc.text.length));
          const pos=tail ? doc.text.length : (i*91)%doc.text.length;
          const inc=i%2===0?"x":"🪶";
          const text=doc.text.slice(0,pos)+inc+doc.text.slice(pos);
          const marks=doc.marks.map(m=>({...m,start:m.start>=pos?m.start+inc.length:m.start,end:m.end>pos?m.end+inc.length:m.end}));
          if(i%17===0)marks[5]={...marks[5],attrs:{href:"https://example.org/"+i}};
          if(i%23===0)marks[6]={...marks[6],attrs:{commentId:"X"+i}};
          if(i%31===0)ed.firstElementChild.setAttribute("data-change","1");
          if(i%37===0)ed.lastChild.textContent="dirty";
          if(i%43===0)ed.appendChild(document.createTextNode("dirty"));
          const first=ed.firstChild;
          doc={text,marks}; render(doc);
          identity.push(first===ed.firstChild);
          paint(peers(3,doc.text.length,i));
          const sel=window.getSelection();
          result.push([ed.innerHTML,ov.innerHTML,s.getSelection(),focused?[sel.anchorOffset,sel.focusOffset]:[]]);
        }
        s.destroy();
        return {result,hits:identity.filter(Boolean).length};
      }
      for(const tail of [false,true]) for(const focused of [true,false]){
        const base=replay(before,focused,tail), updated=replay(after,focused,tail);
        eq(base.result,updated.result,"replayed edits "+tail+" "+focused);
        counts[(tail?"tail":"mixed")+(focused?"Focused":"Blurred")]={frames:updated.result.length,retainedRoots:updated.hits};
      }
      return {counts,timings};
    }, Boolean(baselineRoot));
    if(engine==="chromium") {
      const cdp=await page.context().newCDPSession(page);
      await cdp.send("Performance.enable");
      const layouts=async()=> (await cdp.send("Performance.getMetrics")).metrics.find(x=>x.name==="LayoutCount").value;
      result.layoutsPerFrame=[];
      for (const key of ["before","after"]) {
        await page.evaluate(key=>{
          const {mount,fixture,peers}=w5;
          const doc=fixture(1024);
          const x=window.mounted=mount(window[key]);
          x.render(doc); x.paint(peers(32,doc.text.length));
        },key);
        const first=await layouts();
        await page.evaluate(()=>{for(let i=1;i<=5;i++) mounted.paint(w5.peers(32,16384,i));});
        result.layoutsPerFrame.push(((await layouts())-first)/5);
        await page.evaluate(()=>mounted.surface.destroy());
      }
    }
    if(errors.length) throw Error(errors.join("\n"));
    console.log(JSON.stringify({info,...result,errors},null,2));
  } finally { await browser.close(); }
}
test().catch(e=>{console.error(e);process.exitCode=1;});
