#!/usr/bin/env node
// tools/pack.mjs —— 一键打包：清空 dist → 按白名单复制 → 逐文件校验 → 生成 zip → 校验 zip
// 用法: npm run pack   （或 node tools/pack.mjs）
// 跨平台：纯 Node.js 实现，不依赖系统 zip/unzip 命令，Windows/macOS/Linux 通用

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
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

// ── 纯 Node.js 实现 ZIP 打包（不依赖外部命令） ──────────────────────────
// ZIP 格式参考：https://en.wikipedia.org/wiki/ZIP_(file_format)
// 仅实现存储(store)和deflate压缩，满足扩展打包需求
const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosTime(d = new Date()) {
  return ((d.getSeconds() / 2) | 0) | (d.getMinutes() << 5) | (d.getHours() << 11);
}
function dosDate(d = new Date()) {
  return d.getDate() | ((d.getMonth() + 1) << 5) | ((d.getFullYear() - 1980) << 9);
}

/**
 * 把一组文件打包成 zip
 * @param {string} zipPath 输出zip路径
 * @param {Array<{name: string, data: Buffer}>} entries 文件列表，name为zip内路径，data为文件内容
 */
function createZip(zipPath, entries) {
  const fd = fs.openSync(zipPath, 'w');
  const central = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    // zip 规范：文件名以 UTF-8 编码时必须置通用位标记 bit 11(0x0800)。
    // 此前固定写 0，Windows 资源管理器等按 CP437/GBK 解码，中文文件名
    // （templates/配置表标准模板.xlsx）解压后变乱码，扩展按原路径 fetch 会 404，
    // 表现为备用配置页「下载标准模板」不可用。
    const zipFlags = /[^\x00-\x7f]/.test(e.name) ? 0x0800 : 0;
    const crc = crc32(e.data);
    const compressed = zlib.deflateRawSync(e.data, { level: 9 });
    const method = compressed.length < e.data.length ? 8 : 0; // 8=deflate, 0=store
    const data = method === 8 ? compressed : e.data;

    // 本地文件头 (Local file header)
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0); // 签名
    local.writeUInt16LE(20, 4); // 版本
    local.writeUInt16LE(zipFlags, 6); // 通用位标记
    local.writeUInt16LE(method, 8); // 压缩方法
    local.writeUInt16LE(dosTime(), 10); // 最后修改时间
    local.writeUInt16LE(dosDate(), 12); // 最后修改日期
    local.writeUInt32LE(crc, 14); // CRC-32
    local.writeUInt32LE(data.length, 18); // 压缩后大小
    local.writeUInt32LE(e.data.length, 22); // 原始大小
    local.writeUInt16LE(nameBuf.length, 26); // 文件名长度
    local.writeUInt16LE(0, 28); // 额外字段长度
    nameBuf.copy(local, 30);

    fs.writeSync(fd, local);
    fs.writeSync(fd, data);

    // 中央目录记录
    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0); // 签名
    cd.writeUInt16LE(20, 4); // 版本 made by
    cd.writeUInt16LE(20, 6); // 版本 needed
    cd.writeUInt16LE(zipFlags, 8); // 通用位标记（与本地文件头一致）
    cd.writeUInt16LE(method, 10); // 压缩方法
    cd.writeUInt16LE(dosTime(), 12); // 时间
    cd.writeUInt16LE(dosDate(), 14); // 日期
    cd.writeUInt32LE(crc, 16); // CRC
    cd.writeUInt32LE(data.length, 20); // 压缩大小
    cd.writeUInt32LE(e.data.length, 24); // 原始大小
    cd.writeUInt16LE(nameBuf.length, 28); // 文件名长度
    cd.writeUInt16LE(0, 30); // 额外字段长度
    cd.writeUInt16LE(0, 32); // 文件注释长度
    cd.writeUInt16LE(0, 34); // 磁盘号
    cd.writeUInt16LE(0, 36); // 内部属性
    cd.writeUInt32LE(0, 38); // 外部属性
    cd.writeUInt32LE(offset, 42); // 本地头偏移
    nameBuf.copy(cd, 46);
    central.push(cd);

    offset += local.length + data.length;
  }

  // 写中央目录
  const cdSize = central.reduce((s, b) => s + b.length, 0);
  const cdOffset = offset;
  for (const cd of central) fs.writeSync(fd, cd);

  // 中央目录结束记录 (EOCD)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // 签名
  eocd.writeUInt16LE(0, 4); // 磁盘号
  eocd.writeUInt16LE(0, 6); // 中央目录开始磁盘
  eocd.writeUInt16LE(central.length, 8); // 本磁盘中央目录记录数
  eocd.writeUInt16LE(central.length, 10); // 中央目录总记录数
  eocd.writeUInt32LE(cdSize, 12); // 中央目录大小
  eocd.writeUInt32LE(cdOffset, 16); // 中央目录偏移
  eocd.writeUInt16LE(0, 20); // 注释长度
  fs.writeSync(fd, eocd);

  fs.closeSync(fd);
}

