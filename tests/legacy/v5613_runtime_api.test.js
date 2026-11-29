/* ================================================================
 * v5613_runtime_api.test.js —— 运行时 API 面验证（Node vm 真实执行源码）
 *
 * 说明：扩展主世界脚本（core/utils.js 等）是按需注入的（用户触发查询时才注入），
 *       普通页面上不会有这些全局对象，因此这里用 vm 直接装载源码验证 API 面。
 *
 * 断言：
 *   A1 CALB_MES_UTILS.getCacheDomainKey 为函数（域名绑定入口）
 *   A2 CALB_MES_UTILS.loadCacheWithDomain 为函数（配置页/面板展示域名）
 *   A3 CALB_MES_UTILS.buildFilledConfigFileName 已移除（不再产出回填文件名）
 *   A4 CALB_MES_UTILS 仍导出 loadCache / saveCache（按域名缓存读写保留）
 *   A5 exporter.applyTagIdUpdates 仍定义并导出（ID 运行时回填保留）
 *   A6 runner 不再派发 calb-mes-xlsx-export 回填文件事件
 *
 * 用法：node v5613_runtime_api.test.js [扩展目录]
 * ================================================================ */
'use strict';
const path = require('path');
const fs = require('fs');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const EXT = path.resolve(process.argv[2] || path.join(ROOT, '../..'));

// ---- 装载 core/utils.js（真实执行 IIFE） ----
const sandbox = {};
sandbox.window = sandbox;
sandbox.location = { origin: 'https://mes-a.calb-tech.com', hostname: 'mes-a.calb-tech.com' };
sandbox.CALB_MES_CONFIG = { STORAGE_KEYS: { TAG_CACHE: 'calb_tag_id_cache', CHANGE_LOG: 'calb_change_log' } };
const store = {};
sandbox.CALB_MES_STORAGE = {
  getAsync: (keys) => Promise.resolve((keys || []).reduce((o, k) => { if (store[k] !== undefined) o[k] = store[k]; return o; }, {})),
  setAsync: (d) => { Object.keys(d || {}).forEach(k => { store[k] = d[k]; }); return Promise.resolve(); },
};
sandbox.setTimeout = setTimeout; sandbox.clearTimeout = clearTimeout;
sandbox.CustomEvent = function (t, o) { this.type = t; this.detail = o && o.detail; };
sandbox.dispatchEvent = () => {};
sandbox.document = { createElement: () => ({}), body: { appendChild() {}, removeChild() {} } };
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(EXT, 'core', 'utils.js'), 'utf8'), sandbox, { filename: 'utils.js' });

const U = sandbox.CALB_MES_UTILS || {};
const exporterSrc = fs.readFileSync(path.join(EXT, 'core', 'exporter.js'), 'utf8');
const runnerSrc = fs.readFileSync(path.join(EXT, 'core', 'runner.js'), 'utf8');

// runner 中不再有任何 calb-mes-xlsx-export 派发（回填文件已取消）
const runnerDispatchesXlsxExport = /dispatchEvent\(\s*new CustomEvent\(\s*['"]calb-mes-xlsx-export['"]/.test(runnerSrc);

const checks = {
  'A1 getCacheDomainKey 为函数': typeof U.getCacheDomainKey === 'function',
  'A2 loadCacheWithDomain 为函数': typeof U.loadCacheWithDomain === 'function',
  'A3 buildFilledConfigFileName 已移除': typeof U.buildFilledConfigFileName === 'undefined',
  'A4 loadCache / saveCache 保留': typeof U.loadCache === 'function' && typeof U.saveCache === 'function',
  'A5 exporter.applyTagIdUpdates 仍定义并导出':
    /function applyTagIdUpdates\s*\(/.test(exporterSrc) && /applyTagIdUpdates\s*,/.test(exporterSrc),
  'A6 runner 不再派发 calb-mes-xlsx-export（回填文件已取消）': !runnerDispatchesXlsxExport,
};

const total = Object.keys(checks).length;
const passed = Object.values(checks).filter(Boolean).length;
const report = {
  tag: 'v5613运行时API', ext: path.basename(EXT), passed, total, checks,
  detail: {
    utilsExportKeys: Object.keys(U).sort(),
    runnerDispatchesXlsxExport,
  },
};
const out = path.join(ROOT, '回归测试截图', 'v5613_runtime_api_report.json');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
console.log(`\n[v5613 运行时API] ${passed}/${total} 通过 → ${out}`);
process.exit(passed === total ? 0 : 1);
