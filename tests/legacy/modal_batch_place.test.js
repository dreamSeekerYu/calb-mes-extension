/**
 * modal_batch_place.test.js —— v5.6.5 分批导出分隔条「按批次归位」+ 文件名精简 行为级回归
 *
 * 与 v561_modal_grid.test.js（字符串断言）不同：本用例从 core/taskModal.js 源码中
 * **原样提取** computeBatchSlots / computeGroupSlots / shortBatchName 三个函数的真实
 * 函数体并实际执行，对返回的行位、条位、正文高度做数值断言，防止"只改了注释/写法"
 * 这类假修复。
 *
 * 用法：CALB_EXT_DIR=.../calb-mes-extension-v5.6.5 node modal_batch_place.test.js
 */
'use strict';
const fs = require('fs');
const path = require('path');

const EXT_DIR = process.env.CALB_EXT_DIR || path.resolve(__dirname, '../..');
const modalSrc = fs.readFileSync(path.join(EXT_DIR, 'core', 'taskModal.js'), 'utf8');

// ---- 从源码原样切出函数体，拼成可执行片段 ----
const s1 = modalSrc.split('function computeBatchSlots')[1].split('function computeGroupSlots')[0];
const s2 = modalSrc.split('function computeGroupSlots')[1].split('function shortBatchName')[0];
const s3 = modalSrc.split('function shortBatchName')[1].split('function buildViewFiles')[0];
if (!s1 || !s2 || !s3) throw new Error('源码提取失败：函数切分边界变动，请同步本用例');

const F = new Function(
  'function computeBatchSlots' + s1 +
  'function computeGroupSlots' + s2 +
  'function shortBatchName' + s3 +
  '\nreturn { computeBatchSlots: computeBatchSlots, computeGroupSlots: computeGroupSlots, shortBatchName: shortBatchName };'
)();
const { computeBatchSlots, computeGroupSlots, shortBatchName } = F;

let pass = 0, fail = 0;
const failures = [];
function check(cond, name, extra) {
  if (cond) { pass++; console.log('  ✅ ' + name); }
  else { fail++; failures.push(name); console.log('  ❌ ' + name + (extra ? '  → ' + extra : '')); }
}

const COLS = 25, GRID_TOP = 22, ROW_H = 21, BAR_H = 22;   // 与弹窗口径一致（cell=18 + gap=3）
function mkTasks(n) {
  const a = [];
  for (let i = 0; i < n; i++) a.push({ id: 'f_t' + i, state: 'success' });
  return a;
}

console.log('\n========== v5.6.5 分批分隔条归位 / 文件名精简 行为级回归 ==========');

// ---- 1. 单批：插在第 4 行（t99 所在行）之后 ----
{
  const tasks = mkTasks(300);
  const batches = [{ seq: 1, afterTaskId: 'f_t99', fileName: 'x.xlsx' }];
  const g = computeGroupSlots(tasks, batches, COLS, GRID_TOP, ROW_H, BAR_H);
  check(g.rows === 12, '1.1 300 格 / 25 列 = 12 行', 'rows=' + g.rows);
  check(g.rowTops[0] === GRID_TOP, '1.2 首行顶部 = 分组头高度', 'rowTops[0]=' + g.rowTops[0]);
  check(g.rowTops[3] === GRID_TOP + 3 * ROW_H, '1.3 第 4 行(y)按行距排布', 'rowTops[3]=' + g.rowTops[3]);
  check(g.barRects.length === 1, '1.4 只有 1 条分隔条');
  const barY = g.barRects[0].y;
  check(barY === g.rowTops[3] + ROW_H, '1.5 分隔条紧贴 t99 所在行（第 4 行）之后', 'barY=' + barY + ' 期望=' + (g.rowTops[3] + ROW_H));
  check(barY < g.rowTops[rows_or_default(g, 4)] || g.rowTops.length <= 4, '1.6 分隔条位于后续行之前（不是钉在末尾）', 'barY=' + barY);
  check(barY < g.rowTops[g.rowTops.length - 1], '1.7 分隔条在末行之前', 'barY=' + barY + ' 末行=' + g.rowTops[g.rowTops.length - 1]);
}

// ---- 2. 无 afterTaskId：兜底排在点阵末尾（向后兼容） ----
{
  const tasks = mkTasks(300);
  const batches = [{ seq: 1, fileName: 'x.xlsx' }];
  const g = computeGroupSlots(tasks, batches, COLS, GRID_TOP, ROW_H, BAR_H);
  const lastRowTop = g.rowTops[g.rowTops.length - 1];
  check(g.barRects.length === 1, '2.1 兜底条仍在（不丢条）');
  check(g.barRects[0].y === lastRowTop + ROW_H, '2.2 兜底条排在点阵末尾', 'barY=' + g.barRects[0].y + ' 期望=' + (lastRowTop + ROW_H));
}

// ---- 3. 未知 afterTaskId：同样兜底 ----
{
  const tasks = mkTasks(50);
  const g = computeGroupSlots(tasks, [{ seq: 1, afterTaskId: 'not-exist' }], COLS, GRID_TOP, ROW_H, BAR_H);
  check(g.barRects[0].y === GRID_TOP + 2 * ROW_H, '3.1 任务格不存在时兜底到末尾（50 格 = 2 行）', 'barY=' + g.barRects[0].y);
  const g2 = computeGroupSlots(tasks, [{ seq: 1, afterTaskId: null }], COLS, GRID_TOP, ROW_H, BAR_H);
  check(g2.barRects[0].y === GRID_TOP + 2 * ROW_H, '3.2 afterTaskId 为 null 时同样兜底到末尾');
}

