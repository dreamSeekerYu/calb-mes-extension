/* ================================================================
 * v5618_shot_check.test.js —— 核查 v5.6.18「自动长截图是否生成」
 *   1) 真实 Chrome 加载扩展
 *   2) 主世界驱动任务事件流（plan → succeed×N → fileExporting → batchDone×2 → fileDone）
 *   3) 通过 CDP 在 content-script 的 isolated world 调用 setRunResult（等价 content.js 的 calb-mes-done 路径）
 *   4) 捕获「自动长截图」下载文件，同时拍弹窗实时画面
 * 用法：node v5618_shot_check.test.js <扩展目录>
 * ================================================================ */
'use strict';
const path = require('path');
const fs = require('fs');
const http = require('http');
const os = require('os');
const puppeteer = require('puppeteer-core');

const ROOT = path.resolve(__dirname, '..');
const EXT = path.resolve(process.argv[2] || path.join(ROOT, '../..'));
const SHOT = path.join(ROOT, '回归测试截图');
fs.mkdirSync(SHOT, { recursive: true });
const DL = path.join(os.tmpdir(), 'calb_dl_' + Date.now());
fs.mkdirSync(DL, { recursive: true });

const PORT = 18931;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startServer() {
  return new Promise((res) => {
    const srv = http.createServer((req, rq) => {
      rq.writeHead(200, { 'Content-Type': 'text/html;charset=utf-8' });
      rq.end('<!DOCTYPE html><html><head><meta charset="utf-8"><title>MES Mock</title></head>' +
        '<body style="margin:0;background:#eef2f7"></body></html>');
    });
    srv.listen(PORT, () => res(srv));
  });
}

const DRIVER = `
window.__probe__ = window.__probe__ || { seq: 1000 };
window.__probeEmit__ = function (runId, ops) {
  const p = window.__probe__;
  ops.forEach(function (o) {
    p.seq++;
    document.dispatchEvent(new CustomEvent('__calb_mes_task_evt__', {
      detail: { __calb_mes_task__: true, runId: runId, seq: p.seq, op: o.op, payload: o.payload }
    }));
  });
};
`;

async function emit(page, runId, ops) {
  await page.evaluate((runId, ops) => window.__probeEmit__(runId, ops), runId, ops);
}
async function emitChunked(page, runId, ops, chunk) {
  for (let i = 0; i < ops.length; i += chunk) {
    await emit(page, runId, ops.slice(i, i + chunk));
    await sleep(30);
  }
}

