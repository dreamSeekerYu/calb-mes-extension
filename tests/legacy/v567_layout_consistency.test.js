// v5.6.7 布局一致性单元测试：纯 Node 运行。
// 直接从 calb-mes-extension-v5.6.6/core/taskModal.js 复制三个核心函数的真实源码
// （computeBatchSlots / computeGroupSlots / shortBatchName / BATCH_BAR_H），
// 验证数学不变量：
//   1) 行/条 Y 方向严格连续（不重叠、不留缝）
//   2) 分批条正确插在 afterTaskId 所在行之后
//   3) locateCell（v5.6.7 新写的权威命中函数）在分批条上下命中正确
//   4) 分批条像素区 / gap 像素区 不被误判为格

const BATCH_BAR_H = 22;

function computeBatchSlots(ftasks, batches, cols) {
  const byRow = new Map();
  const tail = [];
  const indexOf = new Map();
  for (let i = 0; i < (ftasks ? ftasks.length : 0); i++) {
    const id = ftasks[i] && ftasks[i].id;
    if (id != null) indexOf.set(String(id), i);
  }
  (batches || []).forEach(b => {
    if (!b) return;
    let idx = -1;
    if (b.afterTaskId != null && indexOf.has(String(b.afterTaskId))) idx = indexOf.get(String(b.afterTaskId));
    if (idx < 0) { tail.push(b); return; }
    const r = Math.floor(idx / cols);
    if (!byRow.has(r)) byRow.set(r, []);
    byRow.get(r).push(b);
  });
  return { byRow: byRow, tail: tail };
}

function computeGroupSlots(ftasks, batches, cols, gridTopRel, rowH, barH) {
  const tlen = (ftasks ? ftasks.length : 0) | 0;
  const barCount = (batches ? batches.length : 0) | 0;
  let rows = Math.max(0, Math.ceil(tlen / cols));
  if (rows === 0 && barCount === 0) rows = 1;
  const slots = computeBatchSlots(ftasks, batches, cols);
  const rowTops = [];
  const barRects = [];
  let cur = gridTopRel;
  for (let r = 0; r < rows; r++) {
    rowTops.push(cur);
    cur += rowH;
    const bs = slots.byRow.get(r);
    if (bs) bs.forEach(b => { barRects.push({ batch: b, y: cur }); cur += barH; });
  }
  slots.tail.forEach(b => { barRects.push({ batch: b, y: cur }); cur += barH; });
  return { rows: rows, rowTops: rowTops, barRects: barRects, bodyH: cur - gridTopRel };
}

function shortBatchName(fileName) {
  let s = String(fileName == null ? '' : fileName).replace(/^.*[\\/]/, '').replace(/\.(xlsx|xls|csv|zip)$/i, '');
  s = s.replace(/^装配实际[_\-]/, '');
  s = s.replace(/[_\-]?\d{4}[-_]\d{1,2}[-_]\d{1,2}([ _-]\d{2,6})?/g, '');
  s = s.replace(/[_\-]?第\s*\d+\s*批$/g, '');
  s = s.replace(/[ _-]{2,}/g, '_').replace(/^[ _-]+|[ _-]+$/g, '');
  if (!s) s = '明细';
  if (s.length > 20) s = s.slice(0, 19) + '…';
  return s;
}

// v5.6.7：权威命中函数（与 taskModal.js 完全同构）；relX/relY 均为相对分组原点的坐标。
// ⚠️ 注意：sec.padX 已经在调用方（hitTest）做过 mx-padX 处理；relX 是网格区内 X。
function locateCell(sec, relX, relY) {
  if (relX < 0) return null;
  const { COLS, cellSize, rowH, rowTops, vf } = sec;
  const ftasks = vf && vf.tasks ? vf.tasks : [];
  let r = -1;
  for (let i = 0; i < rowTops.length; i++) {
    const top = rowTops[i];
    if (relY < top) break;
    if (relY < top + cellSize) { r = i; break; }
  }
  if (r < 0) return null;
  const gap = rowH - cellSize;
  const c = Math.floor(relX / (cellSize + gap));
  if (c < 0 || c >= COLS) return null;
  const idx = r * COLS + c;
  if (idx >= ftasks.length) return null;
  const cellX = c * (cellSize + gap);
  if (relX < cellX - 1 || relX > cellX + cellSize + 1) return null;
  return { r, c, idx, cellTop: rowTops[r], cellX };
}

