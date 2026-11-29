// v5.6.7 专项：分批条上下无白缝 + tooltip 命中分批条下方格子时指向正确
'use strict';
const path = require('path');
const fs = require('fs');
const http = require('http');
const puppeteer = require('puppeteer-core');

const ROOT = path.resolve(__dirname, '..');
const EXT = path.resolve(process.argv[2] || path.join(ROOT, '../..'));
const TAG = 'v567_align';
const SHOT = path.join(ROOT, '回归测试截图');
fs.mkdirSync(SHOT, { recursive: true });
const PORT = 18924;
const sleep = ms => new Promise(r => setTimeout(r, ms));

function startServer() {
  return new Promise(res => {
    const srv = http.createServer((_, rq) => {
      rq.writeHead(200, { 'Content-Type': 'text/html;charset=utf-8' });
      rq.end('<!DOCTYPE html><html><head><meta charset="utf-8"><title>MES Mock</title></head><body style="margin:0;background:#eef2f7"><h1>MES Mock</h1></body></html>');
    });
    srv.listen(PORT, () => res(srv));
  });
}

const DRIVER = `
window.__probe__ = window.__probe__ || { seq: 2000 };
window.__probeEmit__ = function (runId, ops) {
  ops.forEach(function (o) {
    window.__probe__.seq++;
    document.dispatchEvent(new CustomEvent('__calb_mes_task_evt__', {
      detail: { __calb_mes_task__: true, runId: runId, seq: window.__probe__.seq, op: o.op, payload: o.payload }
    }));
  });
};`;

function planPayload(fileId, title, n, pluginId) {
  const tasks = [];
  for (let i = 0; i < n; i++) tasks.push({ id: fileId + '_t' + i, label: 'req' + i, kind: 'measure' });
  return { mode: 'manual', isManual: true, cpkEnabled: false, codeCount: n, pluginId: pluginId || 'assembly-actual',
    files: [{ id: fileId, fileKey: fileId, title, fileName: title, tasks }] };
}
async function emit(page, runId, ops) { await page.evaluate((r, o) => window.__probeEmit__(r, o), runId, ops); }
async function emitChunked(page, runId, ops, chunk) {
  for (let i = 0; i < ops.length; i += chunk) { await emit(page, runId, ops.slice(i, i+chunk)); await sleep(30); }
}

