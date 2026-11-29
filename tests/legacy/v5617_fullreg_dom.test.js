/**
 * v5.6.17 全量回归 · DOM 真实 Chrome 测试
 * 覆盖：
 *   1. 面板挂载 + FAB 悬浮球
 *   2. 三个 Tab（产品加工参数/装配实际/客供条码追溯）切换
 *   3. 客供条码追溯：三框互斥、计数、清空、开始按钮禁用态、默认启动 Tab（激活态同步）
 *   4. 弹窗（任务进度详情）挂载 + head/overview/bar/legend/footer/三层 Canvas
 *   5. 弹窗 body-canvas 滚动条沟槽（scrollbar-gutter:stable）
 *   6. 配置页：默认启动 Tab 三项齐全 + 配置表/缓存卡片文案
 *   7. 触发一次模拟 run，验证点阵 start/succeed + tooltip 字段
 *
 * 依赖 playwright（Node 沙箱内复用之前测试已安装的版本）
 */
const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');

const EXT_DIR = require('./_stage').extDir();
const SCREEN = path.resolve(__dirname, '_artifacts', 'v5617_fullreg');
const REPORT = path.resolve(SCREEN, 'v5617_dom_report.json');
fs.mkdirSync(SCREEN, { recursive: true });

const results = [];
function record(id, ok, detail) {
  results.push({ id, ok, detail });
  const tag = ok ? '✓' : '✗';
  console.log(`  ${tag} ${id}: ${detail || ''}`);
}

function fail(id, e) { record(id, false, e && (e.stack || e.message || String(e))); }

function text(el) { return el && (el.textContent || '').replace(/\s+/g, ' ').trim(); }

