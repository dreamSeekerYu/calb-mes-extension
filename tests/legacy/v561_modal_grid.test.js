/* v5.6.1 回归：25×20 网格、完成态可滚动、分批分隔条、日志静默、离屏截图同步 */
'use strict';
const fs = require('fs');
const path = require('path');
const EXT_DIR = process.env.CALB_EXT_DIR || path.resolve(__dirname, '../..');

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); console.log('  ✓', name); pass++; }
  catch(e) { console.log('  ✗', name, '→', e.message); fail++; }
}
function has(s, sub, msg) { if (!s.includes(sub)) throw new Error((msg||'missing')+': '+sub); }
function noMatch(s, re, msg) { if (re.test(s)) throw new Error((msg||'should not contain')+': '+re); }

console.log('\n========== v5.6.1 回归 ==========');

const cssSrc   = fs.readFileSync(path.join(EXT_DIR,'core/taskStyle.js'),'utf8');
const modalSrc = fs.readFileSync(path.join(EXT_DIR,'core/taskModal.js'),'utf8');
const opSrc    = fs.readFileSync(path.join(EXT_DIR,'core/taskOp.js'),'utf8');
const mgrSrc   = fs.readFileSync(path.join(EXT_DIR,'core/taskManager.js'),'utf8');
const apiSrc   = fs.readFileSync(path.join(EXT_DIR,'plugins/assembly-actual/core/api.js'),'utf8');
const runnerSrc= fs.readFileSync(path.join(EXT_DIR,'plugins/assembly-actual/core/runner.js'),'utf8');

// 为了分段断言，切出函数区段
const layoutSec  = modalSrc.split('function layoutAll')[1].split('function drawBgSections')[0];
const drawBgSec  = modalSrc.split('function drawBgSections')[1].split('function drawAnimCells')[0];
const onDoneSec  = modalSrc.split('function onDone(data)')[1].split('function onError')[0];
const resetSec   = modalSrc.split('function resetView')[1].split('function show')[0];
const expSec     = modalSrc.split('function exportScreenshot')[1].split('function drawCellExport')[0];

// === 1. 弹窗容器尺寸 ===
t('G1 modal max-width=620px / body-canvas min-height=520px / overflow-y:auto', () => {
  has(cssSrc, 'max-width:620px');
  has(cssSrc, 'min-height:520px');
  has(cssSrc, 'overflow-y:auto');
});

// === 2. 25 列网格 ===
t('G2 layoutAll COLS=25 且没有 COLS=20 残留', () => {
  has(layoutSec, 'const COLS = 25;');
  noMatch(layoutSec, /const\s+COLS\s*=\s*20/, 'layout COLS=20 残留');
});

t('G2b cellSize 范围 [10,18]、gap=3px，25 格一行可满铺', () => {
  has(layoutSec, 'Math.max(10, Math.min(18,');
  has(layoutSec, '(COLS - 1) * 3');
});

