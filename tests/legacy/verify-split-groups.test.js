/* ================================================================
 * verify-split-groups.test.js —— split / merge 模式的「文件规划」分组校验
 *
 * 【改造说明（对齐 v5.6.34）】
 * 早期版本校验的是 runner 内部的 buildTaskPlan + g_2 / gs_2_* 分组模型
 * （v3/v4 的「主分组 + 型号子分组」）。该模型在 v4.0 的「文件驱动」改造中
 * 已被 core/planner.js 的 FileUnit 取代：不再有 g_/gs_ 分组，而是直接产出
 * 「一个测点原型 = 一个文件」。
 *   - split：一个 (fileId, model) = 一个文件（同组多采集编码合并在该文件内）
 *   - merge：一个 fileId = 一个文件（跨型号合并）
 * 因此本用例改为直接校验 planner.buildPlan 的输出（这才是当前真正决定
 * 「生成几份文件、每份文件有哪些格」的地方）。
 * ================================================================ */
'use strict';
const vm = require('vm');
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const extDir = path.resolve(__dirname, '../..');

// ---- 最小运行环境：planner 是纯函数模块，只依赖 window / CONFIG / utils ----
const sandbox = {
  console,
  window: {},
  setTimeout, clearTimeout, setInterval, clearInterval,
  Date, Math, JSON, Object, Array, Number, String, Boolean,
  Promise, Error, Symbol, Map, Set, RegExp,
};
sandbox.global = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(extDir, 'core/planner.js'), 'utf8'), sandbox);
const PLANNER = sandbox.window.CALB_MES_PLANNER;
assert.ok(PLANNER && typeof PLANNER.buildPlan === 'function', 'planner.buildPlan 应可用');

// 与 core/utils.js buildFileBase 一致的最小桩：split 且非 MANUAL 时追加型号段；
// 名称与编号重复时去掉重复前缀。
const utils = {
  formatDateTime: (t) => String(t || ''),
  sliceArray: (arr, n) => {
    const size = Math.max(1, parseInt(n, 10) || 1);
    const out = [];
    for (let i = 0; i < (arr || []).length; i += size) out.push(arr.slice(i, i + size));
    return out;
  },
  buildFileName: (point, tag, mode) => {
    const fid = String(point.fileNameId == null ? '' : point.fileNameId).trim() || '未命名';
    const segs = [fid];
    const m = point.model == null ? '' : String(point.model);
    if (mode === 'split' && m && m !== 'MANUAL') segs.push(m);
    let n = String(point.name || '').trim();
    if (n && n.indexOf(fid + '-') === 0) n = n.slice(fid.length + 1);
    segs.push(n || '未命名');
    return segs.join('-') + '.xlsx';
  },
};
const CONFIG = { QUERY_CHUNK_SIZE: 200, VIRTUAL_CHUNK_SIZE: 500, VIRTUAL_SAMPLE_RATIO: 10 };

// 一个编号 2 的测点，涉及 6 个型号，每个型号 1 个采集编码
const MODELS = ['5500', '5510', '5520', '5800', '5810', 'A0M1W'];
const CODES = MODELS.map((m, i) => ({ code: 'C' + m, id: 'ID_' + m, _model: m, model: m }));
const TIME_SLICES = Array.from({ length: 8 }, (_, i) => ({
  from: `2026-10-26 ${String(8 + i).padStart(2, '0')}:00:00`, to: `2026-10-26 ${String(9 + i).padStart(2, '0')}:00:00`,
}));

function buildSplitPlan() {
  return PLANNER.buildPlan({
    queryMode: 2, isManual: false, exportMode: 'split',
    measurePoints: MODELS.map((m) => ({
      fileNameId: '2', name: '单个模组涂胶量', model: m, models: [m],
      codes: [{ code: 'C' + m, id: 'ID_' + m, _model: m }],
    })),
    virtualPoints: [], timeSlices: TIME_SLICES, idMap: {}, CONFIG, utils,
  });
}
function buildMergePlan() {
  return PLANNER.buildPlan({
    queryMode: 2, isManual: false, exportMode: 'merge',
    measurePoints: [{
      fileNameId: '2', name: '单个模组涂胶量', model: MODELS.join('/'), models: MODELS, codes: CODES,
    }],
    virtualPoints: [], timeSlices: TIME_SLICES, idMap: {}, CONFIG, utils,
  });
}

let pass = 0, fail = 0;
function check(cond, name, extra) {
  if (cond) { pass++; console.log('  ✅', name); }
  else { fail++; console.log('  ❌', name, extra == null ? '' : '→ ' + extra); }
}

// ---------------- split ----------------
const split = buildSplitPlan();
console.log('=== split 模式：期望 6 个独立文件（每个 型号 = 一个文件）===');
split.files.forEach((f) => console.log(`  - ${f.fileName} | 格数=${f.tasks.length} | 型号=${f.model}`));
check(split.files.length === 6, 'split 产出 6 个文件', split.files.length);
check(split.files.every((f) => f.tasks.length === 8), '每个文件格数 = 时间分片数 8',
  split.files.map((f) => f.tasks.length).join(','));
check(split.files.every((f) => f.fileName.startsWith('2-' + f.model + '-')),
  '每个文件名带「编号-型号-名称」段', split.files.map((f) => f.fileName).join(' | '));
check(split.files.every((f) => (f.tasks[0].meta.opt.tagCode || '').indexOf(',') === -1),
  'split 下每个文件只含单个采集编码（tagCode 无逗号）',
  split.files.map((f) => f.tasks[0].meta.opt.tagCode).join(' | '));
check(new Set(split.files.map((f) => f.fileKey)).size === 6, '6 个文件的 fileKey 互不重复');

// ---------------- merge ----------------
const merge = buildMergePlan();
console.log('\n=== merge 模式：期望 1 个文件（按编号合并）===');
merge.files.forEach((f) => console.log(`  - ${f.fileName} | 格数=${f.tasks.length} | 型号=${f.model}`));
check(merge.files.length === 1, 'merge 产出 1 个文件', merge.files.length);
check(merge.files[0].tasks.length === 8, '该文件格数 = 时间分片数 8', merge.files[0].tasks.length);
check(merge.files[0].tasks[0].meta.opt.tagCode === CODES.map((c) => c.code).join(','),
  'merge 下同文件多编码合并为一次请求，tagCode 顺序与配置表一致',
  merge.files[0].tasks[0].meta.opt.tagCode);
check(merge.files[0].tasks[0].meta.opt.tagIdList === CODES.map((c) => 'ID_' + c.model).join(','),
  'tagIdList 与 tagCode 位置严格 1:1',
  merge.files[0].tasks[0].meta.opt.tagIdList);

console.log(`\n${fail === 0 ? '✅' : '❌'} verify-split-groups: ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
