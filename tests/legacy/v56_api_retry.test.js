/* ================================================================
 * v56_api_retry.test.js —— 接口层「致命错误不重试」专项测试（v5.6.6 新增）
 *
 * 验收点：
 *   1) HTTP 404：只发 1 次请求（不重试），错误信息含 404 与中文提示「接口地址」
 *   2) HTTP 403：同上（4xx 均视为致命）
 *   3) HTTP 500：仍按 MAX_RETRY 重试（共 1+MAX_RETRY 次）
 *   4) HTTP 429：属于可重试的 4xx 例外，仍重试
 *   主链路 core/api.js 与装配实际 plugins/assembly-actual/core/api.js 行为一致
 *
 * 用法：node v56_api_retry.test.js [扩展目录]
 * ================================================================ */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const EXT = path.resolve(process.argv[2] || path.resolve(__dirname, '../..'));
const MAX_RETRY = 3;

function makeEnv(fetchImpl) {
  const CONFIG = {
    BASE_URL: 'http://mock.local',
    MEASURE_PATH: '/m', VIRTUAL_PATH: '/v', TAG_ID_PATH: '/t',
    ASSEMBLY_PATH: '/asm', ASSEMBLY_DL_PATH: '/asm-dl',
    MAX_RETRY, RETRY_BASE_INTERVAL: 1, REQUEST_TIMEOUT_MS: 5000,
    X_CSRF_TOKEN: 'tok', QUERY_PAGE_SIZE: 1000, TAG_ID_CHAIN_INTERVAL: 0,
  };
  const win = {};
  win.CALB_MES_UTILS = {
    sleep: () => new Promise((r) => setTimeout(r, 0)),
    stats: {}, CONFIG, emitProgress: () => {},
    formatDateTime: (d) => String(d),
  };
  win.CALB_MES_TAG_ID_MAP = null;
  const ctx = {
    window: win, console: { log: () => {}, warn: () => {}, error: () => {} },
    setTimeout, clearTimeout, AbortController, URLSearchParams,
    JSON, Math, Date, Promise, Error, isFinite, fetch: fetchImpl,
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(EXT, 'core/api.js'), 'utf8'), ctx, { filename: 'core/api.js' });
  vm.runInContext(fs.readFileSync(path.join(EXT, 'plugins/assembly-actual/core/api.js'), 'utf8'), ctx, { filename: 'asm/api.js' });
  return win;
}

function resp(status) {
  return { ok: status >= 200 && status < 300, status, text: async () => '' };
}

async function countCalls(fetchImpl, invoke) {
  let calls = 0;
  const win = makeEnv(async (u, o) => { calls++; return fetchImpl(); });
  let err = null;
  try { await invoke(win); } catch (e) { err = e; }
  return { calls, err };
}

const results = [];
const check = (name, ok, extra) => { results.push([name, !!ok, extra]); };

(async () => {
  // ---- 主链路：404 / 403 / 500 / 429 / 2xx ----
  let r = await countCalls(() => resp(404), (w) => w.CALB_MES_API.queryMeasure({ tagIdList: '1' }, 'CODE1'));
  check('core 404 只请求 1 次（不重试）', r.calls === 1, 'calls=' + r.calls);
  check('core 404 报错含 404 且含中文提示「接口地址」',
    r.err && /404/.test(r.err.message) && /接口地址/.test(r.err.message), r.err && r.err.message);

  r = await countCalls(() => resp(403), (w) => w.CALB_MES_API.queryMeasure({ tagIdList: '1' }, 'CODE1'));
  check('core 403 只请求 1 次（不重试）', r.calls === 1, 'calls=' + r.calls);

  r = await countCalls(() => resp(500), (w) => w.CALB_MES_API.queryMeasure({ tagIdList: '1' }, 'CODE1'));
  check('core 500 仍重试（共 1+' + MAX_RETRY + ' 次）', r.calls === 1 + MAX_RETRY, 'calls=' + r.calls);

  r = await countCalls(() => resp(429), (w) => w.CALB_MES_API.queryMeasure({ tagIdList: '1' }, 'CODE1'));
  check('core 429 属于可重试例外，仍重试', r.calls === 1 + MAX_RETRY, 'calls=' + r.calls);

  r = await countCalls(() => ({ ok: true, status: 200, text: async () => '{"rows":[]}' }),
    (w) => w.CALB_MES_API.queryMeasure({ tagIdList: '1' }, 'CODE1'));
  check('core 200 正常返回（1 次）', r.calls === 1 && !r.err, 'calls=' + r.calls);

  // ---- 装配实际：404 / 500 ----
  r = await countCalls(() => resp(404), (w) => w.CALB_MES_ASSEMBLY_API.queryAssembly({}, 'BAR1'));
  check('asm 404 只请求 1 次（不重试）', r.calls === 1, 'calls=' + r.calls);
  check('asm 404 报错含 404 且含中文提示「接口地址」',
    r.err && /404/.test(r.err.message) && /接口地址/.test(r.err.message), r.err && r.err.message);

  r = await countCalls(() => resp(500), (w) => w.CALB_MES_ASSEMBLY_API.queryAssembly({}, 'BAR1'));
  check('asm 500 仍重试（共 1+' + MAX_RETRY + ' 次）', r.calls === 1 + MAX_RETRY, 'calls=' + r.calls);

  const failed = results.filter((x) => !x[1]);
  console.log('===== 接口重试行为专项测试[' + path.basename(EXT) + '] =====');
  results.forEach(([n, ok, ex]) => console.log((ok ? '  ✅ ' : '  ❌ ') + n + (ex ? '  [' + ex + ']' : '')));
  console.log('===== ' + (failed.length ? '存在失败：' + failed.length : '全部通过') + ' =====');
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error('测试执行失败:', e && e.stack || e); process.exit(2); });
