#!/usr/bin/env node
/* ================================================================
 * tests/run-legacy.mjs —— 历史回归测试批量跑器
 *
 * 作用：遍历 tests/legacy/ 下的 *.test.js，逐个在独立进程中运行，
 *       汇总「通过 / 失败」并输出一张结果表。
 *
 * 用法：
 *   node tests/run-legacy.mjs             # 跑全部
 *   node tests/run-legacy.mjs logic       # 只跑文件名包含 logic 的
 *
 * 注意：legacy 脚本是历年迭代中陆续写出的独立断言脚本，风格不统一，
 *       有的打印「通过 X / 失败 Y」，有的只打印 ✅/❌。本跑器对两类
 *       输出都做兼容判定，仅作快速巡检用。稳定的自动化基线请见
 *       tests/README.md 中「后续优化方向」一节。
 * ================================================================ */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LEGACY = path.join(HERE, 'legacy');
const filter = process.argv[2] || '';

if (!fs.existsSync(LEGACY)) {
  console.error('未找到 tests/legacy/ 目录');
  process.exit(1);
}

const files = fs.readdirSync(LEGACY)
  .filter(f => f.endsWith('.test.js') && f.includes(filter))
  .sort();

if (!files.length) {
  console.error('没有匹配的测试脚本：' + (filter || '(全部)'));
  process.exit(1);
}

const rows = [];
let pass = 0, fail = 0, errored = 0;

for (const f of files) {
  const r = spawnSync(process.execPath, [path.join(LEGACY, f)], {
    encoding: 'utf8', timeout: 180000,
  });
  const out = (r.stdout || '') + (r.stderr || '');
  let status;

  const m = out.match(/通过\s*(\d+)\s*[\/、]\s*失败\s*(\d+)/);
  if (r.error) {
    status = 'ERROR'; errored++;
  } else if (m) {
    const p = +m[1], q = +m[2];
    if (q === 0) { status = `PASS(${p})`; pass++; }
    else { status = `FAIL(${p}/${p + q})`; fail++; }
  } else if (/❌|✗/.test(out)) {
    status = 'FAIL(?)'; fail++;
  } else if (r.status === 0) {
    status = 'PASS(?)'; pass++;
  } else {
    status = 'ERROR'; errored++;
  }
  rows.push([f, status]);
}

const w = Math.max(...rows.map(x => x[0].length), 4);
console.log('\n' + '='.repeat(w + 14));
console.log('文件名'.padEnd(w) + '  结果');
console.log('-'.repeat(w + 14));
for (const [f, s] of rows) console.log(f.padEnd(w) + '  ' + s);
console.log('-'.repeat(w + 14));
console.log(`合计 ${rows.length} 个脚本：通过 ${pass}，失败 ${fail}，运行异常 ${errored}`);
console.log('='.repeat(w + 14) + '\n');

// 有失败或异常时以非 0 退出，便于接入 CI
process.exit(fail + errored > 0 ? 1 : 0);