/**
 * 读取zip文件内的所有文件条目名（纯Node.js实现，替代unzip -Z1）
 * @param {string} zipPath
 * @returns {string[]} 文件条目列表（不含目录）
 */
function listZipFiles(zipPath) {
  const buf = fs.readFileSync(zipPath);
  const entries = [];
  let pos = 0;

  // 遍历找中央目录结束记录
  let eocdPos = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocdPos = i; break; }
  }
  if (eocdPos === -1) throw new Error('无效的ZIP文件，找不到EOCD记录');

  const cdSize = buf.readUInt32LE(eocdPos + 12);
  let cdPos = buf.readUInt32LE(eocdPos + 16);
  const cdEnd = cdPos + cdSize;

  while (cdPos < cdEnd) {
    if (buf.readUInt32LE(cdPos) !== 0x02014b50) break;
    const nameLen = buf.readUInt16LE(cdPos + 28);
    const extraLen = buf.readUInt16LE(cdPos + 30);
    const commentLen = buf.readUInt16LE(cdPos + 32);
    const name = buf.slice(cdPos + 46, cdPos + 46 + nameLen).toString('utf8');
    if (!name.endsWith('/')) entries.push(name); // 过滤目录条目
    cdPos += 46 + nameLen + extraLen + commentLen;
  }

  return entries;
}

function main() {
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

  // ── 7. 生成 zip（纯Node.js实现，跨平台无依赖） ─────────
  fs.mkdirSync(RELEASE_DIR, { recursive: true });
  const zipName = `calb-mes-extension-v${version}.zip`;
  const zipPath = path.join(RELEASE_DIR, zipName);
  fs.rmSync(zipPath, { force: true });

  const entries = files.map((rel) => ({
    name: rel,
    data: fs.readFileSync(path.join(DIST_DIR, rel)),
  }));
  createZip(zipPath, entries);
  log(`[打包] ✅ 已生成zip（纯Node.js实现，无需系统zip命令）`);

  // ── 8. 校验 zip 内容与白名单完全一致 ────────────────────
  let zipFiles;
  try {
    zipFiles = listZipFiles(zipPath).sort();
  } catch (e) {
    // 兜底：如果原生解析失败，尝试调用系统unzip（仅作为后备，不强制要求安装）
    const lr = spawnSync('unzip', ['-Z1', zipPath], { encoding: 'utf8' });
    if (lr.status !== 0) fail(`ZIP内容校验失败：${e.message}`);
    zipFiles = lr.stdout.split('\n').map((s) => s.trim()).filter(Boolean).sort();
  }

  for (const e of zipFiles) {
    if (e.startsWith('./')) fail(`zip 条目带 ./ 前缀，解压后顶层不干净: ${e}`);
    if (e.includes('..')) fail(`zip 条目包含非法路径: ${e}`);
  }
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
