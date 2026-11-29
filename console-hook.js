/* ================================================================
 * console-hook.js — 控制台日志桥接（v1.1）
 * 运行于主世界，必须最早加载（bootstrap 在其他模块之前先注入本脚本）。
 *
 * 作用：
 *   包装 window.console 的 log/info/warn/error/debug 方法：
 *     1. 保留原始 console 调用（浏览器 devtools 照常显示，含行号）；
 *     2. 通过 CustomEvent('calb-mes-console', {detail:{level, html, text, runId}})
 *        把**带样式的 HTML**转发给隔离世界的 content script，由面板日志区展示。
 *
 * 格式化符支持（与 Chromium console 兼容）：
 *   %c  —— CSS 样式（消耗下一个参数作为 style 字符串，生成 <span>）
 *   %s  —— 字符串
 *   %d/%i —— 整数
 *   %f  —— 浮点数
 *   %.Nf —— 保留 N 位小数
 *   %o/%O —— 对象（JSON.stringify）
 *   %%  —— 字面量 %
 *   未消耗的参数按空格追加。
 *
 * 关键点：
 *   - 面板展示我们自己生成的 HTML，不附带 js 源码行号标记；
 *   - 只对 __CALB_MES_CURRENT_RUN_ID__ 存在时的调用转发；
 *   - __hooked 防重复注入、__emitting 防转发递归；
 *   - 对 HTML 做最小转义（< > & " '）防止 XSS，再按 %c 插入 <span>。
 * ================================================================ */
