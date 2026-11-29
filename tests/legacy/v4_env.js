/* ================================================================
 * v4_env.js —— v4.1.0 分层架构 jsdom 测试环境装配
 *
 * 装配真实源码：config/base.js → core/utils.js → core/api.js →
 *   core/exporter.js → core/taskOp.js → core/planner.js →
 *   core/taskManager.js → core/runner.js → config/runtime.js
 *
 * 打桩：fetch（按接口路径分发）、chrome.storage（CALB_MES_STORAGE）、
 *   xlsx 下载（triggerXlsxDownload）、CPK（避免真实统计干扰断言）。
 * ================================================================ */
'use strict';
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const EXT = process.env.CALB_EXT_DIR || path.resolve(__dirname, '../..');

function jsonRes(rows) {
    return { ok: true, status: 200, text: async () => JSON.stringify({ rows }) };
}

/**
 * @param {Object} cfg
 *   cfg.runtime        —— __CALB_MES_RUNTIME_CONFIG__（测点/模式来源）
 *   cfg.pendingCodes   —— window.__CALB_MES_PENDING_CODES__（包码原文）
 *   cfg.measureRows    —— (params) => rows    量测接口返回
 *   cfg.bindingRows    —— (params) => rows    虚拟绑定接口返回
 *   cfg.idRows         —— (params) => rows    ID 查询接口返回
 *   cfg.cpkRemove      —— 是否让 CPK 预处理产生删减（触发双份导出）
 *   cfg.throwOnExport  —— 让 exportCSV 抛错（触发 fileFail）
 *   cfg.maxFileConc    —— 覆盖 MAX_CONCURRENCY
 *   cfg.maxRequestBlock—— 覆盖 MAX_REQUEST_BLOCK（触发预估超阈值保护）
 *   cfg.noTaskManager  —— 不加载 taskManager（只测 runner 主流程）
 */
