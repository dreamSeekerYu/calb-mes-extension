/**
 * v4.0.4 时间模式 + 配置表 + 虚拟测点 专项
 * 场景：时间区间+采集项配置表（queryMode=2，非手动）
 * 期望：
 *   1. buildFilePlan 直接把虚拟测点纳入常规文件规划；
 *   2. runVirtualStage（包码→虚拟码绑定）不被调用；
 *   3. 虚拟测点按「虚拟编码 × 时间片」直接走 queryMeasure，不经过 binding 接口；
 *   4. 虚拟测点文件名带 [虚拟] 前缀，导出后 fileDone；
 *   5. 量测接口里 virtual 测点与常规测点共享相同时间片参数；
 *   6. 弹窗分组数 = 常规文件数 + 虚拟文件数，不出现重复卡片。
 */
const path = require('path');
const vm = require('vm');
const fs = require('fs');

const EXT = path.resolve(__dirname, '../..');

// ---- jsdom sandbox ----
const { JSDOM } = require('jsdom');
const dom = new JSDOM(`<!DOCTYPE html><html><body></body></html>`, { url: 'https://mes.example.com/' });
const w = dom.window;
// 补 canvas / ResizeObserver / MutationObserver / raf / URL / a.click
function mkNodeCnvs() { return { getContext: () => ({
  fillRect(){}, clearRect(){}, fillText(){}, beginPath(){}, arc(){}, fill(){}, stroke(){}, moveTo(){}, lineTo(){}, closePath(){}, rect(){}, clip(){}, save(){}, restore(){}, translate(){}, rotate(){}, scale(){}, measureText: ()=>({width:10}), drawImage(){}, createLinearGradient:()=>({addColorStop(){}}),
}), toDataURL(){return 'data:image/png;base64,xxx';}, toBlob(cb){cb(new Blob());}, width:800,height:600 }; }
w.HTMLCanvasElement.prototype.getContext = function(){ return mkNodeCnvs().getContext(); };
w.requestAnimationFrame = cb => setTimeout(cb,16);
w.cancelAnimationFrame = id=>clearTimeout(id);
w.devicePixelRatio = 1;
w.MutationObserver = class { observe(){} disconnect(){} takeRecords(){return[];} };
w.ResizeObserver = class { observe(){} disconnect(){} unobserve(){} };
w.URL.createObjectURL = () => 'blob:mock';
w.URL.revokeObjectURL = ()=>{};
const origClick = w.HTMLAnchorElement.prototype.click;
w.HTMLAnchorElement.prototype.click = function(){ this._clicked = true; origClick && origClick.call(this); };
// getComputedStyle 兜底
if (!w.getComputedStyle) w.getComputedStyle = () => ({ getPropertyValue:()=>'' });

function ev(rel){
  const code = fs.readFileSync(path.join(EXT, rel), 'utf8');
  vm.runInNewContext(code, {
    window: w, document: w.document, console, setTimeout, clearTimeout,
    setInterval, clearInterval, Blob, FileReader: w.FileReader,
    URL: w.URL, MutationObserver: w.MutationObserver, ResizeObserver: w.ResizeObserver,
    requestAnimationFrame: w.requestAnimationFrame, cancelAnimationFrame: w.cancelAnimationFrame,
    navigator: w.navigator, location: w.location, localStorage: w.localStorage,
    HTMLCanvasElement: w.HTMLCanvasElement,
    fetch: w.fetch,
  });
}

// ---- 基础依赖 ----
ev('lib/xlsx.mini.min.js');
ev('config/base.js');
ev('core/utils.js');
ev('core/api.js');
ev('core/exporter.js');
ev('core/taskManager.js');
ev('core/taskOp.js');
ev('core/planner.js');
ev('core/taskModal.js');

// ---- 注入必要的运行时依赖（mock） ----
w.CALB_MES_UTILS.triggerXlsxDownload = () => {};
w.CALB_MES_UTILS.getFileName = () => 'test.xlsx';
w.CALB_MES_UTILS.sleep = ms => new Promise(r=>setTimeout(r, Math.min(ms,1)));

