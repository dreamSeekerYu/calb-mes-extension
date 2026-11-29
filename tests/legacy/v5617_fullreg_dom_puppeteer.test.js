/**
 * v5.6.17 全量回归 · DOM 真实 Chrome 测试（puppeteer-core + 系统 google-chrome）
 * 覆盖：
 *   1. FAB 悬浮球挂载
 *   2. 三个 Tab（产品加工/装配实际/客供条码追溯）齐全与切换
 *   3. 客供条码追溯：三框互斥、计数、清空、文案不含 500、开始按钮启用
 *   4. 模拟任务派发 → 任务弹窗出现 + 三层 Canvas + 背景非空(绿色) + tooltip 字段齐全
 *   5. 滚动条沟槽 scrollbar-gutter: stable
 *   6. 配置页默认启动 Tab 三选项齐全（含客供条码追溯）
 *   7. 切换到装配实际，body 挂载
 */
const puppeteer = require('puppeteer-core');
const http = require('http');
const path = require('path');
const fs = require('fs');

const EXT_DIR = process.env.CALB_EXT_DIR || path.resolve(__dirname, '../..');
const SCREEN  = path.resolve(__dirname, '回归测试截图', 'v5617_fullreg');
const REPORT  = path.resolve(SCREEN, 'v5617_dom_report.json');
fs.mkdirSync(SCREEN, { recursive: true });

const results = [];
function record(id, ok, detail) { results.push({id, ok, detail: (detail ?? '').toString().slice(0, 500)}); console.log(`  ${ok ? '✓':'✗'} ${id}: ${results[results.length-1].detail}`); }
function fail(id,e){ record(id,false,e && (e.stack||e.message||String(e))); }

