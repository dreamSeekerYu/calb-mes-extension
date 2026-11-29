// tools/lib/paths.mjs —— 全仓库共享的路径常量与文件收集工具
// 说明：仓库根目录 = 扩展本体目录（manifest.json 就在根，加载"已解压扩展"可直接指向它）

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// 仓库根 = tools/lib 的上两级
export const ROOT_DIR = path.resolve(__dirname, '..', '..');
export const DIST_DIR = path.join(ROOT_DIR, 'dist');
export const RELEASE_DIR = path.join(ROOT_DIR, 'release');
export const MANIFEST_PATH = path.join(ROOT_DIR, 'manifest.json');
export const PKG_PATH = path.join(ROOT_DIR, 'package.json');
export const CHANGELOG_PATH = path.join(ROOT_DIR, 'CHANGELOG.md');

// ── 运行时白名单 ─────────────────────────────────────────────
// 只有这里列出的条目才会进入 dist / zip。新增扩展文件时**必须**在此登记，
// 这样打包永远不会漏文件（v5.6.34 曾漏 8 个顶层文件正是因为没有白名单）。
export const RUNTIME_ENTRIES = [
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

// 顶层允许出现的"散文件/目录"，用于检测仓库根是否被污染
export const ALLOWED_TOP_LEVEL = new Set([
  ...RUNTIME_ENTRIES,
  '.git',
  '.gitignore',
  '.gitattributes',
  '.vscode',
  '.editorconfig',
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  'tools',
  'tests',
  'docs',
  'dist',
  'release',
  'node_modules',
  'package.json',
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'README.md',
  'CHANGELOG.md',
  'LICENSE',
]);

// dist 内绝不允许出现的模式
export const FORBIDDEN_PATTERNS = [
  /^node_modules\//,
  /\.test\.js$/,
  /^\.git\//,
  /^tools\//,
  /^tests\//,
  /^docs\//,
  /^\.vscode\//,
  /^dist\//,
  /^release\//,
  /^package\.json$/,
  /^CHANGELOG\.md$/,
  /^README\.md$/,
];

// ── 工具函数 ────────────────────────────────────────────────
export function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

export function readManifest() {
  return readJson(MANIFEST_PATH);
}

// 递归收集目录下所有文件，返回相对 absDir 的 posix 风格路径
export function collectFiles(absDir, relPrefix = '') {
  const out = [];
  if (!fs.existsSync(absDir)) return out;
  for (const e of fs.readdirSync(absDir, { withFileTypes: true })) {
    const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
    const abs = path.join(absDir, e.name);
    if (e.isDirectory()) out.push(...collectFiles(abs, rel));
    else if (e.isFile()) out.push(rel);
  }
  return out;
}

// 按白名单展开出完整的运行时文件相对路径列表（已排序）
export function runtimeFileList() {
  const out = [];
  for (const entry of RUNTIME_ENTRIES) {
    const abs = path.join(ROOT_DIR, entry);
    if (!fs.existsSync(abs)) throw new Error(`白名单条目缺失: ${entry}`);
    const st = fs.statSync(abs);
    if (st.isDirectory()) out.push(...collectFiles(abs, entry));
    else out.push(entry);
  }
  return out.sort();
}

export function sha256(absFile) {
  return crypto.createHash('sha256').update(fs.readFileSync(absFile)).digest('hex');
}

// 简易 glob：支持 * (单层) 与 ** (跨层)
export function globToRegExp(glob) {
  const esc = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const rx = esc
    .replace(/\*\*/g, '\u0000')
    .replace(/\*/g, '[^/]*')
    .replace(/\u0000/g, '.*');
  return new RegExp(`^${rx}$`);
}

export function posix(p) {
  return p.split(path.sep).join('/');
}

// 带颜色的小工具（不依赖第三方库）
export const C = {
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
  cyan: (s) => `\x1b[36m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
};