// ---- 4. 多批按行归位、顺序稳定、互不重叠 ----
{
  const tasks = mkTasks(300);
  const batches = [
    { seq: 1, afterTaskId: 'f_t24' },   // 第 1 行末
    { seq: 2, afterTaskId: 'f_t99' },   // 第 4 行末
    { seq: 3, afterTaskId: 'f_t274' },  // 第 11 行（最后一行）末
  ];
  const g = computeGroupSlots(tasks, batches, COLS, GRID_TOP, ROW_H, BAR_H);
  check(g.barRects.length === 3, '4.1 三条都在');
  const ys = g.barRects.map(r => r.y);
  check(ys.every((y, i) => i === 0 || y > ys[i - 1]), '4.2 条位自上而下严格递增（无倒挂）', JSON.stringify(ys));
  check(g.barRects[0].y === g.rowTops[0] + ROW_H, '4.3 第 1 条紧跟第 1 行');
  check(g.barRects[1].y === g.barRects[0].y + BAR_H + ROW_H * 3, '4.4 第 2 条紧跟第 4 行（行 2/3/4 推后）', 'y=' + g.barRects[1].y);
  check(g.barRects.every(r => r.y < g.rowTops[g.rowTops.length - 1] + ROW_H), '4.5 第 3 条仍在点阵区内（末行之后）');
}

// ---- 5. 总高度与旧公式严格等价（行区 + 条区） ----
{
  let ok = true, detail = '';
  const rnd = (seed) => { let s = seed; return () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff; };
  const rand = rnd(20261102);
  for (let it = 0; it < 300; it++) {
    const n = 1 + Math.floor(rand() * 900);
    const bcnt = Math.floor(rand() * 6);
    const tasks = mkTasks(n);
    const batches = [];
    for (let k = 0; k < bcnt; k++) {
      const useTail = rand() < 0.25;
      batches.push({ seq: k + 1, afterTaskId: useTail ? null : ('f_t' + Math.floor(rand() * n)) });
    }
    const g = computeGroupSlots(tasks, batches, COLS, GRID_TOP, ROW_H, BAR_H);
    const rows = Math.max(1, Math.ceil(n / COLS));
    const expectH = rows * ROW_H + bcnt * BAR_H;
    if (g.bodyH !== expectH || g.rows !== rows || g.barRects.length !== bcnt) {
      ok = false; detail = `n=${n} b=${bcnt} rows=${g.rows}/${rows} h=${g.bodyH}/${expectH} bars=${g.barRects.length}/${bcnt}`; break;
    }
  }
  check(ok, '5.1 随机 300 组：正文高度 = 行区 + 条区（总布局高度不变）', detail);
  check(ok, '5.2 随机 300 组：分隔条数量守恒（不丢不重）');
}

// ---- 6. 空分组兜底一行 ----
{
  const g = computeGroupSlots([], [], COLS, GRID_TOP, ROW_H, BAR_H);
  check(g.rows === 1 && g.rowTops.length === 1 && g.barRects.length === 0, '6.1 空分组仍占一行', JSON.stringify(g));
  const g2 = computeGroupSlots([], [{ seq: 1, afterTaskId: null }], COLS, GRID_TOP, ROW_H, BAR_H);
  check(g2.barRects.length === 1 && g2.barRects[0].y === GRID_TOP, '6.2 无任务但有批次时，条落在分组头之后', 'y=' + g2.barRects[0].y);
}

// ---- 7. computeBatchSlots 分行正确 ----
{
  const tasks = mkTasks(60);
  const { byRow, tail } = computeBatchSlots(tasks, [{ seq: 1, afterTaskId: 'f_t50' }, { seq: 2, afterTaskId: 'f_t0' }, { seq: 3 }], COLS);
  check(byRow.get(2) && byRow.get(2).length === 1 && byRow.get(2)[0].seq === 1, '7.1 t50 → 第 3 行');
  check(byRow.get(0) && byRow.get(0)[0].seq === 2, '7.2 t0 → 第 1 行');
  check(tail.length === 1 && tail[0].seq === 3, '7.3 无 id 的批次进 tail');
}

// ---- 8. 文件名精简 ----
{
  const cases = [
    ['装配实际_原材料反向查询包码_2026-11-02_全量数据_第1批.xlsx', '原材料反向查询包码_全量数据'],
    ['装配实际_原材料反向查询包码_2026-11-02_只导物料名称_第12批.xlsx', '原材料反向查询包码_只导物料名称'],
    ['/var/tmp/装配实际_全量数据_第5批.xlsx', '全量数据'],
    ['装配实际_原材料反向查询包码_2026-11-02_对应关系.xlsx', '原材料反向查询包码_对应关系'],
    ['装配实际_' + 'A'.repeat(30) + '_第1批.xlsx', 'A'.repeat(19) + '…'],
    ['', '明细'],
  ];
  cases.forEach(([inp, exp], i) => {
    const got = shortBatchName(inp);
    check(got === exp, `8.${i + 1} 精简「${inp.slice(0, 34)}${inp.length > 34 ? '…' : ''}」`, `得到「${got}」期望「${exp}」`);
  });
  check(shortBatchName('装配实际_原材料反向查询包码_2026-11-02_全量数据_第1批.xlsx').length <= 20, '8.7 精简结果不超 20 字符');
}

function rows_or_default(g, i) { return g.rowTops[i] != null ? i : g.rowTops.length - 1; }

console.log(`\n========== 通过 ${pass} / 失败 ${fail} ==========`);
if (fail) { console.log('失败项：\n - ' + failures.join('\n - ')); process.exit(1); }
