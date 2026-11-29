/* ================================================================
 * v56_env.js —— v5.6.0 分层架构 jsdom 测试环境装配
 *
 * 按 bootstrap.js 的依赖顺序装配真实源码：
 *   config/base.js → core/utils.js →
 *   shared/scheduler.js → shared/endpoint-gate.js → shared/queue.js →
 *   core/api.js → core/cpk.js(stub) → core/exporter.js → core/taskOp.js →
 *   core/planner.js → core/runner.js → config/runtime.js →
 *   core/taskStyle.js → core/taskManager.js → core/taskModal.js → core/runLogger.js
 *
 * 打桩：fetch（按接口路径分发）、chrome.storage、面板 shadow、
 *       canvas 2d 上下文、xlsx 下载、CPK、Blob / URL。
 * ================================================================ */
'use strict';
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const EXT = process.env.CALB_EXT_DIR || path.resolve(__dirname, '../..');

function jsonRes(rows) {
    return { ok: true, status: 200, text: async () => JSON.stringify({ rows }) };
}

function makeCanvasCtx() {
    const noop = () => {};
    const store = {};
    return new Proxy(store, {
        get(t, k) {
            if (k in t) return t[k];
            if (k === 'measureText') return () => ({ width: 8 });
            if (k === 'createLinearGradient' || k === 'createRadialGradient') return () => ({ addColorStop: noop });
            if (k === 'getImageData') return () => ({ data: new Uint8ClampedArray(4), width: 1, height: 1 });
            if (k === 'putImageData') return noop;
            if (k === 'canvas') return { width: 100, height: 100 };
            return noop;
        },
        set(t, k, v) { t[k] = v; return true; }
    });
}

/**
 * @param {Object} cfg
 *   cfg.runtime         —— window.__CALB_MES_RUNTIME_CONFIG__
 *   cfg.apiConfig       —— window.__CALB_MES_API_CONFIG__（分片/抽样等）
 *   cfg.pendingCodes    —— 包码原文
 *   cfg.measureRows     —— (params)=>rows
 *   cfg.bindingRows     —— (params)=>rows
 *   cfg.idRows          —— (params)=>rows
 *   cfg.cpkRemove       —— CPK 预处理产生删减
 *   cfg.throwOnExport   —— exportCSV 抛错
 *   cfg.noTaskManager   —— 不加载 taskManager/taskModal
 *   cfg.autoReady       —— 是否自动触发 runtime ready（默认 true）
 */