// cpk mock
w.CALB_MES_CPK = {
  preprocess: rows => ({ cleaned: rows, removed: 0, cpkSummary: [] }),
  computeBatch: () => ({ passed: 0, failed: 0, na: 1, summary: [] }),
  genCpkSheetData: () => [],
};
w.CALB_MES_EXPORTER = {
  exportCSV: async () => ({ cpkEnabled:false }),
  exportCpkSummary: async () => {},
  fillIdToSheet: () => new Blob(),
  triggerXlsxDownload: () => {},
};

// API mock：查询接口
let measureCallLog = [];
let bindingCallLog = [];
w.CALB_MES_API = {
  queryTagIdPage: async () => ({ code:0, data:{ records:[] } }),
  queryTagIdChain: async (codes) => {
    // 根据传入的 code 列表，直接返回 {code: "ID_"+code}，模拟 ID 链式查询
    const results = {};
    codes.forEach(c => { results[c] = 'ID_' + c; });
    return { results, updates: [], failed: [], log: [] };
  },
  queryMeasure: async (opt, codeStr, timeSlice) => {
    measureCallLog.push({ packCodes: codeStr, timeStart: timeSlice && timeSlice.from, timeEnd: timeSlice && timeSlice.to, tagCode: opt.tagCode });
    await new Promise(r=>setTimeout(r,1));
    return [{ value:'1.0', packCode:'PC001', recordTime:'2026-10-27 08:00:00' }];
  },
  queryVirtualBinding: async (opt) => {
    bindingCallLog.push(opt);
    return { code:0, data:{ records: [] } };
  },
  fetchSysConfig: async () => ({ code:0, data:{} }),
};

ev('core/runner.js');

