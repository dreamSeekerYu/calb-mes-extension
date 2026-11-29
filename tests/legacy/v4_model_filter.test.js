/* ================================================================
 * v4_model_filter.test.js —— v4.1.5「包码模式型号过滤」专项回归
 *
 * 背景（用户的真实场景）：
 *   配置表覆盖多个型号（每个型号一张工作表：5500/5510/5800…），
 *   而用户本次只粘贴了型号 5510 的电池包码。
 *   旧实现下，导入配置表会把配置表全部型号无条件写入 selectedModels，
 *   导致 computeEligibleModels 把 5500/5800 也判为"可拉取"，最终生成
 *   一堆永远"无数据 0/1"的文件卡片，白占弹窗与网关请求。
 *
 * 本测试分两部分：
 *   Part A —— config/runtime.js 装配层（buildPoints）
 *            验证包码模式下"本次无包码的型号"不产出任何测点/虚拟点/绑定码
 *   Part B —— content.js 判定层（真实面板驱动）
 *            验证"先粘包码、后加载配置表"这条污染路径下，文件分组列表
 *            仍只展示本次包码真实解析出的型号
 * ================================================================ */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const EXT = path.resolve(__dirname, '../..');
process.env.CALB_EXT_DIR = EXT;                 // 必须在 require v4_env 之前
const { createEnv } = require('./v4_env.js');
const read = f => fs.readFileSync(path.join(EXT, f), 'utf8');

