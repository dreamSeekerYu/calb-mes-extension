/**
 * task_grace.test.js —— 静默窗口时序专项（覆盖用户截图中的 bug：
 *   常规任务先跑完就下载截图，导致虚拟码绑定分组状态在截图里是未开始灰块）
 *
 * 真实场景：
 *   - plan：3 个常规任务 + 1 个"0-虚拟码绑定"分组（初始 0 个任务占位）
 *   - 第一阶段：3 个常规任务全部 succeed
 *   - 间隔 STAGE_GAP_MS(1000ms) 后 appendTask 5 个虚拟码任务 → 再逐一 succeed
 *   - 自动下载必须发生在全部 8 个任务都 succeed 之后
 */
const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const EXT = path.resolve(__dirname, '../..');

function makeDom() {
  const vc = new VirtualConsole();
  vc.on('error', () => {});
  vc.on('jsdomError', () => {});
  const dom = new JSDOM(`<!doctype html><html><body><div id="calb-mes-panel-host"></div></body></html>`, {
    url: 'http://mes.example.com/calb_mes/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    virtualConsole: vc,
  });
  return { win: dom.window, doc: dom.window.document };
}

function loadScript(win, filePath) {
  let code = fs.readFileSync(filePath, 'utf8');
  code = 'var getComputedStyle = window.getComputedStyle || function(el){return {position:(el.style&&el.style.position)||"static"}};if(typeof window.getComputedStyle==="undefined")window.getComputedStyle=getComputedStyle;'
  + 'var requestAnimationFrame = window.requestAnimationFrame || function(cb){return setTimeout(cb,0)};var cancelAnimationFrame=window.cancelAnimationFrame||clearTimeout;window.requestAnimationFrame=requestAnimationFrame;window.cancelAnimationFrame=cancelAnimationFrame;'
  + 'if(!window.devicePixelRatio)window.devicePixelRatio=1;'
  + 'if(!window.URL)window.URL={createObjectURL:()=>"blob:fake",revokeObjectURL:()=>{}};'
  + code;
  const fn = new win.Function('window', 'document', 'self', code + '\n//# sourceURL=' + path.basename(filePath));
  fn(win, win.document, win);
}

