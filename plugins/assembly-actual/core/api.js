/* ================================================================
 * plugins/assembly-actual/core/api.js — 装配实际接口请求层
 *
 * v5.2.4：全部请求统一通过 __CALB_MES_ENDPOINT_GATE__ 做端点限流/启动错峰/
 * 失败熔断 + 指数退避重试抖动（与产品加工参数查询同一套保护机制，避免同时发
 * 起多请求造成 45s 超时雪崩）。api 层只做接口参数拼接和返回值解析，
 * 调度策略交给 runner 注入的 gate，保持解耦。
 *
 * 接口：
 *   1) /report/product/assembly/performance/query/ui
 *      materialsBarCode(逗号串), isExport=false, page=1, pagesize=1000000
 *   2) /report/product/assembly/performance/dl/query/ui
 *      eoId, isExport=true
 * ================================================================ */
(function () {
    'use strict';
    const { sleep, CONFIG } = window.CALB_MES_UTILS;

    const API = {
        get ASSEMBLY_QUERY() { return CONFIG.BASE_URL + CONFIG.ASSEMBLY_PATH; },
        get ASSEMBLY_DL_QUERY() { return CONFIG.BASE_URL + (CONFIG.ASSEMBLY_DL_PATH || '/report/product/assembly/performance/dl/query/ui'); },
    };

    function headers() {
        return {
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
            'accept': 'application/json, text/javascript, */*; q=0.01',
            'X-CSRF-TOKEN': CONFIG.X_CSRF_TOKEN,
        };
    }

    // 与 core/api.js 一致的 request 封装：统一超时/CSRF/JSON解析/重试抖动/端点闸门
    async function request(url, body, opt, retryCount = 0) {
        const gate = window.__CALB_MES_ENDPOINT_GATE__;
        let epKey = null;
        if (gate && typeof gate.acquire === 'function') {
            epKey = (typeof gate.keyOf === 'function') ? gate.keyOf(url) : url;
            await gate.acquire(epKey);
        }
        const timeoutMs = (CONFIG && CONFIG.REQUEST_TIMEOUT_MS) || 45000;
        const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
        let success = false;
        try {
            const resp = await fetch(url, {
                method: 'POST', headers: headers(), body, credentials: 'include',
                signal: ctrl ? ctrl.signal : undefined,
            });
            if (!resp.ok) {
                // 4xx（除 408/429）为致命错误，重试无意义，挂 status 供下方 catch 判定
                const e = new Error(resp.status === 404
                    ? `HTTP 404（接口地址或路径不存在，请检查接口地址配置）：${url}`
                    : `HTTP ${resp.status}：${url}`);
                e.status = resp.status;
                throw e;
            }
            const text = await resp.text();
            let json;
            try { json = JSON.parse(text); }
            catch (e) { throw new Error(`返回非 JSON（可能登录过期/接口地址错误）：${text.slice(0, 120)}`); }
            success = true;
            return json;
        } catch (err) {
            if (err && err.name === 'AbortError') {
                err = new Error(`请求超时（>${timeoutMs / 1000}s 无响应）`);
                err.isTimeout = true;
            }
            // 致命错误（4xx 且非 408/429）：不重试，直接抛出，避免无意义等待与格子长时间发黄
            if (err && err.status && err.status >= 400 && err.status < 500
                && err.status !== 408 && err.status !== 429) {
                console.error(`[${opt && opt.label || '装配实际'}] 致命错误（HTTP ${err.status}），不重试：${err.message}`);
                throw err;
            }
            if (retryCount < CONFIG.MAX_RETRY) {
                const base = CONFIG.RETRY_BASE_INTERVAL * Math.pow(2, retryCount);
                const jitter = Math.floor(base * 0.25 * (Math.random() * 2 - 1));
                const delay = Math.max(200, base + jitter);
                const nextRetry = retryCount + 1;
                const retryMsg = `${err.message}，${(delay / 1000).toFixed(1)}s 后第${nextRetry}次重试（共${CONFIG.MAX_RETRY}次）`;
                console.warn(`[${opt && opt.label || '装配实际'}] 请求失败：${retryMsg}`);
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
            console.error(`[${opt && opt.label || '装配实际'}] 重试耗尽：${err.message}`);
            throw err;
        } finally {
            if (timer) clearTimeout(timer);
            if (gate && epKey && typeof gate.release === 'function') {
                try { gate.release(epKey, success); } catch (_) {}
            }
        }
    }

    // 内部日志桥：成功级日志仅入内存（runner.js 暴露 window.__CALB_ASM_ADD_LOG__），
    // 不刷控制台——3500+ 条 eoId 二次联查一行一行打会直接把 DevTools 刷挂。
    // 失败/警告/关键汇总仍走 console.error / console.warn，方便排查问题。
    function _logAsm(level, msg) {
        try {
            const L = window.__CALB_ASM_ADD_LOG__;
            if (typeof L === 'function') L(level, msg);
        } catch (_) {}
    }

    /**
     * 单组原材料条码请求（一组最多 300 个）
     */
    async function queryAssembly(opt, codeStr) {
        const params = {
            materialsBarCode: codeStr,
            isExport: false,
            page: 1,
            // 超大分页：一次取回全部命中结果，避免默认小分页导致数据被截断
            pagesize: CONFIG.ASSEMBLY_PAGE_SIZE || 1000000,
        };
        const body = new URLSearchParams(params);
        const callOpt = Object.assign({ label: '装配实际-一次查询' }, opt || {});
        const json = await request(API.ASSEMBLY_QUERY, body, callOpt, 0);
        const rows = (json && (json.rows || json.data || json.list || json.records)) || [];
        const codeCount = codeStr ? codeStr.split(',').filter(Boolean).length : 0;
        _logAsm('INFO', codeCount + ' 条原材料码查询成功，返回 ' + rows.length + ' 行');
        return rows;
    }

    /**
     * 二次联查（按 eoId 查询全量明细）
     */
    async function queryDl(opt, eoId) {
        const params = { eoId: eoId, isExport: true };
        const body = new URLSearchParams(params);
        const callOpt = Object.assign({ label: '装配实际-二次联查 eoId=' + eoId }, opt || {});
        const json = await request(API.ASSEMBLY_DL_QUERY, body, callOpt, 0);
        const rows = (json && (json.rows || json.data || json.list || json.records)) || [];
        _logAsm('INFO', '二次联查 eoId=' + eoId + ' 成功，返回 ' + rows.length + ' 行');
        return rows;
    }

    window.CALB_MES_ASSEMBLY_API = { API, queryAssembly, queryDl };
})();
