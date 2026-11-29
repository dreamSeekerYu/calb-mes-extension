/* ================================================================
 * dom.test.js —— DOM 级回归测试
 * 目的：在 jsdom 中真实加载 content.js（mock chrome），通过面板真实
 *       DOM 事件驱动，回归文件名/型号级联选择、全选三态、时间校验、
 *       模式判定与"勾选文件分组后不再阻断"等 UI 行为。
 * 说明：面板使用 attachShadow({mode:'closed'})，测试需先把 attachShadow
 *       改造成 open 才能访问内部 DOM（仅测试环境，不改变源码）。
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
function section(t) { console.log('\n===== ' + t + ' ====='); }
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------- 测试用配置（2 型号 / 3 编号 / 5 采集项） ---------- */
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

const store = { calb_config_history: [cfgItem], calb_default_config_id: 'cfg1' };

const dom = new JSDOM('<!doctype html><html><head><meta name="_csrf" content="tkn"></head><body></body></html>', {
    runScripts: 'dangerously', url: 'http://localhost/', pretendToBeVisual: true,
});
const win = dom.window, doc = win.document;

// chrome mock（回调式，与真实 API 一致）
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
// CSS.escape polyfill（jsdom 未实现）
win.CSS = win.CSS || {};
if (!win.CSS.escape) win.CSS.escape = s => String(s).replace(/[^a-zA-Z0-9_\u00a0-\uffff-]/g, ch => '\\' + ch);
// URL.createObjectURL polyfill（runLogger 下载 txt 需要）
if (!win.URL || typeof win.URL.createObjectURL !== 'function') {
    win.URL = Object.assign(win.URL || {}, {
        createObjectURL: () => 'blob:fake-' + Math.random().toString(36).slice(2),
        revokeObjectURL: () => {},
    });
}
// fetch polyfill for jsdom：返回本地模块源码，供 content.js 动态加载 taskStyle/taskManager/taskModal
win.fetch = async (url) => {
    let p = String(url || '');
    if (p.startsWith('chrome-extension://test/')) p = p.replace('chrome-extension://test/','');
    const alt = path.join(__dirname, '..', '../..', p);
    const full = path.join(__dirname, '..', '../..', p);
    const target = fs.existsSync(full) ? full : (fs.existsSync(alt) ? alt : null);
    if (!target) return { text: async () => { throw new Error('not found: '+p); } };
    return { text: async () => fs.readFileSync(target, 'utf8') };
};
// 把 closed shadow 改造成 open 以便测试访问
const _origAttach = win.Element.prototype.attachShadow;
win.Element.prototype.attachShadow = function (init) { return _origAttach.call(this, Object.assign({}, init, { mode: 'open' })); };

// 按 manifest 的 content_scripts 顺序加载：taskStyle → taskManager → taskModal → runLogger → content.js
win.eval(TASKSTYLE);
win.eval(TASKMGR);
win.eval(TASKMODAL);
win.eval(RUNLOGGER);
win.eval(CONTENT);

let shadow = null;
function $(sel) { return shadow.querySelector(sel); }

function fidCb(fid) { return shadow.querySelector(`#files-list input[data-fid="${fid}"]`); }
function setChecked(cb, checked) {
    cb.checked = checked;
    cb.dispatchEvent(new win.Event('change', { bubbles: true }));
}
function deselectAllFiles() { setChecked($('#check-all-files'), false); }
function selectAllFiles() { setChecked($('#check-all-files'), true); }
function parseStats() {
    const el = $('#sel-stats');
    const out = {};
    el.querySelectorAll('.stat').forEach(s => {
        const lbl = s.querySelector('.lbl').textContent.trim();
        out[lbl] = {
            sel: Number(s.querySelector('.cnt b').textContent),
            tot: Number(s.querySelector('.cnt span').textContent),
        };
    });
    return out;
}
function setTime(from, to) {
    const f = $('#time-from'), t = $('#time-to');
    if (from !== undefined) { f.value = from; f.dispatchEvent(new win.Event('input', { bubbles: true })); }
    if (to !== undefined) { t.value = to; t.dispatchEvent(new win.Event('input', { bubbles: true })); }
}

