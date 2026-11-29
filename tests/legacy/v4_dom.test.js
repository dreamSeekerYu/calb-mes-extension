/* ================================================================
 * v4_dom.test.js —— v4.0.0 面板 DOM 回归（聚焦「导出规则」可见性）
 * 真实加载 content.js（mock chrome），通过面板真实点击事件驱动：
 *   导入模式 → 导出规则行可见
 *   切到手动输入编码 → 导出规则行隐藏（固定分开导出）
 *   切回导入模式 → 恢复显示并还原用户选择
 * ================================================================ */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { JSDOM } = require('jsdom');

const EXT = process.env.CALB_EXT_DIR
    || path.resolve(__dirname, '../..');
const read = f => fs.readFileSync(path.join(EXT, f), 'utf8');

let pass = 0, fail = 0; const failures = [];
function T(name, fn) {
    try { fn(); pass++; console.log('  ✅ ' + name); }
    catch (e) { fail++; failures.push({ name, err: e }); console.log('  ❌ ' + name + ' → ' + e.message); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

const cfgItem = {
    id: 'cfg1', alias: '测试配置', originalFileName: '配置表.xlsx', importedAt: Date.now(),
    fingerprint: 'v2::test', fingerprintVersion: 2,
    models: [{
        model: 'M1',
        rows: [
            { fileId: '1', code: 'A0001', id: 'ID-A1', virtual: false, dmin: '', dmax: '', name: '一号组' },
        ],
        groups: [
            { fileId: '1', name: '一号组', virtual: false, codes: [{ code: 'A0001', id: 'ID-A1' }] },
        ],
    }],
};
const store = { calb_config_history: [cfgItem], calb_default_config_id: 'cfg1' };

const dom = new JSDOM('<!doctype html><html><head><meta name="_csrf" content="tkn"></head><body></body></html>', {
    runScripts: 'dangerously', url: 'http://localhost/', pretendToBeVisual: true,
});
const win = dom.window, doc = win.document;

win.chrome = {
    storage: {
        local: {
            get: (keys, cb) => {
                const out = {}; const arr = Array.isArray(keys) ? keys : [keys];
                arr.forEach(k => { if (store[k] !== undefined) out[k] = store[k]; });
                cb(out);
            },
            set: (obj, cb) => { Object.assign(store, obj); if (cb) cb(); },
        },
        onChanged: { addListener: () => {}, removeListener: () => {} },
    },
    runtime: { getURL: p => 'chrome-extension://test/' + (p || ''), sendMessage: () => {}, lastError: null, onMessage: { addListener: () => {} } },
};
win.CSS = win.CSS || {};
if (!win.CSS.escape) win.CSS.escape = s => String(s).replace(/[^a-zA-Z0-9_\u00a0-\uffff-]/g, ch => '\\' + ch);
if (!win.URL || typeof win.URL.createObjectURL !== 'function') {
    win.URL = Object.assign(win.URL || {}, {
        createObjectURL: () => 'blob:fake-' + Math.random().toString(36).slice(2),
        revokeObjectURL: () => {},
    });
}
win.fetch = async (url) => {
    let p = String(url || '').replace('chrome-extension://test/', '');
    const full = path.join(EXT, p);
    if (!fs.existsSync(full)) return { text: async () => { throw new Error('not found: ' + p); } };
    return { text: async () => fs.readFileSync(full, 'utf8') };
};
const _origAttach = win.Element.prototype.attachShadow;
win.Element.prototype.attachShadow = function (init) { return _origAttach.call(this, Object.assign({}, init, { mode: 'open' })); };

// manifest 的 content_scripts 顺序
win.eval(read('core/taskStyle.js'));
win.eval(read('core/taskManager.js'));
win.eval(read('core/taskModal.js'));
win.eval(read('core/runLogger.js'));
win.eval(read('content.js'));

let shadow = null;
const $ = sel => shadow.querySelector(sel);
function click(el) { el.dispatchEvent(new win.MouseEvent('click', { bubbles: true })); }

(async () => {
    for (let i = 0; i < 60 && !doc.getElementById('calb-mes-panel-host'); i++) await sleep(20);
    const host = doc.getElementById('calb-mes-panel-host');
    shadow = host && host.shadowRoot;
    for (let i = 0; i < 60 && !$('#codes-input'); i++) await sleep(20);
    await sleep(300);

    const manualTab = () => shadow.querySelector('.config-mode-tab[data-config-mode="manual"]');
    const importTab = () => shadow.querySelector('.config-mode-tab[data-config-mode="import"]');
    const emRow = () => $('#export-mode-row');

    T('D1 面板在 shadow DOM 中初始化', () => {
        assert.ok(shadow && $('#codes-input'), '面板应初始化');
        assert.ok(emRow(), '应存在导出规则行 #export-mode-row');
    });

    T('D2 默认（导入配置模式）导出规则行可见', () => {
        assert.notStrictEqual(emRow().style.display, 'none', '当前 display=' + emRow().style.display);
    });

    T('D3 切到手动输入编码模式 → 导出规则行隐藏', () => {
        click(manualTab());
        assert.strictEqual(emRow().style.display, 'none', '实际 display=' + emRow().style.display);
    });

    T('D4 手动模式下 CPK 计算行仍可见（只隐藏导出规则）', () => {
        const rows = Array.from(shadow.querySelectorAll('.radio-row'));
        const cpk = rows.find(r => r.textContent.indexOf('CPK计算') >= 0);
        assert.ok(cpk, '应存在 CPK 行');
        assert.notStrictEqual(cpk.style.display, 'none', 'CPK 行不应被隐藏');
    });

    T('D5 手动模式下采集编码输入区可见', () => {
        assert.strictEqual($('#config-manual-area').style.display, 'block');
    });

    T('D6 切回导入模式 → 导出规则行恢复可见', () => {
        click(importTab());
        assert.notStrictEqual(emRow().style.display, 'none', '实际 display=' + emRow().style.display);
    });

    T('D7 用户选择被记忆：导入模式选 split → 手动 → 切回仍是 split', () => {
        const splitRadio = shadow.querySelector('input[name="exportMode"][value="split"]');
        const mergeRadio = shadow.querySelector('input[name="exportMode"][value="merge"]');
        splitRadio.checked = true;
        splitRadio.dispatchEvent(new win.Event('change', { bubbles: true }));
        click(manualTab());
        click(importTab());
        assert.strictEqual(shadow.querySelector('input[name="exportMode"][value="split"]').checked, true,
            '切回后应恢复用户选择 split');
        assert.strictEqual(shadow.querySelector('input[name="exportMode"][value="merge"]').checked, false);
        // 还原
        mergeRadio.checked = true;
        mergeRadio.dispatchEvent(new win.Event('change', { bubbles: true }));
    });

    console.log('\n==============================================');
    console.log(`通过 ${pass} / ${pass + fail}`);
    if (fail) failures.forEach(f => console.log('  - ' + f.name + ' → ' + f.err.message));
    process.exit(fail ? 1 : 0);
})().catch(e => { console.error('HARNESS ERROR', e); process.exit(2); });
