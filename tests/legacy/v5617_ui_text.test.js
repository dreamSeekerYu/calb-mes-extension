/* ================================================================
 * v5617_ui_text.test.js —— 「客供条码追溯」文案 500→20 真实渲染验证
 *
 * 真实 Chrome 加载扩展 → 打开 mock 业务页 → 从内容脚本上下文穿透读取
 * 面板 shadow root 中【真实渲染后】的 DOM 文案，逐项断言：
 *   U1  产品条码 hint 文案 = 每行一条；每20条一个请求，自动串行执行（不并发）
 *   U2  产品条码 textarea placeholder 含「每20条拼成一个逗号分隔的请求」
 *   U3  底部状态文案含「产品条码：每20条一组串行」
 *   U4  面板内所有可见文本不含「每500条」
 *   U5  计数芯片初始文案含「每片20」
 *   U6  插件注册信息 description 含「每20条一组串行」
 *   U7  三个互斥文本框均存在（原材料/客供件/产品条码）
 *
 * 用法：node v5617_ui_text.test.js [扩展目录]
 * ================================================================ */
'use strict';
const path = require('path');
const fs = require('fs');
const http = require('http');
const puppeteer = require('puppeteer-core');

const ROOT = path.resolve(__dirname, '..');
const EXT = path.resolve(process.argv[2] || path.join(ROOT, '../..'));
const TAG = path.basename(EXT);
const OUT = path.join(ROOT, '回归测试截图');
fs.mkdirSync(OUT, { recursive: true });

const PORT = 18963;
const MOCK_URL = `http://localhost:${PORT}/mes`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startServer() {
  return new Promise((res) => {
    const srv = http.createServer((req, rq) => {
      rq.writeHead(200, { 'Content-Type': 'text/html;charset=utf-8' });
      rq.end('<!DOCTYPE html><html><head><meta charset="utf-8"><title>MES Mock</title></head>' +
        '<body style="margin:0;background:#eef2f7"><h1 style="font-family:sans-serif">MES Mock</h1></body></html>');
    });
    srv.listen(PORT, () => res(srv));
  });
}

