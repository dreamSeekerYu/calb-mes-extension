/**
 * modal_pending_color.test.js —— 任务弹窗「未开始」格配色像素级校验（v3.9.32 新增）
 *
 * 背景（真实缺陷）：
 *   v3.9.31 及以前，Canvas 里 pending 格 = 填充 #f1f5f9 + 描边 #e2e8f0，
 *   而弹窗卡片底色是纯白 #ffffff。两者感知亮度差仅约 4%，在 100% 缩放下
 *   肉眼几乎不可见，被误认为"缺了一格 / 有个空白"。而图例里的未开始色块
 *   用的是 #e2e8f0 / #cbd5e1，于是出现「图例有灰块、弹窗里却是空白」的矛盾观感。
 *
 * 本用例校验三件事：
 *   1. 页面绘制路径（drawCell）与截图导出路径（drawCellExport）的 pending 配色一致；
 *   2. 两者与图例 .taskmgr-legend i.lg.pending 的配色完全统一；
 *   3. 该配色与卡片白底的感知亮度差达到可辨识阈值（>= 0.08），并保留旧色的反例说明。
 */
'use strict';
const fs = require('fs');
const path = require('path');

const EXT = path.resolve(__dirname, '../..');
const modalSrc = fs.readFileSync(path.join(EXT, 'core', 'taskModal.js'), 'utf8');
const styleSrc = fs.readFileSync(path.join(EXT, 'core', 'taskStyle.js'), 'utf8');

let pass = 0, fail = 0;
const failures = [];
function check(cond, name, extra) {
  if (cond) { pass++; console.log('  ✅ ' + name); }
  else { fail++; failures.push(name); console.log('  ❌ ' + name + (extra ? '  → ' + extra : '')); }
}

// 感知亮度（0~1），用于近似估算"肉眼能否分辨"
function luma(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return NaN;
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
}

console.log('=== 任务弹窗「未开始」格配色校验 ===\n');

// 1) 取页面绘制路径的 pending 配色
const page = /case 'pending': \{[\s\S]{0,400}?ctx\.fillStyle = '(#[0-9a-fA-F]{6})';\s*ctx\.strokeStyle = '(#[0-9a-fA-F]{6})';/.exec(modalSrc);
check(!!page, '能从 taskModal.js 解析出页面绘制(drawCell)的 pending 配色');
const pageFill = page ? page[1].toLowerCase() : null;
const pageStroke = page ? page[2].toLowerCase() : null;

// 2) 取截图导出路径的 pending 配色
const exp = /case 'pending':[\s\S]{0,300}?oc\.fillStyle = '(#[0-9a-fA-F]{6})'; oc\.strokeStyle = '(#[0-9a-fA-F]{6})';/.exec(modalSrc);
check(!!exp, '能从 taskModal.js 解析出截图导出(drawCellExport)的 pending 配色');
const expFill = exp ? exp[1].toLowerCase() : null;
const expStroke = exp ? exp[2].toLowerCase() : null;

// 3) 取图例 CSS 的 pending 配色（DOM 图例 + 截图图例）
const legendCss = /\.taskmgr-legend i\.lg\.pending\{background:(#[0-9a-fA-F]{6});border:1px solid (#[0-9a-fA-F]{6});\}/.exec(styleSrc);
check(!!legendCss, '能从 taskStyle.js 解析出图例 .lg.pending 的配色');
const lgFill = legendCss ? legendCss[1].toLowerCase() : null;
const lgStroke = legendCss ? legendCss[2].toLowerCase() : null;

// 4) 一致性：页面 = 导出 = 图例
check(pageFill && expFill && pageFill === expFill, `页面与截图导出的 pending 填充色一致`, `页面=${pageFill} 导出=${expFill}`);
check(pageStroke && expStroke && pageStroke === expStroke, `页面与截图导出的 pending 描边色一致`, `页面=${pageStroke} 导出=${expStroke}`);
check(pageFill && lgFill && pageFill === lgFill, `pending 填充色与图例统一（不应再是"图例深灰、画布近乎白"）`, `画布=${pageFill} 图例=${lgFill}`);
check(pageStroke && lgStroke && pageStroke === lgStroke, `pending 描边色与图例统一`, `画布=${pageStroke} 图例=${lgStroke}`);

// 5) 与白色卡片底的对比度：感知亮度差 >= 0.08
const WHITE = '#ffffff';
const dNew = Math.abs(luma(WHITE) - luma(pageFill));
const dOld = Math.abs(luma(WHITE) - luma('#f1f5f9'));
check(dNew >= 0.08, `未开始格与白底亮度差达标（新 ${dNew.toFixed(3)} ≥ 0.08）`);
check(dOld < 0.08, `反例留证：旧配色 #f1f5f9 与白底亮度差仅 ${dOld.toFixed(3)}，肉眼不可辨（这正是"看起来像空白格"的根因）`);

// 6) 未开始（实心灰）与跳过（浅底斜纹）仍需可区分
const skipCase = /case 'skipped': \{[\s\S]{0,300}?ctx\.fillStyle = '(#[0-9a-fA-F]{6})'/.exec(modalSrc);
check(!!skipCase && skipCase[1].toLowerCase() !== pageFill, `跳过格与未开始格底色不同（跳过=${skipCase ? skipCase[1] : 'n/a'}，未开始=${pageFill}）`);
check(/for \(let i = -cs; i < cs \* 2; i \+= 4\)/.test(modalSrc), '跳过格仍为斜纹绘制（视觉上与实心未开始格区分）');

// 7) 不允许回退：源码里不应再出现旧的浅色 pending 组合
check(!/ctx\.fillStyle = '#f1f5f9';\s*ctx\.strokeStyle = '#e2e8f0';/.test(modalSrc), '页面绘制路径未回退到旧的 #f1f5f9/#e2e8f0 组合');
check(!/oc\.fillStyle = '#f1f5f9'; oc\.strokeStyle = '#e2e8f0';/.test(modalSrc), '截图导出路径未回退到旧的 #f1f5f9/#e2e8f0 组合');

console.log('\n===== 结果 =====');
console.log(`通过 ${pass} / 失败 ${fail}`);
if (fail) { console.log('失败项：\n - ' + failures.join('\n - ')); process.exit(1); }
console.log('🎉 未开始格配色校验通过：画布/截图/图例三处统一，且在白底上可辨识');
