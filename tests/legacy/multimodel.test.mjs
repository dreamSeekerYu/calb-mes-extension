/**
 * 多型号场景专项测试 v5
 * 使用真实 utils/api/exporter 代码 + 正确的 fetch/CPK/XLSX/TASKOP/LOGGER mock
 * 驱动 CALB_MES_RUNNER.main() 完整链路
 */
import fs from 'fs';
import path from 'path';
import { JSDOM } from 'jsdom';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const EXT_DIR = process.env.CALB_EXT_DIR || path.resolve(__dirname, '../..');

function setupDOM(){
  const dom = new JSDOM(`<!DOCTYPE html><html><head><meta name="_csrf" content=""/></head><body>
    <div id="calb-mes-panel"><div id="calb-mes-root"></div></div>
    <div id="__calb_mes_task_bridge__"></div>
  </body></html>`,{url:'http://10.79.4.133/calb_mes/',pretendToBeVisual:true});
  const w = dom.window;
  global.window=w; global.document=w.document; global.HTMLElement=w.HTMLElement;
  global.Element=w.Element; global.Node=w.Node; global.Event=w.Event; global.CustomEvent=w.CustomEvent;
  global.setTimeout=setTimeout; global.clearTimeout=clearTimeout;
  global.setInterval=setInterval; global.clearInterval=clearInterval;
  global.URL=w.URL; global.Blob=w.Blob; global.URLSearchParams=w.URLSearchParams;
  global.MutationObserver=w.MutationObserver;
  global.ResizeObserver=class{observe(){}unobserve(){}disconnect(){}};
  global.requestAnimationFrame=cb=>setTimeout(()=>cb(Date.now()),16);
  global.cancelAnimationFrame=clearTimeout; global.devicePixelRatio=1;
  w.localStorage._s={}; w.localStorage.getItem=k=>w.localStorage._s[k]||null;
  w.localStorage.setItem=(k,v)=>w.localStorage._s[k]=String(v); w.localStorage.removeItem=k=>delete w.localStorage._s[k];
  if(!w.URL.createObjectURL){w.URL.createObjectURL=()=>'blob:'+Math.random().toString(36);w.URL.revokeObjectURL=()=>{};}
  w.getComputedStyle=function(){return new Proxy({},{get(){return '';}});};
  const noop=()=>{};
  const mkCtx=()=>new Proxy({canvas:{width:0,height:0},fillStyle:'',strokeStyle:'',font:'',textAlign:'',textBaseline:'',lineWidth:1,globalAlpha:1,setTransform:noop,resetTransform:noop,translate:noop,scale:noop,rotate:noop,save:noop,restore:noop,beginPath:noop,closePath:noop,moveTo:noop,lineTo:noop,arc:noop,rect:noop,roundRect:noop,fill:noop,stroke:noop,clip:noop,fillRect:noop,strokeRect:noop,clearRect:noop,fillText:noop,measureText:t=>({width:t?t.length*7:0}),quadraticCurveTo:noop,bezierCurveTo:noop,arcTo:noop,ellipse:noop,createLinearGradient:()=>({addColorStop:noop}),createRadialGradient:()=>({addColorStop:noop}),createPattern:()=>({}),drawImage:noop,getImageData:()=>({data:new Uint8ClampedArray(4)}),putImageData:noop,setLineDash:noop,getLineDash:()=>[]},{get(t,k){return k in t?t[k]:(t[k]=noop);}});
  w.HTMLCanvasElement.prototype.getContext=function(){this._ctx=this._ctx||mkCtx();return this._ctx;};
  w.HTMLCanvasElement.prototype.toDataURL=()=>'data:image/png;base64,AAAA';
  w.HTMLCanvasElement.prototype.toBlob=function(cb){cb(new Blob(['PNG'],{type:'image/png'}));};
  w.HTMLAnchorElement.prototype.click=function(){w._downloads=w._downloads||[];w._downloads.push({href:this.href,download:this.download});};
  return dom;
}

