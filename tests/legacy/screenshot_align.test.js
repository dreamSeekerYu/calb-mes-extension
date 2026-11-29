/* ================================================================
 * screenshot_align.test.js —— 验证手动/自动长截图的分批条位置
 *   与弹窗实时显示一致（条下方无多余空白，紧贴实际点阵行位置）。
 * 用法：node screenshot_align.test.js <扩展目录>
 * ================================================================ */
'use strict';
const path = require('path');
const fs = require('fs');
const http = require('http');
const puppeteer = require('puppeteer-core');
const { PNG } = require('pngjs');

const ROOT = path.resolve(__dirname, '..');
const EXT = path.resolve(process.argv[2] || path.join(ROOT, '../..'));
const TAG = 'screenshot_align';
const SHOT = path.join(ROOT, '回归测试截图');
fs.mkdirSync(SHOT, { recursive: true });

const PORT = 18924;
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

// hook toBlob/a.click to capture the exported PNG data URL
const HOOK = `
window.__capturedShots = [];
(function(){
  // Capture createElement('a') clicks so we can grab the href
  const _create = document.createElement.bind(document);
  document.createElement = function (tag) {
    const el = _create(tag);
    if (String(tag).toLowerCase() === 'a') {
      const _click = el.click.bind(el);
      el.click = function () {
        try {
          if (el.href && /^blob:|^data:image\/png/.test(el.href)) {
            window.__capturedShots.push({ ts: Date.now(), href: el.href, download: el.download });
          }
        } catch(_) {}
        return _click();
      };
    }
    return el;
  };
  // Hook toBlob on canvas to capture
  const _toBlob = HTMLCanvasElement.prototype.toBlob;
  HTMLCanvasElement.prototype.toBlob = function (cb, type) {
    const self = this;
    return _toBlob.call(this, function (blob) {
      try {
        if (String(type || '').startsWith('image/png')) {
          const fr = new FileReader();
          fr.onload = function () { window.__lastBlobDataURL = fr.result; };
          fr.readAsDataURL(blob);
        }
      } catch(_) {}
      return cb.apply(this, arguments);
    }, type);
  };
})();
`;

function planPayload(fileId, title, N) {
  return {
    runId: 'r_placeholder',
    title,
    plannedAt: Date.now(),
    meta: { pluginId: 'assembly-actual', codeCount: 9 },
    files: [{ id: fileId, title: '原材料反向查询包码（二层联查）', total: N, isVirtual: false, tag: 'fid', taskIds: Array.from({ length: N }, (_, i) => fileId + '_t' + i) }]
  };
}

async function emit(page, runId, ops) {
  await page.evaluate((runId, ops) => { window.__probeEmit__(runId, ops); }, runId, ops);
}
async function emitChunked(page, runId, ops, chunk) {
  for (let i = 0; i < ops.length; i += chunk) {
    await emit(page, runId, ops.slice(i, i + chunk));
    await sleep(40);
  }
}

// 从弹窗 canvas 读实时像素（在 closed shadow 里，需要走 isolated world）
async function isoEval(page, expr) {
  return await page.evaluate(expr);
}

