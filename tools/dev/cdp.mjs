// tools/dev/cdp.mjs —— 开发期使用的极简 Chrome DevTools Protocol 客户端
//
// 零第三方依赖：只用 Node 18+ 内置的 fetch 与 WebSocket（Node 22+ 已默认提供）。
// 对外提供三个"开发期原子动作"：
//   1) 加载 / 重载扩展   reloadExtension()
//   2) 刷新受影响页面    reloadPages()
//   3) 探测扩展是否已加载 findOurExtensionTargets()
//
// 实测结论（Chrome 155）：
//   · 新版 Chrome 已屏蔽命令行 --load-extension，只能靠 Extensions.loadUnpacked 加载；
//   · 对已加载的扩展"再调一次 Extensions.loadUnpacked"即等价于一次真重载，
//     且不依赖任何扩展上下文、不会破坏扩展，磁盘上的新代码立即生效；
//   · 反过来，对由 Extensions.loadUnpacked 加载的扩展调用 chrome.runtime.reload()
//     会让扩展消失，因此它只作为老版本 Chrome 的备用手段。

import crypto from 'node:crypto';

export const DEFAULT_PORT = 9222;

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── 扩展 ID ────────────────────────────────────────────────────────────
// Chrome 为"未打包扩展"生成 ID 的规则：取扩展目录绝对路径的 sha256 前 32 个十六进制位，
// 再把 0-f 逐字符映射到 a-p。仅作提示用（Linux 上实测与 Chrome 返回值完全一致）；
// Windows/macOS 上路径大小写处理可能有差异，此时以调试接口返回的 ID 为准。
export function computeExtensionId(absDir) {
  const hex = crypto.createHash('sha256').update(absDir).digest('hex').slice(0, 32);
  return hex.replace(/[0-9a-f]/g, (c) => String.fromCharCode(97 + parseInt(c, 16)));
}

// ── 端口探测 ───────────────────────────────────────────────────────────
export async function waitForEndpoint(port, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) return await res.json();
    } catch { /* 端口还没起来，继续等 */ }
    await sleep(250);
  }
  return null;
}

// 用 HTTP 端点枚举目标（与 attachToTarget 所需的 targetId 完全一致）
export async function listTargets(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) });
  if (!res.ok) throw new Error(`枚举调试目标失败：HTTP ${res.status}`);
  return await res.json();
}

// ── CDP 客户端 ─────────────────────────────────────────────────────────
export class Cdp {
  constructor(ws, port) {
    this.ws = ws;
    this.port = port;
    this._id = 0;
    this._pending = new Map();
    this._closed = false;
    ws.addEventListener('message', (e) => {
      let msg;
      try { msg = JSON.parse(typeof e.data === 'string' ? e.data : e.data.toString()); } catch { return; }
      if (msg.id && this._pending.has(msg.id)) {
        const { resolve } = this._pending.get(msg.id);
        this._pending.delete(msg.id);
        resolve(msg);
      }
    });
    ws.addEventListener('close', () => {
      this._closed = true;
      for (const [, p] of this._pending) p.resolve({ error: { code: -1, message: '调试连接已关闭' } });
      this._pending.clear();
    });
  }

  static async connect(port) {
    const ver = await waitForEndpoint(port, 3000);
    if (!ver?.webSocketDebuggerUrl) throw new Error(`127.0.0.1:${port} 上没有可调试的 Chrome 实例`);
    const ws = new WebSocket(ver.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('连接调试端口超时')), 5000);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('连接调试端口失败')); }, { once: true });
    });
    return new Cdp(ws, port);
  }

  send(method, params = {}, sessionId) {
    if (this._closed) return Promise.resolve({ error: { code: -1, message: '调试连接已关闭' } });
    return new Promise((resolve) => {
      const id = ++this._id;
      this._pending.set(id, { resolve });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  async getTargets() {
    return listTargets(this.port);
  }

  async attach(targetId) {
    const r = await this.send('Target.attachToTarget', { targetId, flatten: true });
    if (r.error) throw new Error(`无法附加到目标：${r.error.message}`);
    return r.result.sessionId;
  }

  async detach(sessionId) {
    if (sessionId) await this.send('Target.detachFromTarget', { sessionId });
  }

  async evaluate(sessionId, expression, awaitPromise = false) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true }, sessionId);
    if (r.error) return { error: r.error.message };
    if (r.result?.exceptionDetails) return { error: r.result.exceptionDetails.text || '执行表达式抛错' };
    return { value: r.result?.result?.value };
  }

  async createTarget(url) {
    const r = await this.send('Target.createTarget', { url });
    if (r.error) throw new Error(`创建标签页失败：${r.error.message}`);
    return r.result.targetId;
  }

  async closeTarget(targetId) {
    if (targetId) await this.send('Target.closeTarget', { targetId });
  }

  close() {
    try { this.ws.close(); } catch { /* 忽略 */ }
  }
}

