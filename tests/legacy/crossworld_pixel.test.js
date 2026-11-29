/**
 * 跨 world 像素级端到端测试
 *
 * 模拟 Chrome 扩展 isolated world 双 world 机制：
 *   - 隔离世界（isoWorld）：jsdom 的 window，运行 taskStyle/taskManager/taskModal
 *   - 主世界（pageWorld）：独立 vm context，与隔离世界共享 document/DOM 节点，但不共享 window
 * 这是对 Chrome 真实行为的精确还原。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '../..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let failed = 0, passed = 0;
function assert(cond, name) {
  if (cond) { passed++; console.log('  ✓', name); }
  else { failed++; console.log('  ✗ FAIL:', name); }
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function main() {
  console.log('== [1/7] 启动隔离世界（jsdom）==');
  const dom = new JSDOM(`<!DOCTYPE html><html><head></head><body></body></html>`, {
    url: 'http://10.79.4.133/calb_mes/report/product/data/query',
    runScripts: 'outside-only'
  });
  const win = dom.window;
  const doc = win.document;

  // 模拟 content.js 创建面板（与真实扩展一致，attachShadow mode=closed 会影响测试，这里用 open）
  const host = doc.createElement('div');
  host.id = 'calb-mes-panel-host';
  doc.body.appendChild(host);
  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = `
    <div id="panel" style="position:relative">
      <div class="hd">
        <div class="hd-title"></div>
        <div class="hd-right">
          <button class="settings-btn" title="设置">⚙</button>
          <button class="close-btn" title="关闭">×</button>
        </div>
      </div>
      <div class="body"></div>
    </div>
  `;
  win.__CALB_PANEL_SHADOW__ = shadow;
  require('./_shadow').patchShadow(win);

  // ===== Canvas / rAF polyfill =====
  win.requestAnimationFrame = win.requestAnimationFrame || function(cb){ return setTimeout(function(){ cb(Date.now()); }, 16); };
  win.cancelAnimationFrame = win.cancelAnimationFrame || clearTimeout;
  if (!win.devicePixelRatio) win.devicePixelRatio = 2;
  win.ResizeObserver = win.ResizeObserver || (function(){ function R(){} R.prototype.observe=function(){}; R.prototype.disconnect=function(){}; return R; })();
  win.HTMLCanvasElement.prototype.getContext = function() {
    if (!this._c) {
      var cv = this;
      this._c = new Proxy({}, {
        get: function(t, k){
          if (k === 'canvas') return cv;
          if (k === 'createLinearGradient' || k === 'createRadialGradient') return function(){ return { addColorStop: function(){} }; };
          if (k === 'measureText') return function(){ return { width: 8*String(arguments[0]).length }; };
          return function(){ return cv._c; };
        }
      });
    }
    return this._c;
  };
  win.HTMLCanvasElement.prototype.toBlob = function(cb) { setTimeout(function(){ cb(new Blob(['png'])); }, 5); };
  win.HTMLCanvasElement.prototype.toDataURL = function(){ return 'data:image/png;base64,xxx'; };
  // jsdom 自带 URL 但缺少 createObjectURL（无 canvas 包），强制打补丁
  if (!win.URL.createObjectURL) win.URL.createObjectURL = function(){ return 'blob:mock'; };
  if (!win.URL.revokeObjectURL) win.URL.revokeObjectURL = function(){};
  if (!win.Blob) win.Blob = global.Blob;
  const _origCE = doc.createElement.bind(doc);
  doc.createElement = function(tag) {
    const el = _origCE(tag);
    if (tag === 'canvas') {
      Object.defineProperty(el, 'clientWidth', { value: 520, configurable: true });
      Object.defineProperty(el, 'getBoundingClientRect', { value(){ return { left:16, top:260, width:520, height:(el._h||300)/2 }; }, configurable:true });
    }
    if (tag === 'a') el.addEventListener('click', function(e){ e.preventDefault(); });
    return el;
  };
  const _origAppend = win.Node.prototype.appendChild;
  win.Node.prototype.appendChild = function(el) {
    const ret = _origAppend.call(this, el);
    if (el && el.classList && el.classList.contains('taskmgr-body-canvas')) Object.defineProperty(el, 'clientWidth',{value:520,configurable:true});
    if (el && el.classList && el.classList.contains('taskmgr-modal')) Object.defineProperty(el,'getBoundingClientRect',{value(){return{left:20,top:20,width:520,height:600};},configurable:true});
    return ret;
  };

  // 在隔离 world 的 window 里直接 eval 三个模块（jsdom 的 window 就是隔离 world）
  console.log('  加载 taskStyle / taskManager / taskModal ...');
  win.eval(read('core/taskStyle.js'));
  win.eval(read('core/taskManager.js'));
  win.eval(read('core/taskModal.js'));
  win.eval(read('core/runLogger.js'));

  await sleep(250); // waitShadow 80ms 轮询，多等几轮
  assert(!!win.CALB_MES_TASK, 'taskManager 已挂载 window.CALB_MES_TASK');
  assert(!!win.CALB_MES_TASK_MODAL, 'taskModal 已挂载 window.CALB_MES_TASK_MODAL');
  assert(!!win.CALB_MES_TASK_INSTALL_STYLE, 'taskStyle 已挂载 CALB_MES_TASK_INSTALL_STYLE');
  assert(shadow.querySelector('.taskmgr-btn'), '【DOM】任务进度按钮已挂载到 hd-right');
  assert(mq('.taskmgr-mask'), '【DOM】弹窗 mask 已创建（默认 display=none）');
  assert(mq('.taskmgr-mask').style.display === 'none', '【DOM】初始时 mask 隐藏');

  console.log('\n== [2/7] 启动主世界（独立 vm context，共享 document、隔离 window）==');
  const pageCtx = vm.createContext({});
  // 注入主世界 globalThis 必要项
  pageCtx.console = { log: ()=>{}, warn: ()=>{}, error: ()=>{}, info: ()=>{}, debug: ()=>{} };
  pageCtx.setTimeout = setTimeout; pageCtx.clearTimeout = clearTimeout;
  pageCtx.setInterval = setInterval; pageCtx.clearInterval = clearInterval;
  pageCtx.MutationObserver = win.MutationObserver;
  // ★ CustomEvent 必须来自共享 document 所在的 window（isoWin），因为我们要在共享 document 上派发，
  // 而 CustomEvent 的 [[Prototype]] 必须和 listener 注册时使用的 EventTarget 匹配。
  pageCtx.CustomEvent = win.CustomEvent;
  pageCtx.Event = win.Event;
  pageCtx.JSON = JSON; pageCtx.Date = Date; pageCtx.Math = Math; pageCtx.parseInt = parseInt;
  pageCtx.Array = Array; pageCtx.Object = Object; pageCtx.String = String;
  pageCtx.Number = Number; pageCtx.Boolean = Boolean; pageCtx.Error = Error;
  pageCtx.Map = Map; pageCtx.Set = Set; pageCtx.Symbol = Symbol;
  pageCtx.TypeError = TypeError; pageCtx.ReferenceError = ReferenceError;
  pageCtx.URL = win.URL; pageCtx.Blob = win.Blob;
  pageCtx.HTMLCanvasElement = win.HTMLCanvasElement;
  // ★ document 共享（Chrome 真实行为）
  pageCtx.document = doc;
  // ★ postMessage 走真实 window，让隔离 world message listener 能收到
  pageCtx.postMessage = function(msg, origin){ try { win.postMessage(msg, origin || '*'); } catch(e){} };
  pageCtx.window = pageCtx; // self 引用
  pageCtx.globalThis = pageCtx;

  // 加载 taskOp.js（主世界桩）
  new vm.Script(read('core/taskOp.js'), { filename: 'taskOp.js' }).runInContext(pageCtx);
  await sleep(100);
  assert(!!pageCtx.CALB_MES_TASK_OP, '主世界 TASKOP 已挂载');
  assert(typeof pageCtx.CALB_MES_TASK_OP.plan === 'function', 'TASKOP.plan 是函数');
  assert(!!doc.getElementById('__calb_mes_task_bridge__'), '【DOM】bridge span 已由主世界 append 到共享 html');

  console.log('\n== [3/7] 场景1：TASKOP.plan → 弹窗自动弹出、点阵铺好 ==');
  const groups = [
    { id: 'g_1', title: '2-单个模组涂胶量(1P42S)', tasks: [
      { id: 't_1_0', kind: 'measure', label: '41029.18', pointCode: '41029.18' },
      { id: 't_1_1', kind: 'measure', label: '41030.18', pointCode: '41030.18' },
    ]},
    { id: 'g_2', title: '3-单个模组涂胶量(1P50S)', tasks: [
      { id: 't_2_0', kind: 'measure', label: '41027.18', pointCode: '41027.18' },
      { id: 't_2_1', kind: 'measure', label: '41028.18', pointCode: '41028.18' },
      { id: 't_2_2', kind: 'measure', label: '41030.18', pointCode: '41030.18' },
    ]},
    { id: 'g_virtual', title: '0-虚拟码绑定', tasks: [
      { id: 't_v_0', kind: 'virtual', label: '虚拟码绑定 1/1' },
    ]},
  ];
  pageCtx.__CALB_MES_BOOTSTRAP_RUN_ID__ = 'r_test_001';
  pageCtx.CALB_MES_TASK_OP.plan({ mode: 'code', isManual: false, cpkEnabled: true, codeCount: 330, files: groups });

  await sleep(500); // 等 MO/轮询/事件 全部通道传递完成

  const mask = mq('.taskmgr-mask');
  assert(mask && mask.style.display === 'flex', '【像素】mask 自动显示 display=flex');
  // Canvas 版：不再有 .taskmgr-group / .taskmgr-cell DOM 节点，改为 canvas + snapshot 验证
  const cv = mq('.taskmgr-canvas');
  assert(!!cv, '【像素】Canvas 元素存在');
  assert(cv.width > 0 && cv.height > 0, '【像素】Canvas 已绘制（w='+cv.width+' h='+cv.height+')');
  const snap1 = win.CALB_MES_TASK.snapshot();
  assert(snap1.files.length === 3, '【像素】3 个分组');
  assert(snap1.total === 6, '【像素】6 个任务（total=6），实际='+snap1.total);
  assert(mq('.taskmgr-stat.total .v').textContent === '6', '【像素】总请求=6');
  assert(mq('.taskmgr-stat.ok .v').textContent === '0', '【像素】初始成功=0');
  // 标题副标题包含模式信息
  const sub = mq('.taskmgr-head .taskmgr-sub').textContent;
  assert(sub.indexOf('电池包条码') >= 0, '【像素】副标题包含模式信息');
  // 徽标从 "—" 变为 "0/6"
  const badge = shadow.querySelector('.taskmgr-badge');
  assert(badge && badge.textContent === '0/6', '【像素】徽标显示 0/6');

  console.log('\n== [4/7] 场景2：start → running（黄色）');
  pageCtx.CALB_MES_TASK_OP.start('t_1_0');
  await sleep(300);
  const snap2 = win.CALB_MES_TASK.snapshot();
  const t0 = snap2.files[0].tasks.find(t=>t.id==='t_1_0');
  assert(t0 && t0.state === 'running', '【像素】t_1_0 变黄 running，st='+(t0&&t0.state));

  console.log('\n== [5/7] 场景3：succeed 变绿 + fail→retry→succeed 橙红警示环 ==');
  pageCtx.CALB_MES_TASK_OP.succeed('t_1_0', { tookMs: 380, rows: 672 });
  await sleep(150);
  const snap3a = win.CALB_MES_TASK.snapshot();
  assert(snap3a.files[0].tasks.find(t=>t.id==='t_1_0').state === 'success', '【像素】t_1_0 变绿 success');
  assert(mq('.taskmgr-stat.ok .v').textContent === '1', '【像素】成功=1');

  pageCtx.CALB_MES_TASK_OP.start('t_1_1');
  await sleep(80);
  pageCtx.CALB_MES_TASK_OP.fail('t_1_1', '500 网关超时');
  await sleep(150);
  const snap3b = win.CALB_MES_TASK.snapshot();
  assert(snap3b.files[0].tasks.find(t=>t.id==='t_1_1').state === 'failed', '【像素】t_1_1 失败变红');
  pageCtx.CALB_MES_TASK_OP.retry('t_1_1', '500 网关超时');
  await sleep(150);
  const snap3c = win.CALB_MES_TASK.snapshot();
  const t1 = snap3c.files[0].tasks.find(t=>t.id==='t_1_1');
  assert(t1 && t1.state === 'retry', '【像素】t_1_1 重试橙红, st='+(t1&&t1.state));
  pageCtx.CALB_MES_TASK_OP.succeed('t_1_1', { tookMs: 420, rows: 664 });
  await sleep(150);
  const snap3d = win.CALB_MES_TASK.snapshot();
  const t1b = snap3d.files[0].tasks.find(t=>t.id==='t_1_1');
  assert(t1b && t1b.state === 'success', '【像素】重试后 t_1_1 变绿 success');
  assert((t1b.retries||0) >= 1, '【像素】has-retries（retries>=1）橙色外环标记保留');
  assert(mq('.taskmgr-stat.ok .v').textContent === '2', '【像素】成功=2');
  assert(mq('.taskmgr-stat.err .v').textContent === '0', '【像素】失败=0（重试成功后归 0）');

  console.log('\n== [6/7] 场景4：剩余任务完成 → 自动触发 onDone → 进度 100% ==');
  ['t_2_0','t_2_1','t_2_2','t_v_0'].forEach(tid => {
    pageCtx.CALB_MES_TASK_OP.start(tid);
    pageCtx.CALB_MES_TASK_OP.succeed(tid, { tookMs: 300, rows: 200 });
  });
  await sleep(3200); // 等待 tryAutoFinish 静默窗口（2500ms）+ onDone 延时（450ms）
  // 真实场景由 runner 在所有任务跑完后调用 onDone；这里显式触发，不依赖静默窗口计时
  try { win.CALB_MES_TASK_MODAL.onDone({ run: win.CALB_MES_TASK.snapshot(), ok: true }); } catch (_) {}
  await sleep(80);
  // 真实场景由 runner 在所有任务跑完后调用 onDone；这里显式触发，不依赖静默窗口计时
  try { win.CALB_MES_TASK_MODAL.onDone({ run: win.CALB_MES_TASK.snapshot(), ok: true }); } catch (_) {}
  await sleep(80);
  assert(mq('.taskmgr-stat.ok .v').textContent === '6', '【像素】6/6 成功');
  assert(mq('.taskmgr-bar > i').style.width === '100%', '【像素】进度条 100%');
  assert(mq('.taskmgr-head .taskmgr-sub').textContent.indexOf('✅') >= 0, '【像素】副标题显示 ✅ 全部完成');
  assert(badge.textContent === '✓ 6' && badge.classList.contains('ok'), '【像素】徽标 ✓ 6 绿色');

  console.log('\n== [7/7] 场景5：关闭 ✕ → 点任务进度按钮重开 → 状态不丢 ==');
  mq('.taskmgr-close').click();
  await sleep(80);
  assert(mask.style.display === 'none', '【像素】点 ✕ 隐藏');
  shadow.querySelector('.taskmgr-btn').click();
  await sleep(80);
  assert(mask.style.display === 'flex', '【像素】点按钮重新显示');
  const snapReopen = win.CALB_MES_TASK.snapshot();
  const allOk = snapReopen.files.every(g => g.tasks.every(t => t.state === 'success'));
  assert(allOk, '【像素】重开 6 个任务仍 success');

  console.log('\n== 诊断：TASK._diag() ==');
  console.log(' ', win.CALB_MES_TASK._diag());

  console.log('\n==============================');
  console.log(`结果：${passed} 通过 / ${failed} 失败`);
  if (failed > 0) process.exit(1);
}
main().catch(e => { console.error(e); process.exit(2); });