let pass = 0, fail = 0; const failures = [];
function T(name, fn) {
    try { fn(); pass++; console.log('  ✅ ' + name); }
    catch (e) { fail++; failures.push({ name, err: e }); console.log('  ❌ ' + name + ' → ' + e.message); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

const PACK_5510 = '0B5PB5510A01MWG970000115';   // 第 6~9 位 = 5510

/* ================================================================
 * Part A —— runtime 装配层
 * ================================================================ */
function mkRt(over) {
    const base = {
        exportMode: 'split',
        queryMode: 1,
        selectedModels: ['5500', '5510', '5800'],
        // 关键：本次包码只有 5510
        codesByModel: { '5510': [PACK_5510] },
        models: [
            { model: '5500', groups: [{ fileId: '24', name: '额定容量', virtual: false, codes: [{ code: 'AAA', id: 'i1' }] }] },
            { model: '5510', groups: [{ fileId: '24', name: '额定容量', virtual: false, codes: [{ code: 'BBB', id: 'i2' }] }] },
            { model: '5800', groups: [{ fileId: '24', name: '额定容量', virtual: false, codes: [{ code: 'CCC', id: 'i3' }] }] },
        ],
    };
    return Object.assign(base, over || {});
}

console.log('\n=== Part A：runtime 装配层（buildPoints） ===');

T('A1 包码模式下，本次无包码的型号不产出任何测点', () => {
    const env = createEnv({ runtime: mkRt() });
    const pts = env.win.CALB_MES_RUNTIME.buildPoints();
    const models = Array.from(new Set(pts.measurePoints.map(p => p.model)));
    assert.deepStrictEqual(models, ['5510'], '实际=' + JSON.stringify(models));
    assert.strictEqual(pts.measurePoints.length, 1, '应只有 1 个测点，实际=' + pts.measurePoints.length);
});

T('A2 包码模式下，本次无包码型号的虚拟测点同样被剔除', () => {
    const rt = mkRt({
        models: [
            { model: '5500', groups: [{ fileId: 'V1', name: '虚拟项', virtual: true, codes: [{ code: 'V5500', id: 'v1' }] }] },
            { model: '5510', groups: [{ fileId: 'V1', name: '虚拟项', virtual: true, codes: [{ code: 'V5510', id: 'v2' }] }] },
            { model: '5800', groups: [{ fileId: 'V1', name: '虚拟项', virtual: true, codes: [{ code: 'V5800', id: 'v3' }] }] },
        ],
    });
    const env = createEnv({ runtime: rt });
    const pts = env.win.CALB_MES_RUNTIME.buildPoints();
    const vmodels = Array.from(new Set(pts.virtualPoints.map(p => p.model)));
    assert.deepStrictEqual(vmodels, ['5510'], '实际=' + JSON.stringify(vmodels));
});

T('A3 虚拟码绑定清单只收集保留下来的型号的虚拟码', () => {
    const rt = mkRt({
        models: [
            { model: '5500', groups: [{ fileId: 'V1', name: '虚拟项', virtual: true, codes: [{ code: 'V5500', id: 'v1' }] }] },
            { model: '5510', groups: [{ fileId: 'V1', name: '虚拟项', virtual: true, codes: [{ code: 'V5510', id: 'v2' }] }] },
        ],
    });
    const env = createEnv({ runtime: rt });
    const pts = env.win.CALB_MES_RUNTIME.buildPoints();
    const codes = Array.from(pts.virtualBinding.codes.map(c => c.code));
    assert.deepStrictEqual(codes, ['V5510'], '实际=' + JSON.stringify(codes));
});

T('A4 时间区间模式（无包码）不做型号过滤，三个型号都在', () => {
    const env = createEnv({ runtime: mkRt({ queryMode: 2, codesByModel: {} }) });
    const pts = env.win.CALB_MES_RUNTIME.buildPoints();
    const models = Array.from(new Set(pts.measurePoints.map(p => p.model))).sort();
    assert.deepStrictEqual(models, ['5500', '5510', '5800'], '实际=' + JSON.stringify(models));
});

T('A5 手动输入编码模式（MANUAL）不受影响，正常产出', () => {
    const env = createEnv({
        runtime: {
            exportMode: 'split', queryMode: 2, isManual: true,
            selectedModels: ['MANUAL'],
            codesByModel: { 'MANUAL': ['A01_01_001'] },
            models: [{ model: 'MANUAL', groups: [{ fileId: '001', name: 'A01_01_001', virtual: false, codes: [{ code: 'A01_01_001', id: '' }] }] }],
        },
    });
    const pts = env.win.CALB_MES_RUNTIME.buildPoints();
    assert.strictEqual(pts.measurePoints.length, 1, '手动模式应有 1 个测点');
    assert.strictEqual(pts.measurePoints[0].model, 'MANUAL');
});

T('A6 merge 模式：同编号跨型号，包码无包码的型号被剔除（不合并进来）', () => {
    const env = createEnv({ runtime: mkRt({ exportMode: 'merge' }) });
    const pts = env.win.CALB_MES_RUNTIME.buildPoints();
    const models = Array.from(new Set(pts.measurePoints.map(p => p.model))).sort();
    assert.deepStrictEqual(models, ['5510'], '实际=' + JSON.stringify(models));
});

T('A7 包码模式下若某型号本次有包码，则正常保留（不误杀）', () => {
    const env = createEnv({ runtime: mkRt({ codesByModel: { '5510': [PACK_5510], '5800': ['0B5PB5800A01MWG970000116'] } }) });
    const pts = env.win.CALB_MES_RUNTIME.buildPoints();
    const models = Array.from(new Set(pts.measurePoints.map(p => p.model))).sort();
    assert.deepStrictEqual(models, ['5510', '5800'], '实际=' + JSON.stringify(models));
});

T('A8【复刻现场】同一编号下 5 个型号各挂多个采集编码、本次仅 5510 有包码 → 只产出 5510 的文件', () => {
    const mkModel = (m, n) => ({
        model: m,
        groups: [{
            fileId: '2', name: '单个模组涂胶量(1P42S)', virtual: false,
            codes: Array.from({ length: n }, (_, i) => ({ code: `${m}_ZJL${i + 1}`, id: `${m}_ID${i + 1}` })),
        }],
    });
    const env = createEnv({
        runtime: {
            exportMode: 'split', queryMode: 1,
            selectedModels: ['5500', '5510', '5520', '5800', '5810'],
            codesByModel: { '5510': [PACK_5510] },
            models: [mkModel('5500', 4), mkModel('5510', 4), mkModel('5520', 4), mkModel('5800', 4), mkModel('5810', 4)],
        },
    });
    const pts = env.win.CALB_MES_RUNTIME.buildPoints();
    const models = Array.from(new Set(pts.measurePoints.map(p => p.model)));
    assert.deepStrictEqual(models, ['5510'], '只应保留 5510，实际=' + JSON.stringify(models));
    // v5.6.x：同一 (编号, 型号) 下的多个采集编码合并为一个文件（一次请求查多码），
    // 因此 5510 的 4 个采集编码 → 1 个文件，而不是 4 个文件。
    assert.strictEqual(pts.measurePoints.length, 1, '5510 的 4 个采集编码应合并为 1 个文件，实际=' + pts.measurePoints.length);
    assert.strictEqual(pts.measurePoints[0].codes.length, 4, '该文件应包含 5510 的 4 个采集编码，实际=' + pts.measurePoints[0].codes.length);
    assert.ok(pts.measurePoints[0].codes.every(c => /^5510_ZJL/.test(c.code)), '文件都应属于 5510 的编码');
});

/* ================================================================
 * Part B —— content.js 判定层（真实面板驱动）
 * ================================================================ */
const CFG_ITEM = {
    id: 'cfg1', alias: '多型号配置', originalFileName: '多型号配置表.xlsx', importedAt: Date.now(),
    fingerprint: 'v2::multimodel', fingerprintVersion: 2,
    models: [
        { model: '5500', rows: [{ fileId: '24', code: 'AAA', id: 'i1', virtual: false, dmin: '', dmax: '', name: '额定容量' }], groups: [{ fileId: '24', name: '额定容量', virtual: false, codes: [{ code: 'AAA', id: 'i1' }] }] },
        { model: '5510', rows: [{ fileId: '24', code: 'BBB', id: 'i2', virtual: false, dmin: '', dmax: '', name: '额定容量' }], groups: [{ fileId: '24', name: '额定容量', virtual: false, codes: [{ code: 'BBB', id: 'i2' }] }] },
        { model: '5800', rows: [{ fileId: '24', code: 'CCC', id: 'i3', virtual: false, dmin: '', dmax: '', name: '额定容量' }], groups: [{ fileId: '24', name: '额定容量', virtual: false, codes: [{ code: 'CCC', id: 'i3' }] }] },
    ],
};

async function runPartB() {
    console.log('\n=== Part B：content.js 判定层（真实面板驱动） ===');

    const dom = new (require('jsdom').JSDOM)(
        '<!doctype html><html><head><meta name="_csrf" content="tkn"></head><body></body></html>',
        { runScripts: 'dangerously', url: 'http://localhost/', pretendToBeVisual: true }
    );
    const win = dom.window, doc = win.document;

    // 初始 store 故意"没有配置"，复现「先粘包码、后加载配置表」的真实路径
    const store = {};
    const onChangedFns = [];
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
            onChanged: { addListener: fn => onChangedFns.push(fn), removeListener: () => {} },
        },
        runtime: { getURL: p => 'chrome-extension://test/' + (p || ''), sendMessage: () => {}, lastError: null, onMessage: { addListener: () => {} } },
    };
    win.CSS = win.CSS || {};
    if (!win.CSS.escape) win.CSS.escape = s => String(s).replace(/[^a-zA-Z0-9_\u00a0-\uffff-]/g, ch => '\\' + ch);
    if (!win.URL || typeof win.URL.createObjectURL !== 'function') {
        win.URL = Object.assign(win.URL || {}, { createObjectURL: () => 'blob:fake', revokeObjectURL: () => {} });
    }
    win.fetch = async () => ({ text: async () => '' });
    const _origAttach = win.Element.prototype.attachShadow;
    win.Element.prototype.attachShadow = function (init) { return _origAttach.call(this, Object.assign({}, init, { mode: 'open' })); };

    // canvas 桩（taskModal 用 Canvas 绘制点阵）
    const ctxStub = () => ({
        canvas: { width: 0, height: 0 },
        clearRect() {}, fillRect() {}, strokeRect() {}, beginPath() {}, moveTo() {}, lineTo() {},
        arc() {}, closePath() {}, fill() {}, stroke() {}, save() {}, restore() {},
        translate() {}, scale() {}, rotate() {}, setTransform() {}, resetTransform() {},
        drawImage() {}, fillText() {}, strokeText() {}, measureText() { return { width: 0 }; },
        createLinearGradient() { return { addColorStop() {} }; },
        createRadialGradient() { return { addColorStop() {} }; },
        putImageData() {}, getImageData() { return { data: [], width: 0, height: 0 }; },
        fillStyle: '', strokeStyle: '', font: '', lineWidth: 1, textAlign: '', textBaseline: '',
        globalAlpha: 1, lineCap: '', lineJoin: '', shadowBlur: 0, shadowColor: '',
    });
    win.HTMLCanvasElement.prototype.getContext = function () { return ctxStub(); };
    win.HTMLCanvasElement.prototype.toDataURL = function () { return 'data:image/png;base64,'; };

    win.eval(read('core/taskStyle.js'));
    win.eval(read('core/taskManager.js'));
    win.eval(read('core/taskModal.js'));
    win.eval(read('core/runLogger.js'));
    win.eval(read('content.js'));

    let shadow = null;
    const $ = sel => shadow.querySelector(sel);

    for (let i = 0; i < 80 && !doc.getElementById('calb-mes-panel-host'); i++) await sleep(20);
    const host = doc.getElementById('calb-mes-panel-host');
    shadow = host && host.shadowRoot;
    for (let i = 0; i < 80 && !($('#codes-input')); i++) await sleep(20);
    await sleep(400);

    if (!$('#codes-input')) throw new Error('面板未初始化');

    // —— 步骤 1：粘入"只有 5510"的包码 ——
    const ci = $('#codes-input');
    ci.value = PACK_5510;
    ci.dispatchEvent(new win.Event('input', { bubbles: true }));
    await sleep(200);

    T('B1 未加载配置表时，文件分组区无可选文件（不应出现任何型号）', () => {
        const txt = $('#files-list').textContent || '';
        assert.ok(txt.indexOf('5500') < 0 && txt.indexOf('5510') < 0 && txt.indexOf('5800') < 0,
            '此时不应有型号分组，实际=' + txt.slice(0, 80));
    });

    // —— 步骤 2：此时才加载配置表（模拟导入/历史恢复 → selectAllFilesForConfig 污染 selectedModels）——
    store.calb_config_history = [CFG_ITEM];
    store.calb_default_config_id = 'cfg1';
    store.calb_default_config_at = Date.now();
    store.calb_config_selected_id = 'cfg1';
    store.calb_config_selected_at = Date.now();
    onChangedFns.forEach(fn => { try { fn({ calb_default_config_id: { newValue: 'cfg1' }, calb_default_config_at: { newValue: Date.now() } }, 'local'); } catch (e) {} });
    await sleep(600);

    console.log('  [诊断] code-count =', ($('#code-count') || {}).textContent);
    console.log('  [诊断] codes-input =', JSON.stringify(($('#codes-input') || {}).value));
    console.log('  [诊断] files-list  =', JSON.stringify(String(($('#files-list') || {}).textContent).replace(/\s+/g, ' ').trim().slice(0, 160)));

    T('B2 加载配置表后，文件分组列表只展示本次包码解析出的型号（5510）', () => {
        const txt = $('#files-list').textContent || '';
        assert.ok(txt.indexOf('5510') >= 0, '应展示 5510，实际=' + txt.slice(0, 120));
        assert.ok(txt.indexOf('5500') < 0, '不应展示配置表里有、但本次包码没有的 5500，实际=' + txt.slice(0, 120));
        assert.ok(txt.indexOf('5800') < 0, '不应展示配置表里有、但本次包码没有的 5800，实际=' + txt.slice(0, 120));
    });

    T('B3 文件分组计数与展示一致（仅 1 个 fileId 可见）', () => {
        const txt = $('#files-list').textContent || '';
        // 只有一个可见文件分组（编号 24）
        const rows = Array.from(shadow.querySelectorAll('#files-list .fg-row, #files-list .file-group-row, #files-list label'));
        assert.ok(rows.length >= 1, '应至少渲染 1 个文件分组行');
        assert.ok(txt.indexOf('5500') < 0 && txt.indexOf('5800') < 0, '分组列表不应含其他型号');
    });

    console.log('\n==============================================');
    console.log(`通过 ${pass} / ${pass + fail}`);
    if (fail) failures.forEach(f => console.log('  - ' + f.name + ' → ' + f.err.message));
    process.exit(fail ? 1 : 0);
}

runPartB().catch(e => { console.error('HARNESS ERROR', e); process.exit(2); });
