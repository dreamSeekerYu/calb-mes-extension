/**
 * v563_modal_render.test.js —— v5.6.3 弹窗真实渲染回归（真实 Chrome + 真实 canvas）
 *
 * 在真实 Chrome 里注入真实源码模块（taskOp/taskManager/taskStyle/taskModal），
 * 走完整跨 world 事件链路驱动弹窗，读取 canvas 像素 + DOM 文案做断言。
 *
 * 三个场景（对应用户报告的三个问题）：
 *   A. 成功状态展示正确（v5.6.3：静态层与动画层共用 vf.tasks）
 *   B. 分批导出分隔条 + 换行（v5.6.1 分隔条 / v5.6.3 不回归）
 *   C. 任务结束后点阵仍可滚动（v5.6.1 frozenView）
 * 另附：副标题文案（v5.6.3 pluginId）、文件标题兜底（v5.6.3 name）、internal 过滤（v5.6.2）、首帧高度（v5.6.2）
 *
 * 用法：CALB_EXT_DIR=.../calb-mes-extension-v5.6.3 node v563_modal_render.test.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer-core');

const EXT = process.env.CALB_EXT_DIR
  || path.resolve(__dirname, '../..');
const SHOT_DIR = path.resolve(__dirname, '../_artifacts');
if (!fs.existsSync(SHOT_DIR)) fs.mkdirSync(SHOT_DIR, { recursive: true });

const MODULES = [
  'shared/scheduler.js',
  'config/base.js',
  'core/utils.js',
  'core/taskOp.js',
  'core/taskManager.js',
  'core/taskStyle.js',
  'core/taskModal.js',
];

let pass = 0, fail = 0;
function t(name, cond, info) {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; console.log('  ✗', name, info ? '→ ' + info : ''); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

// 页面内工具：读取弹窗布局参数并采样像素
const PAGE_HELPERS = `
window.__H = {
  sh: () => window.__CALB_PANEL_SHADOW__,
  modal: () => window.__CALB_PANEL_SHADOW__.querySelector('.taskmgr-modal'),
  wrap: () => window.__CALB_PANEL_SHADOW__.querySelector('.taskmgr-body-canvas'),
  cBg: () => window.__CALB_PANEL_SHADOW__.querySelector('.taskmgr-canvas-bg'),
  cAnim: () => window.__CALB_PANEL_SHADOW__.querySelector('.taskmgr-canvas-anim'),
  sub: () => window.__CALB_PANEL_SHADOW__.querySelector('.taskmgr-head .taskmgr-sub').textContent,
  // 布局参数与 layoutAll 保持一致
  layout: function() {
    var cw = this.cBg().clientWidth || 620;
    var PAD_X = 14, COLS = 25, ROW_GAP = 3, GROUP_HEAD_H = 22, BATCH_BAR_H = 22, GROUP_GAP = 8;
    var cellSize = Math.max(10, Math.min(18, Math.floor((cw - PAD_X*2 - (COLS-1)*3) / COLS)));
    return { cw: cw, PAD_X: PAD_X, COLS: COLS, ROW_GAP: ROW_GAP, GROUP_HEAD_H: GROUP_HEAD_H, BATCH_BAR_H: BATCH_BAR_H, cellSize: cellSize, rowH: cellSize + ROW_GAP };
  },
  // 采样第 fileIdx 个分组中第 i 个格子的中心像素（bg 层或 anim 层）
  px: function(fileIdx, i, layer) {
    var L = this.layout();
    var rowsBefore = 0; // 简化：调用方只对单分组/首分组采样
    var gridTop = 12 + this.sections()[0].headH + rowsBefore; // 占位，改用 sections
    var secs = this.sections();
    var sec = secs[fileIdx];
    var col = i % L.COLS, row = Math.floor(i / L.COLS);
    var x = L.PAD_X + col * (L.cellSize + L.ROW_GAP) + L.cellSize/2;
    var y = sec.gridTop + row * (L.cellSize + L.ROW_GAP) + L.cellSize/2;
    var c = layer === 'anim' ? this.cAnim() : this.cBg();
    var d = c.getContext('2d').getImageData(Math.round(x), Math.round(y), 1, 1).data;
    return { x: x, y: y, r: d[0], g: d[1], b: d[2], a: d[3] };
  },
  // 计算每个分组的 gridTop（按 layoutAll 公式，含 batches 占位）
  sections: function() {
    var L = this.layout();
    var list = window.__CALB_MODAL_DEBUG__ ? window.__CALB_MODAL_DEBUG__.viewFiles : null;
    // 无调试钩子时按 DOM 无法取 viewFiles，退回单分组假设（场景内分组数已知）
    return this._secs || [];
  },
  // 设置分组布局（由测试传入每个分组的 任务数 与 批次数）
  setSections: function(groups) {
    var L = this.layout();
    var secs = [], y = 12;
    groups.forEach(function(g) {
      var rows = Math.max(1, Math.ceil(g.tasks / L.COLS));
      var gridTop = y + L.GROUP_HEAD_H;
      secs.push({ y: y, gridTop: gridTop, headH: L.GROUP_HEAD_H, rows: rows, tasks: g.tasks, batches: g.batches || 0 });
      y += L.GROUP_HEAD_H + rows * (L.cellSize + L.ROW_GAP) + (g.batches || 0) * L.BATCH_BAR_H + 8;
    });
    this._secs = secs;
    return secs;
  },
  canvasH: function() { return this.cBg().style.height; },
  // 采样 raw 坐标像素
  pxAt: function(x, y, layer) {
    var c = layer === 'anim' ? this.cAnim() : this.cBg();
    var d = c.getContext('2d').getImageData(Math.round(x), Math.round(y), 1, 1).data;
    return { r: d[0], g: d[1], b: d[2], a: d[3] };
  }
};
`;

function isGreen(p) { return p.r >= 10 && p.r <= 30 && p.g >= 165 && p.g <= 200 && p.b >= 110 && p.b <= 145; }
function isGray(p) { return p.r >= 215 && p.r <= 235 && p.g >= 222 && p.g <= 240 && p.b >= 230 && p.b <= 248; }
function isOrange(p) { return p.a > 0 && p.r >= 220 && p.g >= 120 && p.g <= 215 && p.b <= 120; }
function isWhite(p) { return p.r >= 250 && p.g >= 250 && p.b >= 250; }

(async () => {
  console.log('\n========== v5.6.3 弹窗真实渲染回归 ==========');
  console.log('EXT =', EXT);

  const browser = await puppeteer.launch({
    executablePath: '/usr/bin/google-chrome',
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--window-size=1280,1000'],
    defaultViewport: { width: 1280, height: 1000, deviceScaleFactor: 1 },
  });
  const page = await browser.newPage();
  const pageErrors = [];
  page.on('pageerror', e => pageErrors.push(String(e.message)));
  page.on('console', m => { if (m.type() === 'error') pageErrors.push('[console.error] ' + m.text()); });

  await page.setContent(`<!DOCTYPE html><html><head><meta charset="utf-8"></head>
  <body style="margin:0;background:#eef1f5">
    <div id="calb-mes-panel-host"></div>
    <script>
      (function(){
        var host = document.getElementById('calb-mes-panel-host');
        var shadow = host.attachShadow({ mode: 'open' });
        shadow.innerHTML = '<style>' +
          '#panel{position:relative;width:700px;min-height:820px;background:#fff;}' +
          '.hd{height:56px;display:flex;align-items:center;justify-content:flex-end;padding:0 16px;background:#6366f1;}' +
          '.hd-right{display:flex;align-items:center;gap:8px;}</style>' +
          '<div class="hd"><div class="hd-right"><button class="close-btn">x</button></div></div>' +
          '<div id="panel"></div>';
        window.__CALB_PANEL_SHADOW__ = shadow;
      })();
    <\/script>
  </body></html>`);

  await page.evaluate(() => {
    window.chrome = {
      runtime: { getURL: p => p, sendMessage: () => {}, onMessage: { addListener() {} } },
      storage: { local: { get: (k, cb) => cb && cb({}), set: (d, cb) => cb && cb() } },
    };
    window.__CALB_MES_EXPORT_MODE__ = 'split';
    window.__CALB_MES_CPK_ENABLED__ = false;
    window.__CALB_MES_ASM_COMPACT__ = true;
  });

  for (const f of MODULES) {
    const src = fs.readFileSync(path.join(EXT, f), 'utf8');
    await page.addScriptTag({ content: src + '\n//# sourceURL=' + f });
  }
  await page.addScriptTag({ content: PAGE_HELPERS });
  await sleep(400);

  const ok0 = await page.evaluate(() => !!(window.CALB_MES_TASK_MODAL && window.CALB_MES_TASK_OP && window.CALB_MES_TASK));
  t('M0 模块加载完成', ok0);
  if (!ok0) { console.log(pageErrors.join('\n')); await browser.close(); process.exit(2); }

  // ============================================================
  // 源码一致性断言（v5.6.4 回归清理）
  // ============================================================
  console.log('\n---- 源码一致性（v5.6.4 清理） ----');
  const runnerSrc = fs.readFileSync(path.join(EXT, 'core/runner.js'), 'utf8');
  const modalSrc = fs.readFileSync(path.join(EXT, 'core/taskModal.js'), 'utf8');
  const baseSrc = fs.readFileSync(path.join(EXT, 'config/base.js'), 'utf8');
  t('S1 core/runner.js 不再设置 d.internal=true（v5.6.4 回退误诊过滤）', !/d\.internal\s*=\s*true/.test(runnerSrc));
  // v5.6.35：改为「两套闸门取值一致性」断言，不再写死具体数值，
  // 避免参数每次调优（如 v5.6.20/5.6.21 的 4→3、80→150）就要改测试。
  const numOf = (src, re) => { const m = src.match(re); return m ? Number(m[1]) : NaN; };
  const cfgMaxPerEp = numOf(baseSrc, /MAX_PER_ENDPOINT:\s*(\d+)/);
  const runMaxPerEp = numOf(runnerSrc, /CONFIG\.MAX_PER_ENDPOINT\)\s*\|\|\s*(\d+)/);
  t('S2 runner 兜底 MAX_PER_ENDPOINT 与 config 对齐', runMaxPerEp === cfgMaxPerEp, `runner=${runMaxPerEp} config=${cfgMaxPerEp}`);
  const cfgStagger = numOf(baseSrc, /LAUNCH_STAGGER_MS:\s*(\d+)/);
  const runStagger = numOf(runnerSrc, /LAUNCH_STAGGER_MS\s*!=\s*null\)\s*\?\s*CONFIG\.LAUNCH_STAGGER_MS\s*:\s*(\d+)/);
  t('S3 runner 兜底 LAUNCH_STAGGER_MS 与 config 对齐', runStagger === cfgStagger, `runner=${runStagger} config=${cfgStagger}`);
  t('S4 config/base.js 关键参数在合理范围（端点并发 1~8、错峰 50~1000ms）',
    cfgMaxPerEp >= 1 && cfgMaxPerEp <= 8 && cfgStagger >= 50 && cfgStagger <= 1000, `MAX_PER_ENDPOINT=${cfgMaxPerEp} LAUNCH_STAGGER_MS=${cfgStagger}`);
  t('S5 core/taskModal.js 无死变量 const f = vf._origF', !/const\s+f\s*=\s*vf\._origF\s*\|\|\s*\{\}/.test(modalSrc));
  t('S6 runner.js 与 config 两处闸门同时存在（防单边改动）',
    /MAX_PER_ENDPOINT:\s*\d+/.test(baseSrc) && /CONFIG\.MAX_PER_ENDPOINT\)\s*\|\|\s*\d+/.test(runnerSrc));

  // ============================================================
  // 场景 A：成功状态展示正确 + 副标题 + 标题兜底 + 首帧高度
  // ============================================================
  console.log('\n---- 场景 A：成功状态展示 / 副标题 / 标题兜底 ----');
  await page.evaluate(() => {
    const OP = window.CALB_MES_TASK_OP;
    const files = [
      { id: 'f_a', name: '原材料反向查询包码（一层联查）', codes: [], models: [],
        tasks: Array.from({ length: 50 }, (_, i) => ({ id: 'a_' + i, kind: 'assemblyDl', label: '任务' + i, meta: {} })) },
      { id: 'f_b', title: '二层联查（显式 title）',
        tasks: Array.from({ length: 30 }, (_, i) => ({ id: 'b_' + i, kind: 'assemblyDl', label: '任务' + i, meta: {} })) },
      { id: 'f_hidden', name: '内部任务（应被过滤）', internal: true,
        tasks: Array.from({ length: 5 }, (_, i) => ({ id: 'h_' + i, kind: 'virtualBinding', label: '绑定' + i, meta: {} })) },
    ];
    OP.plan({ mode: 'code', isManual: false, cpkEnabled: false, codeCount: 19, pluginId: 'assembly-actual', files });
  });
  await sleep(120);

  // 首帧高度断言（v5.6.2：不应为 40px）
  const h0 = await page.evaluate(() => window.__H.canvasH());
  t('A0 首帧 canvas 高度非 40px（v5.6.2 resizeCanvas 修复）', h0 !== '40px' && parseInt(h0) >= 100, 'h=' + h0);

  // 推进状态：a_0..a_44 成功，a_45..a_49 进行中（涉及两行）
  await page.evaluate(() => {
    const OP = window.CALB_MES_TASK_OP;
    for (let i = 0; i < 50; i++) OP.start('a_' + i);
  });
  await sleep(60);
  await page.evaluate(() => {
    const OP = window.CALB_MES_TASK_OP;
    for (let i = 0; i < 45; i++) OP.succeed('a_' + i, { rows: 100 });
  });
  await sleep(200);

  const sub = await page.evaluate(() => window.__H.sub());
  t('A1 副标题为装配实际专属文案（v5.6.3 pluginId）', sub.includes('装配实际'), 'sub=' + JSON.stringify(sub));
  t('A1b 副标题不再出现「电池包条码+采集项」', !sub.includes('电池包条码+采集项'), 'sub=' + JSON.stringify(sub));

  // 文件标题兜底 + internal 标记（读 snapshot，渲染层据此过滤卡片）
  const snapInfo = await page.evaluate(() => {
    const s = window.CALB_MES_TASK.snapshot();
    return {
      titles: s.files.map(f => f.title),
      internal: s.files.map(f => !!f.internal),
      total: s.total,
      taskTotal: Object.keys({}).length,
    };
  });
  console.log('    snapshot titles=', JSON.stringify(snapInfo.titles), ' internal=', JSON.stringify(snapInfo.internal), ' total=', snapInfo.total);
  t('A2 文件标题兜底：传 name 的文件标题非「未命名文件」（v5.6.3）',
    snapInfo.titles[0] === '原材料反向查询包码（一层联查）', JSON.stringify(snapInfo.titles));
  t('A2b 显式 title 的文件标题保持不变（不回归）',
    snapInfo.titles[1] === '二层联查（显式 title）', JSON.stringify(snapInfo.titles));
  t('A2c internal 文件被正确标记（渲染层据此过滤卡片）',
    snapInfo.internal[0] === false && snapInfo.internal[1] === false && snapInfo.internal[2] === true, JSON.stringify(snapInfo.internal));

  // 布局：单页 cw
  const L = await page.evaluate(() => window.__H.layout());
  console.log('    layout:', JSON.stringify(L));
  await page.evaluate((g) => window.__H.setSections(g), [
    { tasks: 50 }, { tasks: 30 }, { tasks: 5 },
  ]);
  const g = await page.evaluate((i) => window.__H.px(0, i, 'bg'), 0);
  const g9 = await page.evaluate((i) => window.__H.px(0, i, 'bg'), 9);
  const g24 = await page.evaluate((i) => window.__H.px(0, i, 'bg'), 24);
  const g25 = await page.evaluate((i) => window.__H.px(0, i, 'bg'), 25);
  const g44 = await page.evaluate((i) => window.__H.px(0, i, 'bg'), 44);
  const g45bg = await page.evaluate((i) => window.__H.px(0, i, 'bg'), 45);
  const g45anim = await page.evaluate((i) => window.__H.px(0, i, 'anim'), 45);
  console.log('    px(0)=', JSON.stringify(g), ' px(9)=', JSON.stringify(g9));
  console.log('    px(24)=', JSON.stringify(g24), ' px(25)=', JSON.stringify(g25));
  console.log('    px(44)=', JSON.stringify(g44), ' px(45,bg)=', JSON.stringify(g45bg), ' px(45,anim)=', JSON.stringify(g45anim));
  t('A3 静态层第 0 格为成功绿', isGreen(g), JSON.stringify(g));
  t('A4 静态层第 9 格为成功绿', isGreen(g9), JSON.stringify(g9));
  t('A5 静态层第 24 格（第一行末）为成功绿', isGreen(g24), JSON.stringify(g24));
  t('A6 静态层第 25 格（第二行首）为成功绿', isGreen(g25), JSON.stringify(g25));
  t('A7 静态层第 44 格为成功绿', isGreen(g44), JSON.stringify(g44));
  t('A8 静态层第 45 格（running）不绘制（透明，交由动画层）', g45bg.a === 0 || isGray(g45bg), JSON.stringify(g45bg));
  t('A9 动画层第 45 格为进行中橙', isOrange(g45anim), JSON.stringify(g45anim));

  await page.screenshot({ path: path.join(SHOT_DIR, 'v563_A_状态展示.png'), fullPage: false });

  // ============================================================
  // 场景 B：分批导出分隔条 + 换行（高度）
  // ============================================================
  console.log('\n---- 场景 B：分批导出分隔条 ----');
  await page.evaluate(() => {
    const OP = window.CALB_MES_TASK_OP;
    OP.plan({ mode: 'code', isManual: false, cpkEnabled: false, codeCount: 3, pluginId: 'assembly-actual',
      files: [{ id: 'f_c', name: '大批量导出文件', tasks: Array.from({ length: 40 }, (_, i) => ({ id: 'c_' + i, kind: 'assemblyDl', meta: {} })) }] });
  });
  await sleep(120);
  await page.evaluate(() => { const OP = window.CALB_MES_TASK_OP; for (let i = 0; i < 40; i++) OP.succeed('c_' + i, { rows: 5000 }); });
  await sleep(150);
  const hBefore = parseFloat(await page.evaluate(() => window.__H.canvasH()));
  const L2 = await page.evaluate(() => { window.__H.setSections([{ tasks: 40, batches: 0 }]); return window.__H.layout(); });
  // 模拟 3 批完成
  await page.evaluate(() => {
    const OP = window.CALB_MES_TASK_OP;
    OP.fileExporting('f_c');
    OP.batchDone('f_c', { seq: 1, fileName: '原材料反向查询包码_第1批.xlsx', rows: 100000 });
    OP.batchDone('f_c', { seq: 2, fileName: '原材料反向查询包码_第2批.xlsx', rows: 100000 });
    OP.batchDone('f_c', { seq: 3, fileName: '原材料反向查询包码_第3批.xlsx', rows: 100000 });
  });
  await sleep(200);
  const hAfter = parseFloat(await page.evaluate(() => window.__H.canvasH()));
  console.log('    hBefore=', hBefore, ' hAfter=', hAfter, ' diff=', hAfter - hBefore);
  t('B1 每个批次分隔条增加 BATCH_BAR_H=22px 高度（3 批 → +66）', Math.abs((hAfter - hBefore) - 66) <= 2, 'diff=' + (hAfter - hBefore));

  // 分隔条像素：需要知道第一个分组在 batches>0 时 gridBottom 位置
  await page.evaluate(() => { window.__H.setSections([{ tasks: 40, batches: 3 }]); return null; });
  const secB = await page.evaluate(() => window.__H.sections()[0]);
  const gridBottom = secB.gridTop + secB.rows * (L2.cellSize + L2.ROW_GAP) - L2.ROW_GAP;
  const barPx = await page.evaluate((pt) => window.__H.pxAt(pt.x, pt.y, 'bg'), { x: 30, y: gridBottom + 4 + 11 });
  const whitePx = await page.evaluate((pt) => window.__H.pxAt(pt.x, pt.y, 'bg'), { x: 30, y: gridBottom - 30 });
  console.log('    barPx=', JSON.stringify(barPx), ' whitePx(对照组)=', JSON.stringify(whitePx));
  t('B2 分隔条区域非纯白（存在淡绿底色条）', !isWhite(barPx), JSON.stringify(barPx));

  await page.screenshot({ path: path.join(SHOT_DIR, 'v563_B_分批分隔.png'), fullPage: false });

  // ============================================================
  // 场景 C：任务结束后点阵仍可滚动（frozenView）
  // ============================================================
  console.log('\n---- 场景 C：onDone 后仍可滚动 ----');
  await page.evaluate(() => {
    const snap = window.CALB_MES_TASK.snapshot();
    window.CALB_MES_TASK_MODAL.onDone(snap || { files: [] });
  });
  await sleep(200);
  const wrapInfo = await page.evaluate(() => {
    const w = window.__H.wrap();
    const c = window.__H.cBg();
    return { overflowY: w.style.overflowY, display: w.style.display, clientH: w.clientHeight, canvasH: c.style.height, drawn: (function () {
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      let n = 0; for (let i = 3; i < d.length; i += 4) { if (d[i] > 0) n++; }
      return n;
    })() };
  });
  console.log('    wrap:', JSON.stringify(wrapInfo));
  t('C1 onDone 后 wrap.overflowY = auto', wrapInfo.overflowY === 'auto', wrapInfo.overflowY);
  t('C2 onDone 后 wrap 未 display:none', wrapInfo.display !== 'none', wrapInfo.display);
  t('C3 onDone 后 wrap 有可见高度', wrapInfo.clientH > 100, 'clientH=' + wrapInfo.clientH);
  t('C4 onDone 后点阵仍有绘制内容（未被清空）', wrapInfo.drawn > 1000, 'drawnPx=' + wrapInfo.drawn);

  await page.screenshot({ path: path.join(SHOT_DIR, 'v563_C_完成后滚动.png'), fullPage: false });

  // ============================================================
  // 场景 D：绑定文件重新渲染为卡片（v5.6.4 回退 internal 后统计与可见一致）
  // ============================================================
  console.log('\n---- 场景 D：绑定文件重新渲染 ----');
  await page.evaluate(() => {
    const OP = window.CALB_MES_TASK_OP;
    OP.plan({ mode: 'code', isManual: false, cpkEnabled: false, codeCount: 20, pluginId: '',
      files: [
        { id: 'f_bind', title: '0-虚拟码绑定', tasks: [{ id: 'vb_0', kind: 'virtualBinding', meta: {} }] },
        { id: 'f_main', name: '主查询文件', tasks: Array.from({ length: 20 }, (_, i) => ({ id: 'm_' + i, kind: 'measure', meta: {} })) },
      ] });
  });
  await sleep(150);
  const dInfo = await page.evaluate(() => {
    const s = window.CALB_MES_TASK.snapshot();
    return { internal: s.files.map(f => !!f.internal), titles: s.files.map(f => f.title), total: s.total, canvasH: window.__H.canvasH() };
  });
  console.log('    D:', JSON.stringify(dInfo));
  t('D1 绑定文件未被标记 internal（可渲染）', dInfo.internal[0] === false, JSON.stringify(dInfo.internal));
  t('D2 绑定文件标题为其自身 title（非未命名文件）', dInfo.titles[0] === '0-虚拟码绑定', JSON.stringify(dInfo.titles));
  t('D3 统计总数 = 全部可见任务数（1+20=21，口径一致）', dInfo.total === 21, 'total=' + dInfo.total);
  t('D4 两个分组均渲染（canvas 高度含两段，> 100px）', parseInt(dInfo.canvasH) > 100, 'canvasH=' + dInfo.canvasH);

  await browser.close();
  console.log(`\n========== 通过 ${pass} / 失败 ${fail} ==========`);
  if (pageErrors.length) console.log('页面错误（前 10 条）：\n' + pageErrors.slice(0, 10).join('\n'));
  process.exit(fail === 0 ? 0 : 1);
})().catch(e => { console.error('FATAL', e); process.exit(2); });