// === 3. onDone 冻结视图 + 保持滚动 ===
t('G3 onDone 构造 frozenView 并强制 wrap overflow-y=auto、未 display:none', () => {
  has(onDoneSec, 'frozenView = viewFiles.map');
  has(onDoneSec, "wrap.style.overflowY = 'auto'");
  noMatch(onDoneSec, /wrap\.style\.display\s*=\s*['"]none['"]/, 'wrap display:none');
});

t('G3b frozenView 在绘制路径被优先使用（避免完成后点阵被清空）', () => {
  // layoutAll 里用 renderList = frozenView || viewFiles，保证 onDone 后不依赖外部引用
  has(layoutSec, 'frozenView && frozenView.length ? frozenView : viewFiles');
});

// === 4. 分批导出分隔条 ===
t('G4 layout 按「批次归位」计算高度（行/条交替，总高与旧公式等价）', () => {
  has(modalSrc, 'const BATCH_BAR_H = 22;');
  has(layoutSec, 'computeGroupSlots(ftasks, batches, COLS');
  has(layoutSec, 'const h = GROUP_HEAD_H + slots.bodyH + GROUP_GAP;');
});

t('G4b drawBgSections 按 sec.barRects 绘制分隔条（插在该批最后任务格所在行之后）', () => {
  has(drawBgSec, '// ===== v5.6.5：分批导出分隔条');
  has(drawBgSec, 'const barRects = Array.isArray(sec.barRects) ? sec.barRects : [];');
  has(drawBgSec, 'drawBatchBar(ctx, padX, barY, cwReal, br.batch)');
  has(modalSrc, 'function drawBatchBar(');
  // 不再把分隔条一律钉死在点阵末尾
  noMatch(drawBgSec, /const gridBottom =/, 'drawBgSections 仍按 gridBottom 末尾定位');
});

t('G4c onBatchDone 记录 afterTaskId、改为整屏重绘、不强行拽回底部', () => {
  has(modalSrc, 'function onBatchDone(data)');
  has(modalSrc, 'vf.batches.push');
  has(modalSrc, 'afterTaskId: data.afterTaskId != null ? data.afterTaskId : null');
  has(modalSrc, 'dirty = true; dirtyGroups.clear();');
  const batchSec = modalSrc.split('function onBatchDone(data)')[1].split('function onDone(data)')[0];
  noMatch(batchSec, /wrap\.scrollTop\s*=\s*wrap\.scrollHeight;/, 'onBatchDone 中仍有强制滚底');
  has(modalSrc, 'api.onBatchDone = onBatchDone');
});

// === 5. 控制台日志静默 ===
t('G5 api.js 二次联查/一次查询成功不刷 console.log', () => {
  noMatch(apiSrc, /console\.log\([^\n]*二次联查.*成功/, 'api 二次联查成功 log');
  noMatch(apiSrc, /console\.log\([^\n]*查询成功，返回/, 'api 一次查询成功 log');
  // 但有内部桥接函数 _logAsm，写入内存日志
  has(apiSrc, 'window.__CALB_ASM_ADD_LOG__');
});

t('G5b runner.js 批量/阶段预估 log 静默，保留 warn/error/完成汇总', () => {
  [
    /console\.log\([^\n]*一阶段预估分片数/,
    /console\.log\([^\n]*二阶段 eoId 数/,
    /console\.log\([^\n]*导出成功（Worker 异步/,
    /console\.log\([^\n]*导出成功（同步降级/,
    /console\.log\([^\n]*原材料条码共/,
  ].forEach(re => noMatch(runnerSrc, re, 'runner 批量log残留'));
  has(runnerSrc, 'console.warn');
  has(runnerSrc, 'console.error');
  has(runnerSrc, '==================== [装配实际] 全部任务完成');
});

// === 6. 事件通道 ===
t('G6 taskOp.sendBatchDone / taskManager.dispatch batchDone / notifyModal onBatchDone', () => {
  has(opSrc, 'sendBatchDone: function');
  has(opSrc, 'OP.batchDone = OP.sendBatchDone');
  has(mgrSrc, "case 'batchDone'");
  has(mgrSrc, "notifyModal('onBatchDone'");
});

t('G6b runner.makeFlushWorker(fileId) 每批调 TASKOP.batchDone(fileId, {...})', () => {
  has(runnerSrc, 'makeFlushWorker(fileId)');
  has(runnerSrc, 'TASKOP.batchDone(fileId');
});

// === 7. 离屏截图同步 ===
t('G7 离屏截图宽度收窄 960（原 1080）、COLS=25', () => {
  has(expSec, 'const W = 960;');
  has(expSec, 'const COLS = 25;');
  noMatch(expSec, /const\s+W\s*=\s*1080/, '截图宽度 1080');
});

t('G7b 离屏截图绘制分批分隔条并按行归位', () => {
  has(expSec, 'const slots = vf._slots || computeGroupSlots(');
  has(expSec, 'drawBar(br.batch, grpTop + br.y)');
  has(expSec, 'batchLabel(b)');
});

// === 9. v5.6.5 专项：弹窗重开渲染 + 分批条归位 + 文件名精简 ===
t('G9 弹窗重开：show() 同步画布/视口并强制全量重绘（不再吞掉 fullBg 请求）', () => {
  has(modalSrc, 'function redrawAfterShow()');
  has(modalSrc, 'let pendingFullBg = false;');
  has(modalSrc, 'if (opts && opts.fullBg) pendingFullBg = true;');
  has(modalSrc, 'const useFull = pendingFullBg || dirty;');
  const showSec = modalSrc.split('function show()')[1].split('function redrawAfterShow')[0];
  has(showSec, 'redrawAfterShow();');
  const redrawSec = modalSrc.split('function redrawAfterShow()')[1].split('function hide()')[0];
  has(redrawSec, 'resizeCanvas()');
  has(redrawSec, 'updateViewport(true)');
  has(redrawSec, 'requestDraw({ fullBg: true })');
});

t('G9b 分批条归位：computeBatchSlots 按 afterTaskId 定位、找不到时兜底末尾', () => {
  has(modalSrc, 'function computeBatchSlots(ftasks, batches, cols)');
  has(modalSrc, 'function computeGroupSlots(ftasks, batches, cols, gridTopRel, rowH, barH)');
  const slotSec = modalSrc.split('function computeBatchSlots')[1].split('function computeGroupSlots')[0];
  has(slotSec, 'Math.floor(idx / cols)');
  has(slotSec, 'tail.push(b)');
});

t('G9c 分批条文件名精简：shortBatchName 去扩展名/前缀/日期戳/第N批并限长', () => {
  has(modalSrc, 'function shortBatchName(fileName)');
  const nameSec = modalSrc.split('function shortBatchName(fileName)')[1].split('function layoutAll')[0];
  has(nameSec, '装配实际[_\\-]');
  has(nameSec, '第\\s*\\d+\\s*批');
  has(nameSec, 's.slice(0, 19)');
});

// === 8. resetView 清快照 ===
t('G8 resetView 清空 frozenView，避免跨轮复用', () => {
  has(resetSec, 'frozenView = null;');
});

// === 9. buffer/replayBuf 支持 batch 事件（挂载前到达也不丢） ===
t('G9 replayBuf 支持 batch 事件缓冲', () => {
  const repSec = modalSrc.split('function replayBuf()')[1].split('function mountBtn')[0];
  has(repSec, 'buf.batch.forEach');
  has(repSec, 'buf.batch.length = 0');
});

console.log(`\n========== 通过 ${pass} / 失败 ${fail} ==========`);
process.exit(fail === 0 ? 0 : 1);
