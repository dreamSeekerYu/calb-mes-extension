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
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  Cdp, DEFAULT_PORT, computeExtensionId, ensureExtensionLoaded, listTargets, sleep, waitForEndpoint,
} from './cdp.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// 仓库根 = tools/dev 的上两级（仓库根即扩展本体）
export const REPO_ROOT = path.resolve(__dirname, '..', '..');

// ── 找到 Chrome 可执行文件 ─────────────────────────────────────────────
function queryWinReg(key, value) {
  try {
    const r = spawnSync('reg', ['query', key, '/v', value], { encoding: 'utf16le', stdio: ['ignore', 'pipe', 'ignore'] });
    if (r.status !== 0) return null;
    // 注册表输出格式：  键名    REG_SZ    路径
    const m = r.stdout.match(/REG_SZ\s+(.+?)\s*$/m);
    if (!m) return null;
    const p = m[1].trim().replace(/"/g, '');
    return fs.existsSync(p) ? p : null;
  } catch {
    return null;
  }
}

export function findChromeExecutable() {
  const fromEnv = process.env.CHROME_PATH || process.env.CALB_DEV_CHROME || process.env.CHROME_BIN;
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;

  const abs = [];
  if (process.platform === 'win32') {
    // 优先从注册表读取安装路径（覆盖自定义安装位置）
    const regEntries = [
      // Google Chrome
      ['HKLM\\SOFTWARE\\Google\\Chrome', 'InstallDirectory'],
      ['HKLM\\SOFTWARE\\WOW6432Node\\Google\\Chrome', 'InstallDirectory'],
      ['HKCU\\SOFTWARE\\Google\\Chrome', 'InstallDirectory'],
      ['HKLM\\SOFTWARE\\Clients\\StartMenuInternet\\Google Chrome.exe\\shell\\open\\command', ''],
      // Microsoft Edge
      ['HKLM\\SOFTWARE\\Microsoft\\Edge', 'InstallDirectory'],
      ['HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Edge', 'InstallDirectory'],
      ['HKCU\\SOFTWARE\\Microsoft\\Edge', 'InstallDirectory'],
      ['HKLM\\SOFTWARE\\Clients\\StartMenuInternet\\Microsoft Edge.exe\\shell\\open\\command', ''],
      // Beta/Dev/Canary 渠道
      ['HKLM\\SOFTWARE\\Google\\Chrome Beta', 'InstallDirectory'],
      ['HKLM\\SOFTWARE\\Google\\Chrome Dev', 'InstallDirectory'],
      ['HKLM\\SOFTWARE\\Google\\Chrome SxS', 'InstallDirectory'],
    ];
    for (const [key, val] of regEntries) {
      const p = queryWinReg(key, val);
      if (p) {
        if (val === '') {
          // command键值是完整命令行，提取exe路径
          const m = p.match(/^"([^"]+)"|^(\S+\.exe)/i);
          if (m) {
            const exe = (m[1] || m[2]).trim();
            if (fs.existsSync(exe)) abs.push(exe);
          }
        } else {
          // InstallDirectory 是目录，拼接exe名
          if (/edge/i.test(key)) {
            const edgeExe = path.join(p, 'msedge.exe');
            if (fs.existsSync(edgeExe)) abs.push(edgeExe);
          } else {
            const chromeExe = path.join(p, 'chrome.exe');
            if (fs.existsSync(chromeExe)) abs.push(chromeExe);
          }
        }
      }
    }

    const programBases = [
      process.env['ProgramFiles'],
      process.env['ProgramFiles(x86)'],
      process.env['LOCALAPPDATA'],
      process.env['ProgramW6432'],
      process.env['SystemDrive'] ? `${process.env['SystemDrive']}\\` : 'C:\\',
    ].filter(Boolean);
    for (const base of programBases) {
      // Google Chrome 正式/ Beta/ Dev/ Canary
      for (const chan of ['Chrome', 'Chrome Beta', 'Chrome Dev', 'Chrome SxS']) {
        abs.push(path.join(base, 'Google', chan, 'Application', 'chrome.exe'));
      }
      // Microsoft Edge（基于 Chromium，可作为调试替代）
      abs.push(path.join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
      abs.push(path.join(base, 'Microsoft', 'Edge Beta', 'Application', 'msedge.exe'));
      abs.push(path.join(base, 'Microsoft', 'Edge Dev', 'Application', 'msedge.exe'));
      // 360/QQ等国内基于Chromium的浏览器兜底（极少情况用）
      abs.push(path.join(base, '360Chrome', 'Chrome', 'Application', '360chrome.exe'));
      abs.push(path.join(base, 'Tencent', 'QQBrowser', 'QQBrowser.exe'));
    }
    // 常见中文系统路径兜底
    abs.push(
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'D:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'D:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      'D:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    );
  } else if (process.platform === 'darwin') {
    abs.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
    abs.push('/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary');
    abs.push('/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta');
    abs.push('/Applications/Google Chrome Dev.app/Contents/MacOS/Google Chrome Dev');
    abs.push('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
    abs.push('/Applications/Chromium.app/Contents/MacOS/Chromium');
  } else {
    abs.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/google-chrome-beta',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/snap/bin/chromium',
      '/usr/bin/microsoft-edge',
    );
  }
  for (const p of abs) if (fs.existsSync(p)) return p;

  // 最后尝试 PATH 中的所有可能名称
  const pathNames = process.platform === 'win32'
    ? ['chrome.exe', 'msedge.exe', 'chromium.exe', '360chrome.exe']
    : process.platform === 'darwin'
      ? ['Google Chrome', 'Microsoft Edge', 'chromium']
      : ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge'];
  for (const name of pathNames) {
    try {
      const cp = spawnSync(name, ['--version'], { stdio: 'ignore' });
      if (cp.status === 0) return name;
    } catch { /* 忽略 */ }
  }

  return null;
}

export function defaultProfileDir() {
  return process.env.CALB_DEV_PROFILE || path.join(os.tmpdir(), 'calb-mes-dev-profile');
}

// ── 启动 Chrome ────────────────────────────────────────────────────────
export function launchChrome({ port = DEFAULT_PORT, profile, repoRoot = REPO_ROOT, url, headless = false } = {}) {
  const exe = findChromeExecutable();
  if (!exe) {
    const hint = process.platform === 'win32'
      ? '未在系统中找到 Chrome / Edge，请确认已安装；若装在非标准路径，可执行 set CHROME_PATH=D:\\你的路径\\chrome.exe 再运行 yarn dev'
      : '未在系统中找到 Chrome / Chromium / Edge，请安装后重试，或通过环境变量 CHROME_PATH 指定浏览器可执行文件路径';
    throw new Error(hint);
  }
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

  try {
    const child = spawn(exe, args, { detached: true, stdio: 'ignore' });
    child.unref();
    return { exe, args, pid: child.pid, profile: profile || defaultProfileDir() };
  } catch (e) {
    if (e.code === 'ENOENT') {
      const hint = process.platform === 'win32'
        ? `找不到浏览器可执行文件 ${exe}，请确认 Chrome/Edge 已安装，或设置环境变量 CHROME_PATH 指向你的 chrome.exe 路径`
        : `找不到浏览器可执行文件 ${exe}，请确认 Chrome/Chromium 已安装，或设置环境变量 CHROME_PATH 指向浏览器路径`;
      throw new Error(hint);
    }
    throw e;
  }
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
