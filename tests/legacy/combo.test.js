/* ================================================================
 * combo.test.js —— 场景组合矩阵 + 场景切换 全流程回归测试
 * 目的：
 *   1) 覆盖「输入方式(导入配置表/手动输入) × 查询模式(包码/时间区间)
 *      × CPK开关(开/关) × 导出规则(merge/split)」的组合矩阵；
 *   2) 覆盖场景切换（输入方式互斥切换、查询模式 Tab 来回切换、
 *      CPK/导出规则反复切换、切换后状态幂等）；
 *   3) 覆盖手动输入编码的解析边界与各组合下的阻断校验。
 * 方式：在 jsdom 中真实加载 content.js（mock chrome），把 closed shadow
 *       改成 open，通过面板真实 DOM 事件驱动 UI，点击「开始查询导出」
 *       后解析 __calb_mes_bootstrap_data__ payload 断言参数装配。
 * ================================================================ */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { JSDOM } = require('jsdom');

const EXT = require('fs').existsSync(path.resolve(__dirname, '../..')) ? path.resolve(__dirname, '../..') : path.resolve(__dirname, '../..');
const CONTENT = fs.readFileSync(path.join(EXT, 'content.js'), 'utf8');
const TASKSTYLE = fs.readFileSync(path.join(EXT, 'core/taskStyle.js'), 'utf8');
const TASKMGR = fs.readFileSync(path.join(EXT, 'core/taskManager.js'), 'utf8');
const TASKMODAL = fs.readFileSync(path.join(EXT, 'core/taskModal.js'), 'utf8');
const RUNLOGGER = fs.readFileSync(path.join(EXT, 'core/runLogger.js'), 'utf8');

let pass = 0, fail = 0; const failures = [];
function T(name, fn) {
    try { fn(); pass++; console.log('  ✅ ' + name); }
    catch (e) { fail++; failures.push({ name, err: e }); console.log('  ❌ ' + name + ' → ' + e.message); }
}
async function AT(name, fn) {
    try { await fn(); pass++; console.log('  ✅ ' + name); }
    catch (e) { fail++; failures.push({ name, err: e }); console.log('  ❌ ' + name + ' → ' + e.message); }
}
function section(t) { console.log('\n===== ' + t + ' ====='); }
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------- 测试配置：2 型号(M1/M2) / 3 编号 / 5 采集项 ---------- */
const cfgItem = {
    id: 'cfg1', alias: '测试配置', originalFileName: '配置表.xlsx', importedAt: Date.now(),
    fingerprint: 'v2::test', fingerprintVersion: 2,
    models: [
        {
            model: 'M1',
            rows: [
                { fileId: '1', code: 'A0001', id: 'ID-A1', virtual: false, dmin: '', dmax: '', name: '一号组' },
                { fileId: '1', code: 'A0002', id: 'ID-A2', virtual: false, dmin: '', dmax: '', name: '一号组' },
                { fileId: '2', code: 'A0003', id: 'ID-A3', virtual: false, dmin: '', dmax: '', name: '二号组' },
            ],
            groups: [
                { fileId: '1', name: '一号组', virtual: false, codes: [{ code: 'A0001', id: 'ID-A1' }, { code: 'A0002', id: 'ID-A2' }] },
                { fileId: '2', name: '二号组', virtual: false, codes: [{ code: 'A0003', id: 'ID-A3' }] },
            ],
        },
        {
            model: 'M2',
            rows: [
                { fileId: '1', code: 'B0001', id: 'ID-B1', virtual: false, dmin: '', dmax: '', name: '一号组' },
                { fileId: '3', code: 'B0002', id: 'ID-B2', virtual: true, dmin: '', dmax: '', name: '三号组' },
            ],
            groups: [
                { fileId: '1', name: '一号组', virtual: false, codes: [{ code: 'B0001', id: 'ID-B1' }] },
                { fileId: '3', name: '三号组', virtual: true, codes: [{ code: 'B0002', id: 'ID-B2' }] },
            ],
        },
    ],
};

// 预置型号解析规则：起始 0 / 长度 2 → 包码前两位即型号（如 M1xxxx → M1）
const store = {
    calb_config_history: [cfgItem],
    calb_default_config_id: 'cfg1',
    calb_parse_rule_history: [{ id: 'r1', start: 5, len: 2, alias: '测试规则', savedAt: 1, builtin: false }],
    calb_parse_rule_default_id: 'r1',
};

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
    runtime: { getURL: p => 'chrome-extension://test/' + (p || ''), sendMessage: () => {}, lastError: null },
};
win.CSS = win.CSS || {};
if (!win.CSS.escape) win.CSS.escape = s => String(s).replace(/[^a-zA-Z0-9_\u00a0-\uffff-]/g, ch => '\\' + ch);
// URL.createObjectURL polyfill（runLogger 下载 txt 需要）
if (!win.URL || typeof win.URL.createObjectURL !== 'function') {
    win.URL = Object.assign(win.URL || {}, {
        createObjectURL: () => 'blob:fake-' + Math.random().toString(36).slice(2),
        revokeObjectURL: () => {},
    });
}
// fetch polyfill for jsdom（目前 content.js 已不通过 fetch+eval 加载 task 模块，保留供其他动态读取使用）
win.fetch = async (url) => {
    let p = String(url || '');
    if (p.startsWith('chrome-extension://test/')) p = p.replace('chrome-extension://test/','');
    const alt = path.join(__dirname, '..', '../..', p);
    const full = path.join(__dirname, '..', '../..', p);
    const target = fs.existsSync(full) ? full : (fs.existsSync(alt) ? alt : null);
    if (!target) return { text: async () => { throw new Error('not found: '+p); } };
    return { text: async () => fs.readFileSync(target, 'utf8') };
};

// ===== Canvas / rAF 等 polyfill（Canvas 版需要）=====
win.requestAnimationFrame = win.requestAnimationFrame || function(cb){ return setTimeout(function(){ cb(Date.now()); }, 16); };
win.cancelAnimationFrame = win.cancelAnimationFrame || clearTimeout;
if (!win.devicePixelRatio) win.devicePixelRatio = 2;
win.ResizeObserver = win.ResizeObserver || (function(){ function R(){} R.prototype.observe=function(){}; R.prototype.disconnect=function(){}; return R; })();
win.HTMLCanvasElement.prototype.getContext = function() {
  if (!this._c) {
    var cv = this;
    this._c = new Proxy({}, {
      get: function(t, k){
        if (k === 'canvas') return cv;
        if (k === 'createLinearGradient' || k === 'createRadialGradient') return function(){ return { addColorStop: function(){} }; };
        if (k === 'measureText') return function(){ return { width: 8*String(arguments[0]).length }; };
        return function(){ return cv._c; };
      }
    });
  }
  return this._c;
};
win.HTMLCanvasElement.prototype.toBlob = function(cb) { setTimeout(function(){ cb(new Blob(['png-stub'])); }, 5); };
win.HTMLCanvasElement.prototype.toDataURL = function(){ return 'data:image/png;base64,xxx'; };
win.URL = win.URL || { createObjectURL: function(){ return 'blob:x'; }, revokeObjectURL: function(){} };
const _origCE = win.document.createElement.bind(win.document);
win.document.createElement = function(tag) {
  const el = _origCE(tag);
  if (tag === 'canvas') {
    Object.defineProperty(el, 'clientWidth', { value: 520, configurable: true });
    Object.defineProperty(el, 'getBoundingClientRect', {
      value() { return { left: 16, top: 260, width: 520, height: (el._h||300)/2 }; },
      configurable: true
    });
  }
  if (tag === 'a') { el.addEventListener('click', e => e.preventDefault()); }
  return el;
};

