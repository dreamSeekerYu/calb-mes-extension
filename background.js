/* ================================================================
 * background.js — Service Worker
 * 功能：
 *   1. 打开独立标签页的备用配置（支持 #hash 定位到指定卡片）
 *   2. 插件初始化时为「型号解析规则 / 采集项导出列配置」写入内置默认历史记录（不可删除、长期保留）
 *   3. 页面 CSP 拦截常规 <script src> 时，以 chrome.scripting.executeScript MAIN world
 *      回退：写入 JSON 数据节点 + 插入 bootstrap 外部脚本，与主流程保持一致。
 * ================================================================ */

const BUILTIN_RULE_ID = '__builtin_parse_rule__';
const BUILTIN_COLS_ID = '__builtin_cols__';
const BUILTIN_ALIAS = '代码默认（内置）';

/** 确保内置默认历史记录存在（规则 + 列配置各一条），幂等 */
function ensureBuiltinDefaults(cb) {
    chrome.storage.local.get(['calb_parse_rule_history', 'calb_cols_history'], (s) => {
        const toSet = {};

        const ruleList = (s.calb_parse_rule_history || []).slice();
        if (!ruleList.some(x => x && x.id === BUILTIN_RULE_ID)) {
            ruleList.push({
                id: BUILTIN_RULE_ID,
                start: 5,
                len: 4,
                alias: BUILTIN_ALIAS,
                builtin: true,
                savedAt: 0,
            });
            toSet.calb_parse_rule_history = ruleList;
        }

        const colsList = (s.calb_cols_history || []).slice();
        if (!colsList.some(x => x && x.id === BUILTIN_COLS_ID)) {
            colsList.push({
                id: BUILTIN_COLS_ID,
                alias: BUILTIN_ALIAS,
                builtin: true,
                savedAt: 0,
                columns: {},
            });
            toSet.calb_cols_history = colsList;
        }

        if (Object.keys(toSet).length) chrome.storage.local.set(toSet, () => { if (cb) cb(); });
        else if (cb) cb();
    });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || !msg.type) return;

    if (msg.type === 'ensure_builtin_defaults') {
        ensureBuiltinDefaults(() => sendResponse({ ok: true }));
        return true;
    }

    if (msg.type === 'open_options') {
        const hash = msg.focus ? '#' + msg.focus : '';
        const url = chrome.runtime.getURL('options.html') + hash;
        // 查找已打开的 options 标签页，有就聚焦 + 刷新 hash；否则新建
        chrome.tabs.query({ url: chrome.runtime.getURL('options.html') }, (tabs) => {
            if (tabs && tabs.length) {
                const tab = tabs[0];
                if (hash) chrome.tabs.update(tab.id, { url, active: true });
                chrome.windows.update(tab.windowId, { focused: true });
                chrome.tabs.update(tab.id, { active: true });
                // 已是同一个 hash 时不会触发 hashchange，用广播消息让已打开的页面重新定位
                if (msg.focus) {
                    setTimeout(() => {
                        try {
                            chrome.runtime.sendMessage({ type: 'options_focus', area: msg.focus }, () => {
                                void chrome.runtime.lastError;
                        });
                        } catch (_) {}
                    }, 180);
                }
            } else {
                chrome.tabs.create({ url });
            }
            sendResponse({ ok: true });
        });
        return true;
    }

    if (msg.type === 'inject_main_world') {
        const tabId = sender.tab && sender.tab.id;
        if (!tabId) { sendResponse({ ok: false, error: '无法识别当前标签页' }); return; }

        const payload = msg.payload || {};
        const bootstrapUrl = msg.bootstrapUrl || chrome.runtime.getURL('bootstrap.js');

        chrome.scripting.executeScript({
            target: { tabId },
            world: 'MAIN',
            args: [payload, bootstrapUrl],
            func: function (p, bsUrl) {
                try {
                    // 1. 写入 JSON 引导数据节点（与 content.js 常规路径完全一致）
                    const old = document.getElementById('__calb_mes_bootstrap_data__');
                    if (old) old.remove();
                    const ds = document.createElement('script');
                    ds.id = '__calb_mes_bootstrap_data__';
                    ds.type = 'application/json';
                    ds.textContent = JSON.stringify(p);
                    (document.head || document.documentElement).appendChild(ds);
                    // 2. 注入 bootstrap.js（外部资源，受 web_accessible_resources 放行）
                    const s = document.createElement('script');
                    s.src = bsUrl;
                    s.onload = () => s.remove();
                    s.onerror = () => s.remove();
                    (document.head || document.documentElement).appendChild(s);
                    return { ok: true };
                } catch (e) {
                    return { ok: false, error: e.message };
                }
            }
        }, (results) => {
            if (chrome.runtime.lastError) {
                sendResponse({ ok: false, error: chrome.runtime.lastError.message });
                return;
            }
            const r = results && results[0] && results[0].result;
            sendResponse(r || { ok: false, error: '未知错误' });
        });
        return true;
    }

    if (msg.type === 'read_ext_asset') {
        // v5.6.21：供 content script 兜底读取扩展内脚本源码。
        // content script 的 fetch(chrome-extension://...) 受 web_accessible_resources 约束，
        // 该声明缺失/未生效时会被拒绝（ERR_FILE_NOT_FOUND / ERR_FAILED）；
        // service worker 属扩展自身 origin，读取扩展内资源不受该限制。
        const p = String(msg.path || '');
        if (!/^[A-Za-z0-9._\-\/]+$/.test(p) || p.indexOf('..') !== -1) {
            sendResponse({ ok: false, error: 'invalid path' });
            return;
        }
        fetch(chrome.runtime.getURL(p))
            .then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.text(); })
            .then(text => sendResponse({ ok: true, text: text }))
            .catch(e => sendResponse({ ok: false, error: String((e && e.message) || e) }));
        return true;
    }
});

chrome.runtime.onInstalled.addListener(() => {
    // 首次安装打开配置页引导（按需启用）
    // chrome.tabs.create({ url: chrome.runtime.getURL('options.html') });
});
