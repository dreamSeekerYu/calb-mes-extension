/* ================================================================
 * plugins/material-trace/core/api.js — 客供条码追溯 接口请求层
 *
 * 接口：POST /calb/material/lot/rel/rawMaterialQuery
 *   三种互斥字段（按 fieldType 决定）：
 *     · materialLotCode    — 原材料条码（单条查询，pagesize=1000）
 *     · kMaterialLotCode   — 客供件条码（单条查询，pagesize=1000）
 *     · parentMaterialLotCode + parentTraceLevel=PACK
 *                          — 产品条码（逗号拼接批量，pagesize=10000）
 *
 * 统一走 __CALB_MES_ENDPOINT_GATE__ 端点限流/启动错峰/失败熔断+指数退避重试，
 * 与产品加工参数、装配实际一致，避免并发雪崩。
 * ================================================================ */
(function () {
    'use strict';
    const { sleep, CONFIG } = window.CALB_MES_UTILS;

    const API = {
        get TRACE_QUERY() { return CONFIG.BASE_URL + '/calb/material/lot/rel/rawMaterialQuery'; },
    };

    function headers() {
        return {
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
            'accept': 'application/json, text/javascript, */*; q=0.01',
            'X-CSRF-TOKEN': CONFIG.X_CSRF_TOKEN,
        };
    }

    async function request(url, body, opt, retryCount) {
        retryCount = retryCount || 0;
        const gate = window.__CALB_MES_ENDPOINT_GATE__;
        let epKey = null;
        if (gate && typeof gate.acquire === 'function') {
            epKey = (typeof gate.keyOf === 'function') ? gate.keyOf(url) : url;
            // v5.6.24：客供条码追溯按查询类型（fieldType）向网关传递 tier，
            //   让端点级并发 cap 真正生效——parent=1 严格串行、material=2 保守、kMaterial=4 放宽；
            //   不传 traceTier 时走默认 MAX_PER_ENDPOINT，不影响其他插件。
            const tier = (opt && opt.traceTier) || null;
            await gate.acquire(epKey, tier ? { traceTier: tier } : undefined);
        }
        const timeoutMs = (CONFIG && CONFIG.REQUEST_TIMEOUT_MS) || 45000;
        const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer = ctrl ? setTimeout(function () { ctrl.abort(); }, timeoutMs) : null;
        let success = false;
        try {
            const resp = await fetch(url, {
                method: 'POST',
                headers: headers(),
                body: body,
                credentials: 'include',
                signal: ctrl ? ctrl.signal : undefined,
            });
            if (!resp.ok) {
                const e = new Error(resp.status === 404
                    ? 'HTTP 404（接口地址或路径不存在，请检查接口地址配置）：' + url
                    : 'HTTP ' + resp.status + '：' + url);
                e.status = resp.status;
                throw e;
            }
            const text = await resp.text();
            let json;
            try { json = JSON.parse(text); }
            catch (e) { throw new Error('返回非 JSON（可能登录过期/接口地址错误）：' + text.slice(0, 120)); }
            success = true;
            return json;
        } catch (err) {
            if (err && err.name === 'AbortError') {
                err = new Error('请求超时（>' + (timeoutMs / 1000) + 's 无响应）');
                err.isTimeout = true;
            }
            if (err && err.status && err.status >= 400 && err.status < 500
                && err.status !== 408 && err.status !== 429) {
                console.error('[' + (opt && opt.label || '客供条码追溯') + '] 致命错误（HTTP ' + err.status + '），不重试：' + err.message);
                throw err;
            }
            if (retryCount < CONFIG.MAX_RETRY) {
                const base = CONFIG.RETRY_BASE_INTERVAL * Math.pow(2, retryCount);
                const jitter = Math.floor(base * 0.25 * (Math.random() * 2 - 1));
                const delay = Math.max(200, base + jitter);
                const nextRetry = retryCount + 1;
                const retryMsg = err.message + '，' + (delay / 1000).toFixed(1) + 's 后第' + nextRetry + '次重试（共' + CONFIG.MAX_RETRY + '次）';
                console.warn('[' + (opt && opt.label || '客供条码追溯') + '] 请求失败：' + retryMsg);
                if (opt && typeof opt.onRetry === 'function') {
                    try { opt.onRetry({ attempt: nextRetry, max: CONFIG.MAX_RETRY, reason: err.message, delayMs: delay }); } catch (_) {}
                }
                if (gate && epKey && typeof gate.release === 'function') {
                    try { gate.release(epKey, false); } catch (_) {}
                    epKey = null;
                }
                await sleep(delay);
                return request(url, body, opt, nextRetry);
            }
            console.error('[' + (opt && opt.label || '客供条码追溯') + '] 重试耗尽：' + err.message);
            throw err;
        } finally {
            if (timer) clearTimeout(timer);
            if (gate && epKey && typeof gate.release === 'function') {
                try { gate.release(epKey, success); } catch (_) {}
            }
        }
    }

    /**
     * 单条码查询（原材料/客供件，分片=1，每次只查一个条码）
     * @param {Object} opt
     * @param {'material'|'kMaterial'} fieldType  material=原材料条码 / kMaterial=客供件条码
     * @param {string} code 条码值
     */
    async function queryOne(opt, fieldType, code) {
        const params = { page: 1, pagesize: 1000 };
        if (fieldType === 'kMaterial') {
            params.kMaterialLotCode = code;
        } else {
            params.materialLotCode = code;
        }
        const body = new URLSearchParams(params);
        const label = (fieldType === 'kMaterial' ? '客供件条码' : '原材料条码') + '：' + code;
        const callOpt = Object.assign({ label: label, traceTier: fieldType || null }, opt || {});
        const json = await request(API.TRACE_QUERY, body, callOpt, 0);
        const rows = (json && (json.rows || json.data || json.list || json.records)) || [];
        return rows;
    }

    /**
     * 产品条码批量查询
     * @param {Object} opt
     * @param {string[]} codes 本批次的产品条码数组（无物料编码时长度 ≤ 20，携带物料编码时 ≤ 300）
     * @param {string} [materialCode] 物料编码副条件，可选
     */
    async function queryParentBatch(opt, codes, materialCode) {
        const chunkSize = materialCode ? 300 : 20;
        const params = {
            parentMaterialLotCode: (codes || []).join(','),
            parentTraceLevel: 'PACK',
            page: 1,
            pagesize: materialCode ? 10 : 10000,
        };
        // v5.6.35：携带物料编码时，附加materialCode参数
        if (materialCode) {
            params.materialCode = materialCode;
        }
        const body = new URLSearchParams(params);
        let label = '产品条码批量（' + (codes || []).length + '条）：' +
            ((codes && codes[0]) ? codes[0].slice(0, 24) : '') + (codes && codes.length > 1 ? '…' : '');
        if (materialCode) {
            label = '产品条码批量（' + codes.length + '条，物料=' + materialCode + '）：' +
                (codes[0] ? codes[0].slice(0, 24) : '') + '…';
        }
        // v5.6.24：产品条码最慢（批量+PACK级联），严格串行，tier='parent' → 网关 cap=1
        const callOpt = Object.assign({ label: label, traceTier: 'parent' }, opt || {});
        const json = await request(API.TRACE_QUERY, body, callOpt, 0);
        const rows = (json && (json.rows || json.data || json.list || json.records)) || [];
        return rows;
    }

    window.CALB_MES_TRACE_API = { API, queryOne, queryParentBatch };
})();
