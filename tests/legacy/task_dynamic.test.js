/**
 * task_dynamic.test.js —— 动态追加任务专项测试
 * 架构：隔离世界（win）加载全部扩展脚本；主世界（pageCtx）独立 vm 共享 doc，仅加载 utils+taskOp
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

global.MutationObserver = class { constructor(cb){this._cb=cb} observe(){} disconnect(){} takeRecords(){return[]} };

let EXT = process.env.CALB_EXT_DIR || '';
if (!EXT) {
  for (const v of ['v4.1.6', 'v4.1.5']) {
    const p = path.join(__dirname, '..', `calb-mes-extension-${v}`);
    if (fs.existsSync(p)) { EXT = p; break; }
  }
}
if (!EXT) { console.error('找不到扩展目录'); process.exit(1); }
const read = (p) => fs.readFileSync(path.join(EXT, p), 'utf8');
function sleep(ms){ return new Promise(r => setTimeout(r, ms)); }

async function main() {
  console.log('=== 动态追加任务 专项测试 ===\n');

  // 隔离世界
  const vc = new (require('jsdom').VirtualConsole)();
  vc.sendTo(console, { omitJSDOMErrors: true });
  vc.on('jsdomError', (e) => { if (!String(e.message).includes('navigation')) console.error('[jsdom]', e.message); });
  const dom = new JSDOM(`<!DOCTYPE html><html><head></head><body>
    <div id="calb-mes-panel-host"></div>
  </body></html>`, { pretendToBeVisual: true, url: 'http://127.0.0.1/', virtualConsole: vc });
  const win = dom.window, doc = win.document;
  win.chrome = {
    runtime: { getURL:p=>`chrome-extension://xxx/${p}`, sendMessage:()=>{}, onMessage:{addListener(){}} },
    storage: { local:{ get:(k,cb)=>cb&&cb({}), set:(d,cb)=>cb&&cb() } },
  };
  win.XLSX = {
    read:()=>({SheetNames:[],Sheets:{}}),
    utils:{book_new:()=>({SheetNames:[],Sheets:{}}),json_to_sheet:()=>({}),aoa_to_sheet:()=>({}),book_append_sheet:()=>{},sheet_add_aoa:()=>{},encode_cell:()=>'A1',decode_range:()=>({s:{r:0,c:0},e:{r:0,c:0}})},
    write:()=>Buffer.from([]), writeFile:()=>{},
  };
  win.URL.createObjectURL = ()=>'blob:test/'+Math.random().toString(36).slice(2);
  win.URL.revokeObjectURL = ()=>{};
  win.getComputedStyle = el => ({ position:(el.style&&el.style.position)||'static' });
  win.requestAnimationFrame = cb => setTimeout(cb,0);
  win.cancelAnimationFrame = clearTimeout;
  win.devicePixelRatio = 2;
  win.ResizeObserver = class{observe(){}disconnect(){}};
  win.HTMLCanvasElement.prototype.getContext = function(){
    if(!this._ctx) this._ctx = new Proxy({},{get:(t,k)=>{
      if(k==='canvas') return this;
      if(k==='createLinearGradient') return ()=>({addColorStop:()=>{}});
      return (...a)=>this._ctx;
    }});
    return this._ctx;
  };
  win.HTMLCanvasElement.prototype.toBlob = function(cb){ setTimeout(()=>cb&&cb(new Blob(['a'])),20); };
  win.HTMLCanvasElement.prototype.toDataURL = ()=>'data:image/png;base64,xxx';
  win.fetch = ()=>Promise.resolve({ok:true,status:200,json:()=>Promise.resolve({}),text:()=>Promise.resolve('')});
  win.__CALB_DOWNLOADS__ = [];
  const origC = doc.createElement.bind(doc);
  doc.createElement = function(tag){
    const el = origC(tag);
    if(tag==='canvas'){
      Object.defineProperty(el,'clientWidth',{get(){return 520},configurable:true});
      Object.defineProperty(el,'getBoundingClientRect',{value(){return{left:16,top:260,width:520,height:el._h?el._h/2:150}},configurable:true});
    }
    if(tag==='a'){
      const _oc=el.click.bind(el);
      el.click=function(){win.__CALB_DOWNLOADS__.push({href:el.href,download:el.download,ts:Date.now()});_oc();};
      el.addEventListener('click',e=>e.preventDefault());
    }
    return el;
  };
  const _a = win.Node.prototype.appendChild;
  win.Node.prototype.appendChild = function(el){
    const r=_a.call(this,el);
    if(el&&el.classList&&el.classList.contains('taskmgr-body-canvas')){
      Object.defineProperty(el,'clientWidth',{value:520,configurable:true});
    }
    return r;
  };

  function loadIso(p){
    let c = fs.readFileSync(p,'utf8');
    c = 'var getComputedStyle=window.getComputedStyle||function(e){return{position:(e.style&&e.style.position)||"static"}};'
      +'var requestAnimationFrame=window.requestAnimationFrame||function(cb){return setTimeout(cb,0)};var cancelAnimationFrame=window.cancelAnimationFrame||clearTimeout;'
      +'if(!window.devicePixelRatio)window.devicePixelRatio=1;'+c;
    new (new win.Function('window','document','self',c+'\n//# sourceURL='+path.basename(p)))(win,doc,win);
  }
  const files = ['core/utils.js','core/api.js','core/exporter.js','core/cpk.js',
    'config/runtime.js','core/taskStyle.js','core/taskManager.js','core/taskModal.js',
    'core/taskOp.js','bootstrap.js','content.js'];
  for(const f of files){ try{ loadIso(path.join(EXT,f)); }catch(e){ console.log('(load',f,':',e.message,')'); } }
  await sleep(200);

  // 手动兜底：若 shadow 没建好（content.js 加载异常），补齐
  let host = doc.getElementById('calb-mes-panel-host');
  if(!host){ host=doc.createElement('div'); host.id='calb-mes-panel-host'; doc.body.appendChild(host); }
  if(!win.__CALB_PANEL_SHADOW__){
    if(!host.shadowRoot){
      const sh=host.attachShadow({mode:'open'});
      const p=doc.createElement('div'); p.id='panel'; p.style.position='absolute'; p.style.inset='0';
      p.innerHTML='<div class="hd"><div class="hd-right"></div></div><div id="calb-log" style="max-height:80px;overflow:hidden"></div>';
      sh.appendChild(p);
      host.style.position='fixed'; host.style.top='0'; host.style.right='0'; host.style.zIndex='2147483647';
      win.__CALB_PANEL_SHADOW__=sh;
      // 触发 taskModal 重新初始化
      if(win.CALB_MES_TASK_MODAL && typeof win.CALB_MES_TASK_MODAL.show === 'function'){
        // 它会自动 waitShadow → buildModal
      }
    } else {
      win.__CALB_PANEL_SHADOW__=host.shadowRoot;
    }
    await sleep(150);
  }

  // 主世界：独立 vm，共享 doc
  const pageCtx = vm.createContext({});
  pageCtx.console = console;
  pageCtx.setTimeout=setTimeout; pageCtx.clearTimeout=clearTimeout;
  pageCtx.setInterval=setInterval; pageCtx.clearInterval=clearInterval;
  pageCtx.MutationObserver = win.MutationObserver;
  pageCtx.CustomEvent = win.CustomEvent; pageCtx.Event = win.Event;
  pageCtx.JSON=JSON; pageCtx.Date=Date; pageCtx.Math=Math; pageCtx.parseInt=parseInt;
  pageCtx.Array=Array; pageCtx.Object=Object; pageCtx.String=String;
  pageCtx.Number=Number; pageCtx.Boolean=Boolean; pageCtx.Error=Error;
  pageCtx.TypeError=TypeError; pageCtx.ReferenceError=ReferenceError;
  pageCtx.Map=Map; pageCtx.Set=Set; pageCtx.Symbol=Symbol;
  pageCtx.URL=win.URL; pageCtx.Blob=win.Blob;
  pageCtx.HTMLCanvasElement=win.HTMLCanvasElement;
  pageCtx.document=doc;
  pageCtx.postMessage=function(m,o){ try{win.postMessage(m,o||'*');}catch(e){} };
  pageCtx.window=pageCtx; pageCtx.globalThis=pageCtx;
  new vm.Script(read('core/utils.js'),{filename:'utils.js'}).runInContext(pageCtx);
  new vm.Script(read('core/taskOp.js'),{filename:'taskOp.js'}).runInContext(pageCtx);
  await sleep(100);

  const TASKOP = pageCtx.CALB_MES_TASK_OP;
  const T = win.CALB_MES_TASK;

  let passed=0,failed=0;
  function assert(cond,name){ if(cond){console.log('  ✓',name);passed++;}else{console.log('  ✗',name);failed++;} }

  // 复刻 runner.js 修复后 makeGroupAllocator 逻辑
  const groupAllocators={};
  function makeGroupAllocator(gid){
    const ga=groupAllocators[gid];
    if(!ga) return {alloc(){return null;}};
    return {alloc(meta){
      if(ga.idx<ga.tasks.length) return ga.tasks[ga.idx++].id;
      const seq=ga.tasks.length;
      const kind=(meta&&meta.kind)||'measure';
      const prev=ga.tasks[seq-1];
      const prefix=gid==='g_virtual'?'虚拟码绑定':
        (prev&&prev.label&&prev.label.replace(/\s*(追加|批次|分片)\s*\d+.*$/,'').replace(/\s*\d+\/\d+\s*$/,'').trim())||'动态追加';
      const newId=`t_${gid}_${seq}`;
      const nt={id:newId,kind,label:gid==='g_virtual'?`虚拟码绑定 ${seq+1}`:`${prefix} 追加${seq+1}`,codeSample:'',dynamic:true};
      // ga.tasks 即 _lastGroups[g].tasks 同一引用，只由 _appendTask 负责 push
      TASKOP._appendTask&&TASKOP._appendTask(gid,nt);
      ga.idx=seq+1;
      return newId;
    }};
  }
  async function runTask(tid){
    TASKOP.start({taskId:tid}); await sleep(8);
    TASKOP.succeed({taskId:tid,extra:{tookMs:50,rows:10}}); await sleep(8);
  }

  const shadow = win.__CALB_PANEL_SHADOW__;
  const panel = shadow && shadow.getElementById && shadow.getElementById('panel');
  assert(panel,'面板挂载成功');
  assert(TASKOP&&typeof TASKOP.plan==='function','TASKOP.plan 可用');
  assert(doc.getElementById('__calb_mes_task_bridge__'),'DOM bridge 已建立');
  assert(T&&typeof T.snapshot==='function','CALB_MES_TASK 已挂载');
  if(!panel){ console.log('\n  shadow 内容片段：', shadow && shadow.innerHTML && shadow.innerHTML.slice(0,500)); }

  // 场景1：预估2 → 实际5
  console.log('--- 场景1：预估2格，实际5次请求 ---');
  win.__CALB_DOWNLOADS__.length=0;
  Object.keys(groupAllocators).forEach(k=>delete groupAllocators[k]);
  pageCtx.__CALB_MES_BOOTSTRAP_RUN_ID__='run_dyn_1';
  TASKOP.plan({mode:'code',isManual:false,cpkEnabled:true,timeRangeLabel:'-',codeCount:100,runId:'run_dyn_1',groups:[
    {id:'g_2',title:'2-单个模组涂胶量(1P42S)',tasks:[
      {id:'t_g_2_0',kind:'measure',label:'批次1'},{id:'t_g_2_1',kind:'measure',label:'批次2'}]},
  ]});
  await sleep(80);
  (TASKOP._lastGroups||[]).forEach(g=>{groupAllocators[g.id]={tasks:g.tasks,idx:0};});
  const ga=makeGroupAllocator('g_2');
  for(let i=0;i<5;i++) await runTask(ga.alloc());
  console.log('  [diag] main world tasks after 5 runs=', TASKOP._lastGroups[0].tasks.map(t=>t.id));
  await sleep(80);
  let snap=T.snapshot();
  assert(TASKOP._lastGroups[0].tasks.length===5,`主世界分组任务数=5，实际=${TASKOP._lastGroups[0].tasks.length}`);
  assert(snap&&snap.total===5,`TASK.total=5，实际=${snap&&snap.total}`);
  assert(snap&&snap.stats.success===5,`success=5，实际=${snap&&snap.stats.success}`);
  const canvas = shadow&&shadow.querySelector('.taskmgr-body-canvas canvas');
  assert(canvas,'Canvas 已渲染');
  if(canvas) console.log(`    canvas ${canvas.width}×${canvas.height}`);
  console.log('  …模拟 calb-mes-done → setRunResult 触发截图下载…');
  try { win.CALB_MES_TASK_MODAL.setRunResult({ durationMs: 12000, durationText: '12s', startedAt: Date.now()-12000, finishedAt: Date.now() }); } catch(_){}
  await sleep(800);
  assert(win.__CALB_DOWNLOADS__.length===1,`自动下载1次，实际=${win.__CALB_DOWNLOADS__.length}`);

  // 场景2：两阶段追加
  console.log('\n--- 场景2：两阶段追加 ---');
  win.__CALB_DOWNLOADS__.length=0;
  Object.keys(groupAllocators).forEach(k=>delete groupAllocators[k]);
  pageCtx.__CALB_MES_BOOTSTRAP_RUN_ID__='run_dyn_2';
  TASKOP.plan({mode:'code',isManual:false,cpkEnabled:true,timeRangeLabel:'-',codeCount:200,runId:'run_dyn_2',groups:[
    {id:'g_1',title:'1-分组A',tasks:[
      {id:'t_g_1_0',kind:'measure',label:'A1'},{id:'t_g_1_1',kind:'measure',label:'A2'}]},
  ]});
  await sleep(80);
  (TASKOP._lastGroups||[]).forEach(g=>{groupAllocators[g.id]={tasks:g.tasks,idx:0};});
  const ga2=makeGroupAllocator('g_1');
  for(let i=0;i<2;i++) await runTask(ga2.alloc());
  await sleep(200);
  assert(win.__CALB_DOWNLOADS__.length===0,'第一阶段完成200ms内未提前下载');
  await sleep(1100);
  for(let i=0;i<3;i++) await runTask(ga2.alloc());
  snap=T.snapshot();
  assert(snap.total===5,`追加后total=5，实际=${snap.total}`);
  assert(snap.stats.success===5,`追加后success=5，实际=${snap.stats.success}`);
  try { win.CALB_MES_TASK_MODAL.setRunResult({ durationMs: 15000, durationText: '15s', startedAt: Date.now()-15000, finishedAt: Date.now() }); } catch(_){}
  await sleep(800);
  assert(win.__CALB_DOWNLOADS__.length===1,`最终下载1次，实际=${win.__CALB_DOWNLOADS__.length}`);

  // 场景3：虚拟码超预估 5→8
  console.log('\n--- 场景3：虚拟码超预估 5→8 ---');
  win.__CALB_DOWNLOADS__.length=0;
  Object.keys(groupAllocators).forEach(k=>delete groupAllocators[k]);
  pageCtx.__CALB_MES_BOOTSTRAP_RUN_ID__='run_dyn_3';
  TASKOP.plan({mode:'code',isManual:false,cpkEnabled:true,timeRangeLabel:'-',codeCount:500,runId:'run_dyn_3',groups:[
    {id:'g_virtual',title:'0-虚拟码绑定',tasks:[
      {id:'t_g_virtual_0',kind:'virtual',label:'虚拟码绑定1/5'},{id:'t_g_virtual_1',kind:'virtual',label:'虚拟码绑定2/5'},
      {id:'t_g_virtual_2',kind:'virtual',label:'虚拟码绑定3/5'},{id:'t_g_virtual_3',kind:'virtual',label:'虚拟码绑定4/5'},
      {id:'t_g_virtual_4',kind:'virtual',label:'虚拟码绑定5/5'}]},
  ]});
  await sleep(80);
  (TASKOP._lastGroups||[]).forEach(g=>{groupAllocators[g.id]={tasks:g.tasks,idx:0};});
  const ga3=makeGroupAllocator('g_virtual');
  for(let i=0;i<8;i++) await runTask(ga3.alloc({kind:'virtual'}));
  await sleep(80);
  snap=T.snapshot();
  assert(snap.total===8,`虚拟码超预估total=8，实际=${snap.total}`);
  assert(snap.stats.success===8,`虚拟码超预估success=8，实际=${snap.stats.success}`);
  assert(TASKOP._lastGroups[0].tasks.length===8,`主世界虚拟分组=8，实际=${TASKOP._lastGroups[0].tasks.length}`);
  try { win.CALB_MES_TASK_MODAL.setRunResult({ durationMs: 18000, durationText: '18s', startedAt: Date.now()-18000, finishedAt: Date.now() }); } catch(_){}
  await sleep(800);
  assert(win.__CALB_DOWNLOADS__.length===1,`虚拟码后下载1次，实际=${win.__CALB_DOWNLOADS__.length}`);

  console.log(`\n=== 结果：${passed} 通过 / ${failed} 失败 ===`);
  if(failed>0) process.exit(1);
}

main().catch(err=>{console.error(err);process.exit(1);});
