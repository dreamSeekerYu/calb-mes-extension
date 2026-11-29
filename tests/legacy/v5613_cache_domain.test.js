/* ================================================================
 * v5613_cache_domain.test.js —— 采集编码 ID 缓存「域名绑定 + 切换清空」单元测试
 *
 * 被测源码：<EXT>/core/utils.js 的 loadCache / saveCache /
 *           loadCacheWithDomain / getCacheDomainKey / _persistCache
 *
 * 断言：
 *   D1  saveCache 落盘结构为 { __domain, data }，域名取当前 location.origin
 *   D2  同域名 loadCache 能取回缓存本体
 *   D3  切到新域名后 loadCache 返回 {}（缓存整体失效）
 *   D4  切域名后「真正清空落盘」：旧域名数据即刻被覆写为「当前域名 + 空 data」
 *   D5  新域名下写入新缓存，互不串味
 *   D6  切回原域名仍为空（旧缓存不可恢复，必须重查）
 *   D7  旧结构（裸 map，无 __domain）按当前域名兼容，并规范化落盘补 __domain
 *   D8  loadCacheWithDomain 的 matched / domain / currentDomain 判定正确
 *   D9  改动日志（CHANGE_LOG）跨域名全局保留，不被清空
 *
 * 用法：node v5613_cache_domain.test.js [扩展目录]
 * ================================================================ */
'use strict';
const path = require('path');
const fs = require('fs');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const EXT = path.resolve(process.argv[2] || path.join(ROOT, '../..'));
const SRC = path.join(EXT, 'core', 'utils.js');

const TAG_CACHE = 'calb_tag_id_cache';
const CHANGE_LOG = 'calb_change_log';