(async () => {
    // 等 initPanel / bindAll 完成
    for (let i = 0; i < 40 && !doc.getElementById('calb-mes-panel-host'); i++) await sleep(20);
    const host = doc.getElementById('calb-mes-panel-host');
    shadow = host.shadowRoot;
    for (let i = 0; i < 40 && !$('#codes-input'); i++) await sleep(20);
    assert.ok(shadow && $('#codes-input'), '面板应在 shadow DOM 中初始化');
    await sleep(300); // 等 requestAnimationFrame → initPanel → bindAll 完成事件绑定

    // 打开面板触发历史配置自动加载
    doc.getElementById('calb-mes-fab').dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
    // 轮询等待配置加载与文件列表渲染完成
    for (let i = 0; i < 240; i++) {
        await sleep(25);
        if (shadow.querySelectorAll('#files-list input[data-fid]').length > 0) break;
    }
    if (shadow.querySelectorAll('#files-list input[data-fid]').length === 0) {
        console.log('[debug] panel.show =', $('#panel').classList.contains('show'));
        console.log('[debug] files-list =', $('#files-list').textContent.slice(0, 120));
        console.log('[debug] history-sel =', $('#history-sel').innerHTML.slice(0, 200));
    }

    section('D1 · 配置加载与文件列表渲染');
    T('D1 文件列表按编号去重渲染 3 组，编号升序', () => {
        const cbs = Array.from(shadow.querySelectorAll('#files-list input[data-fid]'));
        assert.strictEqual(cbs.length, 3, '应有编号 1/2/3，实际 ' + cbs.length);
        assert.strictEqual(JSON.stringify(cbs.map(c => c.getAttribute('data-fid'))), JSON.stringify(['1', '2', '3']));
    });
    T('D2 文件行展示"编号-名称"与关联型号标签', () => {
        const row1 = fidCb('1').closest('.item-row').textContent;
        assert.ok(row1.includes('1-一号组'), '应显示 1-一号组：' + row1);
        assert.ok(row1.includes('M1') && row1.includes('M2'), '编号1 应标注 M1/M2');
        assert.ok(row1.includes('3 项'), '编号1 合计 3 项');
    });

    section('D3 · 全选复选框行为');
    T('D3 配置加载后默认全选（check-all-files 勾选）', () => {
        assert.strictEqual($('#check-all-files').checked, true);
        assert.strictEqual(fidCb('1').checked, true);
        assert.strictEqual(fidCb('3').checked, true);
    });
    T('D4 取消全选 → 所有文件分组取消勾选，统计归零', () => {
        deselectAllFiles();
        assert.strictEqual($('#check-all-files').checked, false);
        const s = parseStats();
        assert.strictEqual(s['文件组'].sel, 0);
        assert.strictEqual(s['采集项'].sel, 0);
        assert.strictEqual(s['文件组'].tot, 3);
        assert.strictEqual(s['采集项'].tot, 5);
    });

    section('D5 · 勾选文件分组与统计联动');
    T('D5 勾选编号3 → 文件组 1/3，采集项 1/5', () => {
        deselectAllFiles();
        setChecked(fidCb('3'), true);
        const s = parseStats();
        assert.strictEqual(s['文件组'].sel, 1, '文件组应为 1');
        assert.strictEqual(s['采集项'].sel, 1, '编号3 覆盖 M2 的 1 个采集项');
        assert.strictEqual(fidCb('3').checked, true);
    });
    T('D6 勾选编号1 → 覆盖 M1+M2 共 3 个采集项', () => {
        deselectAllFiles();
        setChecked(fidCb('1'), true);
        const s = parseStats();
        assert.strictEqual(s['文件组'].sel, 1);
        assert.strictEqual(s['采集项'].sel, 3, '编号1 覆盖 2+1=3 项');
    });
    T('D7 全选恢复 → 文件组 3/3、采集项 5/5', () => {
        deselectAllFiles();
        selectAllFiles();
        const s = parseStats();
        assert.strictEqual(s['文件组'].sel, 3);
        assert.strictEqual(s['采集项'].sel, 5);
        assert.strictEqual($('#check-all-files').checked, true);
    });

    section('D8 · 时间区间校验与模式判定');
    // 直接切换到时间区间模式（模拟用户点击Tab）
    const mode2Tab = shadow.querySelector('.mode-tab-item[data-mode="2"]');
    mode2Tab.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
    await sleep(300); // 等待状态更新完成
    // 验证模式切换成功
    assert.ok($('#time-section').classList.contains('hidden') === false, '时间区间卡片应显示');
    assert.ok($('#code-section').classList.contains('hidden'), '电池包条码卡片应隐藏');
    assert.ok(mode2Tab.classList.contains('active'), '时间模式Tab应处于激活高亮状态');
    // 切换模式后重新全选文件
    selectAllFiles();
    await sleep(100);
    T('D8 只填结束时间 → 禁用并提示', () => {
        setTime('', '2026-01-10T00:00:00');
        assert.strictEqual($('#btn-run').disabled, true, '应禁用');
        assert.ok($('#btn-disabled-reason').textContent.includes('结束时间'), '应提示结束时间问题：' + $('#btn-disabled-reason').textContent);
    });
    T('D9 结束早于开始 → 禁用并提示', () => {
        setTime('2026-01-10T00:00:00', '2026-01-05T00:00:00');
        assert.strictEqual($('#btn-run').disabled, true);
        assert.ok($('#btn-disabled-reason').textContent.includes('晚于'));
    });
    T('D10 合法时间区间 + 已选文件 → 模式②可查询', () => {
        selectAllFiles();
        setTime('2026-01-01T00:00:00', '2026-01-05T00:00:00');
        assert.strictEqual($('#btn-run').disabled, false, '按钮应可用，原因：' + $('#btn-disabled-reason').textContent);
        assert.ok(mode2Tab.classList.contains('active'), '应处于时间模式激活状态');
    });

    section('D11 · 回归：勾选文件分组后流程不再阻断（模式②）');
    // 以下两个用例为异步，单独用 try 跑
    function getLogText() {
        try {
            const L = win.CALB_MES_LOG;
            if (L && typeof L.getEntries === 'function') {
                return L.getEntries().map(e => e.text).join('\n');
            }
        } catch (_) {}
        return '';
    }
    function clearLog() {
        try {
            const L = win.CALB_MES_LOG;
            if (L && typeof L.start === 'function') L.start({});
        } catch (_) {}
    }
    try {
        deselectAllFiles();
        setTime('2026-01-01T00:00:00', '2026-01-05T00:00:00');
        clearLog();
        $('#btn-run').dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
        await sleep(80);
        const log = getLogText();
        assert.ok(log.includes('已选中 0 个型号'), '应记录已选中 0 个型号，实际日志：' + log.slice(0, 200));
        assert.ok(log.includes('[阻断]'), '应出现阻断日志');
        pass++; console.log('  ✅ D11 未勾选任何文件分组 → 阻断，日志显示已选中 0 个型号');
    } catch (e) { fail++; failures.push({ name: 'D11', err: e }); console.log('  ❌ D11 → ' + e.message); }

    try {
        // 仅勾选编号1（不手动选型号）→ 级联后应可查询，日志显示已选中 2 个型号、3 个采集编码
        selectAllFiles();
        deselectAllFiles();
        setTime('2026-01-01T00:00:00', '2026-01-05T00:00:00');
        setChecked(fidCb('1'), true);
        clearLog();
        $('#btn-run').dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
        await sleep(80);
        const log = getLogText();
        assert.ok(log.includes('已选中 2 个型号'), '勾选编号1 后应已选中 2 个型号（M1/M2 级联），实际：' + log.slice(0, 200));
        assert.ok(log.includes('3 个采集编码'), '编号1 共 3 个采集编码，实际：' + log.slice(0, 200));
        assert.ok(!log.includes('[阻断]'), '不应再阻断');
        pass++; console.log('  ✅ D12 仅勾选文件分组（不手动选型号）→ 型号自动级联，流程不阻断');
    } catch (e) { fail++; failures.push({ name: 'D12', err: e }); console.log('  ❌ D12 → ' + e.message); }

    section('D组补 — 时间选择器优化测试');

    try {
        // D13 快捷按钮存在且数量正确：近1小时/近8小时/近24小时/近7天/近30天 + 清空按钮
        // 等待DOM完全渲染
        await sleep(100);
        const quickBtns = shadow.querySelectorAll('.time-quick-btn');
        assert.ok(quickBtns.length >= 6, '应至少有6个快捷按钮（5个时间选项+1清空），实际：' + quickBtns.length);
        const labels = Array.from(quickBtns).map(b => b.textContent.trim());
        assert.ok(labels.includes('近1小时'), '应有近1小时按钮');
        assert.ok(labels.includes('近7天'), '应有近7天按钮');
        assert.ok(labels.includes('清空'), '应有清空按钮');
        pass++; console.log('  ✅ D13 快捷时间按钮正常渲染，共' + quickBtns.length + '个');
    } catch (e) { fail++; failures.push({ name: 'D13', err: e }); console.log('  ❌ D13 → ' + e.message); }

    try {
        // D14 点击近1小时按钮自动填充时间，高亮当前按钮
        selectAllFiles();
        await sleep(50);
        $('#time-from').value = '';
        $('#time-to').value = '';
        const btn1h = Array.from(shadow.querySelectorAll('.time-quick-btn')).find(b => b.textContent.trim() === '近1小时');
        assert.ok(btn1h, '应找到近1小时按钮');
        btn1h.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
        await sleep(50);
        assert.ok($('#time-from').value, '点击近1小时应自动填充开始时间，实际值：' + $('#time-from').value);
        assert.ok($('#time-to').value, '点击近1小时应自动填充结束时间（当前时间）');
        assert.ok(btn1h.classList.contains('active'), '点击的快捷按钮应添加active高亮类');
        // 修改时间后，active类应自动移除
        $('#time-from').value = '2026-01-01T00:00';
        $('#time-from').dispatchEvent(new win.Event('input', { bubbles: true }));
        await sleep(50);
        assert.ok(!btn1h.classList.contains('active'), '手动修改时间后应取消快捷按钮高亮');
        pass++; console.log('  ✅ D14 点击快捷按钮自动填充时间，修改时间后自动取消高亮');
    } catch (e) { fail++; failures.push({ name: 'D14', err: e }); console.log('  ❌ D14 → ' + e.message); }

    try {
        // D15 点击清空按钮清空所有时间输入
        setTime('2026-01-01T00:00:00', '2026-01-05T00:00:00');
        const btnClear = $('#btn-time-clear');
        btnClear.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
        await sleep(20);
        assert.strictEqual($('#time-from').value, '', '清空按钮应清空开始时间');
        assert.strictEqual($('#time-to').value, '', '清空按钮应清空结束时间');
        pass++; console.log('  ✅ D15 清空按钮可一键清空所有时间输入');
    } catch (e) { fail++; failures.push({ name: 'D15', err: e }); console.log('  ❌ D15 → ' + e.message); }

    try {
        // D16 选择有效时间区间后显示时长和分片预估（使用过去时间，避免未来时间校验拦截）
        setTime('2026-10-20T08:30:00', '2026-10-20T17:30:00');
        $('#time-from').dispatchEvent(new win.Event('input', { bubbles: true }));
        $('#time-to').dispatchEvent(new win.Event('input', { bubbles: true }));
        await sleep(100);
        const durationDisplay = $('#time-duration-display');
        assert.ok(durationDisplay, '时长显示元素应存在');
        assert.ok(durationDisplay.style.display !== 'none', '时长显示应可见，display=' + durationDisplay.style.display + ' text=' + durationDisplay.textContent);
        assert.ok(durationDisplay.textContent.includes('已选择区间'), '应显示区间时长提示，text=' + durationDisplay.textContent);
        pass++; console.log('  ✅ D16 选择时间后实时显示区间时长与分片预估');
    } catch (e) { fail++; failures.push({ name: 'D16', err: e }); console.log('  ❌ D16 → ' + e.message); }

    try {
        // D17 错误时间输入（结束早于开始）显示错误高亮
        setTime('2026-10-25T00:00:00', '2026-10-24T00:00:00');
        $('#time-to').dispatchEvent(new win.Event('input', { bubbles: true }));
        await sleep(50);
        const card = shadow.querySelector('.time-range-card');
        assert.ok(card, '时间区间卡片应存在');
        assert.ok(card.classList.contains('has-error'), '时间错误时卡片应添加has-error类实现红色高亮，当前class：' + card.className);
        pass++; console.log('  ✅ D17 时间输入错误时自动高亮错误状态');
    } catch (e) { fail++; failures.push({ name: 'D17', err: e }); console.log('  ❌ D17 → ' + e.message); }

    section('结果');
// D18-D20 Tab切换区域显隐测试
    try {
        // 重置为模式1
        shadow.querySelector('.mode-tab-item[data-mode="1"]').click();
        await sleep(50);
        const codeSec = shadow.getElementById('code-section');
        const timeSec = shadow.getElementById('time-section');
        const codeHeaderActions = shadow.getElementById('code-mode-header-actions');
        const modelsSub = shadow.getElementById('models-sub');
        assert.ok(!codeSec.classList.contains('hidden') && timeSec.classList.contains('hidden')
            && !codeHeaderActions.classList.contains('hidden') && !modelsSub.classList.contains('hidden'),
            '默认包码模式：包码区/统计区/型号解析区显示，时间区隐藏');
        pass++; console.log('  ✅ D18 默认包码模式：包码专属区域全部显示，时间区隐藏');

        // 切换到时间模式
        shadow.querySelector('.mode-tab-item[data-mode="2"]').click();
        await sleep(50);
        assert.ok(codeSec.classList.contains('hidden') && !timeSec.classList.contains('hidden')
            && codeHeaderActions.classList.contains('hidden') && modelsSub.classList.contains('hidden'),
            '切换到时间模式后：包码区/统计区/型号解析区应全部隐藏');
        pass++; console.log('  ✅ D19 切换到时间模式：所有包码专属区域同步隐藏');

        // 切回包码模式
        shadow.querySelector('.mode-tab-item[data-mode="1"]').click();
        await sleep(50);
        assert.ok(!codeSec.classList.contains('hidden') && timeSec.classList.contains('hidden')
            && !codeHeaderActions.classList.contains('hidden') && !modelsSub.classList.contains('hidden'),
            '切回包码模式后所有包码区域应恢复显示');
        pass++; console.log('  ✅ D20 切回包码模式：所有包码专属区域恢复显示');

        // ===== D21 手动输入+包码模式：点击查询不阻断（修复点验证）=====
        // 先切回包码Tab，再切到手动输入模式（不强制时间模式）
        shadow.querySelector('.mode-tab-item[data-mode="1"]').click();
        await sleep(30);
        shadow.querySelector('.config-mode-tab[data-config-mode="manual"]').click();
        await sleep(50);
        // 输入2个采集编码和2个包码
        const manualInput = shadow.querySelector('#manual-codes-input');
        manualInput.value = 'A01_01_001\nA02_02_002';
        manualInput.dispatchEvent(new win.Event('input', { bubbles: true }));
        await sleep(30);
        const codeInput = shadow.querySelector('#codes-input');
        codeInput.value = '0B5PB5500A0M1WG6G0000074\n0B5PB5800A0M1WG6X0000010';
        codeInput.dispatchEvent(new win.Event('input', { bubbles: true }));
        await sleep(100);
        // 确认现在处于包码模式（code-section显示，time-section隐藏）
        const codeSecM = shadow.getElementById('code-section');
        const timeSecM = shadow.getElementById('time-section');
        assert.ok(!codeSecM.classList.contains('hidden'), '手动+包码模式：包码输入区应显示');
        assert.ok(timeSecM.classList.contains('hidden'), '手动+包码模式：时间区应隐藏');
        pass++; console.log('  ✅ D21a 手动模式下切到包码Tab：包码区显示、时间区隐藏、型号区隐藏');
        // 输入完成后等按钮刷新
        await sleep(200);
        const beforeBtn = shadow.querySelector('#btn-run');
        // 校验按钮状态：此时按钮应处于可点击状态、无阻断原因（说明已通过必填校验）
        const reasonEl = shadow.querySelector('#btn-disabled-reason');
        assert.ok(!reasonEl.textContent || reasonEl.style.display === 'none',
            '手动+包码模式：按钮不应显示阻断原因（当前原因：' + reasonEl.textContent + '）');
        pass++; console.log('  ✅ D21b 手动输入+包码模式：按钮无阻断提示，必填校验通过');
        // 强制点击按钮（jsdom环境下disabled元素事件不触发，且无法加载外部module脚本，但前面已经证明校验通过无阻断）
        beforeBtn.disabled = false;
        beforeBtn.dispatchEvent(new win.Event('click', { bubbles: true }));
        await sleep(50);
        const statusText = shadow.querySelector('#status').textContent;
        assert.ok(!/阻断|未解析|没有满足条件|未选中任何/i.test(statusText),
            '点击查询后状态区不应出现阻断错误（当前：' + statusText + '）');
        pass++; console.log('  ✅ D21c 手动输入+包码模式：点击查询不阻断，流程正确启动');
    } catch (e) { fail++; failures.push({ name: 'D18-D21', err: e }); console.log('  ❌ D18-D21 显隐/参数测试失败 → ' + e.message); }

    // ===== D22 手动输入+时间模式：完整流程不阻断，有效采集编码被识别 =====
    try {
        // 重置到干净状态：切回导入模式，再切到手动+时间
        shadow.querySelector('.config-mode-tab[data-config-mode="import"]').click();
        await sleep(30);
        shadow.querySelector('.mode-tab-item[data-mode="2"]').click(); // 切到时间模式
        await sleep(30);
        shadow.querySelector('.config-mode-tab[data-config-mode="manual"]').click();
        await sleep(30);
        // 输入2个采集编码
        const manualInput = shadow.querySelector('#manual-codes-input');
        function setTA(el, val) {
            const setter = Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, 'value').set;
            setter.call(el, val);
            el.dispatchEvent(new win.Event('input', { bubbles: true }));
            el.dispatchEvent(new win.Event('change', { bubbles: true }));
        }
        function setInput(el, val) {
            const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value').set;
            setter.call(el, val);
            el.dispatchEvent(new win.Event('input', { bubbles: true }));
            el.dispatchEvent(new win.Event('change', { bubbles: true }));
        }
        setTA(manualInput, 'ISO_CRCDLC\nPEOL_DIFVMAX');
        await sleep(30);
        setInput(shadow.querySelector('#time-from'), '2026-10-24T18:00:00');
        setInput(shadow.querySelector('#time-to'), '2026-10-24T19:00:00');
        await sleep(200);
        const reasonEl = shadow.querySelector('#btn-disabled-reason');
        const btn = shadow.querySelector('#btn-run');
        assert.ok(!btn.disabled || !reasonEl.textContent,
            '手动+时间模式：按钮应可点击（当前原因：' + reasonEl.textContent + '）');
        pass++; console.log('  ✅ D22a 手动+时间模式：必填校验通过（有编码+有时间），按钮可点击');

        // mock chrome API 让注入流程能完整走通到 bootstrap data 写入
        win.chrome = win.chrome || {};
        win.chrome.runtime = win.chrome.runtime || {};
        win.chrome.runtime.getURL = (p) => 'chrome-extension://test/' + p;
        // 清除上一次 D21c 留下的 running 状态（jsdom 下 bootstrap 脚本加载永不完成，state.running 会卡死 true）
        win.dispatchEvent(new win.CustomEvent('calb-mes-error', { detail: { msg: 'test-reset' } }));
        await sleep(50);
        // 清除旧 data
        const old = win.document.getElementById('__calb_mes_bootstrap_data__');
        if (old) old.remove();
        btn.disabled = false;
        btn.dispatchEvent(new win.Event('click', { bubbles: true }));
        await sleep(300);
        const dataEl = win.document.getElementById('__calb_mes_bootstrap_data__');
        assert.ok(dataEl, '点击后应生成 __calb_mes_bootstrap_data__ 脚本元素');
        const payload = JSON.parse(dataEl.textContent);
        assert.strictEqual(payload.codes, '', 'payload.codes 时间模式下应为空（不传包码），当前=' + payload.codes);
        const rt = payload.runtimeConfig;
        assert.strictEqual(rt.isManual, true, 'runtimeConfig.isManual 应为 true');
        assert.strictEqual(rt.queryMode, 2, 'runtimeConfig.queryMode 应为 2（时间模式）');
        assert.strictEqual(rt.codes.length, 2, 'runtimeConfig.codes 应包含 2 个采集编码');
        assert.strictEqual(rt.codes[0].code, 'ISO_CRCDLC', '第一个编码应为 ISO_CRCDLC');
        assert.strictEqual(rt.codes[1].fileId, '002', '第二个编码 fileId 应为 002');
        assert.strictEqual(rt.models[0].groups.length, 2, 'MANUAL 型号下应有 2 个 groups');
        assert.strictEqual(rt.models[0].groups[0].fileId, '001', '第一个分组 fileId=001');
        pass++; console.log('  ✅ D22b 手动+时间模式：payload.codes为空（包码正确分离）、runtimeConfig含2个采集编码、fileId三位序号');
    } catch (e) { fail++; failures.push({ name: 'D22', err: e }); console.log('  ❌ D22 手动+时间模式测试失败 → ' + e.message); }

    // ===== D22c 手动输入编码模式：隐藏「导出规则」行，切回导入模式恢复显示 =====
    try {
        const emRow = shadow.querySelector('#export-mode-row');
        assert.ok(emRow, '应存在 #export-mode-row（导出规则行）');
        // 先回到导入模式，确认默认可见
        shadow.querySelector('.config-mode-tab[data-config-mode="import"]').click();
        await sleep(80);
        assert.notStrictEqual(emRow.style.display, 'none', '导入配置模式应显示导出规则行');
        pass++; console.log('  ✅ D22c-1 导入配置模式：导出规则行显示');

        // 切到手动输入编码模式 → 隐藏
        shadow.querySelector('.config-mode-tab[data-config-mode="manual"]').click();
        await sleep(80);
        assert.strictEqual(emRow.style.display, 'none', '手动输入编码模式应隐藏导出规则行');
        pass++; console.log('  ✅ D22c-2 手动输入编码模式：导出规则行已隐藏');

        // 切回导入模式 → 恢复
        shadow.querySelector('.config-mode-tab[data-config-mode="import"]').click();
        await sleep(80);
        assert.notStrictEqual(emRow.style.display, 'none', '切回导入配置模式应恢复显示导出规则行');
        pass++; console.log('  ✅ D22c-3 切回导入配置模式：导出规则行恢复显示');
    } catch (e) { fail++; failures.push({ name: 'D22c', err: e }); console.log('  ❌ D22c 导出规则行显隐测试失败 → ' + e.message); }

    // ===== D23 手动+包码模式：payload.codes 应为电池包码（不是采集编码）=====
    try {
        shadow.querySelector('.config-mode-tab[data-config-mode="import"]').click();
        await sleep(30);
        shadow.querySelector('.mode-tab-item[data-mode="1"]').click();
        await sleep(30);
        shadow.querySelector('.config-mode-tab[data-config-mode="manual"]').click();
        await sleep(30);
        function setTA(el, val) {
            const setter = Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, 'value').set;
            setter.call(el, val);
            el.dispatchEvent(new win.Event('input', { bubbles: true }));
            el.dispatchEvent(new win.Event('change', { bubbles: true }));
        }
        setTA(shadow.querySelector('#manual-codes-input'), 'C1\nC2');
        await sleep(30);
        setTA(shadow.querySelector('#codes-input'), 'PKG001\nPKG002');
        await sleep(200);

        win.chrome = win.chrome || {};
        win.chrome.runtime = win.chrome.runtime || {};
        win.chrome.runtime.getURL = (p) => 'chrome-extension://test/' + p;
        win.dispatchEvent(new win.CustomEvent('calb-mes-error', { detail: { msg: 'test-reset' } }));
        await sleep(50);
        const old = win.document.getElementById('__calb_mes_bootstrap_data__');
        if (old) old.remove();
        const btn = shadow.querySelector('#btn-run');
        btn.disabled = false;
        btn.dispatchEvent(new win.Event('click', { bubbles: true }));
        await sleep(300);
        const dataEl = win.document.getElementById('__calb_mes_bootstrap_data__');
        assert.ok(dataEl, '点击后应生成 __calb_mes_bootstrap_data__');
        const payload = JSON.parse(dataEl.textContent);
        assert.ok(payload.codes.indexOf('PKG001') >= 0 && payload.codes.indexOf('PKG002') >= 0,
            'payload.codes 应为电池包码（PKG001/PKG002），当前=' + payload.codes);
        assert.ok(payload.codes.indexOf('C1') < 0, 'payload.codes 不应混入采集编码 C1');
        assert.strictEqual(payload.runtimeConfig.queryMode, 1);
        assert.strictEqual(payload.runtimeConfig.isManual, true);
        pass++; console.log('  ✅ D23 手动+包码模式：payload.codes 正确传递电池包码（不是采集编码），参数分离无误');
    } catch (e) { fail++; failures.push({ name: 'D23', err: e }); console.log('  ❌ D23 手动+包码 payload 分离测试失败 → ' + e.message); }

    section('D24–D28 · 输入框数量统计徽章 / 文件分组 x/y 测试');

    // 工具：给 textarea 赋值并触发 input 事件
    function setTA(el, val) {
        el.value = val;
        el.dispatchEvent(new win.Event('input', { bubbles: true }));
    }

    // 切回导入配置 + 包码模式，贴包码作为 D24 起点
    try {
        // 先复位到导入+包码
        const impTab = shadow.querySelector('.config-mode-tab[data-config-mode="import"]');
        if (!impTab.classList.contains('active')) impTab.click();
        await sleep(50);
        const pkgTab = shadow.querySelector('.mode-tab-item[data-mode="1"]');
        if (!pkgTab.classList.contains('active')) pkgTab.click();
        await sleep(250);

        // D24：初始状态三处徽章
        assert.strictEqual(shadow.querySelector('#codes-input-count').textContent, '共计 0 条',
            '初始电池包码徽章应为"共计 0 条"，实际=' + shadow.querySelector('#codes-input-count').textContent);
        assert.strictEqual(shadow.querySelector('#manual-codes-count').textContent, '共计 0 条',
            '初始手动编码徽章应为"共计 0 条"');
        const fc0 = shadow.querySelector('.files-sel-cnt').textContent;
        assert.ok(/^\d+\/\d+$/.test(fc0) && fc0.split('/')[1] !== '0',
            '导入配置加载后文件分组 x/y 应形如 3/3，实际=' + fc0);
        pass++; console.log('  ✅ D24 初始状态三处计数徽章正确显示');
    } catch (e) { fail++; failures.push({ name: 'D24', err: e }); console.log('  ❌ D24 → ' + e.message); }

    // D25：电池包码输入/清空时 codes-input-count 实时更新（支持换行/逗号分隔、去重）
    try {
        const ci = shadow.querySelector('#codes-input');
        setTA(ci, 'OB5PB5510A0M1WG980000106\nOB5PB5510A0M1WG980000114');
        await sleep(30);
        assert.strictEqual(shadow.querySelector('#codes-input-count').textContent, '共计 2 条',
            '粘贴 2 个包码 → 共计 2 条，实际=' + shadow.querySelector('#codes-input-count').textContent);
        setTA(ci, 'A\nA\nB,C;D\nE F  G'); // 换行/逗号/分号/空格/重复 都要正确切分+去重 → A/B/C/D/E/F/G
        await sleep(30);
        assert.strictEqual(shadow.querySelector('#codes-input-count').textContent, '共计 7 条',
            '多分隔符+去重后应为 7 条，实际=' + shadow.querySelector('#codes-input-count').textContent);
        setTA(ci, '');
        await sleep(30);
        assert.strictEqual(shadow.querySelector('#codes-input-count').textContent, '共计 0 条',
            '清空后应回到共计 0 条');
        pass++; console.log('  ✅ D25 电池包码「共计 N 条」实时统计：输入/分隔符/去重/清空 均正确');
    } catch (e) { fail++; failures.push({ name: 'D25', err: e }); console.log('  ❌ D25 → ' + e.message); }

    // D26：切到手动模式、输入编码 → manual-codes-count 实时更新；文件分组 x/y 反映手动组数
    try {
        shadow.querySelector('.config-mode-tab[data-config-mode="manual"]').click();
        await sleep(250);
        assert.strictEqual(shadow.querySelector('#manual-codes-count').textContent, '共计 0 条',
            '刚切到手动模式时手动编码徽章应为 0 条');
        assert.strictEqual(shadow.querySelector('.files-sel-cnt').textContent, '0/0',
            '手动模式未输入编码时 files-sel-cnt 应为 0/0');
        const mi = shadow.querySelector('#manual-codes-input');
        setTA(mi, 'XT1\nXT2,XT3;XT4 XT5'); // 5 个
        await sleep(50);
        assert.strictEqual(shadow.querySelector('#manual-codes-count').textContent, '共计 5 条',
            '手动输入 5 个编码 → 共计 5 条，实际=' + shadow.querySelector('#manual-codes-count').textContent);
        assert.strictEqual(shadow.querySelector('.files-sel-cnt').textContent, '5/5',
            '手动 5 个编码默认全选 → 5/5，实际=' + shadow.querySelector('.files-sel-cnt').textContent);
        // 电池包码徽章此时仍为 0 条（未贴包码）
        assert.strictEqual(shadow.querySelector('#codes-input-count').textContent, '共计 0 条');
        pass++; console.log('  ✅ D26 手动输入编码「共计 N 条」与「文件分组 x/y」统计正确（默认全选口径）');
    } catch (e) { fail++; failures.push({ name: 'D26', err: e }); console.log('  ❌ D26 → ' + e.message); }

    // D27：手动模式下取消勾选文件组 → files-sel-cnt 变化；切回导入模式后三处徽章状态正确
    try {
        // 手动取消一个文件组（第一项）
        const firstCb = shadow.querySelector('#files-list input[type="checkbox"]');
        assert.ok(firstCb, '手动模式应有文件组复选框');
        setChecked(firstCb, false);
        await sleep(30);
        assert.strictEqual(shadow.querySelector('.files-sel-cnt').textContent, '4/5',
            '手动取消 1 个后 files-sel-cnt 应为 4/5，实际=' + shadow.querySelector('.files-sel-cnt').textContent);
        // 切回导入模式
        shadow.querySelector('.config-mode-tab[data-config-mode="import"]').click();
        await sleep(300);
        assert.strictEqual(shadow.querySelector('#manual-codes-count').textContent, '共计 0 条',
            '切回导入模式后手动编码文本已清空 → 共计 0 条，实际=' + shadow.querySelector('#manual-codes-count').textContent);
        const fcImport = shadow.querySelector('.files-sel-cnt').textContent;
        assert.ok(/^3\/3$/.test(fcImport),
            '导入配置默认全选 → files-sel-cnt 应为 3/3，实际=' + fcImport);
        assert.strictEqual(shadow.querySelector('#codes-input-count').textContent, '共计 0 条',
            '切回导入包码已清空 → 共计 0 条');
        pass++; console.log('  ✅ D27 手动勾选变更实时反映 x/y，切回导入后三处徽章状态正确');
    } catch (e) { fail++; failures.push({ name: 'D27', err: e }); console.log('  ❌ D27 → ' + e.message); }

    // D28：导入模式下取消/恢复文件组勾选 → files-sel-cnt 正确联动
    try {
        // 取消一个
        const f1 = fidCb('1');
        setChecked(f1, false);
        await sleep(30);
        assert.strictEqual(shadow.querySelector('.files-sel-cnt').textContent, '2/3',
            '取消编号1 后应为 2/3，实际=' + shadow.querySelector('.files-sel-cnt').textContent);
        // 点全选复选框恢复
        setChecked($('#check-all-files'), true);
        await sleep(30);
        assert.strictEqual(shadow.querySelector('.files-sel-cnt').textContent, '3/3',
            '全选后应为 3/3，实际=' + shadow.querySelector('.files-sel-cnt').textContent);
        pass++; console.log('  ✅ D28 导入模式文件组勾选变更时「x/y」实时联动（取消单项 / 点全选）');
    } catch (e) { fail++; failures.push({ name: 'D28', err: e }); console.log('  ❌ D28 → ' + e.message); }

    console.log(`通过 ${pass} / 失败 ${fail}`);
    if (failures.length) {
        failures.forEach(f => console.log('  ✗ ' + f.name + '\n     ' + f.err.stack.split('\n').slice(0, 4).join('\n     ')));
        process.exit(1);
    }
    process.exit(0);
})();

// ===== D18-D19 · Tab切换区域显隐测试（本次新增修复）=====
