// tools/dev/chrome.mjs —— 启动一个"带调试端口 + 已加载本扩展"的 Chrome
//
// 为什么需要它：
//   新版 Chrome 出于安全考虑，默认忽略命令行的 --load-extension，
//   单纯用 `chrome --load-extension=<本目录>` 是加载不出扩展的（实测 Chrome 155 无效）。
//   本脚本先按老办法启动，若发现扩展没装上，就改用调试接口 Extensions.loadUnpacked 补载，
//   新旧版本都能一把装好，并且顺带算好扩展 ID、供热更新脚本复用。
//
// 用法：
//   node tools/dev/chrome.mjs                 # 用默认端口 9222 与临时配置文件启动
//   node tools/dev/chrome.mjs --port 9223
//   node tools/dev/chrome.mjs --url http://<你的 MES 地址>/
//   node tools/dev/chrome.mjs --headless      # 无界面（CI / 自动化用）
//
// 可用环境变量：
//   CHROME_PATH / CALB_DEV_CHROME  自定义 Chrome 可执行文件路径
//   CALB_DEV_PROFILE               自定义调试配置文件目录（默认放系统临时目录）

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  Cdp, DEFAULT_PORT, computeExtensionId, ensureExtensionLoaded, listTargets, sleep, waitForEndpoint,
} from './cdp.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// 仓库根 = tools/dev 的上两级（仓库根即扩展本体）
export const REPO_ROOT = path.resolve(__dirname, '..', '..');

// ── 找到 Chrome 可执行文件 ─────────────────────────────────────────────
export function findChromeExecutable() {
  const fromEnv = process.env.CHROME_PATH || process.env.CALB_DEV_CHROME || process.env.CHROME_BIN;
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;

  const abs = [];
  if (process.platform === 'win32') {
    for (const base of [process.env['ProgramFiles'], process.env['ProgramFiles(x86)'], process.env['LOCALAPPDATA']]) {
      if (base) abs.push(path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'));
      if (base) abs.push(path.join(base, 'Google', 'Chrome Beta', 'Application', 'chrome.exe'));
    }
  } else if (process.platform === 'darwin') {
    abs.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
    abs.push('/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary');
    abs.push('/Applications/Chromium.app/Contents/MacOS/Chromium');
  } else {
    abs.push('/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser');
  }
  for (const p of abs) if (fs.existsSync(p)) return p;

  // 交给 PATH 解析（Windows 上会走注册表之外的常识名）
  return process.platform === 'win32' ? 'chrome.exe' : (process.platform === 'darwin' ? 'Google Chrome' : 'google-chrome');
}

export function defaultProfileDir() {
  return process.env.CALB_DEV_PROFILE || path.join(os.tmpdir(), 'calb-mes-dev-profile');
}

// ── 启动 Chrome ────────────────────────────────────────────────────────
export function launchChrome({ port = DEFAULT_PORT, profile, repoRoot = REPO_ROOT, url, headless = false } = {}) {
  const exe = findChromeExecutable();
  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile || defaultProfileDir()}`,
    '--no-first-run',
    '--no-default-browser-check',
    // 放开"命令行加载扩展"（新版 Chrome 默认关掉了这个开关；老版本不认识它，加了无害）
    '--disable-features=DisableLoadExtensionCommandLineSwitch',
    `--load-extension=${repoRoot}`,
    // 注意：这里刻意不加 --disable-extensions-except。
    // 实测它会让随后通过调试接口加载的扩展一并失效，反而把新版 Chrome 的兜底路径堵死。
  ];
  if (headless) args.push('--headless=new');
  args.push(url || 'about:blank');

  const child = spawn(exe, args, { detached: true, stdio: 'ignore' });
  child.unref();
  return { exe, args, pid: child.pid, profile: profile || defaultProfileDir() };
}

// ── 一把装好：起 Chrome（如未起）+ 确保扩展已加载 ───────────────────────
export async function ensureDevChrome({ port = DEFAULT_PORT, repoRoot = REPO_ROOT, profile, url, headless = false, launch = true, log = () => {} } = {}) {
  const extId = computeExtensionId(repoRoot);
  let ver = await waitForEndpoint(port, 600);

  if (!ver) {
    if (!launch) return { ok: false, reason: `127.0.0.1:${port} 上没有可调试的 Chrome，且已指定不自动启动`, extId };
    log(`未发现调试实例，正在启动 Chrome（端口 ${port}）…`);
    const info = launchChrome({ port, profile, repoRoot, url, headless });
    log(`Chrome：${info.exe}`);
    log(`配置文件：${info.profile}`);
    ver = await waitForEndpoint(port, 25000);
    if (!ver) return { ok: false, reason: 'Chrome 已启动但始终连不上调试端口（可能被安全软件拦截）', extId };
  } else {
    log(`已连接到运行中的调试实例（端口 ${port}）`);
  }

  const cdp = await Cdp.connect(port);
  const loaded = await ensureExtensionLoaded(cdp, { repoRoot, extId });

  if (loaded.loaded) {
    log(`扩展已加载：${loaded.id}${loaded.how === 'loaded' ? '（本次由调试接口装入）' : ''}`);
    return { ok: true, cdp, extId: loaded.id || extId, profile: profile || defaultProfileDir() };
  }

  if (loaded.unsupported) {
    // 老版本 Chrome 没有 Extensions.loadUnpacked，此时按命令行加载成功处理
    log(`当前 Chrome 不支持调试接口加载扩展，按命令行 --load-extension 处理（扩展 ID 约 ${extId}）`);
    return { ok: true, cdp, extId, unsupportedApi: true, profile: profile || defaultProfileDir() };
  }

  return { ok: false, reason: `扩展加载失败：${loaded.error}`, extId, cdp };
}

// ── 命令行入口 ─────────────────────────────────────────────────────────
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

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;

if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  const port = Number(args.port || process.env.CALB_DEV_PORT || DEFAULT_PORT);
  const repoRoot = args.root ? path.resolve(args.root) : REPO_ROOT;
  const log = (m) => console.log(`[chrome] ${m}`);

  const ctx = await ensureDevChrome({
    port,
    repoRoot,
    profile: args.profile || defaultProfileDir(),
    url: typeof args.url === 'string' ? args.url : undefined,
    headless: !!args.headless,
    launch: !args['no-launch'],
    log,
  });

  if (!ctx.ok) {
    log(`启动失败：${ctx.reason}`);
    process.exit(1);
  }

  const targets = await listTargets(port);
  const pages = targets.filter((t) => t.type === 'page' && /^https?:\/\//i.test(t.url));
  log(`扩展 ID：${ctx.extId}`);
  log(`当前页面标签 ${pages.length} 个${pages.length ? '：' + pages.map((t) => t.url).join('、') : ''}`);
  log(`下一步：在 VS Code「运行和调试」里选"附加到 9222 端口"，或在终端里运行 npm run dev 开热更新`);
  await sleep(50);
  process.exit(0);
}