function makeEvalFn(w){
  // runner.js 对并发池宽限轮询 timer 调用 unref()（Node 专用优化，浏览器不存在）。
  // 测试进程中若只剩余 unref 句柄，Node 会静默退出、定时器不再驱动 -> 误判为"卡死/场景失败"。
  // 包一层屏蔽 unref，还原 content script 的真实行为。
  const wrapInterval = (fn, ms) => { const t = setInterval(fn, ms); return { _t: t, unref(){}, ref(){} }; };
  const wrapClear = (t) => { if (t && t._t) clearInterval(t._t); else clearInterval(t); };
  return function evalScript(relPath){
    const code = fs.readFileSync(path.join(EXT_DIR, relPath),'utf8');
    const fn = new Function('window','document','console','setTimeout','clearTimeout','setInterval','clearInterval','URL','Blob','URLSearchParams','navigator','localStorage','requestAnimationFrame','cancelAnimationFrame','devicePixelRatio','fetch', code);
    fn(w, w.document, console, setTimeout, clearTimeout, wrapInterval, wrapClear, w.URL, w.Blob, w.URLSearchParams, w.navigator, w.localStorage, requestAnimationFrame, cancelAnimationFrame, 1, w.fetch);
  };
}

async function runScenario(name, opts){
  console.log("SCENARIO START",name);
  const results=[], errs=[];
  function assert(c,m){results.push(!!c);if(!c)errs.push('❌ '+m);}
  const dom = setupDOM(); const w = dom.window;
  const ev = makeEvalFn(w);

  // ==== fetch mock ====
  let _fetchLog=[]; let reqSeq=0;
  w.fetch = global.fetch = async(url,opt={})=>{
    _fetchLog.push(String(url));
    const mySeq = ++reqSeq;
    await new Promise(r=>setTimeout(r,3));
    const u=String(url);
    let bodyStr='';
    try{bodyStr=opt&&opt.body?(opt.body.toString?opt.body.toString():''):'';}catch(e){}
    const tc=bodyStr.match(/tagCode=([^&]+)/);
    let respObj;
    if(u.includes('tag/query')||(tc&&tc[1]&&!u.includes('measure'))){
      const code=tc?decodeURIComponent(tc[1]):'C1';
      respObj={code:200,rows:[{tagCode:code,tagId:'ID_'+code}]};
    }else if(u.includes('binding')){
      respObj={code:200,data:{records:[]},rows:[]};
    }else{
      // 每个请求生成唯一数据：用 reqSeq+body 做种子；补全 materialLotCode/tagCode/recordDate 字段避免被误去重
      const tagIds=(bodyStr.match(/tagIdList=([^&]*)/)||[])[1]||'';
      const ts=(bodyStr.match(/recordDateFrom=([^&]*)/)||[])[1]||'';
      const codeMatch=bodyStr.match(/tagCode=([^&]+)/);
      const tagCode = codeMatch?decodeURIComponent(codeMatch[1]):'';
      const rows=[];
      for(let i=0;i<5;i++){
        const bat='BAT'+mySeq+'_'+i;
        const tm = new Date(Date.parse(ts.replace(/%3A/g,':'))+i*60000);
        const rd = `${tm.getFullYear()}-${String(tm.getMonth()+1).padStart(2,'0')}-${String(tm.getDate()).padStart(2,'0')} ${String(tm.getHours()).padStart(2,'0')}:${String(tm.getMinutes()).padStart(2,'0')}:${String(tm.getSeconds()).padStart(2,'0')}`;
        rows.push({materialLotCode:bat,电池包条码:bat,recordDate:rd,采集时间:rd,tagCode,采集编码:tagCode,采集值:((i+mySeq)%99+0.1).toFixed(3),采集项名称:'ITEM'});
      }
      respObj={code:200,rows,data:{records:rows,total:rows.length}};
    }
    const jsonStr=JSON.stringify(respObj);
    return{ok:true,status:200,text:async()=>jsonStr,json:async()=>respObj};
  };

  // 1) config
  ev('config/base.js');
  w.CALB_MES_STORAGE={
    getAsync:async(keys)=>{const o={};try{keys.forEach(k=>{const v=w.localStorage.getItem(k);if(v!=null)o[k]=JSON.parse(v);});}catch(e){}return o;},
    setAsync:async(d)=>{try{Object.keys(d||{}).forEach(k=>w.localStorage.setItem(k,JSON.stringify(d[k])));}catch(e){}},
    get(k,cb){this.getAsync(Array.isArray(k)?k:[k]).then(r=>cb&&cb(r));},
    set(d,cb){this.setAsync(d).then(()=>cb&&cb());},
  };
  Object.assign(w.CALB_MES_CONFIG,{
    MAX_CONCURRENCY:3, CHUNK_PAUSE_MS:0, MAX_RETRY:0, RETRY_BASE_INTERVAL:1, TAG_ID_CHAIN_INTERVAL:0,
    DEFAULT_SLICE_UNIT:'HOUR1', MAX_SLICE_SPAN:3600*1000, SLICE_UNIT:{HOUR1:3600*1000},
    QUERY_PAGE_SIZE:100000, TAG_ID_PAGE_SIZE:50,
  });
  // 注意：QUERY_CHUNK_SIZE 是只读 getter（由 cfg.queryChunk 派生），不能直接赋值，
  // 需通过 _setApiConfig 写入底层 cfg。
  w.CALB_MES_CONFIG._setApiConfig({X_CSRF_TOKEN:'',measurePath:'/measure/query',virtualPath:'/virtual/query',tagIdPath:'/tag/query',queryChunk:500});

  // 2) measure points（type=CPK_XBar 让走 CPK 双份路径）
  // 【重要】真实的测点原型由 config/runtime.js 按 exportMode 装配：
  //   - merge：同 fileId 跨型号合并 → 一个 fileId 一个测点（model 为涉及型号用 '/' 拼接）
  //   - split：一个 (fileId, model) 一个测点（同组多编码合并在该测点内）
  // 早期版本的本测试直接「一个 fileId 一个测点」，导致 split 场景永远退化成 merge，
  // 这里按 runtime 的规则装配，保证测到的就是真实规划链路。
  const normName = (p) => String(p.fileName || '').trim() || '未命名';
  const mkCodes = (codes, model) => codes.map(c => ({
    code: c.tagId || c.code, id: 'ID_' + (c.tagId || c.code), _model: c.model || model || '',
  }));
  const measurePoints = [];
  if (opts.exportMode === 'split' && !opts.manualMode) {
    opts.points.forEach(p => {
      const byModel = new Map();
      p.codes.forEach(c => { const m = c.model || ''; if (!byModel.has(m)) byModel.set(m, []); byModel.get(m).push(c); });
      byModel.forEach((cs, m) => {
        measurePoints.push({
          fileNameId: p.fileNameId, fileName: p.fileName, name: normName(p),
          model: m, models: m ? [m] : [], codes: mkCodes(cs, m),
          dmin: p.dmin || 0, dmax: p.dmax || 100, type: opts.cpkOn ? 'CPK_XBar' : 0, virtual: p.virtual || false,
        });
      });
    });
  } else {
    opts.points.forEach(p => {
      const models = [...new Set(p.codes.map(c => c.model).filter(Boolean))];
      measurePoints.push({
        fileNameId: p.fileNameId, fileName: p.fileName, name: normName(p),
        model: models.join('/'), models, codes: mkCodes(p.codes),
        dmin: p.dmin || 0, dmax: p.dmax || 100, type: opts.cpkOn ? 'CPK_XBar' : 0, virtual: p.virtual || false,
      });
    });
  }

  // 3) window 状态
  const sliceH = opts.sliceHours;
  const pad=n=>String(n).padStart(2,'0');
  const baseD=new Date('2026-10-26T05:16:00');
  const endD=new Date(baseD.getTime()+sliceH*3600*1000);
  const fromStr=`2026-10-26 ${pad(baseD.getHours())}:${pad(baseD.getMinutes())}:${pad(baseD.getSeconds())}`;
  const toStr=`2026-10-26 ${pad(endD.getHours())}:${pad(endD.getMinutes())}:${pad(endD.getSeconds())}`;
  Object.assign(w,{
    CALB_MES_QUERY_MODE:2, CALB_MES_TIME_RANGE:{fromFormatted:fromStr,toFormatted:toStr},
    CALB_MES_SLICE_UNIT:'HOUR1', CALB_MES_MEASURE_POINTS:measurePoints,
    CALB_MES_VIRTUAL_POINTS:[], CALB_MES_VIRTUAL_BINDING:false,
    CALB_MES_EXPORT_MODE:opts.exportMode, CALB_MES_CPK_ON:opts.cpkOn,
    CALB_MES_MANUAL_INPUT:!!opts.manualMode, CALB_MES_INPUT_MODE:opts.manualMode?'manual':'config',
    MATERIAL_LOT_CODES_RAW:'', CALB_MES_SELECTED_EXPORT_PROFILE:null, CALB_MES_EXPORT_COL_CONFIG:null,
    CALB_MES_VIRTUAL_RATIO:55, CALB_MES_RUNTIME:{ready:()=>{}},
    __CALB_MES_CPK_ENABLED__: !!opts.cpkOn,
    CALB_MES_IS_MANUAL: !!opts.manualMode,
  });
  // runner 会先读 __CALB_MES_RUNTIME_CONFIG__（生产环境由 bootstrap 注入），缺失会直接抛
  // 「运行时配置未就绪」；测试里手工注入最小可用的 runtime config。
  w.__CALB_MES_RUNTIME_CONFIG__ = {
    isManual: !!opts.manualMode, queryMode: 2, models: [], codesByModel: {},
    exportMode: opts.exportMode,
  };

  // 4) 加载核心模块（utils 先，让我们可以先劫持 triggerXlsxDownload）
  ev('core/utils.js');

  // 劫持 triggerXlsxDownload（utils 里定义，exporter 用闭包引用；必须在 eval exporter 之前替换到 CALB_MES_UTILS 上）
  w._rawExports=[]; w._cleanExports=[];
  const U = w.CALB_MES_UTILS;
  U.triggerXlsxDownload = function(fileName, cols, tableData, sheetName){
    const isClean = String(fileName).includes('_预处理后');
    const list = isClean?w._cleanExports:w._rawExports;
    list.push({fileName, sheetName, rows:(tableData||[]).length-1});
  };
  w._exports=w._rawExports; // 兼容后续代码

  ev('core/api.js');
  // XLSX/XLSXHELPER/列定义 必须在 exporter 之前挂载
  w.XLSX={utils:{book_new:()=>({Sheets:{},SheetNames:[]}),json_to_sheet:a=>({_data:a}),book_append_sheet:(wb,s,n)=>{wb.Sheets[n]=s;wb.SheetNames.push(n);}},writeFile:()=>{}};
  w.XLSXHELPER={async buildAndExport(p,d,o){return{finalName:'x.xlsx'};},async appendConfigTableMap(){}};
  w.CALB_MES_COLUMNS={
    normal:[{title:'电池包条码',key:'materialLotCode'},{title:'采集项名称',key:'采集项名称'},{title:'采集时间',key:'recordDate'},{title:'采集值',key:'采集值'}],
    virtual:[{title:'虚拟码',key:'materialLotCode'}],
  };

  // CPK mock：必须在 ev('core/exporter.js') 之前挂载到 window（因为 exporter IIFE 内 const CPK 在加载时取值）
  w.CALB_MES_CPK={
    collect(opt,data){
      if(!data||!data.length)return null;
      const cleanedData=data.length>1?data.slice(1):data.slice();
      return{removedByResult:0,removedByDedup:data.length-cleanedData.length,cleanedData};
    },
    collectEmpty(){},
    exportCleaned(result,opt,cols,fileName){
      w._cleanExports.push({fileName,opt:{...opt,suffix:'预处理后',_isPreprocess:true},rows:(result.cleanedData||[]).length});
      w.CALB_MES_UTILS.stats.cpkTotal++; w.CALB_MES_UTILS.stats.cpkPassed++;
    },
    exportCpkSummary(){},
  };

  ev('core/exporter.js');
  w.CALB_MES_LOGGER={init(){return{addLog:()=>{},finish:()=>({fileName:'log.txt',text:''})};}};

  // Task op + 并发峰值统计
  w._taskEvents=[]; w._taskGroups=null;
  const activeByGid=new Map(); const maxByGid=new Map(); let maxGlobal=0;
  // v5.6.x 起 TASKOP 为「文件驱动 + 位置参数」API：plan(payload{files}) / start(taskId) /
  // succeed(taskId,extra) / fileDone(fileId,extra) …（详见 core/taskOp.js、core/runner.js）。
  // 并发统计按 fileId 维度聚合：task → file 的归属从 plan/appendFile 的 files 结构里取。
  const taskToFile=new Map(), fileMeta={};
  function registerFiles(files){
    (files||[]).forEach(f=>{
      if(!f||!f.id)return;
      fileMeta[f.id]={fileName:f.fileName,fileNameId:f.fileNameId};
      (f.tasks||[]).forEach(t=>{ if(t&&t.id) taskToFile.set(t.id,f.id); });
    });
  }
  function onStart(taskId){
    const gid=taskToFile.get(taskId)||'?';
    if(!activeByGid.has(gid))activeByGid.set(gid,new Set());
    activeByGid.get(gid).add(taskId);
    maxByGid.set(gid,Math.max(maxByGid.get(gid)||0,activeByGid.get(gid).size));
    let tot=0;for(const s of activeByGid.values())tot+=s.size;
    maxGlobal=Math.max(maxGlobal,tot);
    w._taskEvents.push({type:'start',taskId,gid});
  }
  function onEnd(taskId){
    const gid=taskToFile.get(taskId)||'?';
    const s=activeByGid.get(gid);if(s)s.delete(taskId);
  }
  w._fileMeta=fileMeta;
  w.CALB_MES_TASK_OP={
    resetRunId(){w._taskEvents.push({type:'resetRunId'});},
    plan(e){const ev={type:'plan',...e};ev.groups=e.files||[];registerFiles(ev.groups);w._taskEvents.push(ev);w._taskGroups=ev.groups;},
    start(taskId){onStart(taskId);},
    retry(taskId,reason){w._taskEvents.push({type:'retry',taskId,reason});},
    succeed(taskId,extra){onEnd(taskId);w._taskEvents.push({type:'succeed',taskId,extra});},
    fail(taskId,err){onEnd(taskId);w._taskEvents.push({type:'fail',taskId,error:err});},
    skip(taskId,reason){onEnd(taskId);w._taskEvents.push({type:'skip',taskId,reason});},
    abort(){},hold(){},release(){},
    fileExporting(fileId){w._taskEvents.push({type:'fileExporting',fileId});},
    fileDone(fileId,extra){w._taskEvents.push({type:'fileDone',fileId,extra});},
    fileFail(fileId,reason){w._taskEvents.push({type:'fileFail',fileId,reason});},
    fileSkip(fileId,reason){w._taskEvents.push({type:'fileSkip',fileId,reason});},
    appendTasks(fileId,tasks){w._taskEvents.push({type:'appendTasks',fileId});(tasks||[]).forEach(t=>{if(t&&t.id)taskToFile.set(t.id,fileId);});},
    appendFile(f){w._taskEvents.push({type:'appendFile',fileId:f&&f.id});registerFiles([f]);if(w._taskGroups&&f)w._taskGroups.push(f);},
    get _lastGroups(){return w._taskGroups;},
  };

  ev('core/planner.js'); // 决策中枢：runner 依赖 window.CALB_MES_PLANNER.buildPlan

  // 6) runner
  ev('core/runner.js');

  // 7) run
  let done=false, doneErr=null;
  w.addEventListener('calb-mes-done',()=>{done=true;});
  w.addEventListener('error',ev=>{doneErr=ev.error||ev.message;});
  const origErr=console.error;
  let errLogs=[];
  console.error=(...a)=>{errLogs.push(a.map(String).join(' '));origErr.apply(console,a);};
  try{await w.CALB_MES_RUNNER.main();}catch(e){console.error('[runner]',e.message,e.stack);errLogs.push('[runner]'+e.message);}
  for(let i=0;i<200&&!done;i++){await w.CALB_MES_UTILS.sleep(80);if(i%50===49)console.log("wait...",i,"done=",done);}
  await w.CALB_MES_UTILS.sleep(800);
  console.log("AFTER WAIT done=",done,"exports=",w._rawExports.length,"tasks succ=",(w._taskEvents||[]).filter(e=>e.type==="succeed").length,"fail=",(w._taskEvents||[]).filter(e=>e.type==="fail").length,"plan groups=",w._taskGroups?w._taskGroups.length:0);
  console.error=origErr;

  // 8) 断言
  const events=w._taskEvents;
  const planEv=events.find(e=>e.type==='plan');
  const groups=planEv?planEv.groups:[];
  const totalTasks=groups.reduce((s,g)=>s+g.tasks.length,0);
  const succCount=events.filter(e=>e.type==='succeed').length;
  const failCount=events.filter(e=>e.type==='fail').length;

  // v5.6.x 规划规则：1 个测点原型 = 1 个文件；时间模式下「同一文件内的多个采集编码合并为
  // 一次请求」，所以文件任务数 = 时间片数（不再按编码数翻倍）。CPK 开启只影响导出份数（源数据+预处理后），
  // 不额外增加查询任务。
  const fileCount = measurePoints.length;
  const expectedTasks = fileCount * sliceH;
  const actualMain=w._rawExports.length;
  const actualPre=w._cleanExports.length;

  assert(totalTasks===expectedTasks,`弹窗总任务数应为 ${expectedTasks}（${fileCount}文件×${sliceH}片），实际 ${totalTasks}`);
  assert(succCount===expectedTasks,`成功任务数应为 ${expectedTasks}，实际 ${succCount}`);
  assert(failCount===0,`失败任务数应为 0，实际 ${failCount}`);
  assert(actualMain===fileCount,`主文件数应为 ${fileCount}，实际 ${actualMain}`);
  assert(actualPre===(opts.cpkOn?fileCount:0),`${opts.cpkOn?'预处理文件数':'关CPK不应有预处理文件，实际'}应为 ${opts.cpkOn?fileCount:0}，实际 ${actualPre}`);
  // 按配置表编号反查该文件（fileId）的并发峰值：文件 id 由 runner 动态分配，
  // 只能通过 plan 里的 fileName 前缀（"13-…"）反查。
  const maxConcForFileNo=(fid)=>{
    let m=0;
    for(const [gk,info] of Object.entries(w._fileMeta||{})){
      if(String(info.fileName||'').startsWith(String(fid)+'-')) m=Math.max(m,maxByGid.get(gk)||0);
    }
    return m;
  };
  if(opts.exportMode==='merge'){
    opts.points.forEach(p=>{
      // 文件名形如 "13-DC+铜排_2026-10-26_源数据.xlsx"；name 可能含 + 等特殊字符
      const fid=String(p.fileNameId);
      const ex=w._rawExports.find(e=>{
        const fn=e.fileName||'';
        return fn.startsWith(fid+'-') && fn.includes('_2026') && !fn.includes('-M') && !fn.includes('-P') && !fn.includes('-A');
      });
      if(!ex){
        assert(false,`[merge] 缺少 ${p.fileNameId} 源文件 (list=${w._rawExports.map(e=>e.fileName).join('|')})`);return;
      }
      const exp=5*sliceH;
      assert(ex.rows===exp,`[merge] ${p.fileName} 行数应为 ${exp}（${sliceH}片×5行，同文件多码合并为一次请求），实际 ${ex.rows}`);
      const m=maxConcForFileNo(p.fileNameId);
      assert(m<=1,`[merge] ${p.fileName} 同组并发峰值应≤1，实际 ${m}`);
    });
  }else{
    opts.points.forEach(p=>{
      p.codes.forEach(c=>{
        const mName = c.model; // M1, M2, P36S...
        const fid=String(p.fileNameId);
        // 手动输入编码模式：文件名固定「序号-采集项名称_日期[_源数据].xlsx」，不拼型号段（v3.9.30 规则）
        const ex=w._rawExports.find(e=>{
          const fn=e.fileName||'';
          if(opts.manualMode) return fn.startsWith(fid+'-') && fn.includes('_2026') && !fn.includes('undefined');
          return fn.startsWith(fid+'-'+mName+'-');
        });
        const want = opts.manualMode ? `${p.fileNameId}/(手动模式无型号段)` : `${p.fileNameId}/${mName}`;
        if(!ex){assert(false,`[split] 缺少 ${want} (list=${w._rawExports.map(e=>e.fileName).join('|')})`);return;}
        const exp=5*sliceH;
        assert(ex.rows===exp,`[split] ${p.fileName}(${mName}) 行数应为 ${exp}(${sliceH}片×5行)，实际 ${ex.rows}`);
      });
    });
  }
  assert(maxGlobal<=3,`全局并发活跃峰值应 ≤3，实际 ${maxGlobal}`);
  if(doneErr)errs.push('❌ 运行中抛错: '+String(doneErr).slice(0,300));
  const failEvents=events.filter(e=>e.type==='fail');
  if(failEvents.length){
    failEvents.slice(0,2).forEach(fe=>errs.push('❌ task fail: '+(fe.error&&fe.error.message||'')+(fe.error&&fe.error.stack?('\n'+fe.error.stack.slice(0,300)):'')));
  }

  const pass=results.every(r=>r);
  console.log(`\n=== ${name} (${opts.exportMode}${opts.cpkOn?'+CPK':''}, ${sliceH}h, ${opts.points.length}测点) ===`);
  if(pass){
    console.log(`  ✅ 全部 ${results.length} 项通过`);
    console.log(`     总任务=${totalTasks} 成功=${succCount} 失败=${failCount}`);
    console.log(`     导出: 主文件=${actualMain} 预处理=${actualPre}`);
    console.log(`     全局并发峰值=${maxGlobal}`);
  }else{
    console.log(`  ❌ ${errs.length}/${results.length} 失败`);
    errs.forEach(e=>console.log('     '+e));
    // 打印首个失败详情
    const failEv=events.find(e=>e.type==='fail');
    if(failEv)console.log('     首个失败详情:',failEv.error&&failEv.error.message);
  }
  return{name,pass,total:results.length,failed:errs.length,maxGlobal,totalTasks};
}

