/* ================================================================
 * v5613_options_cache.test.js —— 配置页「缓存归属域名 / 条目数」实测
 *                            + 取消 ID 回填文件导出的静态确认
 *
 * 真实 Chrome 加载扩展 → 打开 options.html → 注入不同结构的缓存 → 断言 UI：
 *   C1  新结构 {__domain,data}：归属域名显示正确、条目数为 data 的键数
 *   C2  data 中的 __domain 不会被当成缓存条目重复计数
 *   C3  旧结构（裸 map）：兼容显示「旧版缓存，未绑定域名」且条目数正确
 *   C4  空缓存：显示「暂无缓存」、0 条
 *   C5  配置页全程无未捕获异常（含 Promise 拒绝）
 *
 * 用法：node v5613_options_cache.test.js <扩展目录> <标签>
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

const PORT = 18941;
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
  const ctxs = [];
  client.on('Runtime.executionContextCreated', (e) => ctxs.push(e.context));

  await page.goto(`http://localhost:${PORT}/mes`, { waitUntil: 'load' });
  await sleep(2000);

  let isoId = null;
  for (const c of ctxs) {
    if (!c.auxData || c.auxData.isDefault !== false) continue;
    try {
      const r = await client.send('Runtime.evaluate', {
        expression: 'typeof chrome.storage', contextId: c.id, returnByValue: true
      });
      if (r.result && r.result.value === 'object') { isoId = c.id; break; }
    } catch (_) {}
  }
  if (isoId == null) throw new Error('未找到内容脚本上下文');
  const extId = (await client.send('Runtime.evaluate', {
    expression: 'chrome.runtime.getURL("")', contextId: isoId, returnByValue: true
  })).result.value;
  if (typeof extId !== 'string' || !/^chrome-extension:\/\//.test(extId)) throw new Error('未取到扩展 ID: ' + extId);

  const opt = await browser.newPage();
  const errors = [];
  opt.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  opt.on('console', (m) => { if (m.type() === 'error') errors.push('console.error: ' + m.text()); });
  const optCdp = await opt.target().createCDPSession();
  await optCdp.send('Runtime.enable');
  const cdpExceptions = [];
  optCdp.on('Runtime.exceptionThrown', (e) => {
    const d = (e && e.exceptionDetails) || {};
    const txt = (d.exception && (d.exception.description || d.exception.value)) || d.text || 'unknown';
    cdpExceptions.push(String(txt).split('\n')[0].slice(0, 220));
  });

  const optUrl = extId + 'options.html';
  await opt.goto(optUrl, { waitUntil: 'load' });
  await sleep(1500);

  const setCache = (val) => opt.evaluate((v) => new Promise((r) => {
    chrome.storage.local.set({ calb_tag_id_cache: v }, () => r());
  }), val);
  const readUI = () => opt.evaluate(() => ({
    domain: (document.getElementById('cacheDomain') || {}).value,
    count: (document.getElementById('cacheCount') || {}).value,
  }));

  const checks = {};
  const detail = {};

  // 确保在「产品加工参数」tab 下（缓存卡片归属该 tab）
  await opt.evaluate(() => {
    const t = document.querySelector('.page-tab[data-page="pm"]');
    if (t) t.click();
  });
  await sleep(300);

  // ---- C1/C2 新结构 ----
  const DOMAIN = 'https://mes-demo.calb-tech.com';
  await setCache({ __domain: DOMAIN, data: { A: '1', B: '2', C: '3' } });
  await sleep(700);
  const ui1 = await readUI();
  detail.ui_new = ui1;
  checks['C1 新结构：归属域名显示正确'] = ui1.domain === DOMAIN;
  checks['C1b 新结构：条目数 = data 键数（3 条）'] = ui1.count === '3 条';
  checks['C2 __domain 不被误计为缓存条目（非 4 条）'] = ui1.count !== '4 条';

  // ---- C3 旧结构 ----
  await setCache({ legacy1: 'L1', legacy2: 'L2' });
  await sleep(700);
  const ui2 = await readUI();
  detail.ui_legacy = ui2;
  checks['C3 旧结构：显示「旧版缓存，未绑定域名」'] = /旧版缓存/.test(ui2.domain || '');
  checks['C3b 旧结构：条目数 2 条'] = ui2.count === '2 条';

  // ---- C4 空缓存 ----
  await setCache({ __domain: DOMAIN, data: {} });
  await sleep(700);
  const ui3 = await readUI();
  detail.ui_empty = ui3;
  checks['C4 空缓存：条目数 0 条'] = ui3.count === '0 条';
  checks['C4b 空缓存：归属域名仍显示（不显示暂无）'] = ui3.domain === DOMAIN;

  await opt.screenshot({ path: path.join(OUT, `${TAG}_OPT_缓存卡片.png`) });

  // ---- C5 无未捕获异常 ----
  detail.errors = errors.slice(0, 3);
  detail.cdpExceptions = cdpExceptions.slice(0, 3);
  checks['C5 配置页无未捕获异常（含 Promise 拒绝）'] = errors.length === 0 && cdpExceptions.length === 0;

  // ---- 取消回填导出：静态确认（源码不得再出现文件名构建/事件派发）----
  const runnerSrc = fs.readFileSync(path.join(EXT, 'core', 'runner.js'), 'utf8');
  const utilsSrc = fs.readFileSync(path.join(EXT, 'core', 'utils.js'), 'utf8');
  checks['X1 runner 无 exportFilledConfig 定义/调用'] = !/async function exportFilledConfig/.test(runnerSrc) && !/await exportFilledConfig/.test(runnerSrc);
  checks['X2 utils 无 buildFilledConfigFileName 函数体'] = !/function buildFilledConfigFileName/.test(utilsSrc);
  checks['X3 保留 ID 运行时回填（applyTagIdUpdates 链路在）'] =
    /applyTagIdUpdates/.test(fs.readFileSync(path.join(EXT, 'core', 'exporter.js'), 'utf8')) &&
    /EXPORTER\.applyTagIdUpdates/.test(runnerSrc);
  checks['X4 保留按域名缓存读写（loadCache/saveCache）'] =
    /function loadCache/.test(utilsSrc) && /function saveCache/.test(utilsSrc);

  const total = Object.keys(checks).length;
  const passed = Object.values(checks).filter(Boolean).length;
  const report = { tag: TAG, ext: path.basename(EXT), passed, total, checks, detail };
  const outFile = path.join(OUT, `v5613_options_cache_report.json`);
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  console.log(`\n[v5613 配置页缓存] ${passed}/${total} 通过 → ${outFile}`);

  await browser.close();
  srv.close();
  process.exit(passed === total ? 0 : 1);
})().catch(e => { console.error('测试异常：', e); process.exit(2); });