(async () => {
  // 启动本地 http server（content_scripts 对 about:blank 可能注入不及时）
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><meta charset="utf-8"><title>Mock MES</title></head><body style="height:2000px"><h1>Mock 业务页</h1></body></html>');
  });
  await new Promise(res => server.listen(0, '127.0.0.1', res));
  const PORT = server.address().port;
  const MOCK_URL = `http://127.0.0.1:${PORT}/mes`;
  const args = [
    '--no-sandbox', '--disable-dev-shm-usage',
    '--disable-gpu', '--enable-unsafe-extension-debugging',
  ];
  const userData = path.resolve(SCREEN, 'chrome-profile');
  fs.rmSync(userData, { recursive:true, force:true });
  const browser = await puppeteer.launch({
    executablePath: '/usr/bin/google-chrome',
    headless: 'new',
    userDataDir: userData,
    enableExtensions: true,
    args,
    defaultViewport: { width: 1366, height: 900 }
  });
  {
    const _bs = await browser.target().createCDPSession();
    await _bs.send('Extensions.loadUnpacked', { path: EXT_DIR });
    await new Promise(r => setTimeout(r, 2000));
  }

  const page = await browser.newPage();
  page.on('pageerror', e => console.log('[pageerror]', e.message));
  page.on('console', m => { /* 屏蔽 */ });

  await page.goto(MOCK_URL, { waitUntil: 'domcontentloaded' });
  await new Promise(r => setTimeout(r, 2500)); // 等 content script 注入

  // 1. FAB 挂载
  try {
    const fab = await page.$('#calb-mes-fab');
    record('DOM-1 FAB悬浮球挂载', !!fab);
  } catch(e){ fail('DOM-1 FAB悬浮球挂载', e); }

  // 2. 点击 FAB 打开面板
  try {
    await page.click('#calb-mes-fab');
    await new Promise(r => setTimeout(r, 700));
    const host = await page.$('#calb-mes-panel-host');
    record('DOM-2 点击FAB后面板挂载', !!host);
  } catch(e){ fail('DOM-2 点击FAB后面板挂载', e); }

  // 穿透 shadow root 的工具函数：通过 ElementHandle 获取 shadow root 的 ElementHandle
  const panelHost = await page.$('#calb-mes-panel-host');
  if (!panelHost) { record('DOM-3 shadow-root', false, 'panel host 缺失'); await end(); return; }
  const panel = await panelHost.shadowRoot();
  record('DOM-3 panel shadow root 可访问', !!panel);

  // 4. 三个 Tab 齐全
  try {
    const tabTexts = await panel.$$eval('.proj-tab', els => els.map(e => e.textContent.replace(/\s+/g,' ').trim()));
    const ok = tabTexts.length >= 3
      && tabTexts.some(t => t.includes('产品加工'))
      && tabTexts.some(t => t.includes('装配实际'))
      && tabTexts.some(t => t.includes('客供条码追溯'));
    record('DOM-4 三个Tab齐全(产品/装配/客供追溯)', ok, tabTexts.join(' | '));
  } catch(e){ fail('DOM-4 三个Tab齐全(产品/装配/客供追溯)', e); }

  // 5. 默认激活产品加工（未设置 calb_default_tab 时）
  try {
    const activeText = await panel.$eval('.proj-tab.active', e => e.textContent.trim());
    const bodyOk = await panel.$('.plugin-body.active[data-plugin-id="product-measure"]');
    record('DOM-5 默认激活产品加工参数', /产品加工/.test(activeText) && !!bodyOk, `active="${activeText}" body=${!!bodyOk}`);
  } catch(e){ fail('DOM-5 默认激活产品加工参数', e); }

  // 6. 切换到客供条码追溯
  try {
    await panel.evaluate(root => {
      const tab = [...root.querySelectorAll('.proj-tab')].find(t => t.textContent.includes('客供条码追溯'));
      if (tab) tab.click();
    });
    await new Promise(r => setTimeout(r, 500));
    const activeText = await panel.$eval('.proj-tab.active', e => e.textContent.trim());
    const bodyOk = await panel.$('.plugin-body.active[data-plugin-id="material-trace"]');
    record('DOM-6 切到客供条码追溯Tab', /客供条码追溯/.test(activeText) && !!bodyOk, `active="${activeText}" body=${!!bodyOk}`);
  } catch(e){ fail('DOM-6 切到客供条码追溯Tab', e); }

  // 7. 三文本框齐全
  try {
    const labels = await panel.$$eval('.plugin-body.active[data-plugin-id="material-trace"] .mt-label',
      els => els.map(e => e.textContent.replace(/\s+/g,' ').trim()));
    const hasM = labels.some(l => l.includes('原材料条码'));
    const hasK = labels.some(l => l.includes('客供件条码'));
    const hasP = labels.some(l => l.includes('产品条码'));
    record('DOM-7 三个多行文本框齐全(原材料/客供件/产品)', hasM && hasK && hasP, labels.join(' | '));
  } catch(e){ fail('DOM-7 三个多行文本框齐全(原材料/客供件/产品)', e); }

  // 8. 输入原材料 → 互斥清空+计数
  try {
    await panel.evaluate(root => {
      const body = root.querySelector('.plugin-body.active[data-plugin-id="material-trace"]');
      const [m,k,p] = body.querySelectorAll('.mt-code');
      m.value = 'M1\nM2\nM3\nM1'; m.dispatchEvent(new Event('input', { bubbles:true }));
    });
    await new Promise(r => setTimeout(r, 250));
    const s = await panel.evaluate(root => {
      const body = root.querySelector('.plugin-body.active[data-plugin-id="material-trace"]');
      const areas = body.querySelectorAll('.mt-code');
      const stats = body.querySelectorAll('.mt-stat');
      return {
        mV: areas[0].value, kV: areas[1].value, pV: areas[2].value,
        kDisabled: areas[1].disabled, pDisabled: areas[2].disabled,
        mInfo: stats[0].textContent.replace(/\s+/g,' ').trim(),
      };
    });
    const ok = s.mV.includes('M1') && s.kV === '' && s.pV === '' && s.kDisabled && s.pDisabled
      && s.mInfo.includes('总条数 4') && s.mInfo.includes('去重后 3 条') && s.mInfo.includes('每片1');
    record('DOM-8 原材料输入互斥+总数/去重计数', ok, JSON.stringify(s));
  } catch(e){ fail('DOM-8 原材料输入互斥+总数/去重计数', e); }

  // 9. 清空 → 全部恢复
  try {
    await panel.evaluate(root => {
      const body = root.querySelector('.plugin-body.active[data-plugin-id="material-trace"]');
      body.querySelector('.mt-clear').click();
    });
    await new Promise(r => setTimeout(r, 200));
    const dis = await panel.evaluate(root => {
      const body = root.querySelector('.plugin-body.active[data-plugin-id="material-trace"]');
      return [...body.querySelectorAll('.mt-code')].map(a => a.disabled);
    });
    record('DOM-9 清空后三框全部可输入', dis.every(d => !d), `disabled=[${dis.join(',')}]`);
  } catch(e){ fail('DOM-9 清空后三框全部可输入', e); }

  // 10. 产品条码 25 条 → 2 次请求(每片20,串行)
  try {
    await panel.evaluate(root => {
      const body = root.querySelector('.plugin-body.active[data-plugin-id="material-trace"]');
      const areas = body.querySelectorAll('.mt-code');
      const codes = Array.from({length:25},(_,i)=>`P${String(i+1).padStart(3,'0')}`).join('\n');
      areas[2].value = codes; areas[2].dispatchEvent(new Event('input', { bubbles:true }));
    });
    await new Promise(r => setTimeout(r, 250));
    const info = await panel.evaluate(root => {
      const body = root.querySelector('.plugin-body.active[data-plugin-id="material-trace"]');
      return body.querySelectorAll('.mt-stat')[2].textContent.replace(/\s+/g,' ').trim();
    });
    const ok = info.includes('总条数 25') && info.includes('去重后 25 条')
      && info.includes('2 次请求') && info.includes('每片20') && info.includes('串行');
    record('DOM-10 产品条码计数(每片20串行)', ok, info);
  } catch(e){ fail('DOM-10 产品条码计数(每片20串行)', e); }

  // 11. 产品条码 hint+placeholder+底部提示 都含"每20条" 不含"每500条"
  try {
    const t = await panel.evaluate(root => {
      const body = root.querySelector('.plugin-body.active[data-plugin-id="material-trace"]');
      const hint = body.querySelector('.mt-hint').textContent;
      const ph   = body.querySelectorAll('.mt-code')[2].placeholder;
      const foot = body.querySelector('.mt-foot-hint').textContent;
      return { hint, ph, foot, all: [hint,ph,foot].join(' || ') };
    });
    const ok = /每20条/.test(t.all) && !/每500条/.test(t.all);
    record('DOM-11 产品条码文案为20(无500残留)', ok, t.all);
  } catch(e){ fail('DOM-11 产品条码文案为20(无500残留)', e); }

  // 12. 开始按钮可点
  try {
    const btn = await panel.$eval('.mt-run-btn', b => ({ disabled:b.disabled, text:b.textContent.trim() }));
    record('DOM-12 开始查询按钮可点', !btn.disabled, JSON.stringify(btn));
  } catch(e){ fail('DOM-12 开始查询按钮可点', e); }

  // 13. 清空产品条码输入（避免真发请求），通过内部 TASKOP 通道发模拟任务验证弹窗
  try {
    await panel.evaluate(root => {
      const body = root.querySelector('.plugin-body.active[data-plugin-id="material-trace"]');
      const areas = body.querySelectorAll('.mt-code');
      areas[2].value = ''; areas[2].dispatchEvent(new Event('input', { bubbles:true }));
    });
    await new Promise(r => setTimeout(r, 100));
    record('DOM-13 清空产品条码输入', true);
  } catch(e){ fail('DOM-13 清空产品条码输入', e); }

  // 14. 通过页面主 world 派发 __calb_mes_event__，模拟一次 run（3 个成功任务）
  try {
    await page.evaluate(() => {
      const runId = 'mt-reg-' + Date.now();
      window.__MT_REG_RUNID__ = runId;
      function send(op,payload){
        const ev = new CustomEvent('__calb_mes_event__', {
          detail: { __calb_mes_task__:true, runId, seq: Date.now()+Math.random(), op, payload }
        });
        document.dispatchEvent(ev);
      }
      send('plan', {
        runId, projLabel:'客供件条码追溯',
        files: [{
          id:'f1', label:'客供件条码追溯', pluginId:'material-trace',
          tasks: Array.from({length:3},(_,i)=>({
            id:`t${i}`, code:`CODE${i}`, label:'客供件条码查询',
            sliceLabel:`#${i+1}`, codeSample:`SAMPLE${i}`,
            model:'', models:[], pointCode:'', sample:''
          }))
        }]
      });
      setTimeout(() => {
        for (let i=0;i<3;i++) send('start',{runId,fileId:'f1',taskId:`t${i}`,attempt:1});
        setTimeout(() => {
          for (let i=0;i<3;i++) send('succeed',{runId,fileId:'f1',taskId:`t${i}`,tookMs:100+i*30,rows:[]});
          setTimeout(() => send('fileDone',{runId,fileId:'f1',rows:[],tookMs:500,lastTaskId:'t2',hitModels:[]}), 250);
        }, 350);
      }, 120);
    });
    await new Promise(r => setTimeout(r, 3000));
    record('DOM-14 模拟任务事件(plan/start/succeed/fileDone)', true);
  } catch(e){ fail('DOM-14 模拟任务事件(plan/start/succeed/fileDone)', e); }

  // 15. 弹窗可见
  try {
    const disp = await panel.$eval('.taskmgr-modal', m => getComputedStyle(m).display).catch(()=>'none');
    record('DOM-15 任务进度弹窗可见', disp === 'flex', `display=${disp}`);
  } catch(e){ fail('DOM-15 任务进度弹窗可见', e); }

  // 16. 三层 Canvas 存在且尺寸一致
  try {
    const info = await panel.evaluate(root => {
      const body = root.querySelector('.taskmgr-body-canvas');
      const rect = body.getBoundingClientRect();
      const cvs = [...root.querySelectorAll('.taskmgr-canvas')].map(c => ({
        cls: c.className.replace('taskmgr-canvas','').trim(),
        w: c.width, h: c.height
      }));
      return { bodyW: Math.round(rect.width), bodyH: Math.round(rect.height), cvs };
    });
    const three = info.cvs.length === 3;
    const same  = info.cvs.every(c => c.w === info.cvs[0].w && c.h === info.cvs[0].h);
    record('DOM-16 三层Canvas存在且尺寸一致', three && same, JSON.stringify(info));
  } catch(e){ fail('DOM-16 三层Canvas存在且尺寸一致', e); }

  // 17. bg canvas 像素非空（存在绿色成功格）
  try {
    const px = await panel.evaluate(root => {
      const bg = root.querySelector('.taskmgr-canvas-bg');
      const ctx = bg.getContext('2d');
      const img = ctx.getImageData(0,0,bg.width,bg.height).data;
      let non=0, green=0;
      for (let i=3;i<img.length;i+=4){
        if (img[i]>0){ non++; if (img[i-1]>120 && img[i-2]<150 && img[i-3]<100) green++; }
      }
      return { non, green, w:bg.width, h:bg.height };
    });
    record('DOM-17 bg画布有绿色成功格(点阵已绘制)', px.green > 20, JSON.stringify(px));
  } catch(e){ fail('DOM-17 bg画布有绿色成功格(点阵已绘制)', e); }

  // 18. tooltip 字段齐全：悬停第一格 → 文件/测点/分片/状态
  try {
    const t = await panel.evaluate(async (root) => {
      const wrap = root.querySelector('.taskmgr-body-canvas');
      const rect = wrap.getBoundingClientRect();
      const ev = (type,x,y)=> new MouseEvent(type,{bubbles:true,clientX:rect.left+x,clientY:rect.top+y});
      wrap.dispatchEvent(ev('mousemove', 24, 36));
      await new Promise(r=>setTimeout(r,80));
      const tip = root.querySelector('.taskmgr-tip');
      return tip ? tip.textContent.replace(/\s+/g,' ').trim() : '';
    });
    const ok = t.includes('客供件条码追溯') && t.includes('客供件条码查询') && /#\d/.test(t) && t.includes('成功');
    record('DOM-18 tooltip字段齐全(文件/测点/分片/状态)', ok, t);
  } catch(e){ fail('DOM-18 tooltip字段齐全(文件/测点/分片/状态)', e); }

  // 19. scrollbar-gutter=stable
  try {
    const css = await panel.evaluate(root => {
      const body = root.querySelector('.taskmgr-body-canvas');
      const cs = getComputedStyle(body);
      return { gutter: cs.scrollbarGutter, overflowY: cs.overflowY };
    });
    record('DOM-19 scrollbar-gutter=stable预留滚动条沟槽', css.gutter === 'stable' && css.overflowY === 'auto', JSON.stringify(css));
  } catch(e){ fail('DOM-19 scrollbar-gutter=stable预留滚动条沟槽', e); }

  // 20. 关闭弹窗，切到装配实际
  try {
    await panel.evaluate(root => {
      const x = root.querySelector('.taskmgr-close');
      if (x) x.click();
    });
    await new Promise(r => setTimeout(r, 300));
    await panel.evaluate(root => {
      const t = [...root.querySelectorAll('.proj-tab')].find(x => x.textContent.includes('装配实际'));
      if (t) t.click();
    });
    await new Promise(r => setTimeout(r, 500));
    const ok = await panel.$('.plugin-body.active[data-plugin-id="assembly-actual"]');
    record('DOM-20 装配实际Tab切换成功', !!ok);
  } catch(e){ fail('DOM-20 装配实际Tab切换成功', e); }

  // 21. 配置页默认启动 Tab 三选项
  try {
    // 通过 background 页拿 options URL
    const bgTarget = await browser.waitForTarget(t => t.type() === 'background_page', { timeout: 3000 }).catch(()=>null);
    let optPage = null;
    if (bgTarget) {
      const url = await bgTarget.evaluate(() => chrome.runtime.getURL('options.html'));
      optPage = await browser.newPage();
      await optPage.goto(url, { waitUntil: 'domcontentloaded' });
      await new Promise(r => setTimeout(r, 500));
    }
    let optInfo = null;
    if (optPage) {
      optInfo = await optPage.evaluate(() => {
        const sel = document.getElementById('defaultTab');
        if (!sel) return { found:false };
        const opts = [...sel.options].map(o => ({v:o.value, t:o.textContent.trim()}));
        return { found:true, count: opts.length, opts, hasMT: opts.some(o=>o.v==='material-trace') };
      });
    }
    const ok = optInfo && optInfo.found && optInfo.count === 3 && optInfo.hasMT;
    record('DOM-21 配置页默认启动Tab三选项含客供追溯', ok, JSON.stringify(optInfo));
  } catch(e){ fail('DOM-21 配置页默认启动Tab三选项含客供追溯', e); }

  await page.screenshot({ path: path.join(SCREEN, 'final_panel.png'), fullPage:false }).catch(()=>{});

  await end();

  async function end(){
    server.close();
    await browser.close().catch(()=>{});
    const passed = results.filter(r=>r.ok).length;
    const total = results.length;
    fs.writeFileSync(REPORT, JSON.stringify({passed,total,results,ts:new Date().toISOString()}, null, 2));
    console.log(`\n===== DOM 测试：${passed}/${total} 通过 =====`);
    process.exit(passed === total ? 0 : 1);
  }
})().catch(e => {
  console.error('fatal', e);
  fs.writeFileSync(REPORT, JSON.stringify({fatal: e && e.stack}, null, 2));
  process.exit(2);
});
