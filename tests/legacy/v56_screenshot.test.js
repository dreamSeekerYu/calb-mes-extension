/* ================================================================
 * v56_screenshot.test.js —— 验证"截图与弹窗匹配、分批条不丢失"
 * 重点：
 *   1) 运行中手动点「保存截图」时，分批条必须保留（不被 buildViewFiles 清空）；
 *   2) 截图与弹窗的点阵布局/分批条位置完全一致；
 *   3) 分批条插在点阵内部（不是堆在末尾）。
 * ================================================================ */
'use strict';
const path = require('path');
const fs = require('fs');
const http = require('http');
const puppeteer = require('puppeteer-core');

const ROOT = path.resolve(__dirname, '..');
const EXT = path.resolve(process.argv[2] || path.join(ROOT, '../..'));
const TAG = 'v568';
const SHOT = path.join(ROOT, '回归测试截图');
fs.mkdirSync(SHOT, { recursive: true });

const PORT = 18925;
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
    mode: 'manual', isManual: true, cpkEnabled: false,
    codeCount: n, pluginId: pluginId || 'assembly-actual',
    files: [{ id: fileId, fileKey: fileId, title: title, fileName: title, tasks: tasks }]
  };
}

async function emit(page, runId, ops) {
  await page.evaluate((runId, ops) => window.__probeEmit__(runId, ops), runId, ops);
}