/** 用给定 origin + 共享 store 装载一份 utils.js */
function makeEnv(origin, store) {
  const sandbox = {};
  sandbox.window = sandbox;
  sandbox.location = { origin, hostname: origin.replace(/^https?:\/\//, '').split(':')[0] };
  sandbox.CALB_MES_CONFIG = { STORAGE_KEYS: { TAG_CACHE, CHANGE_LOG } };
  sandbox.CALB_MES_STORAGE = {
    getAsync(keys) {
      const o = {};
      (keys || []).forEach(k => { if (store[k] !== undefined) o[k] = store[k]; });
      return Promise.resolve(o);
    },
    setAsync(d) { Object.keys(d || {}).forEach(k => { store[k] = d[k]; }); return Promise.resolve(); },
  };
  sandbox.setTimeout = setTimeout;
  sandbox.clearTimeout = clearTimeout;
  sandbox.CustomEvent = function (t, o) { this.type = t; this.detail = o && o.detail; };
  sandbox.dispatchEvent = () => {};
  sandbox.document = { createElement: () => ({}), body: { appendChild() {}, removeChild() {} } };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(SRC, 'utf8'), sandbox, { filename: SRC });
  return sandbox.CALB_MES_UTILS;
}

const checks = {};
const detail = {};
const A = 'https://mes-a.calb-tech.com';
const B = 'https://mes-b.calb-tech.com:8443';
const store = {};

(async () => {
  // ---- 域名 A：写入缓存 ----
  const uA = makeEnv(A, store);
  detail.domainA = uA.getCacheDomainKey();
  checks['D1a getCacheDomainKey 返回 location.origin'] = uA.getCacheDomainKey() === A;

  await uA.saveCache({ tag1: 'id1', tag2: 'id2' });
  detail.afterSaveA = JSON.parse(JSON.stringify(store[TAG_CACHE]));
  checks['D1b saveCache 落盘结构含 __domain/data'] =
    store[TAG_CACHE] && store[TAG_CACHE].__domain === A &&
    store[TAG_CACHE].data && store[TAG_CACHE].data.tag1 === 'id1' &&
    Object.keys(store[TAG_CACHE].data).length === 2;

  const loadedA = await uA.loadCache();
  checks['D2 同域名 loadCache 取回缓存本体'] =
    loadedA.cache && loadedA.cache.tag1 === 'id1' && Object.keys(loadedA.cache).length === 2;

  // 写入日志（跨域名应保留）
  await uA.appendLogs([{ ts: Date.now(), action: '新增', tagCode: 'tag1', newId: 'id1' }]);

  // ---- 切到域名 B ----
  const uB = makeEnv(B, store);
  const loadedB = await uB.loadCache();
  detail.loadedB_cache = JSON.parse(JSON.stringify(loadedB.cache));
  checks['D3 切换域名后 loadCache 返回空（整体失效）'] =
    loadedB.cache && Object.keys(loadedB.cache).length === 0;
  checks['D9 改动日志跨域名保留'] = loadedB.log && loadedB.log.length === 1;

  // 清空是「异步落盘」，等一个微任务周期
  await new Promise(r => setTimeout(r, 30));
  detail.afterSwitchB = JSON.parse(JSON.stringify(store[TAG_CACHE]));
  checks['D4 切换后真正清空落盘（覆写为当前域名+空data）'] =
    store[TAG_CACHE] && store[TAG_CACHE].__domain === B &&
    store[TAG_CACHE].data && Object.keys(store[TAG_CACHE].data).length === 0;

  // ---- B 下写入新缓存 ----
  await uB.saveCache({ tag9: 'id9' });
  const loadedB2 = await uB.loadCache();
  checks['D5 新域名下写入新缓存且不串味'] =
    loadedB2.cache.tag9 === 'id9' && loadedB2.cache.tag1 === undefined &&
    Object.keys(loadedB2.cache).length === 1;

  // ---- 切回 A ----
  const uA2 = makeEnv(A, store);
  const loadedA2 = await uA2.loadCache();
  detail.backToA = JSON.parse(JSON.stringify(loadedA2.cache));
  checks['D6 切回原域名仍为空（必须重查）'] = Object.keys(loadedA2.cache).length === 0;

  // ---- 旧结构兼容 ----
  store[TAG_CACHE] = { legacy1: 'L1', legacy2: 'L2' };
  const uC = makeEnv(A, store);
  const loadedC = await uC.loadCache();
  checks['D7a 旧结构裸 map 被视作当前域名缓存'] =
    loadedC.cache.legacy1 === 'L1' && Object.keys(loadedC.cache).length === 2;
  await new Promise(r => setTimeout(r, 30));
  detail.legacyNormalized = JSON.parse(JSON.stringify(store[TAG_CACHE]));
  checks['D7b 旧结构被规范化落盘（补 __domain）'] =
    store[TAG_CACHE] && store[TAG_CACHE].__domain === A &&
    store[TAG_CACHE].data && store[TAG_CACHE].data.legacy2 === 'L2';

  // ---- loadCacheWithDomain ----
  const infoSame = await uC.loadCacheWithDomain();
  checks['D8a loadCacheWithDomain 匹配时 matched=true'] =
    infoSame.matched === true && infoSame.domain === A && infoSame.currentDomain === A &&
    Object.keys(infoSame.data).length === 2;

  const uD = makeEnv(B, store);
  const infoDiff = await uD.loadCacheWithDomain();
  checks['D8b loadCacheWithDomain 不匹配时 matched=false 且 data 为空'] =
    infoDiff.matched === false && infoDiff.domain === A && infoDiff.currentDomain === B &&
    Object.keys(infoDiff.data).length === 0;

  // ---- 输出 ----
  const total = Object.keys(checks).length;
  const passed = Object.values(checks).filter(Boolean).length;
  const report = { tag: 'v5613缓存域名', ext: path.basename(EXT), passed, total, checks, detail };
  const outFile = path.join(ROOT, '回归测试截图', 'v5613_cache_domain_report.json');
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2));

  console.log(JSON.stringify(report, null, 2));
  console.log(`\n[v5613 缓存域名] ${passed}/${total} 通过 → ${outFile}`);
  process.exit(passed === total ? 0 : 1);
})().catch(e => { console.error('测试异常：', e); process.exit(2); });