const COLS = 25;
const cellSize = 18;
const ROW_GAP = 3;
const rowH = cellSize + ROW_GAP;
const GRID_TOP_REL = 22;

function makeTasks(n) { return Array.from({ length: n }, (_, i) => ({ id: 't' + i })); }

let pass = 0, fail = 0;
function assert(cond, msg) {
  if (cond) { pass++; console.log('  ✅', msg); }
  else { fail++; console.log('  ❌', msg); }
}

// === A: 无分批条 ===
console.log('\n[A] 无分批条：等距平铺');
{
  const tasks = makeTasks(80);
  const s = computeGroupSlots(tasks, [], COLS, GRID_TOP_REL, rowH, BATCH_BAR_H);
  assert(s.rows === 4, '总行数 = 4');
  assert(s.barRects.length === 0, '0 条分隔条');
  assert(s.bodyH === 4*rowH, 'bodyH = 4 行行高之和 = 84（从分组头底部起算）')
  for (let r=0;r<4;r++) assert(s.rowTops[r] === GRID_TOP_REL + r*rowH, `行${r} top 正确`);
}

// === B: 单批次插在第2行末尾（afterTaskId=t49）===
console.log('\n[B] 单批次在第2行末尾：条插在行2下方，行3/4整体下移一个条高');
{
  const tasks = makeTasks(80);
  const s = computeGroupSlots(tasks, [{seq:1, afterTaskId:'t49', rows:100240}], COLS, GRID_TOP_REL, rowH, BATCH_BAR_H);
  assert(s.rows === 4, '总行数 = 4');
  assert(s.barRects.length === 1, '1 条分隔条');
  assert(s.barRects[0].y === GRID_TOP_REL + 2*rowH, '条 y = 22 + 2*21 = 64');
  for (let r=0;r<2;r++) assert(s.rowTops[r] === GRID_TOP_REL + r*rowH, `行${r} 未下移`);
  for (let r=2;r<4;r++) assert(s.rowTops[r] === GRID_TOP_REL + r*rowH + BATCH_BAR_H, `行${r} 下移条高`);
  // 连续性：行占用 [rowTops[r], rowTops[r]+rowH)（含 cell+gap），紧随其后若有 bar 则
  // bar 占 [rowTops[r]+rowH, rowTops[r]+rowH+BATCH_BAR_H)；必须严格连续到 gridTop+bodyH。
  let cursor = GRID_TOP_REL;
  let bi = 0;
  // 把 barRects 按 y 排序（computeGroupSlots 已经是按行递增顺序追加，但保险起见再排一次）
  const bars = [...s.barRects].sort((a,b)=>a.y-b.y);
  for (let r=0;r<s.rows;r++) {
    assert(s.rowTops[r] === cursor, `行${r} 起点连续 (expect ${cursor}, got ${s.rowTops[r]})`);
    cursor = s.rowTops[r] + rowH;                             // 行（cell+gap）占用完毕
    while (bi < bars.length && bars[bi].y === cursor) {      // 紧跟本行的 bar
      cursor = bars[bi].y + BATCH_BAR_H;
      bi++;
    }
  }
  while (bi < bars.length) {                                  // 尾批条（无 afterTaskId 兜底）
    assert(bars[bi].y === cursor, `尾批条起点连续 (expect ${cursor}, got ${bars[bi].y})`);
    cursor = bars[bi].y + BATCH_BAR_H;
    bi++;
  }
  assert(cursor === GRID_TOP_REL + s.bodyH, `终点 = gridTop+bodyH (expect ${GRID_TOP_REL+s.bodyH}, got ${cursor})`);
}