// 把 closed shadow 改造成 open 以便测试访问
const _origAttach = win.Element.prototype.attachShadow;
win.Element.prototype.attachShadow = function (init) { return _origAttach.call(this, Object.assign({}, init, { mode: 'open' })); };

// 按 manifest 的 content_scripts 顺序加载：taskStyle → taskManager → taskModal → content.js
win.eval(TASKSTYLE);
win.eval(TASKMGR);
win.eval(TASKMODAL);
win.eval(RUNLOGGER);
win.eval(CONTENT);

let shadow = null;
function $(sel) { return shadow.querySelector(sel); }
function $$(sel) { return Array.from(shadow.querySelectorAll(sel)); }

function setInput(sel, val) {
    const el = $(sel); el.value = val;
    el.dispatchEvent(new win.Event('input', { bubbles: true }));
}
function clickModeTab(mode) { shadow.querySelector(`.mode-tab-item[data-mode="${mode}"]`).click(); }
function clickConfigTab(mode) { shadow.querySelector(`.config-mode-tab[data-config-mode="${mode}"]`).click(); }
function setRadio(name, value) {
    const r = shadow.querySelector(`input[name="${name}"][value="${value}"]`);
    r.checked = true;
    r.dispatchEvent(new win.Event('change', { bubbles: true }));
    return r;
}
function checkedRadio(name) { const r = shadow.querySelector(`input[name="${name}"]:checked`); return r ? r.value : null; }
function setSliceUnit(v) {
    const el = $('#slice-unit-sel'); el.value = v;
    el.dispatchEvent(new win.Event('change', { bubbles: true }));
}
function selectAllFiles() { const c = $('#check-all-files'); c.checked = true; c.dispatchEvent(new win.Event('change', { bubbles: true })); }
function reasonText() { return $('#btn-disabled-reason').textContent || ''; }
function fileRows() { return $$('#files-list input[data-fid]').map(c => c.getAttribute('data-fid')); }

/* 点击「开始查询导出」，返回 payload（若有） */
async function clickRun() {
    win.dispatchEvent(new win.CustomEvent('calb-mes-error', { detail: { msg: 'test-reset' } }));
    await sleep(30);
    const old = doc.getElementById('__calb_mes_bootstrap_data__');
    if (old) old.remove();
    const btn = $('#btn-run');
    const wasDisabled = btn.disabled;
    btn.disabled = false;
    btn.dispatchEvent(new win.Event('click', { bubbles: true }));
    await sleep(260);
    const el = doc.getElementById('__calb_mes_bootstrap_data__');
    const payload = el ? JSON.parse(el.textContent) : null;
    if (!payload) {
        let logTxt = '';
        try { const L = win.CALB_MES_LOG; if (L && L.getEntries) logTxt = L.getEntries().map(e=>e.text).join(' ').slice(0,200); } catch(_){}
        console.log('     [dbg] disabled前=' + wasDisabled + ' | reason=' + reasonText().slice(0, 120)
            + ' | log=' + logTxt);
    }
    return { payload, wasDisabled };
}
/* 仅取状态文案（不点击） */
async function gateText() { await sleep(20); return reasonText(); }

/* 回到「导入配置表 + 包码模式」的已知状态 */
async function gotoImportPkg() {
    clickConfigTab('import');
    await sleep(420);
    clickModeTab(1);
    await sleep(80);
    setInput('#codes-input', '');
    setSliceUnit('WEEK1');
    setRadio('exportMode', 'merge');
    setRadio('cpkEnabled', 'yes');
    selectAllFiles();
    await sleep(40);
    if (process.env.COMBO_DBG) {
        const st = ($('#sel-stats') ? $('#sel-stats').textContent : '').replace(/\s+/g, ' ').slice(0, 120);
        console.log('   [goto] rows=' + JSON.stringify(fileRows()) + ' checkAll=' + ($('#check-all-files') || {}).checked
            + ' cc=' + $('#code-count').textContent + ' stats=' + st + ' reason=' + reasonText().slice(0, 80));
    }
}