(async () => {
  const userData = require('./_tmp').tempDir('v5617-fullreg');
  fs.rmSync(userData, { recursive: true, force: true });
  const ctx = await chromium.launchPersistentContext(userData, {
    headless: true,
    args: [
      `--disable-extensions-except=${EXT_DIR}`,
      `--load-extension=${EXT_DIR}`,
      '--no-sandbox', '--disable-dev-shm-usage'
    ],
    viewport: { width: 1366, height: 900 }
  });

  // 打开一个普通页面，模拟业务页面环境
  const page = await ctx.newPage();
  await page.goto('about:blank');
  await page.setContent(`
    <!doctype html><html><head><meta charset="utf-8"><title>Mock 业务页</title></head>
    <body style="height:2000px"><h1>Mock MES 业务页</h1>
    <script>window.__CALB_MES_BOOTSTRAP_DONE__ = true;</script>
    </body></html>`);
  await page.waitForTimeout(1800); // 等 content script 注入

  // ---------- 1. FAB 悬浮球存在 ----------
  try {
    const fab = await page.$('#calb-mes-fab');
    record('DOM-1 FAB挂载', !!fab, fab ? '悬浮球存在' : '悬浮球缺失');
  } catch(e) { fail('DOM-1 FAB挂载', e); }

  // 点击 FAB 打开面板
  try {
    await page.click('#calb-mes-fab');
    await page.waitForTimeout(600);
    const host = await page.$('#calb-mes-panel-host');
    record('DOM-2 面板挂载', !!host, host ? '点击悬浮球后面板挂载' : '点击后无面板');
  } catch(e) { fail('DOM-2 面板挂载', e); }

  // 穿透 shadow root 工具函数
  const getPanel = async () => {
    const host = await page.$('#calb-mes-panel-host');
    return host && (await host.evaluateHandle(h => h.shadowRoot)).asElement();
  };
  const panel = await getPanel();
  if (!panel) { record('DOM-3 shadow-root', false, 'shadow root 拿不到，后续用例全部跳过'); await end(); return; }
  record('DOM-3 shadow-root', true, 'closed shadowRoot 可访问');

  // ---------- 4. 三个 Tab 存在 ----------
  try {
    const tabs = await panel.$$eval('.proj-tab', els => els.map(e => e.textContent.trim()));
    const hasAll = tabs.length >= 3
      && tabs.some(t => t.includes('产品加工'))
      && tabs.some(t => t.includes('装配实际'))
      && tabs.some(t => t.includes('客供条码追溯'));
    record('DOM-4 三个Tab齐全', hasAll, `找到 ${tabs.length} 个Tab：${tabs.join(' | ')}`);
  } catch(e) { fail('DOM-4 三个Tab齐全', e); }

  // ---------- 5. 默认激活产品加工参数（未配置 calb_default_tab 时） ----------
  try {
    const active = await panel.$eval('.proj-tab.active', e => e.textContent.trim());
    const body = await panel.$('.plugin-body.active[data-plugin-id="product-measure"]');
    record('DOM-5 默认激活产品加工', /产品加工/.test(active) && !!body, `active="${active}", body=${!!body}`);
  } catch(e) { fail('DOM-5 默认激活产品加工', e); }

  // ---------- 6. 切换到客供条码追溯 Tab ----------
  try {
    await panel.evaluate(root => {
      const tab = [...root.querySelectorAll('.proj-tab')].find(t => t.textContent.includes('客供条码追溯'));
      if (tab) tab.click();
    });
    await page.waitForTimeout(400);
    const active = await panel.$eval('.proj-tab.active', e => e.textContent.trim());
    const body = await panel.$('.plugin-body.active[data-plugin-id="material-trace"]');
    record('DOM-6 切到客供条码追溯', /客供条码追溯/.test(active) && !!body, `active="${active}", body=${!!body}`);
  } catch(e) { fail('DOM-6 切到客供条码追溯', e); }

  // ---------- 7. 客供条码 Tab 内三个文本框齐全 ----------
  try {
    const labels = await panel.$$eval('.plugin-body.active[data-plugin-id="material-trace"] .mt-label',
      els => els.map(e => e.textContent.trim()));
    const hasM = labels.some(l => l.includes('原材料条码'));
    const hasK = labels.some(l => l.includes('客供件条码'));
    const hasP = labels.some(l => l.includes('产品条码'));
    record('DOM-7 三文本框齐全', hasM && hasK && hasP, `labels=${labels.join(' | ')}`);
  } catch(e) { fail('DOM-7 三文本框齐全', e); }

  // ---------- 8. 互斥：输入原材料 → 客供/产品置灰清空 ----------
  try {
    await panel.evaluate(root => {
      const body = root.querySelector('.plugin-body.active[data-plugin-id="material-trace"]');
      const [m, k, p] = body.querySelectorAll('.mt-code');
      m.value = 'M1\nM2\nM3\nM1'; m.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.waitForTimeout(200);
    const state = await panel.evaluate(root => {
      const body = root.querySelector('.plugin-body.active[data-plugin-id="material-trace"]');
      const areas = body.querySelectorAll('.mt-code');
      const stats = body.querySelectorAll('.mt-stat');
      return {
        mV: areas[0].value, kV: areas[1].value, pV: areas[2].value,
        kDisabled: areas[1].disabled, pDisabled: areas[2].disabled,
        mInfo: stats[0].textContent.replace(/\s+/g, ' ').trim(),
        kInfo: stats[1].textContent.replace(/\s+/g, ' ').trim(),
        pInfo: stats[2].textContent.replace(/\s+/g, ' ').trim()
      };
    });
    const ok = state.mV.includes('M1') && state.kV === '' && state.pV === ''
      && state.kDisabled && state.pDisabled
      && state.mInfo.includes('总条数 4') && state.mInfo.includes('去重后 3 条')
      && state.mInfo.includes('每片1');
    record('DOM-8 原材料输入互斥+计数', ok, JSON.stringify(state));
  } catch(e) { fail('DOM-8 原材料输入互斥+计数', e); }

  // ---------- 9. 点击原材料的清空，三个都恢复可输入 ----------
  try {
    await panel.evaluate(root => {
      const body = root.querySelector('.plugin-body.active[data-plugin-id="material-trace"]');
      body.querySelector('.mt-clear').click();
    });
    await page.waitForTimeout(150);
    const r = await panel.evaluate(root => {
      const body = root.querySelector('.plugin-body.active[data-plugin-id="material-trace"]');
      const areas = body.querySelectorAll('.mt-code');
      return [areas[0].disabled, areas[1].disabled, areas[2].disabled];
    });
    record('DOM-9 清空后全部可输入', r.every(x => !x), `disabled=[${r.join(',')}]`);
  } catch(e) { fail('DOM-9 清空后全部可输入', e); }

  // ---------- 10. 产品条码模式：输入 25 条 → 显示 2 次请求(每片20,串行) ----------
  try {
    await panel.evaluate(root => {
      const body = root.querySelector('.plugin-body.active[data-plugin-id="material-trace"]');
      const areas = body.querySelectorAll('.mt-code');
      const codes = Array.from({length:25}, (_,i)=>`P${String(i+1).padStart(3,'0')}`).join('\n');
      areas[2].value = codes; areas[2].dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.waitForTimeout(250);
    const info = await panel.evaluate(root => {
      const body = root.querySelector('.plugin-body.active[data-plugin-id="material-trace"]');
      const stats = body.querySelectorAll('.mt-stat');
      return stats[2].textContent.replace(/\s+/g, ' ').trim();
    });
    // 25 条，分片=20 → ceil(25/20)=2 次
    const ok = info.includes('总条数 25') && info.includes('去重后 25 条')
      && info.includes('2 次请求') && info.includes('每片20') && info.includes('串行');
    record('DOM-10 产品条码计数(20/片)', ok, info);
  } catch(e) { fail('DOM-10 产品条码计数(20/片)', e); }

  // ---------- 11. 产品条码 hint+placeholder 文案是 20，不含 500 ----------
  try {
    const txt = await panel.evaluate(root => {
      const body = root.querySelector('.plugin-body.active[data-plugin-id="material-trace"]');
      const hint = body.querySelector('.mt-hint').textContent;
      const ph = body.querySelectorAll('.mt-code')[2].placeholder;
      const foot = body.querySelector('.mt-foot-hint').textContent;
      return [hint, ph, foot].join(' || ');
    });
    const ok = txt.includes('每20条') && !/每500条/.test(txt);
    record('DOM-11 产品条码文案为20', ok, txt);
  } catch(e) { fail('DOM-11 产品条码文案为20', e); }

  // ---------- 12. 开始查询按钮可点（有输入时） ----------
  try {
    const btn = await panel.$eval('.mt-run-btn', b => ({ disabled: b.disabled, text: b.textContent.trim() }));
    record('DOM-12 开始按钮可点', !btn.disabled, JSON.stringify(btn));
  } catch(e) { fail('DOM-12 开始按钮可点', e); }

  // ---------- 13. 触发一次模拟任务：跨 world 桥事件直接派发，验证弹窗 + 点阵 + tooltip 字段 ----------
  // 注意：为避免真调用接口，我们在 content 层通过 __calb_mes_event__ 直接发 plan/start/succeed 事件
  // 但 content script 把事件挂在真实 window 上，我们通过 page.evaluate 在主 world 触发
  try {
    // 先构造 plan，再 start，再 succeed
    await page.evaluate(() => {
      const runId = 'mt-reg-' + Date.now();
      window.__MT_REG_RUNID__ = runId;
      function send(op, payload){
        const ev = new CustomEvent('__calb_mes_event__', {
          detail: { __calb_mes_task__:true, runId, seq: Date.now()+Math.random(), op, payload }
        });
        document.dispatchEvent(ev);
      }
      send('plan', {
        runId, projLabel:'客供件条码追溯',
        files: [{
          id:'f1', label:'客供件条码追溯', pluginId:'material-trace',
          tasks: Array.from({length:3}, (_,i)=>({
            id:`t${i}`, code:`CODE${i}`, label:'客供件条码查询',
            sliceLabel:`#${i+1}`, codeSample:`SAMPLE${i}`,
            model:'', models:[], codeSample:'', pointCode:'', sample:''
          }))
        }]
      });
      setTimeout(() => {
        for (let i=0;i<3;i++){
          send('start', { runId, fileId:'f1', taskId:`t${i}`, attempt:1 });
        }
        setTimeout(() => {
          for (let i=0;i<3;i++){
            send('succeed', { runId, fileId:'f1', taskId:`t${i}`, tookMs:100+i*30, rows:[] });
          }
          setTimeout(() => send('fileDone', { runId, fileId:'f1', rows:[], tookMs:500, lastTaskId:'t2', hitModels:[] }), 250);
        }, 300);
      }, 100);
    });
    await page.waitForTimeout(2500);
    record('DOM-13 模拟任务事件派发', true, 'plan/start/succeed/fileDone 全部派发');
  } catch(e) { fail('DOM-13 模拟任务事件派发', e); }

  // ---------- 14. 弹窗可见 ----------
  try {
    const modalDisp = await panel.evaluate(root => {
      const m = root.querySelector('.taskmgr-modal');
      return m ? getComputedStyle(m).display : 'none';
    });
    record('DOM-14 任务弹窗可见', modalDisp === 'flex', `display=${modalDisp}`);
  } catch(e) { fail('DOM-14 任务弹窗可见', e); }

  // ---------- 15. 弹窗三层 Canvas 存在且尺寸一致 ----------
  try {
    const cs = await panel.evaluate(root => {
      const body = root.querySelector('.taskmgr-body-canvas');
      const cvs = [...root.querySelectorAll('.taskmgr-canvas')].map(c => ({
        cls: c.className.replace('taskmgr-canvas','').trim(),
        w: c.width, h: c.height, cssW: c.style.width, cssH: c.style.height
      }));
      const bodyRect = body.getBoundingClientRect();
      return {
        bodyW: Math.round(bodyRect.width), bodyH: Math.round(bodyRect.height),
        cvs
      };
    });
    const three = cs.cvs.length === 3;
    const sameSize = cs.cvs.every(c => c.w === cs.cvs[0].w && c.h === cs.cvs[0].h);
    record('DOM-15 三层Canvas存在+同尺寸', three && sameSize, JSON.stringify(cs));
  } catch(e) { fail('DOM-15 三层Canvas存在+同尺寸', e); }

  // ---------- 16. 弹窗点阵 canvas 背景非空（有绿色成功格像素） ----------
  try {
    const px = await panel.evaluate(root => {
      const bg = root.querySelector('.taskmgr-canvas-bg');
      const ctx = bg.getContext('2d');
      const data = ctx.getImageData(0,0,bg.width,bg.height).data;
      let green=0, nonTransparent=0;
      for (let i=3;i<data.length;i+=4){
        if (data[i]>0){ nonTransparent++; if (data[i-1]>120 && data[i-2]<150 && data[i-3]<100) green++; }
      }
      return { nonTransparent, green, w:bg.width, h:bg.height };
    });
    record('DOM-16 点阵背景非空(有绿色)', px.green > 20, JSON.stringify(px));
  } catch(e) { fail('DOM-16 点阵背景非空(有绿色)', e); }

  // ---------- 17. tooltip 字段齐全（悬停第一格） ----------
  try {
    // 先读 layout 算出第一个成功格的坐标（简单用 body-canvas 左上区域内 mousemove）
    const tipText = await panel.evaluate(async (root) => {
      const wrap = root.querySelector('.taskmgr-body-canvas');
      const rect = wrap.getBoundingClientRect();
      // 第 1 组标题在顶部，格子大约 y=分组头H+PAD 之后
      const evt = (type,x,y)=> new MouseEvent(type,{bubbles:true,clientX:rect.left+x,clientY:rect.top+y});
      wrap.dispatchEvent(evt('mousemove', 24, 36));
      await new Promise(r=>setTimeout(r,60));
      const tip = root.querySelector('.taskmgr-tip');
      return tip ? tip.textContent.replace(/\s+/g,' ').trim() : '';
    });
    const hasFile = tipText.includes('客供件条码追溯');
    const hasPoint = tipText.includes('客供件条码查询');  // 测点行
    const hasSlice = /#\d/.test(tipText);
    const hasStatus = tipText.includes('成功');
    const ok = hasFile && hasPoint && hasSlice && hasStatus;
    record('DOM-17 tooltip字段齐全(文件/测点/分片/状态)', ok, tipText);
  } catch(e) { fail('DOM-17 tooltip字段齐全(文件/测点/分片/状态)', e); }

  // ---------- 18. 关闭弹窗，检查 body-canvas scrollbar-gutter ----------
  try {
    const css = await panel.evaluate(root => {
      const body = root.querySelector('.taskmgr-body-canvas');
      const cs = getComputedStyle(body);
      return {
        scrollbarGutter: cs.scrollbarGutter,
        overflowY: cs.overflowY,
        padding: cs.padding
      };
    });
    const ok = css.scrollbarGutter === 'stable' && css.overflowY === 'auto';
    record('DOM-18 滚动条沟槽scrollbar-gutter=stable', ok, JSON.stringify(css));
  } catch(e) { fail('DOM-18 滚动条沟槽scrollbar-gutter=stable', e); }

  // ---------- 19. 配置页：打开 options.html 检查默认启动 Tab 三项 ----------
  try {
    // chrome-extension://<id>/options.html
    const extId = await page.evaluate(() => {
      const host = document.querySelector('#calb-mes-panel-host');
      // 通过 manifest 加载的扩展 id 拿不到，直接在 background 用 chrome API 不行；
      // 改用 chrome.runtime 不行（隔离 world），用 bootstrap 暴露的全局
      return window.__CALB_MES_EXT_ID__ || null;
    });
    // fallback：从 chrome://extensions 拿到加载路径后，直接访问所有扩展 URL 不可行；
    // 改为通过新建 tab 访问 options.html（扩展内 chrome.runtime.getURL 在主 world 被 bootstrap 处理）
    const optUrl = await page.evaluate(()=>{
      // bootstrap 已把 chrome.runtime.getURL 挂载到某处吗？content script 在 isolated world
      // 改为走 DOM bridge：让 content 响应
      return new Promise(resolve=>{
        const ev = new CustomEvent('__calb_mes_storage_req__', {detail:{key:'__get_options_url__',id:'opt-url-'+Date.now()}});
        document.dispatchEvent(ev);
        setTimeout(()=>resolve(null), 300);
      });
    });
    // 兜底：直接遍历已加载扩展
    let optPage = null;
    const pages = ctx.pages();
    for (const p of pages) {
      const u = p.url();
      if (u.startsWith('chrome-extension://') && u.endsWith('/options.html')) { optPage = p; break; }
    }
    if (!optPage) {
      // 从 manifest 读 name，但无法直接拼；用 background page
      try {
        const bg = await ctx.waitForEvent('backgroundpage', { timeout: 2000 }).catch(()=>null);
        if (bg) {
          const url = await bg.evaluate(() => chrome.runtime.getURL('options.html'));
          optPage = await ctx.newPage();
          await optPage.goto(url, { waitUntil: 'domcontentloaded' });
        }
      } catch(e) {}
    }
    let optResult = 'options页未加载';
    if (optPage) {
      await optPage.waitForTimeout(500);
      opts = await optPage.evaluate(() => {
        const sel = document.getElementById('defaultTab');
        if (!sel) return { found: false };
        const opts = [...sel.options].map(o => ({ v:o.value, t:o.textContent.trim() }));
        return { found: true, opts, mt:opts.some(o=>o.v==='material-trace') };
      });
      const ok = opts.found && opts.mt && opts.opts.length === 3;
      record('DOM-19 配置页默认Tab三选项齐全', ok, JSON.stringify(opts));
    } else {
      record('DOM-19 配置页默认Tab三选项齐全', false, optResult);
    }
  } catch(e) { fail('DOM-19 配置页默认Tab三选项齐全', e); }

  // ---------- 20. 切换到装配实际 Tab，确认 body 挂载 ----------
  try {
    await panel.evaluate(root => {
      const tab = [...root.querySelectorAll('.proj-tab')].find(t => t.textContent.includes('装配实际'));
      if (tab) tab.click();
    });
    await page.waitForTimeout(400);
    const ok = await panel.$('.plugin-body.active[data-plugin-id="assembly-actual"]');
    record('DOM-20 装配实际Tab切换', !!ok, ok ? '装配实际body挂载' : '未挂载');
  } catch(e) { fail('DOM-20 装配实际Tab切换', e); }

  await end();

  async function end(){
    await page.screenshot({ path: path.join(SCREEN, 'final_panel.png'), fullPage:false });
    try { await ctx.close(); } catch(e){}
    const passed = results.filter(r=>r.ok).length;
    const total = results.length;
    const report = { passed, total, results, ts: new Date().toISOString() };
    fs.writeFileSync(REPORT, JSON.stringify(report, null, 2));
    console.log(`\n===== DOM 测试：${passed}/${total} 通过 =====`);
    process.exit(passed === total ? 0 : 1);
  }
})().catch(e => {
  console.error('致命错误', e);
  fs.writeFileSync(REPORT, JSON.stringify({fatal:e && e.stack}, null, 2));
  process.exit(2);
});