function createEnv(cfg) {
    cfg = cfg || {};
    const dom = new JSDOM(
        '<!doctype html><html><head><meta name="_csrf" content="TKN"></head><body></body></html>',
        { runScripts: 'dangerously', url: 'https://mes.example.com/calb_mes/index', pretendToBeVisual: true }
    );
    const win = dom.window;

    // ---------- 桩：chrome.storage ----------
    win.CALB_MES_STORAGE = { getAsync: async () => ({}), setAsync: async () => ({}) };

    // ---------- 桩：fetch ----------
    const requests = [];
    let inflight = 0, maxInflight = 0;
    win.fetch = async function (url, opts) {
        const u = String(url);
        const p = {};
        if (opts && opts.body && typeof opts.body.forEach === 'function') opts.body.forEach((v, k) => { p[k] = v; });
        inflight++; maxInflight = Math.max(maxInflight, inflight);
        requests.push({ url: u, params: p, t: Date.now() });
        await new Promise(r => win.setTimeout(r, 1));
        inflight--;
        if (u.includes('/report/product/data/query/ui')) return jsonRes(cfg.measureRows ? cfg.measureRows(p) : []);
        if (u.includes('/calb/ly/product/binding/relation/query')) return jsonRes(cfg.bindingRows ? cfg.bindingRows(p) : []);
        if (u.includes('/report/data/record/tag/query')) {
            const rows = cfg.idRows ? cfg.idRows(p) : [{ tagCode: p.tagCode, tagId: 'ID_' + p.tagCode }];
            return jsonRes(rows);
        }
        return jsonRes([]);
    };

    const downloads = [];
    const load = f => win.eval(fs.readFileSync(path.join(EXT, f), 'utf8'));

    // ---------- 0) 可选：强制单路串行（必须在 config/base.js 加载前设置） ----------
    // base.js 在初始化时一次性读取 window.__CALB_MES_API_CONFIG__，
    // 因此 forceSerial 必须在此之前注入，否则 FORCE_SINGLE_SERIAL 不生效。
    if (cfg.forceSerial != null) {
        win.__CALB_MES_API_CONFIG__ = { forceSerial: !!cfg.forceSerial };
    }

    // ---------- 1) 基础配置 + 工具 ----------
    ['config/base.js', 'core/utils.js'].forEach(load);

    // 下载桩：必须在 exporter.js 加载前挂到 utils 上（exporter 靠解构持有）
    win.CALB_MES_UTILS.triggerXlsxDownload = (fileName, columnsConfig, aoa, sheetName) => {
        downloads.push({ fileName, sheetName, rows: Math.max(0, (aoa ? aoa.length : 0) - 1) });
    };
    // CPK 桩：必须在 exporter.js 加载前挂（exporter 解构持有）
    const cpkSummaries = [];
    win.CALB_MES_CPK = {
        collect(opt, data) {
            return { cleaned: data, removedByResult: cfg.cpkRemove ? 1 : 0, removedByDedup: 0 };
        },
        collectEmpty() {},
        exportCleaned(result, opt, columnsConfig, fileName) {
            downloads.push({ fileName, sheetName: 'cleaned', rows: (result && result.cleaned || []).length });
        },
        exportCpkSummary() { cpkSummaries.push(1); },
    };

    // ---------- 2) 请求层 / 事件层 / 导出层 ----------
    ['core/api.js'].forEach(load);
    ['core/taskOp.js'].forEach(load);
    ['core/planner.js'].forEach(load);
    if (!cfg.noTaskManager) ['core/taskManager.js'].forEach(load);
    ['core/exporter.js'].forEach(load);
    if (cfg.throwOnExport) {
        win.CALB_MES_EXPORTER.exportCSV = async () => { throw new Error('模拟导出异常'); };
    }

    // 加速
    const C = win.CALB_MES_CONFIG;
    C.CHUNK_PAUSE_MS = 0;
    C.TAG_ID_CHAIN_INTERVAL = 0;
    C.RETRY_BASE_INTERVAL = 1;
    C.STAGE_GAP_MS = 0;
    C.MAX_RETRY = 0;
    if (cfg.maxFileConc) C.MAX_CONCURRENCY = cfg.maxFileConc;
    if (cfg.maxRequestBlock) C.MAX_REQUEST_BLOCK = cfg.maxRequestBlock;

    // ---------- 3) 运行时配置（必须在 runtime.js 加载前就位） ----------
    win.__CALB_MES_RUNTIME_CONFIG__ = cfg.runtime || {};
    win.__CALB_MES_PENDING_CODES__ = cfg.pendingCodes || '';
    win.__CALB_MES_CPK_ENABLED__ = cfg.cpkEnabled !== false;

    // ---------- 4) 调度器 ----------
    ['core/runner.js'].forEach(load);
    ['config/runtime.js'].forEach(load);

    const errors = [];
    win.addEventListener('calb-mes-error', e => errors.push(e.detail && e.detail.msg));
    let doneDetail = null;
    win.addEventListener('calb-mes-done', e => { doneDetail = e.detail; });

    return {
        win, dom, downloads, requests, errors,
        EXT,
        get maxInflight() { return maxInflight; },
        resetMaxInflight() { maxInflight = 0; },
        get doneDetail() { return doneDetail; },
        RUNNER: win.CALB_MES_RUNNER,
        TASK: win.CALB_MES_TASK,
        API: win.CALB_MES_API,
        UTILS: win.CALB_MES_UTILS,
        CONFIG: C,
        snapshot: () => (win.CALB_MES_TASK && win.CALB_MES_TASK.snapshot ? win.CALB_MES_TASK.snapshot() : null),
        /** 测量接口发出的请求 */
        measureReqs: () => requests.filter(r => r.url.includes('/report/product/data/query/ui')),
        bindingReqs: () => requests.filter(r => r.url.includes('/calb/ly/product/binding/relation/query')),
        idReqs: () => requests.filter(r => r.url.includes('/report/data/record/tag/query')),
    };
}

module.exports = { createEnv, EXT };
