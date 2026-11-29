/**
 * task_canvas.test.js —— Canvas 版任务弹窗专项测试
 */
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

global.MutationObserver = class { constructor(cb){this._cb=cb} observe(){} disconnect(){} takeRecords(){return[]} };

// 扩展源码目录：统一指向仓库根（test 运行时不直接交给浏览器，用源码目录即可）
const EXT = require('./_stage').extDir();

// v5.6.30 起弹窗挂在独立 closed shadow 内：捕获影子根并按弹窗定位
let __WIN = null;
const MS = () => require('./_shadow').modalShadow(__WIN);

function makeDom() {
  // 拦截 virtualConsole 的 not-implemented 错误（导航等），避免干扰
  const vc = new (require('jsdom').VirtualConsole)();
  vc.sendTo(console, { omitJSDOMErrors: true });
  vc.on('jsdomError', (e) => { if (!String(e.message).includes('navigation')) console.error('[jsdom]', e.message); });

  const dom = new JSDOM(`<!DOCTYPE html><html><head></head><body>
    <div id="calb-mes-panel-host"></div>
  </body></html>`, { pretendToBeVisual: true, url: 'http://127.0.0.1/', virtualConsole: vc });
  const win = dom.window;
  const doc = win.document;
  __WIN = win;
  require('./_shadow').patchShadow(win);

  win.URL = win.URL || {};
  win.URL.createObjectURL = (blob) => 'blob:test/' + Math.random().toString(36).slice(2);
  win.URL.revokeObjectURL = () => {};
  win.getComputedStyle = (el) => ({ position: (el.style && el.style.position) || "static" });
  win.requestAnimationFrame = (cb) => setTimeout(cb, 0);
  win.cancelAnimationFrame = clearTimeout;
  win.devicePixelRatio = 2;
  win.ResizeObserver = class { observe(){} disconnect(){} };
  win.HTMLCanvasElement.prototype.getContext = function () {
    if (!this._ctx) this._ctx = new Proxy({}, { get: (t, k) => {
      if (k === 'canvas') return this;
      if (k === 'createLinearGradient') return () => ({ addColorStop: () => {} });
      return (...a) => this._ctx;
    }});
    return this._ctx;
  };
  win.HTMLCanvasElement.prototype.toBlob = function (cb) { cb(new Blob(['a'])); };
  win.HTMLCanvasElement.prototype.toDataURL = function () { return 'data:image/png;base64,xxx'; };

  return { dom, win, doc };
}

function loadScript(win, filePath) {
  let code = fs.readFileSync(filePath, 'utf8');
  code = 'var getComputedStyle = window.getComputedStyle || function(el){return {position:(el.style&&el.style.position)||"static"}};if(typeof window.getComputedStyle==="undefined")window.getComputedStyle=getComputedStyle;'
  + 'var requestAnimationFrame = window.requestAnimationFrame || function(cb){return setTimeout(cb,0)};var cancelAnimationFrame=window.cancelAnimationFrame||clearTimeout;window.requestAnimationFrame=requestAnimationFrame;window.cancelAnimationFrame=cancelAnimationFrame;'
  + 'if(!window.devicePixelRatio)window.devicePixelRatio=1;'
  + code;
  const fn = new win.Function('window', 'document', 'self', code + '\n//# sourceURL=' + path.basename(filePath));
  fn(win, win.document, win);
}

