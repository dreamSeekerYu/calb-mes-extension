#!/usr/bin/env node
/* ================================================================
 * tests/run-legacy.mjs —— 历史回归测试批量跑器
 *
 * 作用：遍历 tests/legacy/ 下的 *.test.js / *.test.mjs，逐个在独立
 *       进程中运行，汇总「通过 / 失败 / 异常 / 跳过」并输出一张表。
 *
 * 用法：
 *   npm test                      # 跑全部（跳过 _skip.json 中登记的脚本）
 *   npm test -- logic             # 只跑文件名包含 logic 的
 *   npm test -- --all             # 连跳过的也跑
 *
 * 说明：
 *   - legacy 脚本写法不统一，本跑器兼容多种输出风格（「通过 X / 失败 Y」
 *     「结果：X 通过 / Y 失败」「❌/✗ 标记」），仅作巡检用。
 *   - 依赖缺失、与沙箱环境强耦合、或已被新版用例覆盖的历史脚本，登记在
 *     tests/legacy/_skip.json，默认跳过并在表中标注原因。
 *   - 稳定的自动化基线在 tests/unit/（node:test），由 `npm run test:unit` 运行。
 * ================================================================ */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LEGACY = path.join(HERE, 'legacy');
const SKIP_FILE = path.join(LEGACY, '_skip.json');

const args = process.argv.slice(2);
const showAll = args.includes('--all');
const filter = args.find(a => !a.startsWith('--')) || '';

if (!fs.existsSync(LEGACY)) {
  console.error('未找到 tests/legacy/ 目录');
  process.exit(1);
}

// 跳过清单：{ "<文件名>": "跳过原因" }
let skipMap = {};
if (fs.existsSync(SKIP_FILE)) {
  try { skipMap = JSON.parse(fs.readFileSync(SKIP_FILE, 'utf8')); } catch { /* 忽略坏文件 */ }
}

const files = fs.readdirSync(LEGACY)
  .filter(f => /\.test\.(js|mjs|cjs)$/.test(f) && f.includes(filter))
  .sort();

if (!files.length) {
  console.error('没有匹配的测试脚本：' + (filter || '(全部)'));
  process.exit(1);
}

const C = {
  red: s => `\x1b[31m${s}\x1b[0m`,
  green: s => `\x1b[32m${s}\x1b[0m`,
  yellow: s => `\x1b[33m${s}\x1b[0m`,
  cyan: s => `\x1b[36m${s}\x1b[0m`,
};

const rows = [];
let pass = 0, fail = 0, errored = 0, skipped = 0;

for (const f of files) {
  if (!showAll && skipMap[f]) {
    rows.push([f, C.yellow('SKIP'), skipMap[f]]);
    skipped++;
    continue;
  }
  const r = spawnSync(process.execPath, [path.join(LEGACY, f)], {
    encoding: 'utf8', timeout: 180000, cwd: LEGACY,
  });
  const out = ((r.stdout || '') + (r.stderr || '')).replace(/\x1b\[[0-9;]*m/g, '');
  let status, color = s => s;

  const m = out.match(/通过\s*(\d+)\s*[\/、]\s*失败\s*(\d+)/)
         || out.match(/结果[:：]\s*(\d+)\s*通过\s*\/\s*(\d+)\s*失败/);
  if (r.error && r.error.code === 'ETIMEDOUT') {
    status = 'TIMEOUT'; errored++; color = C.red;
  } else if (/MODULE_NOT_FOUND|Cannot use import statement|SyntaxError/.test(out)) {
    status = 'ERR'; errored++; color = C.red;
  } else if (m) {
    const p = +m[1], q = +m[2];
    if (q === 0) { status = `PASS(${p})`; pass++; color = C.green; }
    else { status = `FAIL(${p}/${p + q})`; fail++; color = C.red; }
  } else if (/❌|✗/.test(out)) {
    status = 'FAIL(?)'; fail++; color = C.red;
  } else if (r.status === 0) {
    status = 'PASS(?)'; pass++; color = C.green;
  } else {
    status = 'ERR'; errored++; color = C.red;
  }
  rows.push([f, color(status), '']);
}

const w = Math.max(...rows.map(x => x[0].length), 4);
console.log('\n' + '='.repeat(w + 16));
console.log('文件名'.padEnd(w) + '  结果');
console.log('-'.repeat(w + 16));
for (const [f, s, note] of rows) {
  console.log(f.padEnd(w) + '  ' + s + (note ? '  — ' + note : ''));
}
console.log('-'.repeat(w + 16));
console.log(`合计 ${rows.length} 个脚本：通过 ${pass}，失败 ${fail}，异常 ${errored}，跳过 ${skipped}`);
console.log('='.repeat(w + 16) + '\n');

process.exit(fail + errored > 0 ? 1 : 0);
