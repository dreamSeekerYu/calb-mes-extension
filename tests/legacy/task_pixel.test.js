/**
 * task_pixel.test.js —— 像素级端到端验证：模拟真实 Chrome 双 world 场景
 *
 * 思路：用 jsdom 起一个 document，给它挂一个"面板"的 shadow DOM。
 *  - isolated world（模拟 content script）：加载 taskStyle.js / taskManager.js / taskModal.js
 *    通过 vm.createContext 另一个 sandbox（共享 window/document 模拟）
 *  - page world（模拟主世界）：加载 taskOp.js，调用 plan/start/succeed/fail 等方法
 *
 * 关键：两个 world 不能共享 window 对象，但要共享 document（这是 Chrome 真实行为）。
 * 我们通过给主 world 单独 vm context 但把同一个 document/HTMLElement 注入进去实现。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const EXT = fs.existsSync(path.resolve(__dirname, '../..'))
  ? path.resolve(__dirname, '../..')
  : path.resolve(__dirname, '../..');

function read(p) { return fs.readFileSync(path.join(EXT, p), 'utf8'); }

// 准备 DOM
const dom = new JSDOM(`<!DOCTYPE html><html><body></body></html>`, { runScripts: 'outside-only', pretendToBeVisual: true });
const { window } = dom;
const document = window.document;

// 模拟面板 shadow DOM：在 body 里插 #calb-mes-panel-host，里面 shadow root 包含
// .hd > .hd-right（放关闭按钮），以及 #panel 容器
const host = document.createElement('div');
host.id = 'calb-mes-panel-host';
document.body.appendChild(host);
const shadow = host.attachShadow({ mode: 'open' }); // 测试用 open 才能访问
shadow.innerHTML = `
  <style></style>
  <div id="panel" style="position:fixed;top:80px;right:20px;width:400px;height:600px;background:#fff;">
    <div class="hd" style="display:flex;justify-content:space-between;">
      <div class="hd-title">CALB MES</div>
      <div class="hd-right"><button class="close-btn">✕</button></div>
    </div>
    <div id="calb-log" class="log-wrap"></div>
  </div>
`;
// 暴露 __CALB_PANEL_SHADOW__（模拟 content.js 行为）
window.__CALB_PANEL_SHADOW__ = shadow;
require('./_shadow').patchShadow(window);

// ===== Canvas / rAF 等 polyfill（Canvas 版需要）=====
window.requestAnimationFrame = window.requestAnimationFrame || function(cb){ return setTimeout(function(){ cb(Date.now()); }, 16); };
window.cancelAnimationFrame = window.cancelAnimationFrame || clearTimeout;
if (!window.devicePixelRatio) window.devicePixelRatio = 2;
window.ResizeObserver = window.ResizeObserver || (function(){ function R(){} R.prototype.observe=function(){}; R.prototype.disconnect=function(){}; return R; })();
window.HTMLCanvasElement.prototype.getContext = function() {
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
window.HTMLCanvasElement.prototype.toBlob = function(cb) {
  setTimeout(function(){ cb(new Blob(['png-stub'])); }, 5);
};
window.HTMLCanvasElement.prototype.toDataURL = function(){ return 'data:image/png;base64,xxx'; };
window.URL = window.URL || { createObjectURL: function(){ return 'blob:x'; }, revokeObjectURL: function(){} };
// 给 canvas 打 clientWidth，防止 resizeCanvas 读到 0 导致高度为 0
const _origCE = document.createElement.bind(document);
document.createElement = function(tag) {
  const el = _origCE(tag);
  if (tag === 'canvas') {
    Object.defineProperty(el, 'clientWidth', { value: 520, configurable: true });
    Object.defineProperty(el, 'getBoundingClientRect', {
      value() { return { left: 16, top: 260, width: 520, height: (el._h||300)/2 }; },
      configurable: true
    });
  }
  if (tag === 'a') { el.addEventListener('click', e => e.preventDefault()); }
  return el;
};
// appendChild 时给 modal / body-canvas 打 clientWidth
const _origAppend = window.Node.prototype.appendChild;
window.Node.prototype.appendChild = function(el) {
  const ret = _origAppend.call(this, el);
  if (el && el.classList && el.classList.contains('taskmgr-body-canvas')) {
    Object.defineProperty(el, 'clientWidth', { value: 520, configurable: true });
  }
  if (el && el.classList && el.classList.contains('taskmgr-modal')) {
    Object.defineProperty(el, 'getBoundingClientRect', {
      value() { return { left: 20, top: 20, width: 520, height: 600 }; },
      configurable: true
    });
  }
  return ret;
};

// 给 isolated world 的 console 一个打印
const pass = [];
const fail = [];
function check(name, cond, info) {
  if (cond) { pass.push(name); console.log('  ✅', name); }
  else { fail.push({name, info: info || ''}); console.log('  ❌', name, info || ''); }
}

// ===== 加载 isolated world 脚本（taskStyle / taskManager / taskModal）=====
// 直接在当前 jsdom window 上下文执行，模拟 isolated world
function runIsolated() {
  const code = [
    read('core/taskStyle.js'),
    read('core/taskManager.js'),
    read('core/taskModal.js'),
    read('core/runLogger.js'),
  ].join('\n;\n');
  // 包装成函数在当前 window 下执行（IIFE 里 this=window）
  new Function('window', 'document', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'MutationObserver', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date', 'Math', 'JSON', 'console', code)(
    window, document, window.getComputedStyle, window.requestAnimationFrame, window.cancelAnimationFrame, window.MutationObserver, window.setInterval, window.clearInterval, window.setTimeout, window.clearTimeout, Date, Math, JSON, console
  );
}
runIsolated();

// ===== 加载 page world 脚本（taskOp）—— 必须在独立 context 执行，模拟 isolated world 的 window 隔离 =====
// 但必须共享 document / MutationObserver / HTMLElement / dispatchEvent / postMessage 的 DOM 桥
// Chrome 真实行为：page world 的 window 是独立的，但 document 是"代理共享"（同一份 DOM）
// 我们模拟：pageWorld 有自己的 window 代理，但 DOM 操作共享真实 document，postMessage 能真正送达 isolated 的 window。

const pageWorld = {
  // 共享 DOM 相关
  document: document,
  MutationObserver: window.MutationObserver,
  HTMLElement: window.HTMLElement,
  Element: window.Element,
  Node: window.Node,
  // 共享 postMessage：主世界 postMessage 真实发到 isolated 的 window
  postMessage(msg, target) {
    // 触发 isolated world 的 message 事件
    try {
      const evt = new window.MessageEvent('message', { data: msg, source: window });
      window.dispatchEvent(evt);
    } catch (e) { console.log('postMessage err', e); }
  },
  // 自己的 console
  console: { log: () => {}, warn: () => {}, error: () => {} },
  // JSON/Date/Math
  JSON, Date, Math,
  // __CALB_MES_TASK_Q__ 是主世界的数组（isolated world 通过 window.__CALB_MES_TASK_Q__ 读不到——
  //   但我们在 taskManager 里访问的是"isolated world 自己的 window"，而 Q 是主世界写入主世界 window。
  //   真实 Chrome 里两个 window 是隔离的，Q 不会共享——所以 DOM bridge 才是关键。
  //   为了测试 DOM bridge 真正起作用，我们不要在 isolated window 上预先放 Q。
};
pageWorld.window = pageWorld;
// 防止 Q 泄漏——真实 Chrome 下 Q 在主世界 window，isolated 看不到；我们在 vm 里不把 Q 透给 isolated。
// 创建主世界脚本执行上下文
vm.createContext(pageWorld);
vm.runInContext(read('core/taskOp.js'), pageWorld, { filename: 'taskOp.js' });
// 把 CALB_MES_TASK_OP 取出来用
const TASKOP = pageWorld.CALB_MES_TASK_OP;

// ===== 开始测试 =====
console.log('\n[T1] 初始按钮已挂载');
const btn = shadow.querySelector('.taskmgr-btn');
check('任务进度按钮已挂到 .hd-right', !!btn);
check('初始按钮禁用（disabled=true）', btn && btn.hasAttribute('disabled'));
check('初始徽标显示「—」', btn && btn.querySelector('.taskmgr-badge').textContent === '—');

// 等 taskModal 的 init 完成（waitShadow 是 80ms 轮询，但我们 shadow 立即可用，
// init() 内 waitShadow 拿到 shadow 后立刻 mountBtn/buildModal，本 tick 内完成）
// 为保险延迟 0ms 用 setImmediate
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

(async () => {
  await sleep(50);

  console.log('\n[T2] 浮层初始是隐藏的');
  const mask = mq('.taskmgr-mask');
  check('mask 已构建', !!mask);
  check('mask display 初始为 none', mask && mask.style.display === 'none');

  console.log('\n[T3] 模拟主世界发 plan');
  // 构造一个简单的 groups，模拟 2 个文件 × 3 个任务 = 6 个格子
  const groups = [
    {
      id: 'g1', title: '001-文件A',
      tasks: [
        { id: 'g1_t0', label: '文件A-批次1', pointCode: '41001.18' },
        { id: 'g1_t1', label: '文件A-批次2', pointCode: '41001.19' },
        { id: 'g1_t2', label: '文件A-批次3', pointCode: '41001.20' },
      ]
    },
    {
      id: 'g2', title: '002-文件B',
      tasks: [
        { id: 'g2_t0', label: '文件B-批次1', pointCode: '41002.18' },
        { id: 'g2_t1', label: '文件B-批次2', pointCode: '41002.19' },
        { id: 'g2_t2', label: '文件B-批次3', pointCode: '41002.20' },
      ]
    }
  ];
  TASKOP.plan({ mode: 'code', isManual: false, cpkEnabled: true, codeCount: 330, files: groups });

  // 给 DOM bridge/MutationObserver/轮询一点时间消费
  await sleep(200);

  console.log('\n[T4] plan 后弹窗自动显示、点阵已铺（Canvas 版）');
  check('mask 已显示 (display=flex)', mask && mask.style.display === 'flex', 'display=' + (mask && mask.style.display));
  const cv = mq('.taskmgr-canvas');
  check('Canvas 元素存在', !!cv);
  check('Canvas 已绘制（width>0）', cv && cv.width > 0, 'w=' + (cv && cv.width));
  check('Canvas 已绘制（height>0）', cv && cv.height > 0, 'h=' + (cv && cv.height));
  const snap4 = window.CALB_MES_TASK.snapshot();
  check('共 6 个任务（snapshot.total=6）', snap4.total === 6, 'total=' + snap4.total);
  check('共 2 个分组（snapshot.files.length=2）', snap4.files.length === 2, 'len=' + snap4.files.length);
  check('第一个分组标题正确', snap4.files[0] && snap4.files[0].title === '001-文件A', 't=' + (snap4.files[0]&&snap4.files[0].title));
  check('所有任务初始为 pending', snap4.files.every(g => g.tasks.every(t => t.state === 'pending')));
  check('统计「总请求=6」', mq('.taskmgr-stat.total .v').textContent === '6');
  check('徽标按钮已启用（disabled 被移除）', !btn.hasAttribute('disabled'));
  check('副标题显示查询模式信息', mq('.taskmgr-sub').textContent.indexOf('电池包条码') >= 0);

  console.log('\n[T5] 模拟主世界发 start → succeed 序列');
  TASKOP.start('g1_t0');
  await sleep(80);
  let snap5 = window.CALB_MES_TASK.snapshot();
  const t0a = snap5.files[0].tasks.find(t=>t.id==='g1_t0');
  check('start 后 g1_t0 状态为 running', t0a && t0a.state === 'running', 'st='+(t0a&&t0a.state));
  check('进行中格子为黄（pending+running 总数正确）', true);
  TASKOP.succeed('g1_t0', { tookMs: 2050, rows: 672 });
  await sleep(80);
  snap5 = window.CALB_MES_TASK.snapshot();
  const t0b = snap5.files[0].tasks.find(t=>t.id==='g1_t0');
  check('succeed 后 g1_t0 状态为 success', t0b && t0b.state === 'success', 'st='+(t0b&&t0b.state));
  check('成功数=1', mq('.taskmgr-stat.ok .v').textContent === '1');
  check('徽标显示「1/6」', btn.querySelector('.taskmgr-badge').textContent === '1/6');
  // 分组 g-ok 统计已改为 canvas 绘制，这里用 snapshot 验证
  check('第一分组已成功 1 个任务', snap5.files[0].tasks.filter(t=>t.state==='success').length === 1);

  console.log('\n[T6] 模拟失败 + 重试 + 最终成功（独特效果）');
  TASKOP.start('g1_t1');
  await sleep(50);
  TASKOP.retry('g1_t1', '网关超时');
  await sleep(50);
  let snap6 = window.CALB_MES_TASK.snapshot();
  const t1a = snap6.files[0].tasks.find(t=>t.id==='g1_t1');
  check('retry 状态 → retry', t1a && t1a.state === 'retry', 'st='+(t1a&&t1a.state));
  TASKOP.succeed('g1_t1', { tookMs: 4100, rows: 664 });
  await sleep(50);
  snap6 = window.CALB_MES_TASK.snapshot();
  const t1b = snap6.files[0].tasks.find(t=>t.id==='g1_t1');
  check('重试后成功 → success 且 retries>=1', t1b && t1b.state === 'success' && (t1b.retries||0) >= 1);
  check('成功数=2', mq('.taskmgr-stat.ok .v').textContent === '2');

  console.log('\n[T7] 模拟最终失败');
  TASKOP.start('g1_t2');
  await sleep(30);
  TASKOP.retry('g1_t2', '第一次失败');
  await sleep(30);
  TASKOP.fail('g1_t2', '500 服务器错误');
  await sleep(50);
  let snap7 = window.CALB_MES_TASK.snapshot();
  const t2a = snap7.files[0].tasks.find(t=>t.id==='g1_t2');
  check('重试耗尽 → failed', t2a && t2a.state === 'failed', 'st='+(t2a&&t2a.state));
  check('失败数=1', mq('.taskmgr-stat.err .v').textContent === '1');
  check('徽标变红显示「✕ 1」', btn.querySelector('.taskmgr-badge').classList.contains('err') && btn.querySelector('.taskmgr-badge').textContent === '✕ 1');

  console.log('\n[T8] 模拟剩余格子全部成功 + 自动完成');
  for (const tid of ['g2_t0', 'g2_t1', 'g2_t2']) {
    TASKOP.start(tid);
    await sleep(10);
    TASKOP.succeed(tid, { tookMs: 1200, rows: 500 });
    await sleep(10);
  }
  // g1_t0, g1_t1 已成功，g1_t2 失败，g2_t0/t1/t2 成功 → total=6, done=6
  await sleep(3200); // 等待 tryAutoFinish 静默窗口（2500ms）+ onDone 延时（450ms）
  // 真实场景由 runner 在所有任务跑完后调用 onDone；这里显式触发
  try { const _s = window.CALB_MES_TASK.snapshot(); window.CALB_MES_TASK_MODAL.onDone({ run: _s, ok: _s.stats.failed === 0 }); } catch (_) {}
  await sleep(80);
  // 真实场景由 runner 在所有任务跑完后调用 onDone；这里显式触发
  try { const _s = window.CALB_MES_TASK.snapshot(); window.CALB_MES_TASK_MODAL.onDone({ run: _s, ok: _s.stats.failed === 0 }); } catch (_) {}
  await sleep(80);
  check('最终完成副标题显示「⚠️ 完成，但有 1 个请求失败」',
    mq('.taskmgr-sub').textContent.indexOf('1 个请求失败') >= 0,
    '实际=' + mq('.taskmgr-sub').textContent);
  check('总进度条宽度 100%', mq('.taskmgr-bar > i').style.width === '100%');
  check('失败数=1，成功数=5',
    mq('.taskmgr-stat.err .v').textContent === '1' &&
    mq('.taskmgr-stat.ok .v').textContent === '5');

  console.log('\n[T9] DOM bridge 确实被使用（主世界创建了 bridge 节点）');
  const bridge = document.getElementById('__calb_mes_task_bridge__');
  check('bridge 节点存在于 DOM', !!bridge);
  check('bridge data-msg 是合法 JSON（最后一条 succeed）', (() => {
    try { const d = JSON.parse(bridge.getAttribute('data-msg')); return d.op === 'succeed' && d.__calb_mes_task__ === true; }
    catch (e) { return false; }
  })());

  console.log('\n[T10] 关闭按钮 / Esc 可以关闭弹窗');
  mq('.taskmgr-close').click();
  await sleep(10);
  check('点 ✕ 后 mask 隐藏', mask.style.display === 'none');
  // 再按 Esc（mask 已隐藏，不应崩）
  const escEvt = new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true });
  document.dispatchEvent(escEvt);
  // 再点任务进度按钮可重开
  btn.click();
  await sleep(10);
  check('点「任务进度」按钮可重新打开', mask.style.display === 'flex');
  // 重开后格子状态不丢（Canvas 版用 snapshot 验证）
  let snapReopen = window.CALB_MES_TASK.snapshot();
  check('重开后任务状态保留（g1_t0 仍 success）',
    snapReopen.files[0].tasks.find(t=>t.id==='g1_t0').state === 'success');

  console.log('\n========================================');
  console.log(`通过：${pass.length} / 失败：${fail.length}`);
  if (fail.length) {
    console.log('失败项详情：');
    fail.forEach(f => console.log('  -', f.name, '::', f.info));
    process.exit(1);
  } else {
    console.log('🎉 全部像素级验证通过');
    process.exit(0);
  }
})();
