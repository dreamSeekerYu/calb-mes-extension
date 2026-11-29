/* ================================================================
 * bootstrap.js — 主世界模块加载器（v2.3 修复 CSP 问题）
 * 运行于页面主世界，按依赖顺序串行加载 config/* → core/* → 触发主流程
 * 不再依赖 chrome.runtime.getURL（主世界无 chrome API）；
 * 通过 document 中的 <script type="application/json" id="__calb_mes_bootstrap_data__">
 * 获取待运行配置与模块 URL 列表（由 content script 在注入前写入）。
 * ================================================================ */
(function () {
    'use strict';
    // 二次注入支持：每次注入前由 content script 会先把 __CALB_MES_BOOTSTRAP_RUN_ID__ 写入 payload，
    // bootstrap 用它来识别"新一轮执行"，不再用一次性的 DONE 标志拦截。
    let bootPayload = null;
    try {
        const dataEl = document.getElementById('__calb_mes_bootstrap_data__');
        if (dataEl) {
            bootPayload = JSON.parse(dataEl.textContent || '{}');
            try { dataEl.remove(); } catch (_) {}
        }
    } catch (e) {
        console.error('[CALB_MES] 引导数据解析失败：', e);
    }
    if (bootPayload) {
        // 每次新注入都覆盖 pending 配置，不保留旧值
        if (typeof bootPayload.codes === 'string') window.__CALB_MES_PENDING_CODES__ = bootPayload.codes;
        if (typeof bootPayload.materialCodes === 'string') window.__CALB_MES_PENDING_MATERIAL_CODES__ = bootPayload.materialCodes;
        if (bootPayload.exportMode != null) window.__CALB_MES_EXPORT_MODE__ = bootPayload.exportMode;
        if (bootPayload.runtimeConfig) window.__CALB_MES_RUNTIME_CONFIG__ = bootPayload.runtimeConfig;
        // CPK开关：从面板单选传入，避免沙箱无法访问shadow DOM
        window.__CALB_MES_CPK_ENABLED__ = bootPayload.cpkEnabled !== false; // 默认开启
        // 所有文件合并导出开关（v5.3.0）
        window.__CALB_MES_MERGE_ALL_ENABLED__ = bootPayload.mergeAllEnabled === true; // 默认关闭
        // 装配实际：表头精简开关（默认 true=仅导默认8列）
        window.__CALB_MES_ASM_COMPACT__ = bootPayload.asmCompact !== false;
        // 装配实际：拓展列勾选 { key: true/false }（v5.4.9 表头精简关闭时生效）
        window.__CALB_MES_ASM_EXTRA_STATE__ = (bootPayload.asmExtraState && typeof bootPayload.asmExtraState === 'object')
            ? bootPayload.asmExtraState : {};
        // 新 runId 写入：后续模块可用它判断是否需要重新装配
        window.__CALB_MES_BOOTSTRAP_RUN_ID__ = bootPayload.runId || Date.now();
        // 清掉 runtime-ready，让 runtime.js/runner.js 感知"这是新一轮"
        window.__CALB_MES_RUNTIME_READY__ = false;
    }

    // 模块 URL 列表：content script 已预解析为绝对 URL（chrome-extension://...），
    // 主世界直接使用，不再调 chrome.runtime.getURL。
    const DEFAULT_MODULES = [
        'console-hook.js',
        'shared/scheduler.js',
        'shared/endpoint-gate.js',
        'shared/queue.js',
        'shared/xlsx-bridge.js',
        'config/base.js',
        'config/runtime.js',
        'core/utils.js',
        'core/api.js',
        'core/cpk.js',
        'core/exporter.js',
        'core/taskOp.js',
        'core/planner.js',
        'core/runner.js',
    ];
    let modules = (bootPayload && Array.isArray(bootPayload.modules) && bootPayload.modules.length)
        ? bootPayload.modules
        : null;

    // 兜底：若 content script 没传 modules（极少数场景），尝试从当前 <script> 的 src 推断 base，
    // 拼出模块路径。注意：主世界访问不到 chrome.runtime，因此这里只能用相对路径 + DOM 推断。
    if (!modules) {
        try {
            const cur = document.currentScript || (function(){
                const s = document.querySelectorAll('script[src*="bootstrap.js"]');
                return s[s.length - 1];
            })();
            const base = cur && cur.src ? cur.src.replace(/bootstrap\.js(\?.*)?$/, '') : '';
            if (base) {
                modules = DEFAULT_MODULES.map(m => base + m);
            } else {
                // 最后兜底：bootstrap 同目录相对路径
                modules = DEFAULT_MODULES.slice();
            }
        } catch (e) {
            modules = DEFAULT_MODULES.slice();
        }
    }

    function loadSeq(urls, onDone, onErr) {
        let i = 0;
        function next() {
            if (i >= urls.length) { onDone && onDone(); return; }
            if (urls[i].endsWith('bootstrap.js')) { i++; next(); return; }
            const s = document.createElement('script');
            s.src = urls[i];
            s.onload = () => { s.remove(); i++; next(); };
            s.onerror = (e) => {
                s.remove();
                console.error('[CALB_MES] 模块加载失败：', urls[i], e);
                onErr && onErr(urls[i]);
                i++; next();
            };
            (document.head || document.documentElement).appendChild(s);
        }
        next();
    }

    loadSeq(modules, () => {
        // 不再用 __CALB_MES_BOOTSTRAP_DONE__ 一次性阻塞，每次注入都重新装配并执行 main。
        window.__CALB_MES_BOOTSTRAP_DONE__ = true;
        try { window.dispatchEvent(new Event('calb-mes-injector-ok')); } catch(e) {}
        // 给 runtime.js 一个微任务时间拉取 API 配置并 buildPoints
        const tryRun = () => {
            if (window.CALB_MES_RUNNER && typeof window.CALB_MES_RUNNER.main === 'function') {
                try {
                    // 设置当前 runId 标记：console-hook 只在 runId 存在时转发日志到面板，
                    // 避免把页面其他脚本的无关日志刷进面板。
                    window.__CALB_MES_CURRENT_RUN_ID__ = window.__CALB_MES_BOOTSTRAP_RUN_ID__ || (Date.now() + '');
                    // ★ 每次开跑前重置端点限流闸门的熔断/半开状态（gate 在模块顺序首位加载，此时一定已就绪）
                    try {
                        if (window.__CALB_MES_ENDPOINT_GATE__ && typeof window.__CALB_MES_ENDPOINT_GATE__.resetCircuit === 'function') {
                            window.__CALB_MES_ENDPOINT_GATE__.resetCircuit();
                        }
                    } catch (_) {}
                    window.CALB_MES_RUNNER.main();
                } catch (e) {
                    console.error('[CALB_MES] 主流程异常：', e);
                    window.dispatchEvent(new CustomEvent('calb-mes-error', { detail: { msg: e.message } }));
                }
            } else {
                console.error('[CALB_MES] RUNNER 未就绪');
                window.dispatchEvent(new CustomEvent('calb-mes-error', { detail: { msg: 'RUNNER 模块加载失败' } }));
            }
        };
        // runtime.js 内部 fetchApiConfig 有 300ms 兜底超时，这里等一个轮次让它跑完 ready()
        if (window.__CALB_MES_RUNTIME_READY__) {
            setTimeout(tryRun, 20);
        } else {
            const onReady = () => {
                window.removeEventListener('calb-mes-runtime-ready', onReady);
                setTimeout(tryRun, 20);
            };
            window.addEventListener('calb-mes-runtime-ready', onReady);
            setTimeout(onReady, 1500); // 兜底，避免永远等不到
        }
    }, (url) => {
        window.dispatchEvent(new CustomEvent('calb-mes-error', { detail: { msg: '模块加载失败：' + url } }));
    });
})();