// ── 识别"我们自己的扩展" ───────────────────────────────────────────────
// 优先按扩展 ID 匹配；若 ID 算不准（Windows/macOS 路径大小写差异），
// 退而用"扩展目标指向 background.js"来识别（Chrome 自带组件扩展用的是
// background.html / service_worker.js，不会误伤）。
export function findOurExtensionTargets(targets, extId) {
  const ext = targets.filter((t) => t.url.startsWith('chrome-extension://'));
  const byId = ext.filter((t) => t.url.startsWith(`chrome-extension://${extId}/`));
  if (byId.length) return { targets: byId, how: 'id', id: extId };
  const bySw = ext.filter((t) => /^chrome-extension:\/\/[a-p]{32}\/background\.js$/.test(t.url));
  const id = bySw.length ? bySw[0].url.split('/')[2] : null;
  return { targets: bySw, how: bySw.length ? 'background.js' : 'none', id };
}

// ── 原子动作 1：确保扩展已加载 ─────────────────────────────────────────
export async function ensureExtensionLoaded(cdp, { repoRoot, extId }) {
  const targets = await cdp.getTargets();
  const found = findOurExtensionTargets(targets, extId);
  if (found.targets.length) return { loaded: true, how: 'already', id: found.id };

  const r = await cdp.send('Extensions.loadUnpacked', { path: repoRoot });
  if (r.error) {
    // -32601 = Method not found：老版本 Chrome 没有这个接口。
    // 这种情况下扩展通常已由命令行 --load-extension 加载（只是此刻没有运行中的目标）。
    return { loaded: false, unsupported: r.error.code === -32601, error: r.error.message };
  }
  return { loaded: true, how: 'loaded', id: r.result?.id };
}

// 在扩展上下文里执行 chrome.runtime.reload()：老版本 Chrome（命令行加载扩展）的重载方式。
async function runtimeReload(cdp, extId) {
  const targets = await cdp.getTargets();
  const own = (await findOurExtensionTargets(targets, extId)).targets;
  let carrier = own.find((t) => t.type === 'service_worker') || own[0];

  let temporaryTab = null;
  if (!carrier) {
    // 扩展没有运行中的上下文（Service Worker 处于休眠），临时开一个扩展页作为载体
    try {
      temporaryTab = await cdp.createTarget(`chrome-extension://${extId}/options.html`);
      await sleep(600);
      carrier = (await cdp.getTargets()).find((t) => t.id === temporaryTab);
    } catch { /* 打不开就交给下面报错 */ }
  }
  if (!carrier) return { ok: false, error: '找不到扩展上下文，且临时扩展页也打不开' };

  try {
    const session = await cdp.attach(carrier.id);
    const ev = await cdp.evaluate(session, 'chrome.runtime.reload(); "ok"');
    await cdp.detach(session).catch(() => {});
    return ev.error ? { ok: false, error: ev.error } : { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    if (temporaryTab) await cdp.closeTarget(temporaryTab).catch(() => {});
  }
}

// ── 原子动作 2：重载扩展 ───────────────────────────────────────────────
// 按"能力"选择方式，而不是猜扩展是怎么被加载的：
//   · 调试接口可用（新版 Chrome）→ 再调一次 Extensions.loadUnpacked 即为重载；
//   · 接口不存在（老版本 Chrome）→ 扩展必然是命令行 --load-extension 加载的，
//     在扩展上下文里执行 chrome.runtime.reload()。
// 说明：对由 Extensions.loadUnpacked 加载的扩展调用 chrome.runtime.reload() 会让扩展消失，
//       所以只有在接口不存在时才走那条路，不能反过来。
export async function reloadExtension(cdp, { repoRoot, extId }) {
  const r = await cdp.send('Extensions.loadUnpacked', { path: repoRoot });
  if (!r.error) return { ok: true, how: 'Extensions.loadUnpacked' };

  // 走不到就退：老版本 Chrome 没有这个接口（-32601），或者这个接口在当前扩展的加载方式下
  // 不接受"重复加载"，两种情况的正确做法都是在扩展上下文里执行 chrome.runtime.reload()。
  const viaContext = await runtimeReload(cdp, extId);
  if (viaContext.ok) {
    const note = r.error.code === -32601 ? '' : `（调试接口返回：${r.error.message}）`;
    return { ok: true, how: 'chrome.runtime.reload()', note };
  }
  return {
    ok: false,
    error: `调试接口重载失败：${r.error.message}；扩展上下文重载也失败：${viaContext.error}`,
  };
}

// ── 原子动作 3：刷新页面（让 content script 重新注入）────────────────────
export async function reloadPages(cdp, { match = '', exclude = [] } = {}) {
  const targets = (await cdp.getTargets())
    .filter((t) => t.type === 'page' && /^https?:\/\//i.test(t.url))
    .filter((t) => (match ? t.url.includes(match) : true))
    .filter((t) => !exclude.some((x) => t.url.includes(x)));

  const done = [];
  const failed = [];
  for (const t of targets) {
    try {
      const session = await cdp.attach(t.id);
      await cdp.send('Page.reload', { ignoreCache: true }, session);
      await cdp.detach(session);
      done.push(t.url);
    } catch (e) {
      failed.push({ url: t.url, error: e.message });
    }
  }
  return { done, failed };
}