async function setup() {
  const { win, doc } = makeDom();
  const host = doc.getElementById('calb-mes-panel-host');
  // JSDOM 原生支持 attachShadow（mode=open），返回真实 ShadowRoot，具备 getElementById/querySelector
  let shadow;
  try { shadow = host.attachShadow({mode:'open'}); } catch(e) { shadow = host.attachShadow({mode:'open'}); }
  // 预先在 shadow 内建好 panel 结构（真实场景下由 content.js 创建；我们这里提前建好供 taskModal 挂载）
  const panel = doc.createElement('div');
  panel.id = 'panel';
  panel.style.position = 'absolute';
  panel.style.inset = '0';
  panel.innerHTML = '<div class="hd"><div class="hd-right"></div></div><div id="calb-log" style="max-height:80px;overflow:hidden"></div>';
  shadow.appendChild(panel);
  // 真实场景 content.js 会设置 position，这里手动设一次
  panel.style.position = 'relative';
  // host 需要设置 fixed 定位（content.js 已做）
  host.style.position = 'fixed';
  host.style.top = '0'; host.style.right = '0'; host.style.zIndex = '2147483647';
  win.__CALB_PANEL_SHADOW__ = shadow;

  // 拦截 createElement 给 canvas 设置 clientWidth，a.click 检测
  const origCreate = doc.createElement.bind(doc);
  win.__CALB_DOWNLOADS__ = [];
  doc.createElement = function (tag) {
    const el = origCreate(tag);
    if (tag === 'canvas') {
      Object.defineProperty(el, 'clientWidth', {
        get() { return 520; },
        configurable: true
      });
      Object.defineProperty(el, 'getBoundingClientRect', {
        value() { return { left: 16, top: 260, width: 520, height: el._h ? el._h/2 : 0 }; },
        configurable: true
      });
    }
    if (tag === 'a') {
      // 拦截 click 立即记录下载事件（代码里 setTimeout removeChild 100ms 后会把 a 移走）
      const _origClick = el.click.bind(el);
      el.click = function () {
        win.__CALB_DOWNLOADS__.push({ href: el.href, download: el.download, ts: Date.now() });
        _origClick();
      };
      // 防止 JSDOM 导航
      el.addEventListener('click', e => e.preventDefault());
    }
    return el;
  };

  // 让所有元素 clientWidth 可测（除 body/html）
  const _origAppend = win.Node.prototype.appendChild;
  win.Node.prototype.appendChild = function(el) {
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

  loadScript(win, path.join(EXT, 'core/taskStyle.js'));
  loadScript(win, path.join(EXT, 'core/taskManager.js'));
  loadScript(win, path.join(EXT, 'core/taskModal.js'));
  loadScript(win, path.join(EXT, 'core/runLogger.js'));

  await new Promise(r => setTimeout(r, 300));
  return { win, doc, shadow };
}

let passed = 0, failed = 0;
const fails = [];
function test(name, cond, info) {
  if (cond) { passed++; console.log('  ✓', name); }
  else { failed++; fails.push(name); console.log('  ✗', name, info||''); }
}
async function wait(ms) { return new Promise(r => setTimeout(r, ms)); }

(async () => {
  console.log('=== Canvas 版任务弹窗专项测试 ===');
  const { win, doc, shadow } = await setup();

  console.log('\n[挂载]');
  const btn = shadow.querySelector('.taskmgr-btn');
  test('任务进度按钮已挂载', !!btn);
  test('按钮初始 disabled', btn && btn.hasAttribute('disabled'));

  const mask = MS().querySelector('.taskmgr-mask');
  test('弹窗 mask 已挂载', !!mask);
  const canvas = MS().querySelector('.taskmgr-canvas');
  test('Canvas 元素存在', !!canvas);
  const empty = MS().querySelector('.taskmgr-empty-msg');
  test('空状态提示存在', !!empty);
  const saveBtn = MS().querySelector('.legend-save');
  test('保存截图按钮存在', !!saveBtn);

  // onPlan：5 个普通组（每组 5 格） + 549 个虚拟码（虚拟码不再特殊分块，549 格在一个组内按每行 20 自然折行）
  console.log('\n[onPlan + 大数据量自然折行（无虚拟码特殊分块）]');
  const virtualTasks = [];
  for (let i = 0; i < 549; i++) virtualTasks.push({ id: 'v_'+i, label: '虚拟测点'+(i+1), pointCode: 'V'+(i+1) });
  const normalGroupTitles = ['28-液冷气密测试2泄露值','29-高压盒气密测试泄露值','31-DCR测试-放电直流内阻','32-静态压差','33-静态温差'];
  const groups = normalGroupTitles.map((t, i) => ({
    id: 'g_'+i, title: t,
    tasks: Array.from({length:5},(_,j)=>({id:'n_'+i+'_'+j,label:t+'-'+(j+1),pointCode:'P'+i+'-'+j}))
  }));
  groups.push({ id: 'g_virtual', title: '0-虚拟码绑定', tasks: virtualTasks });

  win.CALB_MES_TASK.plan({
    mode: 'battery', isManual: false, cpkEnabled: true, codeCount: 330, files: groups
  });
  await wait(600);

  test('plan 后按钮可用', btn && !btn.hasAttribute('disabled'));
  test('mask 自动显示 display=flex', mask.style.display === 'flex');
  test('空状态被隐藏', empty && (empty.style.display === 'none' || empty.style.display === ''));

  // canvas 高度：虚拟码组 549 格一行 20 → ceil(549/20)=28 行 * (16+4) = 560px + 头/其他组 ≈ 700+ css px / dpr2 ≈ 1400+ canvas px 高
  const cv = MS().querySelector('.taskmgr-canvas');
  test('canvas 已设置宽度（>0）', cv.width > 0, 'w='+cv.width);
  test('canvas 高度足够大（549 格自然折行导致>1000px）', cv.height > 1000, 'h='+cv.height);

  // onStatus
  console.log('\n[onStatus 状态更新]');
  win.CALB_MES_TASK.start('n_0_0');
  await wait(50);
  win.CALB_MES_TASK.succeed('n_0_0', { rows: 672, tookMs: 2050 });
  win.CALB_MES_TASK.start('n_0_1');
  win.CALB_MES_TASK.fail('n_0_1', 'HTTP 500');
  win.CALB_MES_TASK.retry('n_0_1', '重试中');
  win.CALB_MES_TASK.succeed('n_0_1', { rows: 664, tookMs: 1500 });
  await wait(100);
  const okCnt = MS().querySelector('.taskmgr-stat.ok .v').textContent;
  test('成功计数=2（含1次重试后成功），实际='+okCnt, okCnt === '2');

  // 完成所有任务 → 自动截图
  console.log('\n[onDone 自动截图下载]');
  groups.forEach(g => g.tasks.forEach(t => {
    if (t.id === 'n_0_0' || t.id === 'n_0_1') return;
    try { win.CALB_MES_TASK.start(t.id); win.CALB_MES_TASK.succeed(t.id, { rows: 100, tookMs: 300 }); } catch(_){}
  }));
  // 显式调用 done（真实场景由 runner.js 在所有任务跑完后调用）
  // 等待 tryAutoFinish 自动触发 onDone
  await wait(200);
  // 直接调用 modal.onDone 触发状态更新；自动截图改由 setRunResult 触发（传入固化耗时）
  const snap = win.CALB_MES_TASK.snapshot();
  try { win.CALB_MES_TASK_MODAL.onDone({ run: snap, ok: true }); } catch(e){ console.log('onDone err', e.message); }
  try { win.CALB_MES_TASK_MODAL.setRunResult({ durationMs: 12345, durationText: '12s', startedAt: Date.now()-12345, finishedAt: Date.now() }); } catch(e){ console.log('setRunResult err', e.message); }
  await wait(800);
  // 用 __CALB_DOWNLOADS__ 记录（代码会 setTimeout 移除 a，不能再靠 querySelector 找）
  const autoDls = win.__CALB_DOWNLOADS__.slice();
  test('完成后自动触发下载（点击a数≥1），实际='+autoDls.length, autoDls.length >= 1);
  if (autoDls.length) {
    const fn = autoDls[autoDls.length-1].download;
    test('下载文件名以"任务进度_"开头', /^任务进度_/.test(fn), 'fn='+fn);
    test('下载文件是 .png', /\.png$/.test(fn), 'fn='+fn);
  }

  // 手动保存
  console.log('\n[手动保存截图]');
  const beforeManual = win.__CALB_DOWNLOADS__.length;
  try { win.CALB_MES_TASK_MODAL.exportScreenshot(true); } catch(e){ console.log('export err', e.message); }
  await wait(800);
  const afterManual = win.__CALB_DOWNLOADS__.length;
  test('点💾按钮再次触发下载（after>before），before='+beforeManual+' after='+afterManual, afterManual > beforeManual);

  // 关闭 / 重开
  console.log('\n[关闭/重开]');
  MS().querySelector('.taskmgr-close').click();
  await wait(50);
  test('✕ 关闭后 mask display=none', mask.style.display === 'none', 'display='+mask.style.display);
  btn.click();
  await wait(50);
  test('点按钮重开 mask display=flex', mask.style.display === 'flex', 'display='+mask.style.display);

  console.log('\n=== 结果 ===');
  console.log(`通过: ${passed}, 失败: ${failed}`);
  if (failed) { fails.forEach(f => console.log('  ✗', f)); process.exit(1); }
})();
