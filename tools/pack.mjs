#!/usr/bin/env node
// tools/pack.mjs —— 一键打包：清空 dist → 按白名单复制 → 逐文件校验 → 生成 zip → 校验 zip
// 用法: npm run pack   （或 node tools/pack.mjs）

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  ROOT_DIR, DIST_DIR, RELEASE_DIR, RUNTIME_ENTRIES, FORBIDDEN_PATTERNS,
  readManifest, readJson, collectFiles, runtimeFileList, sha256, C,
} from './lib/paths.mjs';

const log = (...a) => console.log(...a);
const fail = (msg) => {
  console.error('\n' + C.red('[打包失败] ') + msg + '\n');
  process.exit(1);
};

function checkZipTool() {
  const r = spawnSync('zip', ['-v'], { encoding: 'utf8' });
  if (r.status !== 0) fail('未找到 zip 命令，请先安装（Debian/Ubuntu: apt-get install zip；macOS 自带）。');
}

function main() {
  checkZipTool();
  const manifest = readManifest();
  const version = manifest.version;
  if (!version) fail('manifest.json 缺少 version 字段，无法确定输出文件名。');

  log(C.bold(`\n[打包] 版本 v${version}`));

  // ── 1. 收集白名单文件 ──────────────────────────────────
  const files = runtimeFileList();
  log(`[打包] 白名单登记文件: ${files.length} 个`);

  // ── 2. 重建 dist 并复制 ────────────────────────────────
  fs.rmSync(DIST_DIR, { recursive: true, force: true });
  fs.mkdirSync(DIST_DIR, { recursive: true });
  for (const rel of files) {
    const src = path.join(ROOT_DIR, rel);
    const dst = path.join(DIST_DIR, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
  log(`[打包] 已复制到 dist/`);

  // ── 3. dist 与源目录逐文件校验（清单 + 内容 sha256） ──
  const distFiles = collectFiles(DIST_DIR).sort();
  if (distFiles.length !== files.length) {
    fail(`dist 文件数(${distFiles.length}) 与白名单(${files.length}) 不一致。`);
  }
  for (let i = 0; i < files.length; i++) {
    if (distFiles[i] !== files[i]) {
      fail(`文件清单不一致：白名单=${files[i]} / dist=${distFiles[i]}`);
    }
    const hs = sha256(path.join(ROOT_DIR, files[i]));
    const hd = sha256(path.join(DIST_DIR, files[i]));
    if (hs !== hd) fail(`文件内容不一致（sha256 不同）: ${files[i]}`);
  }
  log(`[打包] ✅ dist 与源目录逐文件一致（${files.length} 个，sha256 全部匹配）`);

  // ── 4. 顶层必须能直接看到 manifest.json ────────────────
  if (!fs.existsSync(path.join(DIST_DIR, 'manifest.json'))) {
    fail('dist 根目录缺少 manifest.json —— 加载时无法识别为扩展。');
  }

  // ── 5. 禁止文件检查 ────────────────────────────────────
  for (const rel of distFiles) {
    for (const re of FORBIDDEN_PATTERNS) {
      if (re.test(rel)) fail(`dist 中出现了不应打包的文件: ${rel}`);
    }
  }

  // ── 6. 版本一致性 ──────────────────────────────────────
  const distManifest = readJson(path.join(DIST_DIR, 'manifest.json'));
  if (distManifest.version !== version) {
    fail(`dist/manifest.json 版本(${distManifest.version}) 与源(${version}) 不一致。`);
  }
  log(`[打包] ✅ 版本号一致：v${version}`);

  // ── 7. 生成 zip ────────────────────────────────────────
  fs.mkdirSync(RELEASE_DIR, { recursive: true });
  const zipName = `calb-mes-extension-v${version}.zip`;
  const zipPath = path.join(RELEASE_DIR, zipName);
  fs.rmSync(zipPath, { force: true });

  const r = spawnSync('zip', ['-rXqD', zipPath, ...RUNTIME_ENTRIES], { cwd: DIST_DIR, encoding: 'utf8' });
  if (r.status !== 0) {
    fail(`zip 命令执行失败：${r.stderr || r.error?.message || '未知错误'}`);
  }

  // ── 8. 校验 zip 内容与白名单完全一致 ────────────────────
  const lr = spawnSync('unzip', ['-Z1', zipPath], { encoding: 'utf8' });
  if (lr.status !== 0) fail('unzip 校验失败（请确认已安装 unzip）。');
  const zipEntries = lr.stdout.split('\n').map((s) => s.trim()).filter(Boolean);

  for (const e of zipEntries) {
    if (e.startsWith('./')) fail(`zip 条目带 ./ 前缀，解压后顶层不干净: ${e}`);
    if (e.includes('..')) fail(`zip 条目包含非法路径: ${e}`);
  }
  const zipFiles = zipEntries.filter((e) => !e.endsWith('/')).sort();
  const expect = [...files].sort();
  if (zipFiles.join('\n') !== expect.join('\n')) {
    const missing = expect.filter((x) => !zipFiles.includes(x));
    const extra = zipFiles.filter((x) => !expect.includes(x));
    fail(
      `zip 内容与白名单不一致。\n  缺少: ${missing.join(', ') || '无'}\n  多出: ${extra.join(', ') || '无'}`
    );
  }

  const size = fs.statSync(zipPath).size;
  log(`[打包] ✅ zip 内容校验通过：${zipFiles.length} 个文件条目，顶层可直接看到 manifest.json`);

  // ── 9. 完成报告 ────────────────────────────────────────
  log('');
  log(C.green(C.bold('════════ 打包完成 ════════')));
  log(`  产物   : ${zipPath}`);
  log(`  版本   : v${version}`);
  log(`  文件数 : ${zipFiles.length}`);
  log(`  大小   : ${(size / 1024).toFixed(1)} KB`);
  log(C.dim('  提示：交付前请先在本地磁盘解压，指向解压后能看到 manifest.json 的那层目录。'));
  log('');
}

main();
