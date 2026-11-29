// tools/dev/hotreload.mjs —— 文件监听式热更新：改完代码自动重载扩展 + 刷新页面
//
// 工作方式：
//   1) 确保有一个"带调试端口、已加载本扩展"的 Chrome（没有就自动起一个）；
//   2) 递归监听仓库里的扩展源码，保存即触发（250ms 去抖，连点保存只重载一次）；
//   3) 自动重载扩展，随后刷新受影响的页面标签，让 content script 重新注入。
//
// 用法：
//   npm run dev                                  # 监听（推荐）
//   node tools/dev/hotreload.mjs --once          # 只做一次重载后退出
//   node tools/dev/hotreload.mjs --match mes     # 只刷新 URL 含 "mes" 的标签页
//   node tools/dev/hotreload.mjs --no-launch     # 不自动起 Chrome，只连现有实例
//
// 可用环境变量：CALB_DEV_PORT / CALB_DEV_MATCH / CALB_DEV_PROFILE / CHROME_PATH

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PORT, reloadExtension, reloadPages, sleep } from './cdp.mjs';
import { REPO_ROOT, defaultProfileDir, ensureDevChrome } from './chrome.mjs';

const __filename = fileURLToPath(import.meta.url);

// ── 监听范围：只关心扩展本身的源码，忽略工具链与产物 ─────────────────────
const IGNORE_TOP = new Set(['.git', '.vscode', '.dev-profile', 'dist', 'release', 'node_modules', 'tests', 'tools', 'docs']);
const IGNORE_FILE = /^(README\.md|CHANGELOG\.md|package\.json|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|LICENSE)$/i;
const IGNORE_EXT = /\.(swp|swo|tmp|log|zip|crx|pem|key|bak|orig)$/i;

export function isRuntimeFile(rel) {
  if (!rel) return false;
  const parts = rel.split(/[\\/]/).filter(Boolean);
  if (!parts.length) return false;
  if (IGNORE_TOP.has(parts[0])) return false;
  if (parts[0].startsWith('.')) return false;
  const base = parts[parts.length - 1];
  if (IGNORE_FILE.test(base)) return false;
  if (IGNORE_EXT.test(base)) return false;
  if (base.endsWith('~') || base === '.DS_Store' || base === 'Thumbs.db') return false;
  return true;
}

// ── 监听（递归不可用时退回逐目录监听）────────────────────────────────────
function startWatching(root, onFile) {
  try {
    return fs.watch(root, { recursive: true }, (_event, filename) => onFile(filename ? String(filename) : ''));
  } catch (e) {
    const watchers = [];
    const walk = (dir) => {
      let entries = [];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const ent of entries) {
        if (!ent.isDirectory()) continue;
        if (IGNORE_TOP.has(ent.name) || ent.name.startsWith('.')) continue;
        walk(path.join(dir, ent.name));
      }
      watchers.push(fs.watch(dir, (_ev, filename) => {
        onFile(path.relative(root, path.join(dir, filename ? String(filename) : '')));
      }));
    };
    walk(root);
    if (!watchers.length) throw e;
    return { close: () => watchers.forEach((w) => { try { w.close(); } catch { /* 忽略 */ } }) };
  }
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) { out[key] = next; i++; } else { out[key] = true; }
    } else out._.push(a);
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const PORT = Number(args.port || process.env.CALB_DEV_PORT || DEFAULT_PORT);
const DEBOUNCE_MS = Number(args.debounce || 250);
const SETTLE_MS = Number(args.settle || 450);
const MATCH = String(args.match || process.env.CALB_DEV_MATCH || '');
const AUTO_LAUNCH = !args['no-launch'];
const URL_TO_OPEN = typeof args.url === 'string' ? args.url : undefined;

const line = (m) => console.log(`[hotreload] ${m}`);
const warn = (m) => console.log(`[hotreload] 警告: ${m}`);
const fail = (m) => console.log(`[hotreload] 错误: ${m}`);

let ctx = null;
let chain = Promise.resolve();
let pending = new Set();
let timer = null;

async function getContext() {
  if (ctx?.ok && !ctx.cdp._closed) return ctx;
  ctx = await ensureDevChrome({
    port: PORT,
    repoRoot: REPO_ROOT,
    profile: defaultProfileDir(),
    url: URL_TO_OPEN,
    launch: AUTO_LAUNCH,
    log: line,
  });
  return ctx;
}

async function reloadOnce(changedFiles) {
  const current = await getContext();
  if (!current.ok) { fail(current.reason); ctx = null; return; }

  const r = await reloadExtension(current.cdp, { repoRoot: REPO_ROOT, extId: current.extId });
  if (!r.ok) {
    fail(`重载扩展失败：${r.error}`);
    ctx = null;
    return;
  }
  await sleep(SETTLE_MS);

  let reloaded = { done: [], failed: [] };
  try {
    reloaded = await reloadPages(current.cdp, { match: MATCH });
  } catch (e) {
    fail(`刷新页面失败：${e.message}`);
    ctx = null;
    return;
  }

  const files = changedFiles.length > 3
    ? `${changedFiles.slice(0, 3).join('、')} 等 ${changedFiles.length} 个文件`
    : changedFiles.join('、');
  line(`重载完成（${r.how}${r.note || ''}）｜触发：${files}｜刷新页面 ${reloaded.done.length} 个`);
  for (const f of reloaded.failed) warn(`页面刷新失败：${f.url}（${f.error}）`);
  if (!reloaded.done.length && MATCH) line(`（没有 URL 含 "${MATCH}" 的页面可刷新，可用 --match 调整匹配词）`);
}

function schedule(rel) {
  if (!isRuntimeFile(rel)) return;
  pending.add(rel.replace(/\\/g, '/'));
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    const files = [...pending];
    pending = new Set();
    timer = null;
    chain = chain.then(() => reloadOnce(files)).catch((e) => fail(e.message));
  }, DEBOUNCE_MS);
}

async function main() {
  line(`监听启动（端口 ${PORT}，目录 ${path.resolve(REPO_ROOT)}）`);

  const current = await getContext();
  if (current.ok) {
    line(`扩展 ID ${current.extId}，改完保存即自动重载`);
  } else {
    warn(`${current.reason}；仍会继续监听，等 Chrome 就绪后自动重载`);
  }

  if (args.once) {
    if (current.ok) await reloadOnce(['(--once 手动触发)']);
    line('已就绪（--once 执行完毕，退出）');
    ctx?.cdp?.close();
    process.exit(0);
  }

  const watcher = startWatching(REPO_ROOT, schedule);
  line(`已就绪，保存文件即自动重载${MATCH ? `（只刷新 URL 含 "${MATCH}" 的页面）` : ''}`);
  line('按 Ctrl+C 结束监听');

  const shutdown = () => { try { watcher.close(); } catch { /* 忽略 */ } ctx?.cdp?.close(); process.exit(0); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((e) => { fail(e.stack || e.message); process.exit(1); });
}

export { main };
