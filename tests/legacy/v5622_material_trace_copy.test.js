/**
 * v5.6.22 回归：客供条码追溯弹窗副标题文案
 *
 * 校验目标：
 *   1. buildSubtitle() 单元行为（material-trace 三类条码 + 装配实际 + 产品加工 回归）
 *   2. 数据链路贯通：runner 传 fieldType -> taskManager 透传 fieldType -> run.meta.fieldType ->
 *      taskModal.buildSubtitle 按 fieldType 分派专属文案
 *   3. 三处调用点（onPlan 实时 / onAppendTasks 追加 / drawOffscreen 截图）都已改用 buildSubtitle
 *
 * 运行：node v5622_material_trace_copy.test.js <扩展目录>
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const EXT = process.argv[2] || path.resolve(__dirname, '../..');
const modalSrc = fs.readFileSync(path.join(EXT, 'core/taskModal.js'), 'utf8');
const mgrSrc = fs.readFileSync(path.join(EXT, 'core/taskManager.js'), 'utf8');
const runnerSrc = fs.readFileSync(path.join(EXT, 'plugins/material-trace/core/runner.js'), 'utf8');

let pass = 0, fail = 0;
function eq(actual, expected, name) {
  if (actual === expected) { pass++; console.log('  ✅ ' + name); }
  else { fail++; console.log('  ❌ ' + name + '\n      期望: ' + JSON.stringify(expected) + '\n      实际: ' + JSON.stringify(actual)); }
}
function ok(cond, name) {
  if (cond) { pass++; console.log('  ✅ ' + name); }
  else { fail++; console.log('  ❌ ' + name); }
}

// ---------- 抽取 buildSubtitle 函数体并执行 ----------
function extractFn(src, signature) {
  const start = src.indexOf(signature);
  if (start < 0) throw new Error('找不到函数: ' + signature);
  const braceStart = src.indexOf('{', start);
  let depth = 0, end = -1;
  for (let j = braceStart; j < src.length; j++) {
    const c = src[j];
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) { end = j + 1; break; } }
  }
  if (end < 0) throw new Error('函数括号不配平: ' + signature);
  return src.slice(start, end);
}

console.log('== 抽取 buildSubtitle ==');
const fnSrc = extractFn(modalSrc, 'function buildSubtitle(meta, opts) {');
const buildSubtitle = vm.runInNewContext('(' + fnSrc + ')', {});
ok(typeof buildSubtitle === 'function', 'buildSubtitle 成功抽取并可执行');

// ---------- 1. material-trace 三类条码 ----------
console.log('\n== 1. 客供条码追溯三类条码（实时 DOM，双行） ==');
eq(buildSubtitle({ pluginId: 'material-trace', fieldType: 'material', codeCount: 3988 }),
  '客供条码追溯 · 原材料条码追溯\n条码：3988 条', '原材料条码（fieldType=material）');
eq(buildSubtitle({ pluginId: 'material-trace', fieldType: 'kMaterial', codeCount: 3988 }),
  '客供条码追溯 · 客供件条码查询\n条码：3988 条', '客供件条码（fieldType=kMaterial）');
eq(buildSubtitle({ pluginId: 'material-trace', fieldType: 'parent', codeCount: 3988 }),
  '客供条码追溯 · 产品条码追溯\n条码：3988 条', '产品条码（fieldType=parent）');
eq(buildSubtitle({ pluginId: 'material-trace', fieldType: undefined, codeCount: 7 }),
  '客供条码追溯 · 原材料条码追溯\n条码：7 条', 'fieldType 缺失兜底为原材料条码');

console.log('\n== 2. 客供条码追溯（截图单行） ==');
eq(buildSubtitle({ pluginId: 'material-trace', fieldType: 'kMaterial', codeCount: 3988 }, { singleLine: true }),
  '客供条码追溯 · 客供件条码查询 · 条码 3988 条', '单行模式（截图）');
eq(buildSubtitle({ pluginId: 'material-trace', fieldType: 'kMaterial', codeCount: 10 }, { append: true }),
  '客供条码追溯 · 客供件条码查询\n条码：10 条\n追加新任务', '追加任务模式');

// ---------- 3. 其它插件回归 ----------
console.log('\n== 3. 装配实际 / 产品加工 回归 ==');
eq(buildSubtitle({ pluginId: 'assembly-actual', codeCount: 20 }),
  '装配实际 · 原材料反向查询包码\n条码：20 条', '装配实际（双行）');
eq(buildSubtitle({ pluginId: 'assembly-actual', codeCount: 20 }, { singleLine: true }),
  '装配实际 · 原材料反向查询包码 · 条码 20 条', '装配实际（单行）');
eq(buildSubtitle({ pluginId: 'product-measure', mode: 'code', isManual: true, cpkEnabled: true, codeCount: 5 }),
  '电池包条码+采集项 · 手动输入编码 · CPK 开启\n包码：5 条', '产品加工（包码+手动+CPK）');
eq(buildSubtitle({ pluginId: 'product-measure', mode: 'time', timeRangeLabel: '2026-10-28 08:45:00 ~ 2026-11-04 08:45:00' }),
  '时间区间+采集项\n时间：2026-10-28 08:45:00 ~ 2026-11-04 08:45:00', '产品加工（时间区间）');

// ---------- 4. 数据链路源码断言 ----------
console.log('\n== 4. 数据链路（源码断言） ==');
ok(/pluginId,\s*fieldType\s*}/.test(mgrSrc), 'taskManager.plan 解构参数含 fieldType');
ok(/meta:\s*\{[^}]*fieldType:\s*fieldType\s*\|\|\s*''/.test(mgrSrc), 'taskManager.plan 把 fieldType 写入 run.meta');
ok(/TASKOP\.plan\(\{[\s\S]*?fieldType:\s*fieldType[\s\S]*?\}\)/.test(runnerSrc),
  'material-trace runner 在 plan 里传 fieldType');
ok((modalSrc.match(/buildSubtitle\(/g) || []).length === 4, 'buildSubtitle 定义 1 处 + 调用 3 处（onPlan/onAppendTasks/drawOffscreen）');
ok(!/mtTypeLabel/.test(modalSrc), 'taskModal 无冗余 mtTypeLabel 残留');
ok(/subText\s*=\s*buildSubtitle\(m\)/.test(modalSrc), 'onPlan 使用 buildSubtitle');
ok(/sub\.textContent\s*=\s*buildSubtitle\(meta,\s*\{\s*append:\s*true\s*\}\)/.test(modalSrc), 'onAppendTasks 使用 buildSubtitle(append)');
ok(/modeLine\s*=\s*buildSubtitle\(m,\s*\{\s*singleLine:\s*true\s*\}\)/.test(modalSrc), 'drawOffscreen 使用 buildSubtitle(singleLine)');

console.log('\n========================');
console.log('通过 ' + pass + ' / 失败 ' + fail);
process.exit(fail ? 1 : 0);