// ---- 执行时间模式 + 配置表 + 含虚拟测点 的场景 ----
(async () => {
  const passed = [];
  const failed = [];
  const assert = (cond, name) => { (cond ? passed : failed).push(name); if(!cond) console.error('❌', name); else console.log('  ✅', name); };
  const assertEq = (a,b,name) => { const ok = JSON.stringify(a)===JSON.stringify(b); (ok?passed:failed).push(name); if(!ok) console.error('❌', name, 'expected=',b,'actual=',a); else console.log('  ✅', name); };

  // 注入 window 输入
  w.CALB_MES_RUNTIME = { ready(){}, getCfg:()=>({}) };
  w.__CALB_MES_RUNTIME_CONFIG__ = { exportMode: 'merge', cpkEnabled: false };
  w.__CALB_MES_CPK_ENABLED__ = false;
  w.CALB_MES_TIME_RANGE = { from: '2026-10-27 00:00:00', to: '2026-10-27 08:00:00' };
  w.CALB_MES_QUERY_MODE = 2;
  w.CALB_MES_IS_MANUAL = false;
  w.CALB_MES_EXPORT_MODE = 'merge';
  w.CALB_MES_SLICE_UNIT = 'week';
  w.CALB_MES_CONFIG_HEADER = { 型号:'型号', 采集编码:'codes', 采集项名称:'name', '是否虚拟测点':'virtual', LSL:'lsl', USL:'usl' };
  w.CALB_MES_MEASURE_POINTS = [
    { fileId: 1, name: '模组长度方向挤压力', codes: [{ code: 'C001', id: 'ID_C001' }], models: ['5500'], virtual:false },
    { fileId: 2, name: '模组侧面挤压力',   codes: [{ code: 'C002', id: 'ID_C002' }], models: ['5500'], virtual:false },
  ];
  w.CALB_MES_VIRTUAL_POINTS = [
    { fileId: 4, name: '模组长度方向挤压力', codes: [{ code: 'V001', id: 'ID_V001' }], models: ['5500'], virtual:true },
    { fileId: 5, name: '模组侧面挤压力',   codes: [{ code: 'V002', id: 'ID_V002' }], models: ['5500'], virtual:true },
  ];
  w.CALB_MES_VIRTUAL_BINDING = true;
  w.CALB_MES_PACK_CODES = []; // 时间模式无包码
  w.CALB_MES_CONFIG_JSON = null;
  w.CALB_MES_IMPORTED_WORKBOOK = null;
  w.CALB_MES_OPTIONS = { cpkEnabled: false, columnConfig: {} };
  // CustomEvent polyfill
  w.CustomEvent = class CustomEvent { constructor(t){this.type=t;} };
  // eventTarget dispatch 兜底（window 不是 EventTarget 时）
  if (typeof w.dispatchEvent !== 'function') w.dispatchEvent = ()=>true;
  // 关键：让 taskOp 的 emit 不报错（走 window.postMessage 通道也需要存在）
  if (typeof w.postMessage !== 'function') w.postMessage = ()=>{};

  // 监听 runVirtualStage 是否被调用
  const runner = w.CALB_MES_RUNNER;
  const origMain = runner.main;
  let virtualStageInvoked = false;
  const origPlan = w.CALB_MES_TASKMGR;

  measureCallLog = []; bindingCallLog = [];

  // 规划校验：v4 的 runner.buildFilePlan 已并入 core/planner.js 的 buildPlan
  const files = w.CALB_MES_PLANNER.buildPlan({
    queryMode: 2, isManual: false, exportMode: 'merge', cpkEnabled: false,
    measurePoints: w.CALB_MES_MEASURE_POINTS,
    virtualPoints: w.CALB_MES_VIRTUAL_POINTS,
    allCodes: [], codesByModel: {},
    timeSlices: [{from:'2026-10-27 00:00:00',to:'2026-10-27 08:00:00'}],
    idMap: { C001: 'ID_C001', C002: 'ID_C002', V001: 'ID_V001', V002: 'ID_V002' },
    CONFIG: w.CALB_MES_UTILS.CONFIG,
    utils: {
      formatDateTime: w.CALB_MES_UTILS.formatDateTime,
      sliceArray: w.CALB_MES_UTILS.sliceArray,
      buildFileName: w.CALB_MES_UTILS.buildFileName,
    },
  }).files;
  const virtualFiles = files.filter(f => f.isVirtual);
  const normalFiles = files.filter(f => !f.isVirtual);
  assertEq(normalFiles.length, 2, 'V1. 常规文件数=2');
  assertEq(virtualFiles.length, 2, 'V2. 虚拟测点文件数=2（时间模式直接纳入规划）');
  assert(virtualFiles.every(f => f.title.includes('[虚拟]')), 'V3. 虚拟文件标题带 [虚拟]');
  // 每个虚拟文件的任务数 = 编码数 × 时间片数 = 1×1=1
  assert(virtualFiles.every(f => f.tasks.length === 1), 'V4. 每个虚拟文件在单时间片下任务数=1（编码×时间片展开）');
  // 虚拟任务的 kind 应该是 virtualMeasure，且带 timeSlice
  assert(virtualFiles.every(f => f.tasks[0].meta.kind === 'virtualMeasure' && f.tasks[0].meta.timeSlice), 'V5. 虚拟任务 kind=virtualMeasure 且带时间片（直接查量测）');

  // 监听 runVirtualStage：我们在 runner 跑起来前，用 taskOp 日志判断是否有 '虚拟码绑定' 这个文件
  const appendFileCalls = [];
  const _appendFile = w.CALB_MES_TASK_OP.appendFile;
  w.CALB_MES_TASK_OP.appendFile = function(f){ appendFileCalls.push(f); return _appendFile.apply(this, arguments); };

  await runner.main();

  // runVirtualStage 仅在 queryMode!==2 时调用，时间模式下 appendFile 不应该出现 f_virtual 绑定文件
  const hasBindFile = appendFileCalls.some(f => f && f.id === 'f_virtual');
  assert(!hasBindFile, 'V6. 时间模式下未追加「虚拟码绑定」文件（不跑二次联动）');
  assertEq(bindingCallLog.length, 0, 'V7. 虚拟码绑定接口未被调用');
  // 量测接口被调用次数 = 常规 2 + 虚拟 2 = 4（单时间片）
  assertEq(measureCallLog.length, 4, 'V8. 量测接口总调用 = 4（常规2 + 虚拟2）');
  // 所有量测请求都带时间区间参数
  assert(measureCallLog.every(c => c.timeStart && c.timeEnd), 'V9. 所有量测请求都带时间区间参数（常规与虚拟一致）');
  // 没有 packCodes 被传递（时间模式）
  assert(measureCallLog.every(c => !c.packCodes || c.packCodes.length===0), 'V10. 时间模式下量测请求不携带包码参数');

  console.log('\n==============================================');
  console.log(`时间模式虚拟测点专项：通过 ${passed.length} / ${passed.length + failed.length}`);
  if (failed.length) { console.log('失败项:', failed); process.exit(1); }
})().catch(e=>{ console.error(e); process.exit(1); });
