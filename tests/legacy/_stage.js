'use strict';
/* ================================================================
 * _stage.js —— 为「真实浏览器加载扩展」的测试准备一份干净副本
 *
 * 为什么需要：浏览器只接受「不含下划线开头文件/目录」的扩展目录。
 * 仓库根同时住着 tests/、tools/、node_modules/ 等开发物，直接把它当
 * 扩展加载会被 Chrome 拒绝（历史上报过 "Filenames starting with _"）。
 * 这里按运行时白名单复制出一份纯净副本，加载它即可。
 *
 * 白名单与 tools/lib/paths.mjs 的 RUNTIME_ENTRIES 保持一致（单一事实源）。
 * ================================================================ */
const fs = require('fs');
const path = require('path');
const os = require('os');

const REPO = path.resolve(__dirname, '..', '..');

const ENTRIES = [
  'manifest.json',
  'background.js',
  'bootstrap.js',
  'console-hook.js',
  'content.js',
  'options.js',
  'options.html',
  'icon16.png',
  'icon48.png',
  'icon128.png',
  'config',
  'core',
  'kernel',
  'lib',
  'plugins',
  'shared',
  'templates',
];

function copyEntry(rel, dest) {
  const src = path.join(REPO, rel);
  if (!fs.existsSync(src)) return;
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const e of fs.readdirSync(src, { withFileTypes: true })) {
      copyEntry(rel + '/' + e.name, path.join(dest, e.name));
    }
  } else {
    fs.copyFileSync(src, dest);
  }
}

let _cached = null;

// 生成（或复用）干净扩展副本，返回其绝对路径
function stage(name) {
  if (_cached && !name) return _cached;
  const tag = name ? `-${name}` : '';
  const dest = path.join(os.tmpdir(), `calb-ext-stage${tag}-${process.pid}`);
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  for (const e of ENTRIES) copyEntry(e, path.join(dest, e));
  if (!name) _cached = dest;
  return dest;
}

// 优先用外部指定的扩展目录，否则用干净副本
function extDir(name) {
  if (process.env.CALB_EXT_DIR) return process.env.CALB_EXT_DIR;
  return stage(name);
}

module.exports = { REPO, stage, extDir, ENTRIES };