function createEnv(cfg) {
    cfg = cfg || {};
    const dom = new JSDOM(
        '<!doctype html><html><head><meta name="_csrf" content="TKN"></head><body></body></html>',
        { runScripts: 'dangerously', url: 'https://mes.example.com/calb_mes/index', pretendToBeVisual: true }
    );
    const win = dom.window;

  // 捕获 closed shadow（v5.6.30 起弹窗挂在独立 closed shadow 内，外部 element.shadowRoot 取不到）
  require('./_shadow').patchShadow(win);

    // ---------- canvas 桩 ----------
    if (win.HTMLCanvasElement) {
        win.HTMLCanvasElement.prototype.getContext = function () { return makeCanvasCtx(); };
        win.HTMLCanvasElement.prototype.toDataURL = function () { return 'data:image/png;base64,'; };
        win.HTMLCanvasElement.prototype.toBlob = function (cb) {
            try { cb(new win.Blob(['x'], { type: 'image/png' })); } catch (e) { cb(null); }
        };
    }
    win.devicePixelRatio = 2;
    if (!win.URL.createObjectURL) win.URL.createObjectURL = () => 'blob:test';
    if (!win.URL.revokeObjectURL) win.URL.revokeObjectURL = () => {};

    // ---------- MessageChannel 桩（shared/scheduler.js 的 nextTick 依赖）----------
    if (!win.MessageChannel) {
        win.MessageChannel = class MessageChannelStub {
            constructor() {
                const deliver = (port, data) => {
                    win.setTimeout(() => {
                        const h = port.onmessage;
                        if (typeof h === 'function') { try { h({ data }); } catch (e) { console.error(e); } }
                    }, 0);
                };
                const mkPort = () => {
                    const port = {
                        onmessage: null,
                        start() {}, close() {},
                        addEventListener(t, f) { if (t === 'message') port.onmessage = f; },
                        removeEventListener() {},
                    };
                    return port;
                };
                const port1 = mkPort(), port2 = mkPort();
                port1.postMessage = (data) => deliver(port2, data);
                port2.postMessage = (data) => deliver(port1, data);
                this.port1 = port1; this.port2 = port2;
            }
        };
    }
    if (!win.queueMicrotask) win.queueMicrotask = (cb) => Promise.resolve().then(cb);
    if (!win.performance || typeof win.performance.now !== 'function') {
        const t0 = Date.now();
        win.performance = win.performance || {};
        win.performance.now = () => Date.now() - t0;
    }

    // ---------- 面板 shadow（taskModal.waitShadow 需要 window.__CALB_PANEL_SHADOW__）----------
    const host = win.document.createElement('div');
    host.id = 'calb-mes-host';
    win.document.body.appendChild(host);
    let shadow = null;
    if (host.attachShadow) {
        shadow = host.attachShadow({ mode: 'open' });
        shadow.innerHTML = '<div id="panel"><div class="hd"><div class="hd-right"></div></div></div>';
        if (typeof shadow.getElementById !== 'function') {
            shadow.getElementById = (id) => shadow.querySelector('#' + id);
        }
    }
    win.__CALB_PANEL_SHADOW__ = shadow;

    // ---------- storage 桩 ----------
    win.CALB_MES_STORAGE = { getAsync: async () => ({}), setAsync: async () => ({}) };

    // ---------- fetch 桩 ----------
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
            return jsonRes(cfg.idRows ? cfg.idRows(p) : [{ tagCode: p.tagCode, tagId: 'ID_' + p.tagCode }]);
        }
        return jsonRes([]);
    };

    const downloads = [];
    const load = f => win.eval(fs.readFileSync(path.join(EXT, f), 'utf8'));

    if (cfg.forceSerial != null) win.__CALB_MES_API_CONFIG__ = { forceSerial: !!cfg.forceSerial };
    if (cfg.apiConfig) win.__CALB_MES_API_CONFIG__ = Object.assign({}, win.__CALB_MES_API_CONFIG__, cfg.apiConfig);

    // ---------- 1) 基础配置 + 工具 ----------
    ['config/base.js', 'core/utils.js'].forEach(load);

    // 下载桩（exporter 靠解构持有，须在 exporter 加载前挂上）
    win.CALB_MES_UTILS.triggerXlsxDownload = (fileName, columnsConfig, aoa, sheetName) => {
        downloads.push({ fileName, sheetName, rows: Math.max(0, (aoa ? aoa.length : 0) - 1) });
    };
    // CPK 桩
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

    // ---------- 2) 共享调度 + 请求层 ----------
    ['shared/scheduler.js', 'shared/queue.js', 'shared/endpoint-gate.js'].forEach(load);
    ['core/api.js'].forEach(load);
    ['core/taskOp.js'].forEach(load);
    ['core/planner.js'].forEach(load);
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

    // ---------- 3) 运行时配置 ----------
    win.__CALB_MES_RUNTIME_CONFIG__ = cfg.runtime || {};
    win.__CALB_MES_PENDING_CODES__ = cfg.pendingCodes || '';
    win.__CALB_MES_CPK_ENABLED__ = cfg.cpkEnabled !== false;

    // ---------- 4) 调度器 + 运行时 ----------
    ['core/runner.js'].forEach(load);
    ['config/runtime.js'].forEach(load);
    // 立即触发 runtime ready（避免 300ms 兜底等待）
    if (cfg.autoReady !== false) {
        win.dispatchEvent(new win.CustomEvent('__calb_mes_api_resp__', { detail: cfg.apiConfig || {} }));
    }

    // ---------- 5) isolated 侧：样式 / 任务管理 / 弹窗 / 日志 ----------
    if (!cfg.noTaskManager) {
        ['core/taskStyle.js', 'core/taskManager.js', 'core/taskModal.js', 'core/runLogger.js'].forEach(load);
    }

    const errors = [];
    win.addEventListener('calb-mes-error', e => errors.push(e.detail && e.detail.msg));
    let doneDetail = null;
    win.addEventListener('calb-mes-done', e => { doneDetail = e.detail; });

    return {
        win, dom, downloads, requests, errors, cpkSummaries, EXT,
        get maxInflight() { return maxInflight; },
        resetMaxInflight() { maxInflight = 0; },
        get doneDetail() { return doneDetail; },
        RUNNER: win.CALB_MES_RUNNER,
        PLANNER: win.CALB_MES_PLANNER,
        TASK: win.CALB_MES_TASK,
        API: win.CALB_MES_API,
        UTILS: win.CALB_MES_UTILS,
        CONFIG: C,
        MODAL: win.CALB_MES_TASK_MODAL,
        get shadow() { return win.__CALB_PANEL_SHADOW__; },
        snapshot: () => (win.CALB_MES_TASK && win.CALB_MES_TASK.snapshot ? win.CALB_MES_TASK.snapshot() : null),
        measureReqs: () => requests.filter(r => r.url.includes('/report/product/data/query/ui')),
        bindingReqs: () => requests.filter(r => r.url.includes('/calb/ly/product/binding/relation/query')),
        idReqs: () => requests.filter(r => r.url.includes('/report/data/record/tag/query')),
        /** 弹窗所在的影子根（v5.6.30 起在独立 closed shadow 内） */
        modalShadow: () => require('./_shadow').modalShadow(win),
        /** 从弹窗 head 读取副标题文案 */
        subText: () => {
            const r = require('./_shadow').modalShadow(win);
            const el = r && r.querySelector('.taskmgr-head .taskmgr-sub');
            return el ? el.textContent : null;
        },
        /** 读取统计栏数值 */
        stats: () => {
            const s = require('./_shadow').modalShadow(win) || win.__CALB_PANEL_SHADOW__;
            if (!s) return null;
            const q = sel => { const e = s.querySelector(sel); return e ? e.textContent.trim() : null; };
            return {
                total: q('.taskmgr-stat.total .v'),
                ok: q('.taskmgr-stat.ok .v'),
                err: q('.taskmgr-stat.err .v'),
                skip: q('.taskmgr-stat.skip .v'),
            };
        },
    };
}

module.exports = { createEnv, EXT };
