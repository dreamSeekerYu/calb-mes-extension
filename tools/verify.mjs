#!/usr/bin/env node
// tools/verify.mjs —— 结构自检：manifest 完整性、版本一致性、引用文件存在性、仓库根纯净度
// 用法: npm run verify   （或 node tools/verify.mjs）
// 在 pack 之前先跑，能在打包前就暴露"漏文件 / 版本错配 / 引用不存在的文件"。

import fs from 'node:fs';
import path from 'node:path';
import {
  ROOT_DIR, MANIFEST_PATH, PKG_PATH, RUNTIME_ENTRIES, ALLOWED_TOP_LEVEL,
  readManifest, readJson, collectFiles, runtimeFileList, globToRegExp, C,
} from './lib/paths.mjs';

const log = (...a) => console.log(...a);
let errors = 0;
let warnings = 0;
const err = (m) => { errors++; console.error(C.red('  ✗ ') + m); };
const warn = (m) => { warnings++; console.warn(C.yellow('  ! ') + m); };
const ok = (m) => console.log(C.green('  ✓ ') + m);

function exists(rel) {
  return fs.existsSync(path.join(ROOT_DIR, rel));
}

function main() {
  log(C.bold('\n[CALB MES 扩展 · 结构自检]\n'));

  // ── 1. manifest.json 基本校验 ──────────────────────────
  log(C.cyan('[1/7] manifest.json 必填字段'));
  if (!fs.existsSync(MANIFEST_PATH)) {
    err('manifest.json 不存在');
    return report();
  }
  const m = readManifest();
  const require = (cond, msg) => (cond ? ok(msg) : err(msg));
  require(m.manifest_version === 3, `manifest_version = ${m.manifest_version}（应为 3）`);
  require(typeof m.name === 'string' && m.name.length > 0, `name = ${JSON.stringify(m.name)}`);
  require(typeof m.version === 'string' && /^\d+\.\d+\.\d+$/.test(m.version), `version = ${m.version}（应为 x.y.z）`);

  // ── 2. 版本一致性（manifest vs package.json） ─────────
  log(C.cyan('\n[2/7] 版本号一致性'));
  let pkg = null;
  if (fs.existsSync(PKG_PATH)) {
    pkg = readJson(PKG_PATH);
    if (pkg.version === m.version) ok(`manifest.json 与 package.json 同为 ${m.version}`);
    else err(`版本不一致：manifest=${m.version} / package.json=${pkg.version}`);
  } else {
    warn('未找到 package.json，跳过版本一致性检查');
  }
  if (m.version_name && m.version_name !== `v${m.version}`) {
    warn(`version_name=${m.version_name} 与 version=v${m.version} 不匹配`);
  } else if (m.version_name) {
    ok(`version_name = ${m.version_name}`);
  }
  if (typeof m.description === 'string' && !m.description.startsWith(`v${m.version}`)) {
    warn(`description 未以 v${m.version} 开头，建议同步更新前言`);
  }

  // ── 3. manifest 引用的文件是否都存在 ──────────────────
  log(C.cyan('\n[3/7] manifest 引用文件存在性'));
  const referenced = [];
  if (m.background?.service_worker) referenced.push(m.background.service_worker);
  if (m.background?.scripts) referenced.push(...m.background.scripts);
  if (m.options_page) referenced.push(m.options_page);
  if (m.options_ui?.page) referenced.push(m.options_ui.page);
  for (const cs of m.content_scripts || []) {
    referenced.push(...(cs.js || []));
    referenced.push(...(cs.css || []));
  }
  if (m.icons) referenced.push(...Object.values(m.icons));
  if (m.action?.default_icon) {
    const di = m.action.default_icon;
    referenced.push(...(typeof di === 'string' ? [di] : Object.values(di)));
  }
  let missing = 0;
  for (const rel of [...new Set(referenced)]) {
    if (!exists(rel)) { err(`manifest 引用但文件不存在: ${rel}`); missing++; }
  }
  if (missing === 0) ok(`manifest 直接引用的 ${new Set(referenced).size} 个文件全部存在`);

  // web_accessible_resources 的 glob 展开检查
  const allFiles = collectFiles(ROOT_DIR).filter((f) => !/^(dist|release|tools|tests|docs|node_modules|\.git)\//.test(f));
  for (const group of m.web_accessible_resources || []) {
    for (const res of group.resources || []) {
      if (/[*?]/.test(res)) {
        const re = globToRegExp(res);
        const hit = allFiles.filter((f) => re.test(f));
        if (hit.length === 0) warn(`web_accessible_resources 模式无匹配: ${res}`);
        else ok(`web_accessible_resources: ${res} → ${hit.length} 个文件`);
      } else if (!exists(res)) {
        err(`web_accessible_resources 引用不存在: ${res}`);
      }
    }
  }

  // ── 4. 运行时白名单完整性 ─────────────────────────────
  log(C.cyan('\n[4/7] 运行时白名单'));
  try {
    const files = runtimeFileList();
    ok(`白名单登记文件 ${files.length} 个`);
    // 白名单之外，仓库根是否还有"看起来属于扩展"的散落文件
    const topFiles = fs.readdirSync(ROOT_DIR, { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => e.name)
      .filter((n) => !ALLOWED_TOP_LEVEL.has(n));
    if (topFiles.length) {
      warn(`仓库根存在未登记的顶层文件（确认是否需要加入白名单）: ${topFiles.join(', ')}`);
    } else {
      ok('仓库根无未登记的顶层散文件');
    }
  } catch (e) {
    err(`白名单展开失败: ${e.message}`);
  }

  // ── 5. 关键文件是否落在白名单内 ───────────────────────
  log(C.cyan('\n[5/7] 关键文件覆盖'));
  for (const entry of RUNTIME_ENTRIES) {
    if (!exists(entry)) err(`白名单条目在源目录不存在: ${entry}`);
  }
  ok(`白名单 ${RUNTIME_ENTRIES.length} 个条目全部存在于源目录`);

  // ── 6. 白名单覆盖率：源目录里是否有"未登记"的文件（防漏） ──
  log(C.cyan('\n[6/7] 白名单覆盖率（防漏登记）'));
  const SURFACE_DIRS = ['config', 'core', 'kernel', 'lib', 'plugins', 'shared', 'templates'];
  const NON_RUNTIME_TOP = new Set([
    'package.json', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'README.md', 'CHANGELOG.md', 'LICENSE',
    '.gitignore', '.gitattributes', '.editorconfig', '.npmrc', '.yarnrc', '.yarnrc.yml',
  ]);
  const surface = [];
  for (const d of SURFACE_DIRS) {
    const abs = path.join(ROOT_DIR, d);
    if (fs.existsSync(abs)) surface.push(...collectFiles(abs, d));
  }
  for (const e of fs.readdirSync(ROOT_DIR, { withFileTypes: true })) {
    if (e.isFile() && !NON_RUNTIME_TOP.has(e.name)) surface.push(e.name);
  }
  const wl = new Set(runtimeFileList());
  const uncovered = surface.filter((f) => !wl.has(f));
  if (uncovered.length) {
    err(
      `以下源文件未登记进 RUNTIME_ENTRIES，打包时会被漏掉，请补登记：\n      ${uncovered.join('\n      ')}`
    );
  } else {
    ok(`扩展区域 ${surface.length} 个文件全部已在白名单中登记`);
  }

  // ── 7. 打包卫生 ───────────────────────────────────────
  log(C.cyan('\n[7/7] 打包卫生'));
  const strayInRoot = ['node_modules', '.git'].filter((d) => fs.existsSync(path.join(ROOT_DIR, d)));
  ok(`仓库根目录：${strayInRoot.length ? strayInRoot.join(', ') + '（已忽略，不会打包）' : '干净'}`);
  if (fs.existsSync(path.join(ROOT_DIR, 'dist'))) warn('存在 dist/（打包时会重建，属正常）');

  report();
}

function report() {
  log('');
  if (errors === 0) {
    log(C.green(C.bold(`════════ 自检通过 ════════  错误 ${errors} / 警告 ${warnings}\n`)));
    process.exit(0);
  } else {
    log(C.red(C.bold(`════════ 自检失败 ════════  错误 ${errors} / 警告 ${warnings}\n`)));
    process.exit(1);
  }
}

main();