(async () => {
  const srv = await startServer();
  const browser = await puppeteer.launch({
    executablePath: '/usr/bin/google-chrome', headless: 'new', enableExtensions: true,
    args: ['--no-sandbox','--disable-setuid-sandbox','--disable-dev-shm-usage','--window-size=1280,900'],
    defaultViewport: { width: 1280, height: 900 }
  });
  const bsession = await browser.target().createCDPSession();
  await bsession.send('Extensions.loadUnpacked', { path: EXT });
  await sleep(2000);
  const page = await browser.newPage();
  const client = await page.target().createCDPSession();
  const ctxs = [];
  client.on('Runtime.executionContextCreated', e => ctxs.push(e.context));
  await client.send('Runtime.enable');
  await page.evaluateOnNewDocument(DRIVER);
  await page.goto(`http://localhost:${PORT}/mes`, { waitUntil: 'load' });
  await sleep(1800);
  let isoId = null;
  for (const c of ctxs) {
    if (!c.auxData || c.auxData.isDefault !== false) continue;
    try {
      const r = await client.send('Runtime.evaluate', { expression: 'typeof window.CALB_MES_TASK_MODAL', contextId: c.id, returnByValue: true });
      if (r.result && r.result.value === 'object') { isoId = c.id; break; }
    } catch (_) {}
  }
  if (isoId == null) throw new Error('未找到 content script 上下文');
  const isoEval = async (expr) => {
    const r = await client.send('Runtime.evaluate', { expression: expr, contextId: isoId, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error('isoEval fail: ' + JSON.stringify(r.exceptionDetails).slice(0,300));
    return r.result && r.result.value;
  };
  await page.evaluate(() => { const f = document.getElementById('calb-mes-fab'); if (f) f.click(); });
  await sleep(600);

  // ===== 场景：250 格（10行），在 t99（第4行末 r=3）插一个分批条；条下方第一格是 t100（r=4,c=0, label='req100'）=====
  const runId = 'r_s9_' + Date.now(), fileId = 'f_s9', N = 250;
  await emit(page, runId, [{ op: 'plan', payload: planPayload(fileId, '探针·对齐验证', N) }]);
  await sleep(700);
  for (let i = 0; i < N; i++) await emit(page, runId, [{ op: 'succeed', payload: { taskId: fileId + '_t' + i, extra: { rows: 1000 } } }]);
  await emit(page, runId, [{ op: 'batchDone', payload: { fileId, extra: { seq: 1, fileName: '装配实际_原材料反向查询包码_2026-11-02_全量数据_第1批.xlsx', rows: 100240, afterTaskId: fileId + '_t99' } } }]);
  await emit(page, runId, [{ op: 'fileDone', payload: { fileId, extra: { rows: N*1000 } } }]);
  await sleep(1500);

  const shotB64 = await page.screenshot({ encoding: 'base64' });
  fs.writeFileSync(path.join(SHOT, `${TAG}_对齐验证.png`), Buffer.from(shotB64, 'base64'));

  // 在 isolated world 里直接访问 bg canvas，读像素定位分批条实际位置，然后在条下方第一格中心派发 mousemove，读 tooltip
  const probe = await isoEval(`
    (function(){
      try {
        var sh = window.__CALB_PANEL_SHADOW__;
        if (!sh) return { err: 'no shadow' };
        var cvs = sh.querySelector('.taskmgr-canvas-bg');
        if (!cvs) return { err: 'no bg canvas' };
        var hov = sh.querySelector('.taskmgr-canvas') || cvs;
        var rect = hov.getBoundingClientRect();
        var w = cvs.width, h = cvs.height;
        var dpr = window.devicePixelRatio || 1;
        var ctx = cvs.getContext('2d');
        // 读 bg canvas 像素（物理像素），找到深绿条（分批条文字 #065f46 或淡绿底）
        // bg canvas 在 content script 内同源，可以直接 getImageData
        var img = ctx.getImageData(0,0,w,h);
        var d = img.data;
        // 先找"深绿条像素区"的垂直范围（在 canvas 内 y 坐标）
        var rowBar = new Int32Array(h);
        for (var y=0;y<h;y++){
          for (var x=0;x<w;x++){
            var i=(y*w+x)*4;
            var r=d[i],gg=d[i+1],b=d[i+2];
            var isBarText = r<30 && gg>60 && gg<110 && b<90;  // #065f46 深绿文字（分批条上的文字）
            // 注意：#10b981 成功格 (r=16,g=185,b=129) 不能被误判为条；这里严格只认深绿文字
            if (isBarText) rowBar[y]++;
          }
        }
        var barMin=-1, barMax=-1;
        for (var y=0;y<h;y++){ if(rowBar[y]>=6){ if(barMin<0)barMin=y; barMax=y; } }
        // cell 的逻辑像素大小：cvs.clientWidth/(dpr) ≈ CSS 宽度
        var cssW = cvs.clientWidth || (w/dpr);
        var cssH = cvs.clientHeight || (h/dpr);
        // 条下方第一格中心 = (padX + cellSize/2, barMax/dpr + cellSize/2) （CSS 坐标，相对 canvas 左上角）
        // padX ≈ 14，cellSize ≈ 16~18；逐格 X 从 14 起，按 (cellSize+3) 步进到第 0 列中心
        var PAD = 14, CGAP = 3;
        var cellSize = Math.max(10, Math.min(18, Math.floor((cssW - PAD*2 - 24*CGAP)/25)));
        var firstCellCenterX_css = PAD + cellSize/2;
        // barMax 是物理像素 y，换算 CSS
        var barMax_css = barMax / dpr;
        var hit_css_x = firstCellCenterX_css;
        var hit_css_y = barMax_css + cellSize/2 + 10; // 偏下一个格半，确保落在条下方第一格（避开条下方 gap）
        // 派发 mousemove 到主事件 canvas（悬停层）
        var ev = new MouseEvent('mousemove', {
          clientX: rect.left + hit_css_x,
          clientY: rect.top + hit_css_y,
          bubbles: true
        });
        hov.dispatchEvent(ev);
        // 读 tooltip
        var tip = sh.querySelector('.taskmgr-tip');
        // 再尝试扫一圈：如果没触发 tip（坐标仍略偏），在条下方 ± 40px 范围内逐像素微调，
        // 找 tip 文本里含 "req" 的首个位置
        var tipText = tip ? tip.innerText : '';
        if (!/req/.test(tipText)) {
          for (var dy=-20; dy<=80; dy+=2) {
            var ev2 = new MouseEvent('mousemove', { clientX: rect.left+hit_css_x, clientY: rect.top+hit_css_y+dy, bubbles: true });
            hov.dispatchEvent(ev2);
            tipText = tip ? tip.innerText : '';
            if (/req/.test(tipText)) break;
          }
        }
        return {
          canvasCss: { w: Math.round(cssW), h: Math.round(cssH) },
          dpr: dpr, cellSize,
          barInCanvas: { min_css: Math.round(barMin/dpr), max_css: Math.round(barMax/dpr) },
          hitCss: { x: Math.round(hit_css_x), y: Math.round(hit_css_y) },
          tipDisplay: tip ? tip.style.display : null,
          tipText: tipText
        };
      } catch (e) { return { err: String(e && e.stack || e) }; }
    })()
  `);

  // 再读一次 bg canvas 像素做"白缝"分析（canvas 内坐标，避免整个视口噪声）
  const gapCheck = await isoEval(`
    (function(){
      try {
        var sh = window.__CALB_PANEL_SHADOW__;
        var cvs = sh.querySelector('.taskmgr-canvas-bg');
        var w = cvs.width, h = cvs.height;
        var dpr = window.devicePixelRatio||1;
        var ctx = cvs.getContext('2d');
        var img = ctx.getImageData(0,0,w,h);
        var d = img.data;
        var isCell = function(r,gg,b){
          return (Math.abs(r-16)<40 && Math.abs(gg-185)<40 && Math.abs(b-129)<40)   // success #10b981
              || (r>200 && gg>140 && gg<240 && b<120)                              // running/retry 黄/橙
              || (Math.abs(r-226)<15 && Math.abs(gg-232)<15 && Math.abs(b-240)<15)  // pending #e2e8f0
              || (r>200 && gg<120 && b<120);                                       // failed 红
        };
        var isBar = function(r,gg,b){
          return r<30 && gg>60 && gg<110 && b<90;  // 只认深绿文字 #065f46
        };
        var rowCell=new Int32Array(h), rowBar=new Int32Array(h);
        for (var y=0;y<h;y++) for (var x=0;x<w;x++){
          var i=(y*w+x)*4;
          if (isCell(d[i],d[i+1],d[i+2])) rowCell[y]++;
          if (isBar(d[i],d[i+1],d[i+2]))  rowBar[y]++;
        }
        // 格带（bg canvas 上）
        var bandMin=-1, bandMax=-1;
        for (var y=0;y<h;y++){ if(rowCell[y]>=Math.floor(w/8)){ if(bandMin<0)bandMin=y; bandMax=y; } }
        var barMin=-1, barMax=-1;
        for (var y=0;y<h;y++){ if(rowBar[y]>=6){ if(barMin<0)barMin=y; barMax=y; } }
        // 白缝：在 [bandMin..barMin) 和 (barMax..bandMax] 区间内，连续"非格像素行"长度（物理像素）
        // 容差：允许少量 (gap*dpr) 像素的 rowCell 低值，>12px 物理像素算白缝
        function maxGap(y0,y1){
          var m=0, c=0;
          for (var y=y0;y<y1;y++){ if(rowCell[y]<5){c++;if(c>m)m=c;}else c=0; }
          return m;
        }
        return {
          w, h, dpr,
          band: { min: bandMin, max: bandMax },
          bar:  { min: barMin,  max: barMax },
          gapAbovePx: maxGap(bandMin, barMin),
          gapBelowPx: maxGap(barMax+1, bandMax+1)
        };
      } catch(e){ return { err: String(e && e.stack||e) }; }
    })()
  `);

  // 物理像素阈值 12px ≈ CSS 9px，比 gap(3px) 大、比一行 cell(18px) 小
  const gapTolPx = 12;
  const kC3 = 'C3 分批条上方无宽白缝（≤' + gapTolPx + 'px物理像素）';
  const kC4 = 'C4 分批条下方无宽白缝（≤' + gapTolPx + 'px物理像素，核心修复）';
  const checks = {
    'C1 bg canvas 上格带存在': !!(gapCheck.band && gapCheck.band.min >= 0 && gapCheck.band.max > gapCheck.band.min + 50),
    'C2 bg canvas 上分批条存在': !!(gapCheck.bar && gapCheck.bar.min >= 0),
    [kC3]: gapCheck.gapAbovePx <= gapTolPx,
    [kC4]: gapCheck.gapBelowPx <= gapTolPx,
    'C5 tooltip 在分批条下方第一格附近显示 req100': !!(probe.tipText && /req100\b/.test(probe.tipText))
  };
  const failed = Object.keys(checks).filter(k => !checks[k]);
  const report = { tag: TAG, probe, gapCheck, checks, allPassed: failed.length===0, failed };
  fs.writeFileSync(path.join(SHOT, `${TAG}_report.json`), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  console.log('\n===== 断言汇总[v5.6.7 对齐验证] =====');
  Object.keys(checks).forEach(k => console.log((checks[k]?'  ✅ ':'  ❌ ')+k));
  console.log('===== '+(report.allPassed?'全部通过':'失败：'+failed.join(' / '))+' =====');
  await browser.close();
  srv.close();
  if (!report.allPassed) process.exit(2);
})().catch(e=>{ console.error('ERR:', e && e.stack||e); process.exit(1); });
