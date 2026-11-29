#!/usr/bin/env node
// tools/bump-version.mjs —— 版本号单一真源同步
// 用法:
//   node tools/bump-version.mjs 5.6.35
//   node tools/bump-version.mjs 5.6.35 --note "修复 XX 弹窗坐标漂移"
//   node tools/bump-version.mjs 5.6.35 --dry-run
// 作用: 同步 manifest.json(version/version_name/description) + package.json + CHANGELOG.md

import fs from 'node:fs';
import {
  MANIFEST_PATH, PKG_PATH, CHANGELOG_PATH, readManifest, readJson, C,
} from './lib/paths.mjs';

const args = process.argv.slice(2);
const positional = args.filter((a) => !a.startsWith('--'));
const newVersion = positional[0];
const noteIdx = args.indexOf('--note');
const note = noteIdx >= 0 ? args[noteIdx + 1] : null;
const dryRun = args.includes('--dry-run');

if (!newVersion) {
  console.error(C.red('用法: node tools/bump-version.mjs <x.y.z> [--note "变更说明"] [--dry-run]'));
  process.exit(1);
}
if (!/^\d+\.\d+\.\d+$/.test(newVersion)) {
  console.error(C.red(`版本号格式非法: ${newVersion}（应为 x.y.z，如 5.6.35）`));
  process.exit(1);
}

const manifest = readManifest();
const oldVersion = manifest.version;
if (oldVersion === newVersion) {
  console.error(C.yellow(`当前已是 v${newVersion}，无需修改。`));
  process.exit(0);
}

const today = new Date().toISOString().slice(0, 10);
const changes = [];

// ── 1. manifest.json ─────────────────────────────────────
manifest.version = newVersion;
manifest.version_name = `v${newVersion}`;
const prefixRe = /^v\d+\.\d+\.\d+:\s*/;
const body = typeof manifest.description === 'string' ? manifest.description.replace(prefixRe, '') : '';
manifest.description = note ? `v${newVersion}: ${note}` : `v${newVersion}: ${body}`;
changes.push(`manifest.json → version=${newVersion}, version_name=v${newVersion}`);

// ── 2. package.json ──────────────────────────────────────
let pkgText = null;
if (fs.existsSync(PKG_PATH)) {
  const pkg = readJson(PKG_PATH);
  pkg.version = newVersion;
  pkgText = JSON.stringify(pkg, null, 2) + '\n';
  changes.push(`package.json → version=${newVersion}`);
}

// ── 3. CHANGELOG.md ──────────────────────────────────────
let newChangelog = null;
if (fs.existsSync(CHANGELOG_PATH)) {
  const cl = fs.readFileSync(CHANGELOG_PATH, 'utf8');
  const entry = `## v${newVersion} - ${today}\n\n${note ? `- ${note}\n` : '- （待补充）\n'}`;
  const lines = cl.split('\n');
  const firstH2 = lines.findIndex((l) => /^##\s+v/.test(l));
  if (firstH2 === -1) {
    // 没有版本条目：插到一级标题之后
    const firstH1 = lines.findIndex((l) => /^#\s/.test(l));
    lines.splice(firstH1 === -1 ? 0 : firstH1 + 1, 0, '', entry);
  } else {
    lines.splice(firstH2, 0, entry, '');
  }
  newChangelog = lines.join('\n');
  changes.push(`CHANGELOG.md → 新增条目 v${newVersion}`);
}

// ── 输出 ─────────────────────────────────────────────────
console.log(C.bold(`\n[版本升级] v${oldVersion} → v${newVersion}${dryRun ? '（预览，不落盘）' : ''}`));
for (const c of changes) console.log('  · ' + c);

if (dryRun) {
  console.log(C.dim('\n预览模式，未写入任何文件。\n'));
  process.exit(0);
}

fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2) + '\n');
if (pkgText) fs.writeFileSync(PKG_PATH, pkgText);
if (newChangelog) fs.writeFileSync(CHANGELOG_PATH, newChangelog);

console.log(C.green('\n✅ 版本号已同步。下一步建议：'));
console.log(C.dim('   npm run verify && npm run pack'));
console.log(C.dim(`   git add -A && git commit -m "chore(release): v${newVersion}" && git tag v${newVersion}\n`));