(async () => {
  const srv = await startServer();
  const browser = await puppeteer.launch({
    headless: true,
    executablePath: '/usr/bin/google-chrome',
    args: [
      '--no-sandbox', '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      `--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`,
      '--window-size=1200,900'
    ]
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1200, height: 900, deviceScaleFactor: 1 });
  // 在所有 frame 注入 hook（扩展代码在 isolated world，需要 evaluateOnNewDocument 覆盖主世界）
  await page.evaluateOnNewDocument(DRIVER);
  await page.evaluateOnNewDocument(HOOK);
  await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle0' });
  await sleep(800);

  // 点击悬浮按钮，弹出面板
  await page.evaluate(() => { const f = document.getElementById('calb-mes-fab'); if (f) f.click(); });
  await sleep(800);

  // 开始一个 600 任务的分批场景：前100成功→批1→剩500成功
  const runId = 'r_shot_' + Date.now();
  const fileId = 'f_shot';
  const N = 600;
  await emit(page, runId, [{ op: 'plan', payload: planPayload(fileId, '原材料反向查询包码（二层联查）', N) }]);
  await sleep(600);
  const ops1 = [];
  for (let i = 0; i < 100; i++) ops1.push({ op: 'succeed', payload: { taskId: fileId + '_t' + i, extra: { rows: 1000 } } });
  await emitChunked(page, runId, ops1, 50);
  await sleep(200);
  await emit(page, runId, [{
    op: 'batchDone',
    payload: { fileId, extra: { seq: 1, fileName: '原材料反向查询包码_全量数据.xlsx', rows: 100098, afterTaskId: fileId + '_t99' } }
  }]);
  await sleep(400);
  const ops2 = [];
  for (let i = 100; i < N; i++) ops2.push({ op: 'succeed', payload: { taskId: fileId + '_t' + i, extra: { rows: 1000 } } });
  await emitChunked(page, runId, ops2, 50);
  await emit(page, runId, [{ op: 'fileExporting', payload: { fileId } }]);
  await emit(page, runId, [{ op: 'fileDone', payload: { fileId, extra: { rows: N * 1000 } } }]);
  await sleep(2500);

  // 等自动长截图触发（setRunResult 在 fileDone 后触发，450ms 延迟）
  await sleep(3500);

  // 取到导出的数据 URL
  const dataUrl = await isoEval(page, 'window.__lastBlobDataURL || (window.__capturedShots.length ? window.__capturedShots[window.__capturedShots.length-1].href : null)');
  if (!dataUrl) { console.error('未截到截图'); process.exit(2); }
  const b64 = dataUrl.split(',')[1];
  const buf = Buffer.from(b64, 'base64');
  fs.writeFileSync(path.join(SHOT, `${TAG}_export.png`), buf);

  // 解析 PNG
  const png = PNG.sync.read(buf);
  const { width, height, data } = png;
  console.log('export png size:', width, 'x', height);

  // 分析：找「分批条」色带所在的 y 范围（浅绿色 rgba(16,185,129,0.08-0.10) → R~235,G~249,B~240）
  // 实际上画的是 rgba(16,185,129,0.10)，落在白底上 R=255-0.1*239≈231, G=255-0.1*70≈248, B=255-0.1*126≈242
  function isBarPixel(r, g, b) {
    return r >= 220 && r <= 240 && g >= 235 && g <= 252 && b >= 230 && b <= 248 && g > r + 8;
  }
  function isGreenCell(r, g, b) {
    // success cell green: #34d399 → #10b981 linear gradient, 取中段绿
    return g > 130 && g > r + 40 && g > b + 40 && r < 120;
  }
  function isGreyCell(r, g, b) {
    // pending: #e2e8f0 带 #cbd5e1 描边
    return r >= 200 && r <= 235 && Math.abs(r - g) < 15 && Math.abs(g - b) < 15 && b >= 200;
  }
  function isWhite(r, g, b) {
    return r > 248 && g > 248 && b > 248;
  }

  // 扫描每一行，判定该行是否"有绿格像素/有bar像素/有灰格像素/全白"
  const rowStat = [];
  for (let y = 0; y < height; y++) {
    let green = 0, bar = 0, grey = 0, white = 0, other = 0;
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const r = data[idx], g = data[idx+1], b = data[idx+2];
      if (isBarPixel(r,g,b)) bar++;
      else if (isGreenCell(r,g,b)) green++;
      else if (isGreyCell(r,g,b)) grey++;
      else if (isWhite(r,g,b)) white++;
      else other++;
    }
    rowStat.push({ y, green, bar, grey, white, other });
  }
  // 找 bar 区域
  const barRows = rowStat.filter(r => r.bar > 50);
  console.log('bar rows count:', barRows.length);
  if (barRows.length) {
    const bTop = barRows[0].y, bBot = barRows[barRows.length - 1].y;
    console.log('bar Y range:', bTop, '→', bBot);
    // 统计 bar 上方 N 行与下方 N 行的格子情况
    for (let k = 1; k <= 5; k++) {
      const ya = bTop - k, yb = bBot + k;
      if (ya >= 0) console.log('  y=' + ya + ' above bar: green=' + rowStat[ya].green + ' grey=' + rowStat[ya].grey + ' other=' + rowStat[ya].other + ' white=' + rowStat[ya].white);
      if (yb < height) console.log('  y=' + yb + ' below bar: green=' + rowStat[yb].green + ' grey=' + rowStat[yb].grey + ' other=' + rowStat[yb].other + ' white=' + rowStat[yb].white);
    }
    // 找 bar 上方"紧邻的第一行有 green 的"
    let aboveGreenY = -1;
    for (let y = bTop - 1; y >= Math.max(0, bTop - 60); y--) {
      if (rowStat[y].green > 10) { aboveGreenY = y; break; }
    }
    let belowGreenY = -1;
    for (let y = bBot + 1; y < Math.min(height, bBot + 60); y++) {
      if (rowStat[y].green > 10) { belowGreenY = y; break; }
    }
    console.log('nearest green above bar at y=', aboveGreenY, ' gap=', bTop - aboveGreenY);
    console.log('nearest green below bar at y=', belowGreenY, ' gap=', belowGreenY - bBot);
  }

  // 同时截一张弹窗当前画面的实时快照作为对照
  await page.screenshot({ path: path.join(SHOT, `${TAG}_live.png`), fullPage: false });

  await browser.close();
  srv.close();
})();