(function () {
    'use strict';
    if (window.__CALB_MES_CONSOLE_HOOK__) return;
    window.__CALB_MES_CONSOLE_HOOK__ = true;

    var _orig = {
        log:   console.log.bind(console),
        info:  console.info.bind(console),
        warn:  console.warn.bind(console),
        error: console.error.bind(console),
        debug: console.debug.bind(console),
    };

    // ---------- 基础工具 ----------
    function escapeHtml(s) {
        if (s === null || s === undefined) return '';
        return String(s)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function stringifyArg(arg) {
        if (arg === null) return 'null';
        if (arg === undefined) return 'undefined';
        if (typeof arg === 'string') return arg;
        if (typeof arg === 'number' || typeof arg === 'boolean') return String(arg);
        if (arg instanceof Error) {
            return (arg.name || 'Error') + (arg.message ? ': ' + arg.message : '');
        }
        try {
            if (Array.isArray(arg) || typeof arg === 'object') {
                try {
                    var s = JSON.stringify(arg, null, 0);
                    if (s && s.length <= 800) return s;
                    if (s) return s.slice(0, 800) + '…';
                } catch (_) { /* fallthrough */ }
            }
            return String(arg);
        } catch (_) {
            return '[unserializable]';
        }
    }

    // ---------- 核心：按 Chromium 约定格式化 ----------
    // 返回 { html: 带样式字符串, text: 纯文本 }
    function format(args) {
        var arr = Array.from(args);
        if (!arr.length) return { html: '', text: '' };

        var first = arr[0];
        var hasFormat = (typeof first === 'string')
            && /%([cdifsOo%]|\.\d+f)/.test(first);

        var html = '';
        var text = '';
        var styleStack = []; // 当前打开的 span 样式栈
        var argIdx = 1; // 从第二个参数开始消耗

        // 当前段的样式栈关闭函数
        function closeStyles() {
            while (styleStack.length) {
                html += '</span>';
                styleStack.pop();
            }
        }

        if (hasFormat) {
            // 按模板字符串解析
            var tpl = first;
            var i = 0;
            while (i < tpl.length) {
                if (tpl[i] !== '%') {
                    var ch = tpl[i];
                    html += escapeHtml(ch);
                    text += ch;
                    i++;
                    continue;
                }
                // 看到 %，往后看
                var j = i + 1;
                if (j >= tpl.length) { html += '%'; text += '%'; i = j; continue; }
                var spec = tpl[j];

                // %.Nf —— 带精度的浮点数
                if (spec === '.' && /^\.\d+f/.test(tpl.slice(j))) {
                    var m = tpl.slice(j).match(/^\.(\d+)f/);
                    var n = parseInt(m[1], 10);
                    var val = arr[argIdx++];
                    var num = (val === undefined || val === null) ? NaN : Number(val);
                    var s = isNaN(num) ? 'NaN' : num.toFixed(n);
                    html += escapeHtml(s);
                    text += s;
                    i = j + m[0].length;
                    continue;
                }

                switch (spec) {
                    case '%':
                        html += '%'; text += '%'; i = j + 1; break;
                    case 'c': {
                        // 消耗下一个参数作为 CSS，开一个 span
                        var css = arr[argIdx++];
                        var cssStr = (css === null || css === undefined) ? '' : String(css);
                        // 过滤危险表达式 / url / javascript
                        var safeCss = cssStr
                            .replace(/expression\s*\(/gi, '')
                            .replace(/url\s*\(/gi, '')
                            .replace(/javascript\s*:/gi, '')
                            .replace(/behavior\s*:/gi, '');
                        // 先关闭已有？不——Chromium 的 %c 是"之后的内容都应用该样式"，直到下一个%c或结束
                        // 我们实现：连续%c叠加，新%c开一个嵌套span
                        html += '<span style="' + escapeHtml(safeCss) + '">';
                        styleStack.push(1);
                        i = j + 1;
                        break;
                    }
                    case 's': {
                        var v = arr[argIdx++];
                        var sv = (v === null || v === undefined) ? '' : String(v);
                        html += escapeHtml(sv); text += sv; i = j + 1; break;
                    }
                    case 'd':
                    case 'i': {
                        var vi = arr[argIdx++];
                        var ni = (vi === undefined || vi === null) ? NaN : parseInt(vi, 10);
                        var si = isNaN(ni) ? 'NaN' : String(ni);
                        html += escapeHtml(si); text += si; i = j + 1; break;
                    }
                    case 'f': {
                        var vf = arr[argIdx++];
                        var nf = (vf === undefined || vf === null) ? NaN : Number(vf);
                        var sf = isNaN(nf) ? 'NaN' : String(nf);
                        // 默认保留原浮点精度（toFixed 默认 0 不对，这里直接 String）
                        html += escapeHtml(sf); text += sf; i = j + 1; break;
                    }
                    case 'o':
                    case 'O': {
                        var vo = arr[argIdx++];
                        var so = stringifyArg(vo);
                        html += escapeHtml(so); text += so; i = j + 1; break;
                    }
                    default:
                        // 未识别的%X，原样输出
                        html += '%' + escapeHtml(spec);
                        text += '%' + spec;
                        i = j + 1;
                        break;
                }
            }
            closeStyles();

            // 剩余未消耗的参数，空格分隔追加
            for (; argIdx < arr.length; argIdx++) {
                var extra = stringifyArg(arr[argIdx]);
                html += ' ' + escapeHtml(extra);
                text += ' ' + extra;
            }
        } else {
            // 无格式化符：全部参数空格分隔
            for (var k = 0; k < arr.length; k++) {
                var part = stringifyArg(arr[k]);
                if (k > 0) { html += ' '; text += ' '; }
                html += escapeHtml(part);
                text += part;
            }
        }

        return { html: html, text: text };
    }

    // ---------- emit ----------
    function emit(level, args) {
        if (window.__CALB_MES_CONSOLE_EMITTING__) return;
        var runId = window.__CALB_MES_CURRENT_RUN_ID__;
        if (!runId) return;
        try {
            window.__CALB_MES_CONSOLE_EMITTING__ = true;
            var fmt = format(args);
            if (!fmt || !fmt.text) return;
            window.dispatchEvent(new CustomEvent('calb-mes-console', {
                detail: { level: level, html: fmt.html, text: fmt.text, runId: runId, ts: Date.now() }
            }));
        } catch (_) {
            // 转发失败不影响主流程
        } finally {
            window.__CALB_MES_CONSOLE_EMITTING__ = false;
        }
    }

    function wrap(level, origFn) {
        return function () {
            try { emit(level, arguments); } catch (_) {}
            return origFn.apply(console, arguments);
        };
    }

    console.log   = wrap('log',   _orig.log);
    console.info  = wrap('info',  _orig.info);
    console.warn  = wrap('warn',  _orig.warn);
    console.error = wrap('error', _orig.error);
    console.debug = wrap('debug', _orig.debug);
})();