async function main(){
  console.log("MAIN START");
  const all=[];
  const H=2; // 测试用 2h 以快速跑完
  const SIX=['P36S','P42S','P50S','A0M1W','A0M1WL','A1M1W'];
  const P1={fileNameId:'13',fileName:'13-DC+铜排',codes:[{tagId:'c1',model:'M1'}]};
  const P2={fileNameId:'14',fileName:'14-...',codes:[{tagId:'c2',model:'M1'},{tagId:'c3',model:'M2'}]};
  const P3={fileNameId:'15',fileName:'15-...',codes:[{tagId:'d1',model:'M1'},{tagId:'d2',model:'M2'},{tagId:'d3',model:'M3'},{tagId:'d4',model:'M4'}]};
  const P4={fileNameId:'12',fileName:'12-...',codes:Array.from({length:6},(_,i)=>({tagId:`e${i+1}`,model:`M${i+1}`}))};
  const P5={fileNameId:'16',fileName:'16-...',codes:Array.from({length:6},(_,i)=>({tagId:`f${i+1}`,model:`M${i+1}`}))};

  all.push(await runScenario('单型号-merge',{exportMode:'merge',cpkOn:true,sliceHours:H,points:[P1,P2]}));
  all.push(await runScenario('单型号-split',{exportMode:'split',cpkOn:true,sliceHours:H,points:[P1,P2]}));
  console.log("BEFORE S3");
  all.push(await runScenario('多型号8/16/32/48-merge',{exportMode:'merge',cpkOn:true,sliceHours:H,points:[P1,P2,P3,P4,P5]}));
  all.push(await runScenario('多型号8/16/32/48-split',{exportMode:'split',cpkOn:true,sliceHours:H,points:[P1,P2,P3,P4,P5]}));
  all.push(await runScenario('6型号全覆盖-merge',{exportMode:'merge',cpkOn:true,sliceHours:H,points:[
    {fileNameId:'2',fileName:'2-单个模组涂胶量',codes:SIX.map((m,i)=>({tagId:`t${i+1}`,model:m}))},
    {fileNameId:'9',fileName:'9-入箱后长度过压力',codes:SIX.slice(0,3).map((m,i)=>({tagId:`p${i+1}`,model:m}))},
    {fileNameId:'12',fileName:'12-模组跨接铜排扭矩',codes:SIX.slice(0,2).map((m,i)=>({tagId:`q${i+1}`,model:m}))},
  ]}));
  all.push(await runScenario('6型号全覆盖-split',{exportMode:'split',cpkOn:true,sliceHours:H,points:[
    {fileNameId:'2',fileName:'2-单个模组涂胶量',codes:SIX.map((m,i)=>({tagId:`t${i+1}`,model:m}))},
    {fileNameId:'9',fileName:'9-入箱后长度过压力',codes:SIX.slice(0,3).map((m,i)=>({tagId:`p${i+1}`,model:m}))},
    {fileNameId:'12',fileName:'12-模组跨接铜排扭矩',codes:SIX.slice(0,2).map((m,i)=>({tagId:`q${i+1}`,model:m}))},
  ]}));
  all.push(await runScenario('6型号-merge-关CPK',{exportMode:'merge',cpkOn:false,sliceHours:H,points:[
    {fileNameId:'2',fileName:'2-涂胶量',codes:SIX.map((m,i)=>({tagId:`t${i+1}`,model:m}))},
  ]}));
  all.push(await runScenario('手动输入编码',{exportMode:'split',cpkOn:false,sliceHours:H,manualMode:true,points:[
    {fileNameId:'003',fileName:'XTTJ_MZJL2',codes:[{tagId:'XTTJ_MZJL2'}]},
    {fileNameId:'004',fileName:'DDXZX_JYL',codes:[{tagId:'DDXZX_JYL'}]},
    {fileNameId:'005',fileName:'DDXZX_CMJIYA',codes:[{tagId:'DDXZX_CMJIYA'}]},
  ]}));

  console.log('\n==================== 多型号测试汇总 ====================');
  let tot=0,fail=0,ok=0;
  all.forEach(r=>{tot+=r.total;fail+=r.failed;if(r.pass)ok++;
    console.log(`  ${r.pass?'✅':'❌'} ${r.name}: ${r.total-r.failed}/${r.total}, 并发峰值=${r.maxGlobal}, 任务=${r.totalTasks}`);
  });
  console.log(`\n${ok}/${all.length} 场景全过；断言 ${tot-fail}/${tot} 通过，${fail} 失败`);
  process.exit(fail>0?1:0);
}

main().catch(e=>{console.error(e);process.exit(1);});
