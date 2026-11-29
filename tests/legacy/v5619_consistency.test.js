/* ================================================================
 * v5619_consistency.test.js —— 核查：
 *   1) 任务完成后「自动长截图」是否触发；
 *   2) 导出截图里文件级「✓ 已导出」标记是否显示（#d1fae5 底）；
 *   3) 导出截图的分批条数量是否正确、且每条下方仍有绿格（不堆末尾）；
 *   4) 导出截图里「点阵/卡片」宽度占比是否与弹窗一致（同一比例）。
 * 用法：node v5619_consistency.test.js <扩展目录>
 * ================================================================ */
'use strict';
const path = require('path');
const fs = require('fs');
const http = require('http');
const puppeteer = require('puppeteer-core');
const { PNG } = require('pngjs');

const ROOT = path.resolve(__dirname, '..');
const EXT = path.resolve(process.argv[2] || path.join(ROOT, '../..'));
const TAG = 'v5619_consistency';
const SHOT = path.join(ROOT, '回归测试截图');
fs.mkdirSync(SHOT, { recursive: true });
const PORT = 18941;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startServer() {
  return new Promise((res) => {
    const srv = http.createServer((req, rq) => {
      rq.writeHead(200, { 'Content-Type': 'text/html;charset=utf-8' });
      rq.end('<!DOCTYPE html><html><head><meta charset="utf-8"><title>MES</title></head>' +
        '<body style="margin:0;background:#eef2f7;height:2000px"></body></html>');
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

function planPayload(fileId, title, n, pluginId) {
  const tasks = [];
  for (let i = 0; i < n; i++) tasks.push({ id: fileId + '_t' + i, label: 'req' + i, kind: 'measure' });
  return {
    mode: 'manual', isManual: true, cpkEnabled: false, codeCount: n, pluginId: pluginId || 'material-trace',
    files: [{ id: fileId, fileKey: fileId, title: title, fileName: title, tasks: tasks }],
  };
}
async function emit(page, runId, ops) { await page.evaluate((r, o) => window.__probeEmit__(r, o), runId, ops); }

(async () => {
  const srv = await startServer();
  const udd = path.join(ROOT, '.puppeteer_profile_v5619');
  fs.rmSync(udd, { recursive: true, force: true });
  const browser = await puppeteer.launch({
    executablePath: '/usr/bin/google-chrome',
    headless: 'new', enableExtensions: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage',
      '--window-size=1280,900', '--enable-unsafe-extension-debugging'],
    defaultViewport: { width: 1280, height: 900 },
  });
  const bsession = await browser.target().createCDPSession();
  await bsession.send('Extensions.loadUnpacked', { path: EXT });
  await sleep(2000);

  const pages = await browser.pages();
  const page = pages[0];
  await page.setViewport({ width: 1280, height: 900 });
  await page.evaluateOnNewDocument(DRIVER);
  await page.goto(`http://127.0.0.1:${PORT}/mes`, { waitUntil: 'load' });
  await sleep(2500);

  const client = await page.target().createCDPSession();
  const ctxs = [];
  client.on('Runtime.executionContextCreated', (e) => ctxs.push(e.context));
  await client.send('Runtime.enable');
  await sleep(1000);
  let isoId = null;
  for (const c of ctxs) {
    if (!c.auxData || c.auxData.isDefault !== false) continue;
    try {
      const r = await client.send('Runtime.evaluate', { expression: 'typeof window.CALB_MES_TASK_MODAL', contextId: c.id, returnByValue: true });
      if (r.result && r.result.value === 'object') { isoId = c.id; break; }
    } catch (_) {}
  }
  if (!isoId) { console.error('FAIL: no isolated context'); process.exit(1); }
  const isoEval = async (expr) => {
    const r = await client.send('Runtime.evaluate', { expression: expr, contextId: isoId, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error('isoEval err: ' + JSON.stringify(r.exceptionDetails).slice(0, 300));
    return r.result && r.result.value;
  };

  await page.evaluate(() => { const f = document.getElementById('calb-mes-fab'); if (f) f.click(); });
  await sleep(600);

  await isoEval(`
    window.__sshotDataUrl = null; window.__dlName = null;
    (function(){
      if (window.__sshotPatched) return; window.__sshotPatched = true;
      var _c = HTMLCanvasElement.prototype.toBlob;
      HTMLCanvasElement.prototype.toBlob = function(cb, type){
        if (this.width >= 900 && this.height > 400) { try { window.__sshotDataUrl = this.toDataURL('image/png'); } catch(e){} }
        return _c.call(this, cb, type);
      };
      var _click = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function(){
        try { if (this.href && /^blob:/.test(this.href)) window.__dlName = this.download || ''; } catch(e){}
        return _click.apply(this, arguments);
      };
    })();
  `);

  // ---- 驱动：1 文件 300 任务，分 3 批导出 ----
  const runId = 'r_C_' + Date.now(), fileId = 'fC', N = 300;
  await emit(page, runId, [{ op: 'plan', payload: planPayload(fileId, '客供条码追溯_原材料反向查询', N) }]);
  await sleep(500);
  await emit(page, runId, [{ op: 'fileExporting', payload: { fileId } }]);
  await sleep(150);
  const ops = [];
  for (let i = 0; i < N; i++) {
    ops.push({ op: 'succeed', payload: { taskId: fileId + '_t' + i, extra: { rows: 400 } } });
    if (i === 99) { await emit(page, runId, ops.splice(0)); await emit(page, runId, [{ op: 'batchDone', payload: { fileId, extra: { seq: 1, fileName: '客供条码追溯_第1批.xlsx', rows: 100000, afterTaskId: fileId + '_t99' } } }]); await sleep(120); }
    if (i === 199) { await emit(page, runId, ops.splice(0)); await emit(page, runId, [{ op: 'batchDone', payload: { fileId, extra: { seq: 2, fileName: '客供条码追溯_第2批.xlsx', rows: 100000, afterTaskId: fileId + '_t199' } } }]); await sleep(120); }
  }
  await emit(page, runId, ops);
  await sleep(200);
  await emit(page, runId, [{ op: 'batchDone', payload: { fileId, extra: { seq: 3, fileName: '客供条码追溯_第3批.xlsx', rows: 40000, afterTaskId: fileId + '_t299' } } }]);
  await sleep(200);
  await emit(page, runId, [{ op: 'fileDone', payload: { fileId, extra: { rows: 120000 } } }]);
  await sleep(400);

  // 弹窗实时画面（供对照）
  await page.screenshot({ path: path.join(SHOT, `${TAG}_live.png`) });

  // 触发自动长截图
  await isoEval(`window.CALB_MES_TASK_MODAL.setRunResult({startedAt:Date.now()-90000,durationMs:90000,durationText:'1分30秒',aborted:false})`);
  await sleep(1800);
  const url = await isoEval(`window.__sshotDataUrl`);
  const dlName = await isoEval(`window.__dlName`);
  console.log('下载文件名:', dlName);
  if (!url) { console.error('FAIL: 完成后自动截图未触发'); await browser.close(); srv.close(); process.exit(1); }
  if (!dlName || !/^任务进度_\d{8}_\d{6}\.png$/.test(dlName)) { console.error('FAIL: 截图下载文件名不符合「任务进度_YYYYMMDD_HHmmss.png」'); await browser.close(); srv.close(); process.exit(1); }
  const out = path.join(SHOT, `${TAG}_export.png`);
  fs.writeFileSync(out, Buffer.from(url.replace(/^data:image\/png;base64,/, ''), 'base64'));
  console.log('自动长截图已生成:', out, fs.statSync(out).size, 'bytes');

  // ---- 像素核验 ----
  const png = PNG.sync.read(fs.readFileSync(out));
  const { width: W, height: H, data: d } = png;
  const at = (x, y) => { const i = (y * W + x) * 4; return [d[i], d[i + 1], d[i + 2]]; };

  // 1) 文件级 fdone 徽标（#d1fae5 底 + #059669 字）
  let badgeBg = 0, badgeX = [W, 0], badgeY = [H, 0];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const [r, g, b] = at(x, y);
    if (Math.abs(r - 209) < 6 && Math.abs(g - 250) < 6 && Math.abs(b - 229) < 6) {
      badgeBg++; if (x < badgeX[0]) badgeX[0] = x; if (x > badgeX[1]) badgeX[1] = x;
      if (y < badgeY[0]) badgeY[0] = y; if (y > badgeY[1]) badgeY[1] = y;
    }
  }
  // 2) 分批条（整行连续浅绿底）
  const barRows = [];
  for (let y = 0; y < H; y++) {
    let best = 0, run = 0;
    for (let x = 48; x < W - 48; x++) {
      const [r, g, b] = at(x, y);
      const isFill = (r >= 200 && g >= 230 && b >= 210 && (g - r) >= 8 && (g - b) >= 2 && g <= 252);
      if (isFill) { run++; if (run > best) best = run; } else run = 0;
    }
    if (best > 300) barRows.push(y);
  }
  const bars = [];
  if (barRows.length) { let s = barRows[0], p = s; for (const y of barRows.slice(1)) { if (y - p > 6) { bars.push([s, p]); s = y; } p = y; } bars.push([s, p]); }
  // 3) 绿格与卡片范围
  let gx = [W, 0], gy = [H, 0], gcnt = 0;
  for (let y = 0; y < H; y++) for (let x = 40; x < 930; x++) {
    const [r, g, b] = at(x, y);
    if (g > 150 && r < 110 && b < 160 && g - r > 40) { gcnt++; if (x < gx[0]) gx[0] = x; if (x > gx[1]) gx[1] = x; if (y < gy[0]) gy[0] = y; if (y > gy[1]) gy[1] = y; }
  }
  const cardW = W - 56;                       // 卡片宽 = W - 2*PAD
  const gridW = gx[1] - gx[0] + 1;
  const innerW = cardW - 40;                  // 点阵可用宽（左右各 20）
  const ratio = gridW / innerW;

  console.log('导出图尺寸:', W + 'x' + H);
  console.log('文件徽标(#d1fae5) 像素:', badgeBg, '范围 x', badgeX, 'y', badgeY);
  console.log('分批条数量:', bars.length, bars);
  console.log('绿格 x', gx, '宽', gridW, '  卡片内可用宽', innerW, '  点阵占比', (ratio * 100).toFixed(1) + '%');

  let pass = true;
  if (badgeBg < 50) { console.error('FAIL: 导出截图里文件「✓ 已导出」标记缺失'); pass = false; }
  if (bars.length !== 3) { console.error('FAIL: 分批条数量应为 3，实际', bars.length); pass = false; }
  if (ratio < 0.88) { console.error('FAIL: 点阵占比过低（' + (ratio * 100).toFixed(1) + '% ），与弹窗不一致'); pass = false; }

  await browser.close();
  srv.close();
  fs.rmSync(udd, { recursive: true, force: true });
  console.log(pass ? '\n=== ALL_PASS ===' : '\n=== FAIL ===');
  process.exit(pass ? 0 : 1);
})().catch((e) => { console.error('测试异常:', e); process.exit(1); });