(async () => {
  const srv = await startServer();
  const browser = await puppeteer.launch({
    executablePath: '/usr/bin/google-chrome',
    headless: 'new',
    enableExtensions: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage',
      '--window-size=1280,900', '--enable-unsafe-extension-debugging'],
    defaultViewport: { width: 1280, height: 900 }
  });
  const bsession = await browser.target().createCDPSession();
  await bsession.send('Extensions.loadUnpacked', { path: EXT });
  await sleep(2500);

  const page = await browser.newPage();
  const client = await page.target().createCDPSession();
  await client.send('Runtime.enable');
  let ctxs = [];
  client.on('Runtime.executionContextCreated', (e) => ctxs.push(e.context));

  const evalIn = (ctxId, expr) =>
    client.send('Runtime.evaluate', { expression: expr, contextId: ctxId, returnByValue: true })
      .then((r) => {
        if (r.exceptionDetails) throw new Error('eval error: ' + JSON.stringify(r.exceptionDetails.exception && r.exceptionDetails.exception.description));
        return r.result && r.result.value;
      });

  async function findIso() {
    for (let i = ctxs.length - 1; i >= 0; i--) {
      const c = ctxs[i];
      if (!c.auxData || c.auxData.isDefault !== false) continue;
      try {
        const t = await evalIn(c.id, 'typeof chrome.storage');
        if (t === 'object') {
          const u = await evalIn(c.id, 'chrome.runtime.getURL("")');
          if (typeof u === 'string' && /^chrome-extension:\/\//.test(u)) return { id: c.id, extId: u };
        }
      } catch (_) {}
    }
    return null;
  }

  const checks = {};
  const detail = {};

  await page.goto(MOCK_URL, { waitUntil: 'load' });
  await sleep(2800);
  const iso = await findIso();
  if (!iso) throw new Error('未找到内容脚本上下文');
  detail.extId = iso.extId;

  // 切换到「客供条码追溯」并显示面板，保证真实渲染态
  await evalIn(iso.id, `(function(){
    try {
      if (window.CALB_PLUGINS && window.CALB_PLUGINS.setActive) window.CALB_PLUGINS.setActive('material-trace');
      var sh = window.__CALB_PANEL_SHADOW__;
      if (sh) { var p = sh.querySelector('#panel'); if (p) { p.classList.add('show'); p.style.display='block'; } }
      return 'ok';
    } catch(e){ return 'ERR:'+e.message; }
  })()`);
  await sleep(900);

  // 读取真实渲染后的 DOM 文案
  const ui = await evalIn(iso.id, `(function(){
    var sh = window.__CALB_PANEL_SHADOW__;
    if (!sh) return { error: 'no shadow root' };
    var q = function(s){ return sh.querySelector(s); };
    var qa = function(s){ return Array.prototype.slice.call(sh.querySelectorAll(s)); };
    var mtBody = q('.plugin-body[data-plugin-id="material-trace"]') || q('.plugin-body[data-plugin-id="assembly-actual"]') || sh;
    var mtTas = Array.prototype.slice.call((mtBody || q('#panel')).querySelectorAll
      ? (mtBody || q('#panel')).querySelectorAll('textarea') : []);
    var parentTa = mtTas.filter(function(t){ return /产品条码/.test(t.placeholder||''); })[0]
      || qa('textarea').filter(function(t){ return /产品条码/.test(t.placeholder||''); })[0] || null;
    var tip = qa('.mt-tip').map(function(e){ return e.textContent.trim(); });
    var status = q('#mt-status') ? q('#mt-status').textContent.trim() : null;
    var chip = q('#mt-parent-chunk') ? q('#mt-parent-chunk').textContent.trim() : null;
    var panelText = q('#panel') ? q('#panel').textContent : (sh.textContent || '');
    return {
      textareaCount: qa('textarea').length,
      mtTextareaCount: mtTas.length,
      mtPlaceholders: mtTas.map(function(t){return (t.placeholder||'').slice(0,20);}),
      parentPlaceholder: parentTa ? parentTa.placeholder : null,
      tips: tip,
      status: status,
      chip: chip,
      panelHas500: /每500条/.test(panelText),
      panelHas500any: /500/.test(panelText),
      samplePanelText: panelText.replace(/\\s+/g,' ').slice(0, 400)
    };
  })()`);
  detail.ui = ui;

  // 插件注册信息（description 文案）
  const pluginDesc = await evalIn(iso.id, `(function(){
    try {
      var p = window.CALB_PLUGINS && window.CALB_PLUGINS.get ? window.CALB_PLUGINS.get('material-trace') : null;
      return p ? (p.description || (p.meta && p.meta.description) || '') : 'NO_PLUGIN';
    } catch(e){ return 'ERR:'+e.message; }
  })()`);
  detail.pluginDesc = pluginDesc;

  // ---- 断言 ----
  const parentPH = ui.parentPlaceholder || '';
  const tipsStr = (ui.tips || []).join(' || ');
  const statusStr = ui.status || '';
  const chipStr = ui.chip || '';

  checks['U1 产品条码 hint 文案 = 每20条一个请求'] = /每20条一个请求，自动串行执行（不并发）/.test(tipsStr);
  checks['U2 产品条码 placeholder 含「每20条拼成一个逗号分隔的请求」'] = /每20条拼成一个逗号分隔的请求，串行发送/.test(parentPH);
  checks['U3 底部状态含「产品条码：每20条一组串行」'] = /产品条码：每20条一组串行/.test(statusStr);
  checks['U4 面板可见文本不含「每500条」'] = ui.panelHas500 === false;
  checks['U5 计数芯片初始含「每片20」'] = /每片20/.test(chipStr);
  checks['U6 插件 description 含「每20条一组串行」'] = /产品条码每20条一组串行/.test(String(pluginDesc));
  checks['U7 客供条码追溯内含 3 个互斥文本框'] = ui.mtTextareaCount === 3;

  // ---- 截图：把面板滚动到产品条码区域 ----
  try {
    await evalIn(iso.id, `(function(){
      var sh = window.__CALB_PANEL_SHADOW__;
      var p = sh.querySelector('#panel'); if (p) { p.style.display='block'; p.classList.add('show'); }
      var tab = sh.querySelector('.proj-tab[data-tab="material-trace"], .proj-tabs [data-tab="material-trace"]');
      if (tab) tab.click();
      var body = sh.querySelector('.mt-body'); if (body) body.scrollTop = body.scrollHeight;
      return 'scrolled';
    })()`);
    await sleep(700);
    await page.screenshot({ path: path.join(OUT, `${TAG}_客供条码追溯_文案.png`) });
  } catch (e) { detail.shotErr = String(e); }

  const total = Object.keys(checks).length;
  const passed = Object.values(checks).filter(Boolean).length;
  const report = { tag: TAG, ext: path.basename(EXT), passed, total, checks, detail };
  fs.writeFileSync(path.join(OUT, 'v5617_ui_text_report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  console.log(`\n[v5617 UI文案] ${passed}/${total} 通过`);

  await browser.close();
  srv.close();
  process.exit(passed === total ? 0 : 1);
})().catch((e) => { console.error('测试异常：', e); process.exit(2); });