// === C: 每批一行，共4批 ===
console.log('\n[C] 4 批次（每25格一批）：每行后都有一条');
{
  const tasks = makeTasks(100);
  const s = computeGroupSlots(tasks, [
    {seq:1, afterTaskId:'t24'}, {seq:2, afterTaskId:'t49'},
    {seq:3, afterTaskId:'t74'}, {seq:4, afterTaskId:'t99'}
  ], COLS, GRID_TOP_REL, rowH, BATCH_BAR_H);
  assert(s.barRects.length === 4, '4 条分隔条');
  for (let r=0;r<4;r++) {
    assert(s.rowTops[r] === GRID_TOP_REL + r*rowH + r*BATCH_BAR_H, `行${r} top = 22+${r}*21+${r}*22`);
    assert(s.barRects[r].y === s.rowTops[r] + rowH, `条${r+1}紧随行${r}后`);
  }
  assert(s.bodyH === 4*rowH + 4*BATCH_BAR_H, '总高 = 4行 + 4条（从分组头底部起算）')
}

// === D: locateCell 命中 ===
console.log('\n[D] locateCell 命中正确性（分批条下方不再错位）');
{
  const tasks = makeTasks(80);
  const s = computeGroupSlots(tasks, [{seq:1, afterTaskId:'t49'}], COLS, GRID_TOP_REL, rowH, BATCH_BAR_H);
  const sec = { COLS, cellSize, rowH, rowTops: s.rowTops, barRects: s.barRects, vf: { tasks } };
  let miss = 0;
  for (let r=0;r<s.rows;r++) for (let c=0;c<COLS;c++) {
    const idx = r*COLS+c; if (idx>=tasks.length) break;
    const gx = c*rowH + cellSize/2;
    const gy = s.rowTops[r] + cellSize/2;
    const h = locateCell(sec, gx, gy);
    if (!h || h.idx !== idx) miss++;
  }
  assert(miss === 0, `80格中心像素全命中（miss=${miss}）`);
  // 关键：分批条下方第一格 idx=50 必须命中（v5.6.6 之前因整除错位会指到 idx=25）
  const h50 = locateCell(sec, cellSize/2, s.rowTops[2] + cellSize/2);
  assert(h50 && h50.idx === 50, `分批条正下方第一格(idx=50)正确命中 (hit=${h50&&h50.idx})`);
  // 分批条区不命中
  const barMid = s.barRects[0].y + BATCH_BAR_H/2;
  assert(locateCell(sec, cellSize, barMid) === null, '分批条中部像素不命中格');
  // gap 区（第1行与第2行之间）不命中
  const gapMid = s.rowTops[0] + cellSize + 1;
  assert(locateCell(sec, cellSize, gapMid) === null, 'cell间隙(gap)不命中格');
  // 超出右边界不命中
  assert(locateCell(sec, COLS*rowH + 2, s.rowTops[0]) === null, '右边界外不命中');
}

// === E: 兜底批次 ===
console.log('\n[E] 无 afterTaskId 的兜底批次落在末尾');
{
  const tasks = makeTasks(30);
  const s = computeGroupSlots(tasks, [{seq:1, fileName:'尾批'}], COLS, GRID_TOP_REL, rowH, BATCH_BAR_H);
  assert(s.barRects.length === 1, '1 条');
  assert(s.barRects[0].y === GRID_TOP_REL + 2*rowH, '条在 2 行点阵末尾');
  const sec = { COLS, cellSize, rowH, rowTops: s.rowTops, barRects: s.barRects, vf: { tasks } };
  let miss = 0;
  for (let r=0;r<s.rows;r++) for (let c=0;c<COLS;c++) {
    const idx=r*COLS+c; if (idx>=tasks.length) break;
    const h=locateCell(sec, c*rowH+cellSize/2, s.rowTops[r]+cellSize/2);
    if (!h||h.idx!==idx) miss++;
  }
  assert(miss===0, '30 格全命中');
}

// === F: shortBatchName 精简 ===
console.log('\n[F] shortBatchName 精简');
{
  const cases = [
    ['装配实际_原材料反向查询包码_2026-11-02_全量数据_第1批.xlsx', '原材料反向查询包码_全量数据'],
    ['dir/sub/装配实际_原材料反向查询包码_2026-11-02_全量数据_第2批.csv', '原材料反向查询包码_全量数据'],
  ];
  cases.forEach(([inp, exp]) => {
    const out = shortBatchName(inp);
    assert(out === exp, `精简 "${inp}" → "${out}"（期望 "${exp}"）`);
    assert(out.length <= 20, `长度≤20（${out.length}）`);
  });
}

console.log(`\n=== 结果：${pass} passed, ${fail} failed ===`);
process.exit(fail===0?0:1);