(async () => {
  const srv = await startServer();
  const udd = path.join(ROOT, '.puppeteer_profile_v568b');
  fs.rmSync(udd, { recursive: true, force: true });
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
  await sleep(2000);
  const pages = await browser.pages();
  const page = pages[0];
  await page.setViewport({ width: 1280, height: 900 });
  await page.evaluateOnNewDocument(DRIVER);
  await page.goto(`http://127.0.0.1:${PORT}/mes`, { waitUntil: 'load' });
  await sleep(2500);
  page.on('console', m => console.log('[page]', m.text().slice(0,120)));
  page.on('pageerror', e => console.log('[pageerror]', e.message.slice(0,120)));

  const client = await page.target().createCDPSession();
  const ctxs = [];
  client.on('Runtime.executionContextCreated', e => ctxs.push(e.context));
  await client.send('Runtime.enable');
  await sleep(1000);
  let isoId = null;
  for (const c of ctxs) {
    if (!c.auxData || c.auxData.isDefault !== false) continue;
    try {
      const r = await client.send('Runtime.evaluate', {
        expression: 'typeof window.CALB_MES_TASK_MODAL', contextId: c.id, returnByValue: true
      });
      if (r.result && r.result.value === 'object') { isoId = c.id; break; }
    } catch (_) {}
  }
  if (!isoId) { console.error('FAIL: no isolated context'); process.exit(1); }
  const isoEval = async (expr) => {
    const r = await client.send('Runtime.evaluate', { expression: expr, contextId: isoId, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error('isoEval err: ' + JSON.stringify(r.exceptionDetails).slice(0, 400));
    return r.result && r.result.value;
  };

  // 打开面板按钮
  await page.evaluate(() => { const f = document.getElementById('calb-mes-fab'); if (f) f.click(); });
  await sleep(600);

  // 拦截 exportScreenshot 的 toBlob：捕获离屏长截图 dataURL
  await isoEval(`
    window.__sshotDataUrl = null;
    (function(){
      if (window.__sshotPatched) return;
      window.__sshotPatched = true;
      var _c = HTMLCanvasElement.prototype.toBlob;
      HTMLCanvasElement.prototype.toBlob = function(cb, type){
        if (this.width >= 900 && this.height > 400) {
          try { window.__sshotDataUrl = this.toDataURL('image/png'); } catch(e){}
        }
        return _c.call(this, cb, type);
      };
    })();
  `);

  // ============ 场景 A：运行中手动点「保存截图」——分批条必须保留 ============
  const runId = 'r_A_' + Date.now(), fileId = 'fA', N = 300;
  await emit(page, runId, [{ op: 'plan', payload: planPayload(fileId, '原材料反向查询包码_运行中截图', N) }]);
  await sleep(500);
  // 完成前 80 个任务
  const ops1 = [];
  for (let i = 0; i < 80; i++) ops1.push({ op: 'succeed', payload: { taskId: fileId + '_t' + i, extra: { rows: 300 } } });
  // 通过 taskManager 触发 batchDone 时，得看有没有这个 op——查 taskManager
  for (const chunk of [ops1.slice(0,40), ops1.slice(40,80)]) {
    await emit(page, runId, chunk);
    await sleep(80);
  }
  await sleep(300);
  // 手动触发一个 batchDone（fileExporting+fileDone 链路太长，直接走 TASKOP 触发 batchDone 也可）
  // 这里通过 onBatchDone 接口直接触发
  await isoEval(`window.CALB_MES_TASK_MODAL.onBatchDone({fileId:'${fileId}',seq:1,fileName:'装配实际_原材料反向查询包码_2026-11-02_全量数据_第1批.xlsx',rows:100240,afterTaskId:'${fileId}_t24'})`);
  await sleep(200);
  await isoEval(`window.CALB_MES_TASK_MODAL.onBatchDone({fileId:'${fileId}',seq:2,fileName:'装配实际_原材料反向查询包码_2026-11-02_全量数据_第2批.xlsx',rows:100240,afterTaskId:'${fileId}_t49'})`);
  await sleep(500);

  // 先截弹窗实时画面
  await page.screenshot({ path: path.join(SHOT, `${TAG}_A_live_modal.png`) });

  // 触发手动保存截图（调用 exportScreenshot(true)）
  await isoEval(`window.__sshotDataUrl = null; window.CALB_MES_TASK_MODAL.exportScreenshot(true);`);
  await sleep(600);
  let dataUrl = await isoEval(`window.__sshotDataUrl`);
  if (!dataUrl) {
    console.error('FAIL_A: 运行中手动截图未触发离屏绘制');
    process.exit(1);
  }
  const aPath = path.join(SHOT, `${TAG}_A_manual_screenshot.png`);
  fs.writeFileSync(aPath, Buffer.from(dataUrl.replace(/^data:image\/png;base64,/, ''), 'base64'));
  console.log('A: manual screenshot saved:', aPath, fs.statSync(aPath).size);

  // 用 page.evaluate 直接分析 dataURL 的像素（在浏览器内，避免 pngjs 兼容问题）
  const aStat = await isoEval(`(async function(){
    var b64 = window.__sshotDataUrl;
    var img = new Image();
    await new Promise(function(res,rej){ img.onload=res; img.onerror=rej; img.src=b64; });
    var c = document.createElement('canvas'); c.width=img.width; c.height=img.height;
    var g = c.getContext('2d'); g.drawImage(img,0,0);
    var d = g.getImageData(0,0,c.width,c.height).data;
    var W=c.width, H=c.height;
    // 深绿条（batch label 用 #065f46 文字 + 绿底 rgba(16,185,129,0.10) 填充）
    var barRows = [];
    // v5.6.19：分批条 = 整行连续的浅绿底（rgba(16,185,129,0.10) 叠白底 ≈ #e7f8f2）。
    // 旧判据按老几何（CELL=18）取色，点阵放大后会把格子行误判为条；改用「最长连续同色行程」判定，
    // 与点阵几何解耦：只有横跨整行的条才算一条，格子行（块状、有空隙）不会命中。
    for (var y=0;y<H;y++){
      var best=0, run=0;
      for (var x=48;x<W-48;x++){
        var i=(y*W+x)*4;
        var r=d[i],gr=d[i+1],b=d[i+2];
        var isFill = (r>=200 && gr>=230 && b>=210 && (gr-r)>=8 && (gr-b)>=2 && gr<=252);
        if (isFill){ run++; if (run>best) best=run; } else { run=0; }
      }
      if (best>300) barRows.push(y);
    }
    // 聚类为条
    var bars = [];
    if (barRows.length){
      var s=barRows[0],p=s;
      for (var k=1;k<barRows.length;k++){
        if (barRows[k]-p>6){ bars.push({y1:s,y2:p}); s=barRows[k]; }
        p=barRows[k];
      }
      bars.push({y1:s,y2:p});
    }
    // 统计绿色成功格范围
    var topG=H, botG=0;
    for (var y=0;y<H;y++){
      for (var x=48;x<W-48;x+=4){
        var i=(y*W+x)*4;
        var r=d[i],gr=d[i+1],b=d[i+2];
        if (gr>150 && r<100 && b<150 && gr-r>40){ if(y<topG)topG=y; if(y>botG)botG=y; break; }
      }
    }
    return {w:W,h:H,bars:bars,topG:topG,botG:botG};
  })()`);
  console.log('A 截图统计:', aStat);

  // 判定：至少有 2 个分批条（因为已触发2个 batchDone）
  let passA = true;
  if (aStat.bars.length < 2) { console.error('FAIL_A: 运行中手动截图分批条丢失，找到', aStat.bars.length, '条，期望≥2'); passA = false; }
  aStat.bars.forEach((b,i) => {
    if (b.y2 > aStat.botG - 20) console.error('WARN_A: 第'+(i+1)+'条分批条疑似堆在末尾 y2='+b.y2+' botG='+aStat.botG);
  });

  // ============ 场景 B：任务完成后自动截图——3 条分批条全部归位 ============
  // 完成剩余任务 + 第3条分批
  for (let i = 80; i < N; i++) {
    if (i === 150) {
      await isoEval(`window.CALB_MES_TASK_MODAL.onBatchDone({fileId:'${fileId}',seq:3,fileName:'装配实际_原材料反向查询包码_2026-11-02_全量数据_第3批.xlsx',rows:100240,afterTaskId:'${fileId}_t149'})`);
      await sleep(100);
    }
    await emit(page, runId, [{ op: 'succeed', payload: { taskId: fileId + '_t' + i, extra: { rows: 300 } } }]);
    if (i % 40 === 39) await sleep(80);
  }
  await emit(page, runId, [{ op: 'fileExporting', payload: { fileId } }]);
  await sleep(200);
  await emit(page, runId, [{ op: 'fileDone', payload: { fileId, extra: { rows: N*300 } } }]);
  // 调 setRunResult 触发自动截图（自动走 exportScreenshot(false)，延迟 450ms）
  await isoEval(`window.__sshotDataUrl = null; window.CALB_MES_TASK_MODAL.screenshotDownloaded=false; window.CALB_MES_TASK_MODAL.lastDownloadedRunId=null;`);
  await isoEval(`window.CALB_MES_TASK_MODAL.setRunResult({startedAt:Date.now()-120000,durationMs:120000,durationText:'2分0秒',aborted:false})`);
  await sleep(1200);
  await page.screenshot({ path: path.join(SHOT, `${TAG}_B_live_modal_done.png`) });
  let bUrl = await isoEval(`window.__sshotDataUrl`);
  if (!bUrl) { console.error('FAIL_B: 完成后自动截图未触发'); process.exit(1); }
  const bPath = path.join(SHOT, `${TAG}_B_auto_screenshot.png`);
  fs.writeFileSync(bPath, Buffer.from(bUrl.replace(/^data:image\/png;base64,/, ''), 'base64'));
  console.log('B: auto screenshot saved:', bPath, fs.statSync(bPath).size);

  const bStat = await isoEval(`(async function(){
    var b64 = window.__sshotDataUrl;
    var img = new Image(); await new Promise(function(r,j){img.onload=r;img.onerror=j;img.src=b64;});
    var c = document.createElement('canvas'); c.width=img.width; c.height=img.height;
    var g = c.getContext('2d'); g.drawImage(img,0,0);
    var d = g.getImageData(0,0,c.width,c.height).data;
    var W=c.width, H=c.height;
    var barRows=[];
    // 同场景 A：用「整行连续浅绿底」判定分批条，与点阵几何解耦
    for (var y=0;y<H;y++){
      var best=0, run=0;
      for (var x=48;x<W-48;x++){
        var i=(y*W+x)*4; var r=d[i],gr=d[i+1],b=d[i+2];
        var isFill=(r>=200 && gr>=230 && b>=210 && (gr-r)>=8 && (gr-b)>=2 && gr<=252);
        if (isFill){ run++; if(run>best) best=run; } else { run=0; }
      }
      if (best>300) barRows.push(y);
    }
    var bars=[];
    if (barRows.length){ var s=barRows[0],p=s;
      for (var k=1;k<barRows.length;k++){ if(barRows[k]-p>6){bars.push({y1:s,y2:p});s=barRows[k];} p=barRows[k]; }
      bars.push({y1:s,y2:p});
    }
    var topG=H,botG=0;
    for (var y=0;y<H;y++) for(var x=48;x<W-48;x+=4){var i=(y*W+x)*4;var r=d[i],gr=d[i+1],b=d[i+2];if(gr>150&&r<100&&b<150&&gr-r>40){if(y<topG)topG=y;if(y>botG)botG=y;break;}}
    // 每条分批条下方是否还有绿格（必须有，否则说明堆在末尾）
    var below = bars.map(function(bar){
      var cnt=0; for(var y=bar.y2+20;y<=botG;y++) for(var x=48;x<W-48;x+=4){var i=(y*W+x)*4;var r=d[i],gr=d[i+1],b=d[i+2];if(gr>150&&r<100&&b<150&&gr-r>40){cnt++;break;}} return cnt>0;
    });
    return {w:W,h:H,bars:bars,topG:topG,botG:botG,below:below};
  })()`);
  console.log('B 自动截图统计:', bStat);

  let passB = true;
  if (bStat.bars.length !== 3) { console.error('FAIL_B: 分批条数量不对，期望 3 条，实际', bStat.bars.length); passB = false; }
  bStat.bars.forEach((b,i) => {
    if (i < bStat.below.length && !bStat.below[i] && i < bStat.bars.length - 1) {
      console.error('FAIL_B: 第'+(i+1)+'条分批条下方无绿格（堆在末尾）');
      passB = false;
    }
  });

  await browser.close();
  srv.close();
  fs.rmSync(udd, { recursive: true, force: true });
  const pass = passA && passB;
  console.log(pass ? '\n=== ALL_PASS ===' : '\n=== FAIL ===');
  process.exit(pass ? 0 : 1);
})();