(async () => {
  const srv = await startServer();
  const userData = path.join(SHOT, 'chrome-profile-v5618');
  fs.rmSync(userData, { recursive: true, force: true });
  const browser = await puppeteer.launch({
    headless: 'new',
    executablePath: '/usr/bin/google-chrome',
    userDataDir: userData,
    enableExtensions: true,
    args: [
      '--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu',
      '--enable-unsafe-extension-debugging',
      '--window-size=1200,900',
    ],
    defaultViewport: { width: 1200, height: 900 },
  });
  const _bs = await browser.target().createCDPSession();
  await _bs.send('Extensions.loadUnpacked', { path: EXT });
  await sleep(2000);
  const page = await browser.newPage();
  await page.setViewport({ width: 1200, height: 900, deviceScaleFactor: 1 });

  // 收集所有 execution context（含 content script 的 isolated world）
  const client = await page.target().createCDPSession();
  const contexts = [];
  client.on('Runtime.executionContextCreated', (e) => contexts.push(e.context));
  await client.send('Runtime.enable');
  try { await client.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: DL, eventsEnabled: true }); } catch (_) {}
  try { await client.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: DL }); } catch (_) {}

  await page.evaluateOnNewDocument(DRIVER);
  await page.goto(`http://127.0.0.1:${PORT}/mes`, { waitUntil: 'domcontentloaded' });
  await sleep(2600);

  // 打开面板
  await page.evaluate(() => { const f = document.getElementById('calb-mes-fab'); if (f) f.click(); });
  await sleep(700);

  // ---- 找到能访问 CALB_MES_TASK_MODAL 的 isolated world ----
  let isoCtx = null;
  for (const c of contexts) {
    if (!c.auxData || c.auxData.type !== 'isolated') continue;
    try {
      const r = await client.send('Runtime.evaluate', {
        expression: 'typeof window.CALB_MES_TASK_MODAL',
        contextId: c.id, returnByValue: true,
      });
      if (r.result && r.result.value === 'object') { isoCtx = c.id; break; }
    } catch (_) {}
  }
  console.log('isolated context with CALB_MES_TASK_MODAL:', isoCtx);

  const callIso = async (expr) => {
    const r = await client.send('Runtime.evaluate', { expression: expr, contextId: isoCtx, returnByValue: true, awaitPromise: true });
    return r.result && r.result.value;
  };

  // ---- 驱动任务事件流（material-trace 分批场景）----
  const runId = 'r_shot_' + Date.now();
  const fileId = 'f_shot';
  const N = 120;
  const planPayload = {
    runId, mode: 'pack', pluginId: 'material-trace',
    files: [{
      id: fileId, title: '客供条码追溯（原材料）', fileName: '客供条码追溯',
      models: [], codes: [], isVirtual: false,
      tasks: Array.from({ length: N }, (_, i) => ({ id: fileId + '_t' + i, label: '样本' + (i + 1), kind: 'measure' })),
    }],
  };
  await emit(page, runId, [{ op: 'plan', payload: planPayload }]);
  await sleep(500);

  const ops = [];
  for (let i = 0; i < N; i++) ops.push({ op: 'succeed', payload: { taskId: fileId + '_t' + i, extra: { rows: 1000 } } });
  await emitChunked(page, runId, ops, 60);
  await sleep(300);

  await emit(page, runId, [{ op: 'fileExporting', payload: { fileId } }]);
  await sleep(150);
  await emit(page, runId, [{ op: 'batchDone', payload: { fileId, extra: { seq: 1, fileName: '客供条码追溯_第1批.xlsx', rows: 100000, afterTaskId: fileId + '_t59' } } }]);
  await sleep(200);
  await emit(page, runId, [{ op: 'batchDone', payload: { fileId, extra: { seq: 2, fileName: '客供条码追溯_第2批.xlsx', rows: 20000, afterTaskId: fileId + '_t119' } } }]);
  await sleep(200);
  await emit(page, runId, [{ op: 'fileDone', payload: { fileId, extra: { rows: 120000 } } }]);
  await sleep(600);

  // 弹窗实时画面（此时点阵应已全绿 + 徽标「✓ 已导出」）
  await page.screenshot({ path: path.join(SHOT, 'v5618_live.png') });

  // ---- 触发 setRunResult（等价 content.js 收到 calb-mes-done）----
  if (isoCtx) {
    const ok = await callIso(`(function(){
      var M = window.CALB_MES_TASK_MODAL;
      if (!M || typeof M.setRunResult !== 'function') return 'no-setRunResult';
      M.setRunResult({ startedAt: Date.now()-12345, finishedAt: Date.now(), durationMs: 12345, durationText: '12.3s', total: ${N}, success: ${N}, failed: 0 });
      return 'called';
    })()`);
    console.log('setRunResult →', ok);
  } else {
    console.log('!! 未找到 isolated world，跳过 setRunResult');
  }

  // ---- 等自动长截图（450ms 延迟 + idle + 绘制）----
  await sleep(6000);

  const files = fs.readdirSync(DL);
  const pngs = files.filter((f) => /\.png$/i.test(f));
  console.log('下载目录内容:', files);
  console.log('PNG 数量:', pngs.length, pngs);

  if (pngs.length) {
    fs.copyFileSync(path.join(DL, pngs[pngs.length - 1]), path.join(SHOT, 'v5618_export.png'));
    console.log('已复制导出长截图 → 回归测试截图/v5618_export.png');
  } else {
    console.log('>>> 结论：未产生自动长截图 <<<');
  }

  await browser.close();
  srv.close();
})().catch((e) => { console.error('测试异常:', e); process.exit(1); });
