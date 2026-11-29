/* ================================================================
 * v5615_default_tab.test.js —— 「默认启动 Tab」新增「客供条码追溯」实测
 *
 * 真实 Chrome 加载扩展，端到端验证：
 *   V1  插件宿主已注册 material-trace（且原有两插件未受影响）
 *   V2  options 页「默认启动 Tab」下拉含 3 个选项且值含 material-trace
 *   V3  「客供条码追溯」选项文案正确
 *   V4  选中并保存后 chrome.storage.local.calb_default_tab 落盘为 material-trace
 *   V5  重新加载配置页后下拉回显 material-trace
 *   V6  端到端：默认项设为 material-trace → 打开面板 → 激活的就是该 Tab
 *   V7  回归：assembly-actual 仍可正常作为默认项
 *   V8  回归：product-measure 仍可正常作为默认项
 *   V9  配置页全程无未捕获异常
 *
 * 用法：node v5615_default_tab.test.js <扩展目录> <标签>
 * ================================================================ */
'use strict';
const path = require('path');
const fs = require('fs');
const http = require('http');
const puppeteer = require('puppeteer-core');

const ROOT = path.resolve(__dirname, '..');
const EXT = path.resolve(process.argv[2] || path.join(ROOT, '../..'));
const TAG = process.argv[3] || path.basename(EXT);
const OUT = path.join(ROOT, '回归测试截图');
fs.mkdirSync(OUT, { recursive: true });

const PORT = 18947;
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

  const evalIn = (ctxId, expr, awaitPromise = false) =>
    client.send('Runtime.evaluate', { expression: expr, contextId: ctxId, returnByValue: true, awaitPromise })
      .then((r) => r.result && r.result.value);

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

  // ---- 初次加载 mock，定位内容脚本上下文 ----
  await page.goto(MOCK_URL, { waitUntil: 'load' });
  await sleep(2500);
  let iso = await findIso();
  if (!iso) throw new Error('未找到内容脚本上下文');
  const extId = iso.extId;
  detail.extId = extId;

  // ---- V1 插件注册 ----
  const ids = await evalIn(iso.id,
    '(function(){return (window.CALB_PLUGINS&&window.CALB_PLUGINS.list?window.CALB_PLUGINS.list():[]).map(function(p){return p.id;});})()');
  detail.pluginIds = ids;
  checks['V1 插件宿主已注册 material-trace'] = Array.isArray(ids) && ids.includes('material-trace');
  checks['V1b 原有两插件仍注册（无回归）'] =
    Array.isArray(ids) && ids.includes('product-measure') && ids.includes('assembly-actual');

  // ---- 打开配置页 ----
  const opt = await browser.newPage();
  const errors = [];
  opt.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  opt.on('console', (m) => { if (m.type() === 'error') errors.push('console.error: ' + m.text()); });
  await opt.goto(extId + 'options.html', { waitUntil: 'load' });
  await sleep(1500);

  // ---- V2 / V3 下拉选项 ----
  const opts = await opt.evaluate(() => {
    const sel = document.getElementById('defaultTab');
    return sel ? Array.from(sel.options).map((o) => ({ value: o.value, text: o.textContent.trim() })) : [];
  });
  detail.options = opts;
  checks['V2 下拉含 3 个选项'] = opts.length === 3;
  checks['V2b 选项值含 material-trace'] = opts.some((o) => o.value === 'material-trace');
  const mt = opts.find((o) => o.value === 'material-trace');
  checks['V3 「客供条码追溯」选项文案正确'] = !!mt && /客供条码追溯/.test(mt.text);

  // ---- V4 保存落盘 ----
  await opt.evaluate(() => {
    const sel = document.getElementById('defaultTab');
    sel.value = 'material-trace';
    document.getElementById('saveDefaultTab').click();
  });
  await sleep(700);
  const stored = await opt.evaluate(() =>
    new Promise((r) => chrome.storage.local.get(['calb_default_tab'], (res) => r(res.calb_default_tab))));
  detail.stored = stored;
  checks['V4 保存后 storage 落盘 material-trace'] = stored === 'material-trace';

  // ---- V5 重载回显 ----
  await opt.reload({ waitUntil: 'load' });
  await sleep(1200);
  const echo = await opt.evaluate(() => {
    const sel = document.getElementById('defaultTab');
    return sel ? sel.value : null;
  });
  detail.echo = echo;
  checks['V5 重载配置页后下拉回显 material-trace'] = echo === 'material-trace';

  await opt.screenshot({ path: path.join(OUT, `${TAG}_默认启动Tab.png`) });

  // ---- V6 / V7 / V8 端到端切换 ----
  async function e2e(tabId) {
    await opt.evaluate((v) => new Promise((r) => chrome.storage.local.set({ calb_default_tab: v }, r)), tabId);
    ctxs = [];
    await page.goto(MOCK_URL, { waitUntil: 'load' });
    await sleep(3000);
    const iso2 = await findIso();
    if (!iso2) return null;
    return evalIn(iso2.id,
      '(window.CALB_PLUGINS&&window.CALB_PLUGINS.getActiveId)?window.CALB_PLUGINS.getActiveId():null');
  }
  const mtRuns = [];
  for (let i = 0; i < 3; i++) mtRuns.push(await e2e('material-trace'));
  detail.active_material_trace_runs = mtRuns;
  checks['V6 打开面板后激活 Tab = material-trace（连续3次稳定）'] =
    mtRuns.length === 3 && mtRuns.every((x) => x === 'material-trace');

  const actAA = await e2e('assembly-actual');
  detail.active_assembly_actual = actAA;
  checks['V7 回归：默认项 assembly-actual 生效'] = actAA === 'assembly-actual';

  const actPM = await e2e('product-measure');
  detail.active_product_measure = actPM;
  checks['V8 回归：默认项 product-measure 生效'] = actPM === 'product-measure';

  // ---- V9 异常 ----
  detail.errors = errors.slice(0, 3);
  checks['V9 配置页无未捕获异常'] = errors.length === 0;

  const total = Object.keys(checks).length;
  const passed = Object.values(checks).filter(Boolean).length;
  const report = { tag: TAG, ext: path.basename(EXT), passed, total, checks, detail };
  const outFile = path.join(OUT, `v5615_default_tab_report.json`);
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  console.log(`\n[v5615 默认启动Tab] ${passed}/${total} 通过 → ${outFile}`);

  await browser.close();
  srv.close();
  process.exit(passed === total ? 0 : 1);
})().catch((e) => { console.error('测试异常：', e); process.exit(2); });