async function setup() {
  const { win, doc } = makeDom();
  // 显式注入 URL polyfill（JSDOM 无 blob: 支持）
  if (!win.URL || typeof win.URL.createObjectURL !== 'function') {
    win.URL = Object.assign(win.URL || {}, {
      createObjectURL: () => 'blob:fake-' + Math.random().toString(36).slice(2),
      revokeObjectURL: () => {},
    });
  }
  const host = doc.getElementById('calb-mes-panel-host');
  const shadow = host.attachShadow({mode:'open'});
  const panel = doc.createElement('div');
  panel.id = 'panel';
  panel.style.position = 'relative';
  panel.innerHTML = '<div class="hd"><div class="hd-right"></div></div><div id="calb-log" style="max-height:80px;overflow:hidden"></div>';
  shadow.appendChild(panel);
  host.style.position = 'fixed';
  host.style.top = '0'; host.style.right = '0'; host.style.zIndex = '2147483647';
  win.__CALB_PANEL_SHADOW__ = shadow;
  require('./_shadow').patchShadow(win);

  win.__CALB_DOWNLOADS__ = [];
  const origCreate = doc.createElement.bind(doc);
  doc.createElement = function (tag) {
    const el = origCreate(tag);
    if (tag === 'canvas') {
      Object.defineProperty(el, 'clientWidth', { get() { return 520; }, configurable: true });
      Object.defineProperty(el, 'getBoundingClientRect', {
        value() { return { left:16, top:260, width:520, height:(el._h||300)/2 }; }, configurable:true
      });
      el.getContext = function() {
        // 返回一个能接受任意属性/方法调用的 dummy ctx
        const noop = () => {};
        const dummy = new Proxy({}, {
          get: (t, k) => {
            if (k === 'canvas') return el;
            if (k === 'createLinearGradient' || k === 'createRadialGradient') return () => ({ addColorStop: noop });
            if (k === 'measureText') return () => ({ width: 40 });
            return noop;
          },
          set: () => true,
        });
        return dummy;
      };
      el.toBlob = function(cb) { setTimeout(() => cb(new Blob(['fake-png'])), 20); };
      el.toDataURL = function() { return 'data:image/png;base64,ZmFrZQ=='; };
    }
    if (tag === 'a') {
      const _oc = el.click.bind(el);
      el.click = function () { win.__CALB_DOWNLOADS__.push({ href:el.href, download:el.download, ts:Date.now() }); _oc(); };
      el.addEventListener('click', e => e.preventDefault());
    }
    return el;
  };
  const _origAppend = win.Node.prototype.appendChild;
  win.Node.prototype.appendChild = function(el) {
    const ret = _origAppend.call(this, el);
    if (el && el.classList && el.classList.contains('taskmgr-body-canvas')) {
      Object.defineProperty(el, 'clientWidth', { value:520, configurable:true });
    }
    if (el && el.classList && el.classList.contains('taskmgr-modal')) {
      Object.defineProperty(el, 'getBoundingClientRect', {
        value(){return{left:20,top:20,width:520,height:600};}, configurable:true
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
const wait = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  console.log('=== 静默窗口时序专项测试（虚拟码追加任务场景）===');
  const { win, shadow } = await setup();

  win.CALB_MES_TASK_MODAL.show();
  await wait(100);

  console.log('\n[1] plan：3 常规 + 1 虚拟码分组（初始 0 占位）');
  win.CALB_MES_TASK.plan({
    mode: 'code', isManual: false, cpkEnabled: true, codeCount: 686,
    files: [
      { id:'g1', title:'2-单个模组涂胶量(1P42S)', tasks:[
        { id:'g1_t0',label:'批次1' },{ id:'g1_t1',label:'批次2' },{ id:'g1_t2',label:'批次3' }
      ]},
      { id:'g_virtual', title:'0-虚拟码绑定', tasks:[] },
    ]
  });
  await wait(100);
  test('弹窗 mask 显示', !!mq('.taskmgr-mask') && mq('.taskmgr-mask').style.display === 'flex');
  test('初始 total=3', win.CALB_MES_TASK.snapshot().total === 3, 'total='+win.CALB_MES_TASK.snapshot().total);

  console.log('\n[2] 跑完 3 个常规任务 → 等 500ms（在静默窗口内）→ 应不下载、不显示"全部完成"');
  ['g1_t0','g1_t1','g1_t2'].forEach(tid => {
    win.CALB_MES_TASK.start(tid);
    win.CALB_MES_TASK.succeed(tid, { tookMs:300, rows:100 });
  });
  await wait(500);
  test('常规完成后 500ms：下载次数=0', win.__CALB_DOWNLOADS__.length === 0, 'dls='+win.__CALB_DOWNLOADS__.length);
  test('副标题不是"全部完成"（静默窗口等待中）',
    mq('.taskmgr-sub').textContent.indexOf('全部完成') < 0,
    'sub='+mq('.taskmgr-sub').textContent);

  console.log('\n[3] 常规完成 ~1100ms 时（STAGE_GAP=1000ms 后）appendTask 追加 5 个虚拟码任务');
  await wait(600);
  for (let i=0;i<5;i++) {
    win.CALB_MES_TASK.appendTasks('g_virtual', [{ id:'gv_t'+i, label:'虚拟码绑定 '+(i+1)+'/5', kind:'virtual' }]);
  }
  await wait(200);
  const snapA = win.CALB_MES_TASK.snapshot();
  test('追加后 total=8（3常规+5虚拟）', snapA.total === 8, 'total='+snapA.total);
  test('追加后 pending=5（虚拟码未开始）', snapA.stats.pending === 5, 'pending='+snapA.stats.pending);
  test('总请求徽章=8', mq('.taskmgr-stat.total .v').textContent === '8',
    'v='+mq('.taskmgr-stat.total .v').textContent);

  console.log('\n[4] 再等 1500ms（仍有 pending，不应下载）');
  await wait(1500);
  test('有 pending 时下载次数=0', win.__CALB_DOWNLOADS__.length === 0, 'dls='+win.__CALB_DOWNLOADS__.length);

  console.log('\n[5] 跑完 5 个虚拟码 → 等静默窗口 2500ms+onDone 450ms → 应触发下载');
  for (let i=0;i<5;i++) {
    win.CALB_MES_TASK.start('gv_t'+i);
    await wait(30);
    win.CALB_MES_TASK.succeed('gv_t'+i, { tookMs:400, rows:80 });
  }
  await wait(3200);
  // 真实场景由 runner 在所有任务跑完后调用 onDone；这里显式触发（副标题切到"全部完成"）
  try { const _s = win.CALB_MES_TASK.snapshot(); win.CALB_MES_TASK_MODAL.onDone({ run: _s, ok: _s.stats.failed === 0 }); } catch(_){}
  // 自动截图现在由 setRunResult 触发（模拟 content.js 收到 calb-mes-done 后的调用）
  try { win.CALB_MES_TASK_MODAL.setRunResult({ durationMs: 30000, durationText: '30s', startedAt: Date.now()-30000, finishedAt: Date.now() }); } catch(_){}
  await wait(800);
  const snapF = win.CALB_MES_TASK.snapshot();
  test('最终 total=8', snapF.total === 8, 'total='+snapF.total);
  test('最终 success=8（含 5 个虚拟码）', snapF.stats.success === 8, 'success='+snapF.stats.success);
  test('pending/running/retry 全为 0',
    snapF.stats.pending===0 && snapF.stats.running===0 && snapF.stats.retry===0,
    JSON.stringify(snapF.stats));
  test('副标题显示「✅ 全部完成」',
    mq('.taskmgr-sub').textContent.indexOf('全部完成') >= 0,
    'sub='+mq('.taskmgr-sub').textContent);
  test('下载触发 1 次', win.__CALB_DOWNLOADS__.length === 1, 'dls='+win.__CALB_DOWNLOADS__.length);
  if (win.__CALB_DOWNLOADS__.length >= 1) {
    const fn = win.__CALB_DOWNLOADS__[win.__CALB_DOWNLOADS__.length-1].download;
    test('下载文件名以「任务进度_」开头', /^任务进度_/.test(fn), 'fn='+fn);
    test('下载文件是 .png', /\.png$/.test(fn), 'fn='+fn);
  }

  console.log('\n===== 结果 =====');
  console.log('通过', passed, '/ 失败', failed);
  if (failed) {
    console.log('失败项：');
    fails.forEach(f => console.log(' -', f));
    process.exit(1);
  }
})().catch(e => { console.error(e); process.exit(1); });