(async () => {
    for (let i = 0; i < 40 && !doc.getElementById('calb-mes-panel-host'); i++) await sleep(20);
    const host = doc.getElementById('calb-mes-panel-host');
    shadow = host.shadowRoot;
    for (let i = 0; i < 40 && !$('#codes-input'); i++) await sleep(20);
    assert.ok(shadow && $('#codes-input'), '面板应在 shadow DOM 中初始化');
    await sleep(300); // 等 requestAnimationFrame → initPanel → bindAll 完成事件绑定

    doc.getElementById('calb-mes-fab').dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
    for (let i = 0; i < 240; i++) {
        await sleep(25);
        if (shadow.querySelectorAll('#files-list input[data-fid]').length > 0) break;
    }
    if (shadow.querySelectorAll('#files-list input[data-fid]').length === 0) {
        console.log('[debug] panel.show =', $('#panel') ? $('#panel').classList.contains('show') : 'no-panel');
        console.log('[debug] files-list =', ($('#files-list') ? $('#files-list').textContent : 'none').slice(0, 200));
        console.log('[debug] history-sel =', ($('#history-sel') ? $('#history-sel').innerHTML : 'none').slice(0, 200));
        console.log('[debug] rule-sel =', $('#rule-sel') ? $('#rule-sel').value : 'none');
        console.log('[debug] brief =', $('#import-brief') ? $('#import-brief').textContent : 'none');
    }
    assert.ok(shadow.querySelectorAll('#files-list input[data-fid]').length > 0, '配置应自动加载并渲染文件列表');

    /* ================================================================
     * 一、组合矩阵：输入方式 × 查询模式 × CPK × 导出规则
     * ================================================================ */
    section('CB · 组合矩阵：输入方式 × 查询模式 × CPK × 导出规则');

    // ---------- CB0 配置加载后（未手动勾选）直接时间模式查询 ----------
    await AT('CB0 配置加载后（不手动勾选）直接切时间模式查询 → 不阻断、参数正常', async () => {
        clickModeTab(2);
        await sleep(90);
        setInput('#time-from', '2026-10-20T08:00');
        setInput('#time-to', '2026-10-22T18:00');
        await sleep(50);
        assert.strictEqual($('#btn-run').disabled, false, '配置加载后直接时间模式应可查询，提示：' + reasonText());
        const { payload } = await clickRun();
        assert.ok(payload, '应生成 payload');
        assert.strictEqual(payload.runtimeConfig.queryMode, 2);
        assert.strictEqual(payload.runtimeConfig.codes.length, 5, '应含 5 个采集编码');
        assert.strictEqual(payload.runtimeConfig.timeRange.enabled, true);
    });

    // ---------- CB1 配置表 × 包码模式（CPK开/merge） ----------
    await AT('CB1 配置表×包码(CPK开/merge)：payload.codes=包码、queryMode=1、isManual=false、inputMode=config、模型含 M1/M2', async () => {
        await gotoImportPkg();
        setInput('#codes-input', '00000M1ZZ\n00000M2ZZ');
        await sleep(40);
        if (process.env.COMBO_DBG) console.log('   [cb1-after-code] reason=' + reasonText().slice(0, 120) + ' cc=' + $('#code-count').textContent
            + ' warn=' + ($('#model-missing-warn') ? $('#model-missing-warn').textContent.slice(0, 100) : 'none') + ' ruleEcho=' + ($('#rule-echo') ? $('#rule-echo').textContent.slice(0, 60) : 'none'));
        const { payload } = await clickRun();
        assert.ok(payload, '应生成 payload');
        assert.ok(payload.codes.includes('00000M1ZZ') && payload.codes.includes('00000M2ZZ'), 'payload.codes 应为电池包码');
        assert.strictEqual(payload.runtimeConfig.queryMode, 1);
        assert.strictEqual(payload.runtimeConfig.inputMode, 'import');
        assert.strictEqual(payload.runtimeConfig.isManual, false);
        assert.strictEqual(payload.cpkEnabled, true, 'CPK 开关应为 true');
        assert.strictEqual(payload.runtimeConfig.exportMode, 'merge');
        const models = payload.runtimeConfig.models.map(m => m.model);
        assert.ok(models.indexOf('M1') >= 0 && models.indexOf('M2') >= 0, 'runtimeConfig.models 应含 M1/M2，当前=' + models);
    });

    // ---------- CB2 配置表 × 包码模式（CPK关/split） ----------
    await AT('CB2 配置表×包码(CPK关/split)：cpkEnabled=false、exportMode=split', async () => {
        setRadio('cpkEnabled', 'no');
        setRadio('exportMode', 'split');
        await sleep(30);
        const { payload } = await clickRun();
        assert.ok(payload, '应生成 payload');
        assert.strictEqual(payload.cpkEnabled, false);
        assert.strictEqual(payload.runtimeConfig.exportMode, 'split');
        assert.strictEqual(payload.runtimeConfig.queryMode, 1);
    });

    // ---------- CB3 配置表 × 时间模式（CPK开/merge） ----------
    await AT('CB3 配置表×时间(CPK开/merge)：payload.codes为空、queryMode=2、timeRange.enabled=true、5 个采集编码', async () => {
        await gotoImportPkg();
        setRadio('cpkEnabled', 'yes');
        clickModeTab(2);
        await sleep(80);
        setInput('#time-from', '2026-10-20T08:00');
        setInput('#time-to', '2026-10-22T18:00');
        await sleep(40);
        const { payload } = await clickRun();
        assert.ok(payload, '应生成 payload');
        assert.strictEqual(payload.codes, '', '时间模式 payload.codes 应为空');
        assert.strictEqual(payload.runtimeConfig.queryMode, 2);
        assert.strictEqual(payload.runtimeConfig.timeRange.enabled, true);
        assert.ok(payload.runtimeConfig.timeRange.from && payload.runtimeConfig.timeRange.to, '应带 from/to 时间戳');
        assert.strictEqual(payload.runtimeConfig.codes.length, 5, '应含 5 个采集编码，实际=' + payload.runtimeConfig.codes.length);
        assert.strictEqual(payload.cpkEnabled, true);
        assert.strictEqual(payload.runtimeConfig.exportMode, 'merge');
    });

    // ---------- CB4 配置表 × 时间模式（CPK关/split/DAY1） ----------
    await AT('CB4 配置表×时间(CPK关/split/DAY1)：cpkEnabled=false、split、sliceUnit=DAY1', async () => {
        setRadio('cpkEnabled', 'no');
        setRadio('exportMode', 'split');
        setSliceUnit('DAY1');
        await sleep(30);
        const { payload } = await clickRun();
        assert.ok(payload, '应生成 payload');
        assert.strictEqual(payload.cpkEnabled, false);
        assert.strictEqual(payload.runtimeConfig.exportMode, 'split');
        assert.strictEqual(payload.runtimeConfig.sliceUnit, 'DAY1');
        assert.strictEqual(payload.runtimeConfig.queryMode, 2);
    });

    // ---------- CB5 手动输入 × 包码模式（CPK开/merge） ----------
    await AT('CB5 手动×包码(CPK开/merge)：isManual=true、runtimeConfig.codes=3 个手动编码、payload.codes=包码、MANUAL 分组', async () => {
        await gotoImportPkg();
        clickConfigTab('manual');
        await sleep(80);
        setInput('#manual-codes-input', 'C-A,C-B;C-C');
        setInput('#codes-input', '00000M1ZZ');
        setRadio('cpkEnabled', 'yes');
        setRadio('exportMode', 'merge');
        await sleep(60);
        const { payload } = await clickRun();
        assert.ok(payload, '应生成 payload');
        assert.strictEqual(payload.runtimeConfig.isManual, true);
        assert.strictEqual(payload.runtimeConfig.inputMode, 'manual');
        assert.strictEqual(payload.runtimeConfig.queryMode, 1);
        assert.ok(payload.codes.includes('00000M1ZZ'), 'payload.codes 应为电池包码');
        assert.ok(!payload.codes.includes('C-A'), 'payload.codes 不应混入采集编码');
        assert.strictEqual(payload.runtimeConfig.codes.length, 3, 'runtimeConfig.codes 应为 3 个手动编码');
        const m = payload.runtimeConfig.models[0];
        assert.strictEqual(m.model, 'MANUAL');
        assert.deepStrictEqual(m.groups.map(g => g.fileId), ['001', '002', '003'], '手动分组 fileId 应为三位序号');
        assert.strictEqual(payload.cpkEnabled, true);
        assert.strictEqual(payload.runtimeConfig.exportMode, 'merge');
    });

    // ---------- CB6 手动输入 × 包码模式（CPK关/split） ----------
    await AT('CB6 手动×包码(CPK关/split)：cpkEnabled=false、exportMode=split，其余不变', async () => {
        setRadio('cpkEnabled', 'no');
        setRadio('exportMode', 'split');
        await sleep(30);
        const { payload } = await clickRun();
        assert.ok(payload);
        assert.strictEqual(payload.cpkEnabled, false);
        assert.strictEqual(payload.runtimeConfig.exportMode, 'split');
        assert.strictEqual(payload.runtimeConfig.isManual, true);
    });

    // ---------- CB7 手动输入 × 时间模式（CPK开/merge） ----------
    await AT('CB7 手动×时间(CPK开/merge)：isManual=true、queryMode=2、payload.codes为空、3 个手动编码', async () => {
        clickConfigTab('manual');
        await sleep(60);
        setInput('#manual-codes-input', 'C-A\nC-B\nC-C');
        clickModeTab(2);
        await sleep(80);
        setInput('#time-from', '2026-10-20T08:00');
        setInput('#time-to', '2026-10-22T18:00');
        setRadio('cpkEnabled', 'yes');
        setRadio('exportMode', 'merge');
        await sleep(50);
        const { payload } = await clickRun();
        assert.ok(payload, '应生成 payload');
        assert.strictEqual(payload.codes, '', '手动+时间模式 payload.codes 应为空');
        assert.strictEqual(payload.runtimeConfig.queryMode, 2);
        assert.strictEqual(payload.runtimeConfig.isManual, true);
        assert.strictEqual(payload.runtimeConfig.timeRange.enabled, true);
        assert.strictEqual(payload.runtimeConfig.codes.length, 3);
        assert.strictEqual(payload.cpkEnabled, true);
    });

    // ---------- CB8 手动输入 × 时间模式（CPK关/split） ----------
    await AT('CB8 手动×时间(CPK关/split)：cpkEnabled=false、split', async () => {
        setRadio('cpkEnabled', 'no');
        setRadio('exportMode', 'split');
        await sleep(30);
        const { payload } = await clickRun();
        assert.ok(payload);
        assert.strictEqual(payload.cpkEnabled, false);
        assert.strictEqual(payload.runtimeConfig.exportMode, 'split');
        assert.strictEqual(payload.runtimeConfig.queryMode, 2);
        assert.strictEqual(payload.runtimeConfig.isManual, true);
    });

    /* ================================================================
     * 二、手动输入编码解析边界
     * ================================================================ */
    section('CBP · 手动输入采集编码 解析边界');

    await AT('CBP1 多分隔符(逗号/分号/换行/全角)+重复 去重：C-A,C-B;C-C\\nC-A C-D → 4 个唯一编码', async () => {
        await gotoImportPkg();
        clickConfigTab('manual');
        await sleep(60);
        setInput('#manual-codes-input', 'C-A,C-B;C-C\nC-A C-D');
        await sleep(50);
        setInput('#codes-input', '00000M1ZZ');
        await sleep(30);
        const { payload } = await clickRun();
        assert.ok(payload, '应生成 payload');
        assert.deepStrictEqual(payload.runtimeConfig.codes.map(c => c.code).sort(), ['C-A', 'C-B', 'C-C', 'C-D'], '应去重为 4 个编码');
    });

    await AT('CBP2 手动模式空输入 → 阻断提示「请输入至少一个采集编码」', async () => {
        setInput('#manual-codes-input', '');
        await sleep(60);
        assert.strictEqual($('#btn-run').disabled, true, '按钮应禁用');
        assert.ok(reasonText().includes('请输入至少一个采集编码'), '应提示缺少编码，实际：' + reasonText());
    });

    await AT('CBP3 手动模式仅分隔符(,,;；)输入 → 仍视为无编码而阻断', async () => {
        setInput('#manual-codes-input', ',,,;；');
        await sleep(60);
        assert.strictEqual($('#btn-run').disabled, true);
        assert.ok(reasonText().includes('请输入至少一个采集编码'), '实际：' + reasonText());
    });

    await AT('CBP4 手动模式前后空格/连续空格输入 → 编码被 trim 且去重', async () => {
        setInput('#manual-codes-input', '  C -（注意空格不拆英文连字符）  ');
        await sleep(50);
        // 用不含内空格的编码验证 trim
        setInput('#manual-codes-input', '  C1  \n  C1  \n\tC2\t');
        await sleep(50);
        setInput('#codes-input', '00000M1ZZ');
        await sleep(30);
        const { payload } = await clickRun();
        assert.ok(payload, '应生成 payload');
        assert.deepStrictEqual(payload.runtimeConfig.codes.map(c => c.code).sort(), ['C1', 'C2'], '应 trim 并去重为 C1/C2');
    });

    /* ================================================================
     * 三、组合下的阻断校验
     * ================================================================ */
    section('BLK · 各组合的必填阻断校验');

    await AT('BLK1 手动×包码 未填包码 → 阻断「请粘贴电池包条码」', async () => {
        clickConfigTab('manual');
        await sleep(60);
        setInput('#manual-codes-input', 'C-A');
        clickModeTab(1);
        await sleep(60);
        setInput('#codes-input', '');
        await sleep(50);
        assert.strictEqual($('#btn-run').disabled, true);
        assert.ok(reasonText().includes('电池包条码'), '实际：' + reasonText());
    });

    await AT('BLK2 手动×时间 未填时间 → 阻断「请选择查询时间区间」', async () => {
        clickModeTab(2);
        await sleep(60);
        assert.strictEqual($('#btn-run').disabled, true);
        assert.ok(reasonText().includes('时间区间'), '实际：' + reasonText());
    });

    await AT('BLK3 配置表×包码 未填包码 → 阻断「请粘贴电池包条码」', async () => {
        await gotoImportPkg();
        setInput('#codes-input', '');
        await sleep(50);
        assert.strictEqual($('#btn-run').disabled, true);
        assert.ok(reasonText().includes('电池包条码'), '实际：' + reasonText());
    });

    await AT('BLK4 配置表×时间 未填时间 → 阻断「请选择查询时间区间」', async () => {
        clickModeTab(2);
        await sleep(60);
        assert.strictEqual($('#btn-run').disabled, true);
        assert.ok(reasonText().includes('时间区间'), '实际：' + reasonText());
    });

    await AT('BLK5 时间仅填结束未填开始 → 阻断「结束时间不能单独使用」', async () => {
        setInput('#time-from', '');
        setInput('#time-to', '2026-10-22T18:00');
        await sleep(50);
        assert.strictEqual($('#btn-run').disabled, true);
        assert.ok(reasonText().includes('未填开始时间'), '实际：' + reasonText());
    });

    await AT('BLK6 时间结束早于开始 → 阻断「结束时间必须晚于开始时间」', async () => {
        setInput('#time-from', '2026-10-22T18:00');
        setInput('#time-to', '2026-10-20T08:00');
        await sleep(50);
        assert.strictEqual($('#btn-run').disabled, true);
        assert.ok(reasonText().includes('晚于'), '实际：' + reasonText());
    });

    await AT('BLK7 时间包含未来时刻 → 阻断「结束时间不能晚于当前时间」', async () => {
        const future = new Date(Date.now() + 3 * 24 * 3600 * 1000);
        const pad = n => String(n).padStart(2, '0');
        const fv = `${future.getFullYear()}-${pad(future.getMonth() + 1)}-${pad(future.getDate())}T${pad(future.getHours())}:${pad(future.getMinutes())}`;
        setInput('#time-from', '2026-10-20T08:00');
        setInput('#time-to', fv);
        await sleep(50);
        assert.strictEqual($('#btn-run').disabled, true);
        assert.ok(reasonText().includes('不能晚于当前时间'), '实际：' + reasonText());
    });

    /* ================================================================
     * 四、场景切换
     * ================================================================ */
    section('SW · 场景切换（输入方式 / 查询模式 / CPK / 导出规则）');

    await AT('SW1 导入配置表 → 手动输入：import 区隐藏、manual 区显示、isManual=true、文件列表转为手动编码分组', async () => {
        await gotoImportPkg();
        assert.strictEqual($('#config-import-area').style.display !== 'none', true, '导入区应显示');
        clickConfigTab('manual');
        await sleep(80);
        setInput('#manual-codes-input', 'X1,X2,X3');
        await sleep(60);
        assert.strictEqual($('#config-import-area').style.display, 'none', '导入区应隐藏');
        assert.strictEqual($('#config-manual-area').style.display, 'block', '手动区应显示');
        const rows = fileRows();
        assert.deepStrictEqual(rows, ['001', '002', '003'], '文件列表应转为 3 个手动编码分组，实际=' + rows);
        setInput('#codes-input', '00000M1ZZ');
        await sleep(40);
        const { payload } = await clickRun();
        assert.strictEqual(payload.runtimeConfig.isManual, true);
    });

    await AT('SW2 手动输入 → 导入配置表：manual 区隐藏、import 区显示、配置重新加载、文件列表恢复 3 组', async () => {
        clickConfigTab('import');
        await sleep(450);
        assert.strictEqual($('#config-manual-area').style.display, 'none', '手动区应隐藏');
        assert.notStrictEqual($('#config-import-area').style.display, 'none', '导入区应显示');
        const rows = fileRows();
        assert.deepStrictEqual(rows, ['1', '2', '3'], '文件列表应恢复配置表的 1/2/3，实际=' + rows);
        setInput('#codes-input', '00000M1ZZ');
        await sleep(40);
        const { payload } = await clickRun();
        assert.strictEqual(payload.runtimeConfig.isManual, false, '应回到非手动模式');
        assert.strictEqual(payload.runtimeConfig.inputMode, 'import');
    });

    await AT('SW3 包码Tab→时间Tab→包码Tab：区域显隐正确、切时间清空包码、切回清空时间、active 跟随', async () => {
        await gotoImportPkg();
        setInput('#codes-input', '00000M1ZZ');
        await sleep(40);
        // 切到时间Tab
        clickModeTab(2);
        await sleep(80);
        assert.ok($('#time-section').classList.contains('hidden') === false, '时间区应显示');
        assert.ok($('#code-section').classList.contains('hidden'), '包码区应隐藏');
        assert.strictEqual($('#codes-input').value, '', '切到时间模式应清空包码输入');
        assert.ok(shadow.querySelector('.mode-tab-item[data-mode="2"]').classList.contains('active'));
        // 填时间
        setInput('#time-from', '2026-10-20T08:00');
        setInput('#time-to', '2026-10-22T18:00');
        await sleep(40);
        // 切回包码Tab
        clickModeTab(1);
        await sleep(80);
        assert.ok($('#code-section').classList.contains('hidden') === false, '包码区应显示');
        assert.ok($('#time-section').classList.contains('hidden'), '时间区应隐藏');
        assert.strictEqual($('#time-from').value, '', '切回包码模式应清空时间输入');
        assert.strictEqual($('#time-to').value, '');
        assert.ok(shadow.querySelector('.mode-tab-item[data-mode="1"]').classList.contains('active'));
    });

    await AT('SW4 手动模式下切包码Tab 不被强制为时间模式：queryMode 保持 1', async () => {
        clickConfigTab('manual');
        await sleep(70);
        setInput('#manual-codes-input', 'C-A');
        await sleep(60);
        clickModeTab(1);
        await sleep(70);
        assert.ok(shadow.querySelector('.mode-tab-item[data-mode="1"]').classList.contains('active'), '包码Tab 应保持激活');
        assert.ok($('#code-section').classList.contains('hidden') === false, '手动模式下应保持包码区显示');
        assert.ok($('#models-sub').classList.contains('hidden'), '手动模式下型号解析区应隐藏');
        assert.ok($('#sel-stats').classList.contains('hidden'), '手动模式下统计区应隐藏');
    });

    await AT('SW5 CPK 开关反复切换 开→关→开：payload.cpkEnabled 依次 true/false/true', async () => {
        clickConfigTab('manual');
        await sleep(60);
        setInput('#manual-codes-input', 'C-A');
        clickModeTab(1);
        await sleep(60);
        setInput('#codes-input', '00000M1ZZ');
        await sleep(40);
        setRadio('cpkEnabled', 'yes'); await sleep(20);
        let r = await clickRun(); assert.strictEqual(r.payload.cpkEnabled, true, '第1次应为 true');
        setRadio('cpkEnabled', 'no'); await sleep(20);
        r = await clickRun(); assert.strictEqual(r.payload.cpkEnabled, false, '第2次应为 false');
        setRadio('cpkEnabled', 'yes'); await sleep(20);
        r = await clickRun(); assert.strictEqual(r.payload.cpkEnabled, true, '第3次应为 true');
    });

    await AT('SW6 导出规则反复切换 merge→split→merge：payload.exportMode 依次同步', async () => {
        setRadio('exportMode', 'merge'); await sleep(20);
        let r = await clickRun(); assert.strictEqual(r.payload.runtimeConfig.exportMode, 'merge');
        setRadio('exportMode', 'split'); await sleep(20);
        r = await clickRun(); assert.strictEqual(r.payload.runtimeConfig.exportMode, 'split');
        setRadio('exportMode', 'merge'); await sleep(20);
        r = await clickRun(); assert.strictEqual(r.payload.runtimeConfig.exportMode, 'merge');
    });

    await AT('SW7 分片步长切换 WEEK1→MIN15→HOUR12→DAY1：payload.sliceUnit 每次同步', async () => {
        clickModeTab(2); await sleep(70);
        setInput('#time-from', '2026-10-20T08:00');
        setInput('#time-to', '2026-10-22T18:00');
        await sleep(40);
        for (const u of ['MIN15', 'HOUR12', 'DAY1']) {
            setSliceUnit(u); await sleep(20);
            const r = await clickRun();
            assert.strictEqual(r.payload.runtimeConfig.sliceUnit, u, 'sliceUnit 应为 ' + u);
        }
    });

    await AT('SW8 反复切换 导入↔手动 共 3 轮：每轮状态一致（幂等）', async () => {
        for (let i = 0; i < 3; i++) {
            clickConfigTab('import');
            await sleep(420);
            assert.deepStrictEqual(fileRows(), ['1', '2', '3'], '第' + (i + 1) + '轮导入态文件列表应为 1/2/3');
            clickConfigTab('manual');
            await sleep(70);
            setInput('#manual-codes-input', 'Q1,Q2');
            await sleep(50);
            assert.deepStrictEqual(fileRows(), ['001', '002'], '第' + (i + 1) + '轮手动态文件列表应为 001/002');
        }
    });

    await AT('SW9 手动模式下在包码框输入包码：文件列表不应出现「配置表无此型号」类误导提示', async () => {
        clickConfigTab('manual');
        await sleep(70);
        setInput('#manual-codes-input', 'C-A,C-B');
        await sleep(50);
        setInput('#codes-input', '00000M1ZZ\n00000M2ZZ');
        await sleep(60);
        const txt = $('#files-list').textContent;
        assert.ok(!/没有对应工作表|在配置表中没有对应/.test(txt), '手动模式文件列表不应出现误导性型号提示，实际：' + txt.slice(0, 160));
        assert.deepStrictEqual(fileRows(), ['001', '002'], '手动模式文件列表应保持手动编码分组');
    });

    await AT('SW10 导入→手动→导入往返：切回导入后不应残留 MANUAL 型号/手动文件组，配置表正常渲染', async () => {
        await gotoImportPkg();
        setInput('#codes-input', '00000M1ZZ,00000M2ZZ');
        await sleep(40);
        // 切到手动模式、输入几个编码
        clickConfigTab('manual');
        await sleep(70);
        setInput('#manual-codes-input', 'ZZ1,ZZ2,ZZ3');
        await sleep(50);
        assert.deepStrictEqual(fileRows(), ['001', '002', '003'], '手动模式下应渲染 001/002/003');
        // 切回导入模式
        clickConfigTab('import');
        await sleep(500);
        const rows = fileRows();
        assert.deepStrictEqual(rows, ['1', '2', '3'], '切回导入后文件列表应为 1/2/3，实际=' + JSON.stringify(rows));
        const fl = $('#files-list').textContent;
        assert.ok(!fl.includes('ZZ1') && !fl.includes('ZZ2') && !fl.includes('001-ZZ1'),
            '切回导入后不应残留手动编码 ZZ1/ZZ2/ZZ3，实际：' + fl.slice(0, 200));
        assert.ok(!fl.includes('MANUAL'), '切回导入后不应残留 MANUAL 型号，实际：' + fl.slice(0, 200));
    });

    await AT('SW11 包码→时间→包码往返：切时间不清空文件组勾选；切回包码粘贴新码能自动默认勾选新解析型号', async () => {
        await gotoImportPkg();
        setInput('#codes-input', '00000M1ZZ,00000M2ZZ');
        await sleep(40);
        // 记录切前文件组状态
        const beforeRows = fileRows();
        const beforeChecked = $$('#files-list input[data-fid]').map(c => c.checked);
        assert.ok(beforeChecked.every(Boolean), '切前应默认全选文件组');
        // 切到时间模式
        clickModeTab(2);
        await sleep(90);
        setInput('#time-from', '2026-10-20T08:00');
        setInput('#time-to', '2026-10-22T18:00');
        await sleep(40);
        const tRows = fileRows();
        const tChecked = $$('#files-list input[data-fid]').map(c => c.checked);
        assert.deepStrictEqual(tRows, beforeRows, '切到时间模式后文件组行应保持（1/2/3），实际=' + JSON.stringify(tRows));
        assert.ok(tChecked.every(Boolean), '切到时间模式后文件组勾选应保留');
        // 切回包码
        clickModeTab(1);
        await sleep(70);
        // 粘贴一批新的包码（覆盖原来的）
        setInput('#codes-input', '');
        await sleep(30);
        setInput('#codes-input', '00000M1YY,00000M2YY');
        await sleep(80);
        const afterRows = fileRows();
        assert.deepStrictEqual(afterRows, ['1', '2', '3'], '切回包码后文件列表仍为 1/2/3，实际=' + JSON.stringify(afterRows));
        const modelChks = $$('#models-list input[type="checkbox"]').map(c => ({ m: c.dataset.model, c: c.checked }));
        const m1 = modelChks.find(x => x.m === 'M1'), m2 = modelChks.find(x => x.m === 'M2');
        assert.ok(m1 && m1.c, 'M1 应自动勾选');
        assert.ok(m2 && m2.c, 'M2 应自动勾选');
    });

    await AT('SW12 时间模式下文件组可见、勾选/取消后切回包码状态保持一致', async () => {
        await gotoImportPkg();
        setInput('#codes-input', '00000M1ZZ');
        await sleep(40);
        clickModeTab(2);
        await sleep(80);
        setInput('#time-from', '2026-10-20T08:00');
        setInput('#time-to', '2026-10-22T18:00');
        await sleep(30);
        // 在时间模式下取消 2 号文件组勾选
        const fid2 = shadow.querySelector('#files-list input[data-fid="2"]');
        assert.ok(fid2, '时间模式下应能看到 fid=2 的文件组 checkbox');
        fid2.checked = false;
        fid2.dispatchEvent(new win.Event('change', { bubbles: true }));
        await sleep(40);
        assert.strictEqual(fid2.checked, false, '时间模式下取消 2 号后应为未勾');
        // 切回包码
        clickModeTab(1);
        await sleep(60);
        const fid2b = shadow.querySelector('#files-list input[data-fid="2"]');
        assert.strictEqual(fid2b.checked, false, '切回包码后 2 号文件组应仍保持未勾');
        // 再切回时间 → 仍是未勾
        clickModeTab(2);
        await sleep(60);
        setInput('#time-from', '2026-10-20T08:00');
        setInput('#time-to', '2026-10-22T18:00');
        await sleep(40);
        const fid2c = shadow.querySelector('#files-list input[data-fid="2"]');
        assert.strictEqual(fid2c.checked, false, '再切回时间模式 2 号仍应保持未勾（勾选状态持久）');
    });

    await AT('SW13 包码→时间→包码：型号列表不得残留旧型号项，统计同步归零，重贴码可正常重建', async () => {
        await gotoImportPkg();
        setInput('#codes-input', '00000M1ZZ,00000M2ZZ');
        await sleep(60);
        const before = $$('#models-list input[data-model]').map(c => c.dataset.model);
        assert.deepStrictEqual(before.slice().sort(), ['M1', 'M2'], '贴码后型号列表应为 M1/M2，实际=' + JSON.stringify(before));
        assert.ok($('#code-count').textContent.includes('2 个型号'), '统计应显示 2 个型号，实际=' + $('#code-count').textContent);
        // 切到时间模式：型号列表应立即同步清空（DOM 不残留）
        clickModeTab(2);
        await sleep(90);
        const inTime = $$('#models-list input[data-model]').map(c => c.dataset.model);
        assert.strictEqual(inTime.length, 0, '切到时间模式后型号列表不应残留型号项，实际=' + JSON.stringify(inTime));
        // 切回包码模式：仍不应残留（这是本次修复的残留 bug 复现场景）
        clickModeTab(1);
        await sleep(80);
        const after = $$('#models-list input[data-model]').map(c => c.dataset.model);
        assert.strictEqual(after.length, 0, '切回包码模式后型号列表不应残留型号项，实际=' + JSON.stringify(after));
        assert.ok($('#models-list').textContent.includes('粘贴电池包码后按规则自动解析型号'),
            '应显示"未解析"空态提示，实际=' + $('#models-list').textContent.slice(0, 120));
        assert.strictEqual($('#code-count').textContent.trim(), '0 条 / 0 命中 / 0 个型号',
            '包码统计应归零，实际=' + $('#code-count').textContent);
        // 重新贴码仍能正常解析并默认全选
        setInput('#codes-input', '00000M1ZZ,00000M2ZZ');
        await sleep(70);
        const again = $$('#models-list input[data-model]').map(c => c.dataset.model).sort();
        assert.deepStrictEqual(again, ['M1', 'M2'], '重新贴码后应重建 M1/M2，实际=' + JSON.stringify(again));
        assert.ok($$('#models-list input[type="checkbox"]').every(c => c.checked), '重新贴码后型号应默认全选');
    });

    await AT('SW14 导入配置表+未贴包码 包码→时间→包码往返：文件组勾选与选中统计保持一致，不残留也不误清', async () => {
        await gotoImportPkg();
        const rows0 = fileRows();
        assert.deepStrictEqual(rows0, ['1', '2', '3'], '初始应渲染 1/2/3，实际=' + JSON.stringify(rows0));
        assert.ok($$('#files-list input[data-fid]').every(c => c.checked), '初始文件组应默认全选');
        assert.strictEqual($$('#models-list input[data-model]').length, 0, '未贴包码时不应有型号项');
        const stats0 = $('#sel-stats').textContent.replace(/\s+/g, ' ').trim();
        clickModeTab(2);
        await sleep(90);
        setInput('#time-from', '2026-10-20T08:00');
        setInput('#time-to', '2026-10-22T18:00');
        await sleep(50);
        assert.deepStrictEqual(fileRows(), ['1', '2', '3'], '时间模式下文件组应仍为 1/2/3');
        assert.ok($$('#files-list input[data-fid]').every(c => c.checked), '时间模式下文件组应保持全选（切时间不得误清文件组）');
        clickModeTab(1);
        await sleep(80);
        assert.deepStrictEqual(fileRows(), ['1', '2', '3'], '切回包码后文件组仍应为 1/2/3');
        assert.ok($$('#files-list input[data-fid]').every(c => c.checked), '切回包码后文件组应保持全选');
        const stats1 = $('#sel-stats').textContent.replace(/\s+/g, ' ').trim();
        assert.strictEqual(stats1, stats0, '往返切换后选中统计应一致，切前=' + stats0 + ' / 切后=' + stats1);
        assert.strictEqual($$('#models-list input[data-model]').length, 0, '往返后型号列表仍不应有型号项');
    });

    /* ================================================================
     * 五、解析规则边界（0 起点）
     * ================================================================ */
    section('RULE · 型号解析规则边界');

    await AT('RULE1 规则起始 0 生效：start=0/len=2 → rule-echo 显示起始 0，包码前两位解析出型号', async () => {
        store.calb_parse_rule_history = [{ id: 'r0', start: 0, len: 2, alias: '零起点规则', savedAt: 2, builtin: false }];
        store.calb_parse_rule_default_id = 'r0';
        // 触发规则重新加载：切到手动再切回导入
        clickConfigTab('manual'); await sleep(60);
        clickConfigTab('import'); await sleep(520);
        clickModeTab(1); await sleep(60);
        const echo = $('#rule-echo').textContent;
        assert.ok(/起始 0\s*\/\s*长度 2/.test(echo), '规则应为起始 0/长度 2，实际：' + echo);
        setInput('#codes-input', 'M1ZZZ');
        await sleep(60);
        assert.ok($('#code-count').textContent.includes('1 个型号'), '包码 M1ZZZ 应解析出 1 个型号，实际：' + $('#code-count').textContent);
    });

    /* ================================================================
     * 六、组合展示残留专项（截图里的 bug 复现 + 同类场景排查）
     * ================================================================ */
    section('UI · 场景切换组合展示残留排查');

    await AT('UI1 导入模式粘贴包码 → 切到手动 → 切回导入：codes-input 文本必须同步清空，不出现「框有文本/统计0/型号空」错位', async () => {
        // 还原规则为 start=5/len=2（RULE1 可能改过），通过切手动再切回导入触发 loadRuleAndPopulate
        store.calb_parse_rule_history = [{ id: 'r1', start: 5, len: 2, alias: '测试规则', savedAt: 1, builtin: false }];
        store.calb_parse_rule_default_id = 'r1';
        clickConfigTab('manual'); await sleep(60);
        clickConfigTab('import'); await sleep(520);
        clickModeTab(1); await sleep(80);
        setInput('#codes-input', '');
        selectAllFiles(); await sleep(40);
        // 在导入模式粘贴包码（第 5 位起 2 位 → M1/M2）
        setInput('#codes-input', '00000M1ZZ\n00000M2ZZ');
        await sleep(100);
        assert.deepStrictEqual($$('#models-list input[data-model]').map(c=>c.dataset.model).sort(), ['M1','M2'],
            '贴码后应解析出 M1/M2，实际=' + JSON.stringify($$('#models-list input[data-model]').map(c=>c.dataset.model))
            + ' | rule-echo=' + ($('#rule-echo')?.textContent||'')
            + ' | code-count=' + $('#code-count').textContent);
        // 切到手动模式
        clickConfigTab('manual');
        await sleep(100);
        assert.strictEqual($('#codes-input').value, '', '切到手动模式后 codes-input 必须被清空（避免残留旧包码文本）');
        // 在手动模式下再往 codes-input 输入文本（模拟用户在手动模式下仍往包码框敲字）
        setInput('#codes-input', 'SOME_OLD_TEXT');
        await sleep(60);
        // 切回导入模式
        clickConfigTab('import');
        await sleep(520); // 等 trySilentImport
        // 核心断言：codes-input 必须为空，code-count 必须归零，型号列表必须为空态
        assert.strictEqual($('#codes-input').value, '',
            '切回导入模式后 codes-input 不得残留手动模式下输入的文本');
        assert.strictEqual($('#code-count').textContent.trim(), '0 条 / 0 命中 / 0 个型号',
            '统计应归零，实际=' + $('#code-count').textContent);
        assert.strictEqual($$('#models-list input[data-model]').length, 0,
            '切回导入后型号列表不应有型号项');
        assert.ok($('#models-list').textContent.includes('粘贴电池包码后按规则自动解析型号'),
            '型号列表应显示空态提示');
    });

    await AT('UI2 导入模式粘贴包码 → 切到时间模式 → 切回包码：codes-input 文本清空、型号列表空态、不残留', async () => {
        await gotoImportPkg();
        setInput('#codes-input', '00000M1ZZ\n00000M2ZZ');
        await sleep(80);
        assert.deepStrictEqual($$('#models-list input[data-model]').map(c=>c.dataset.model).sort(), ['M1','M2'],
            '贴码后应解析出 M1/M2，实际=' + JSON.stringify($$('#models-list input[data-model]').map(c=>c.dataset.model)));
        // 切到时间
        clickModeTab(2);
        await sleep(80);
        assert.strictEqual($('#codes-input').value, '', '切到时间模式 codes-input 必须清空');
        // 切回包码
        clickModeTab(1);
        await sleep(80);
        assert.strictEqual($('#code-count').textContent.trim(), '0 条 / 0 命中 / 0 个型号',
            '切回包码后统计应归零，实际=' + $('#code-count').textContent);
        assert.strictEqual($$('#models-list input[data-model]').length, 0,
            '切回包码后型号列表不应残留型号项，实际=' + JSON.stringify($$('#models-list input[data-model]').map(c=>c.dataset.model)));
        assert.ok($('#models-list').textContent.includes('粘贴电池包码后按规则自动解析型号'),
            '型号列表应显示空态提示');
    });

    await AT('UI3 手动模式输入采集编码 → 切回导入 → 再切回手动：manual-codes-input 文本必须清空、不残留上次输入', async () => {
        await gotoImportPkg();
        clickConfigTab('manual');
        await sleep(80);
        // 输入几个采集编码
        setInput('#manual-codes-input', 'CODE_A\nCODE_B,CODE_C');
        await sleep(100);
        assert.ok($('#files-list').textContent.includes('CODE_A'), '文件列表应包含 CODE_A');
        assert.ok($('#files-list').textContent.includes('CODE_B'), '文件列表应包含 CODE_B');
        assert.ok($('#files-list').textContent.includes('CODE_C'), '文件列表应包含 CODE_C');
        // 切回导入
        clickConfigTab('import');
        await sleep(520);
        assert.strictEqual($('#manual-codes-input').value, '',
            '切回导入模式后 manual-codes-input 必须被清空');
        // 再切回手动
        clickConfigTab('manual');
        await sleep(80);
        assert.strictEqual($('#manual-codes-input').value, '',
            '再次切回手动模式 manual-codes-input 不应残留上次输入');
        assert.strictEqual($$('#files-list .item-row').length, 0,
            '切回手动模式初始文件列表应为空，不应残留 CODE_A/CODE_B/CODE_C，实际行数='
            + $$('#files-list .item-row').length);
    });

    await AT('UI4 四 Tab 全组合往返（导入↔手动 × 包码↔时间）共 2 轮：每步 state 与 DOM 文本严格一致，无错位残留', async () => {
        await gotoImportPkg();
        const paths = [
            ['import', 1, '00000M1ZZ', '', null],
            ['import', 2, '', '', ['2026-10-20T08:00','2026-10-22T18:00']],
            ['manual', 2, '', 'X1,X2', ['2026-10-20T08:00','2026-10-22T18:00']],
            ['manual', 1, 'PKG1', 'X1,X2', null],
            ['import', 1, '00000M1ZZ\n00000M2ZZ', '', null],
        ];
        for (let pi = 0; pi < paths.length; pi++) {
            const [cm, qm, codeVal, manVal, t] = paths[pi];
            clickConfigTab(cm); await sleep(cm==='import'?520:100);
            clickModeTab(qm); await sleep(80);
            if (codeVal !== '') setInput('#codes-input', codeVal);
            else { const c=$('#codes-input'); c.value=''; c.dispatchEvent(new win.Event('input',{bubbles:true})); }
            if (manVal !== '') setInput('#manual-codes-input', manVal);
            else { const m=$('#manual-codes-input'); m.value=''; m.dispatchEvent(new win.Event('input',{bubbles:true})); }
            if (Array.isArray(t)) {
                setInput('#time-from', t[0]);
                setInput('#time-to', t[1]);
            } else {
                const f=$('#time-from'), tt=$('#time-to');
                if (f) { f.value=''; f.dispatchEvent(new win.Event('input',{bubbles:true})); }
                if (tt) { tt.value=''; tt.dispatchEvent(new win.Event('input',{bubbles:true})); }
            }
            await sleep(100);
        }
        // 最终状态：import / 包码 / codes-input 含 M1+M2 → 应解析出两个型号
        assert.ok($('#codes-input').value.includes('M1') && $('#codes-input').value.includes('M2'),
            '最终 codes-input 应包含 M1/M2');
        assert.deepStrictEqual($$('#models-list input[data-model]').map(c=>c.dataset.model).sort(), ['M1','M2'],
            '最终应解析出 M1/M2，实际=' + JSON.stringify($$('#models-list input[data-model]').map(c=>c.dataset.model)));
        assert.ok($('#code-count').textContent.includes('2 个型号'),
            '最终统计应显示 2 个型号，实际=' + $('#code-count').textContent);
        // manual-codes-input 应已被清空（因为最终是 import 模式）
        assert.strictEqual($('#manual-codes-input').value, '',
            'import 模式下 manual-codes-input 应为空');
        // 给文件列表额外渲染时间（renderFiles 在 parseCodes 内调用，但配置表加载是异步的）
        await sleep(200);
        // 文件列表应来自配置表（1/2/3），不应残留 001/002 手动分组
        const fids = $$('#files-list input[data-fid]').map(c=>c.dataset.fid).sort();
        assert.deepStrictEqual(fids, ['1','2','3'],
            '最终文件组应为配置表的 1/2/3，实际=' + JSON.stringify(fids) + '（若出现 001/002 则是手动分组残留）');
    });

    console.log('\n===== 结果 =====');
    console.log(`通过 ${pass} / 失败 ${fail}`);
    if (failures.length) {
        failures.forEach(f => console.log('  ✗ ' + f.name + '\n     ' + f.err.stack.split('\n').slice(0, 4).join('\n     ')));
        process.exit(1);
    }
    process.exit(0);
})();
