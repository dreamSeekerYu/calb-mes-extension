/* ================================================================
 * v4_ui_switch.test.js —— v4.2.0 UI 调整专项回归
 *
 * 三项用户需求：
 *   ① 备用配置页「接口地址」卡片新增「强制单路串行查询」开关（switch）
 *   ② 面板头部 ⚙ 设置按钮移到最左边
 *   ③ 「CPK 计算」由单选 radio 改为 switch 切换
 *
 * Part A：面板（真实加载 content.js）
 * Part B：备用配置页（真实加载 options.html + options.js）
 * Part C：强制单路串行的执行内核（v4_env 驱动真实 runner）
 * ================================================================ */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { JSDOM } = require('jsdom');

const EXT = process.env.CALB_EXT_DIR
    || path.resolve(__dirname, '../..');
process.env.CALB_EXT_DIR = EXT;
const read = f => fs.readFileSync(path.join(EXT, f), 'utf8');
const sleep = ms => new Promise(r => setTimeout(r, ms));

let pass = 0, fail = 0; const failures = [];
async function T(name, fn) {
    try { await fn(); pass++; console.log('  ✅ ' + name); }
    catch (e) { fail++; failures.push({ name, err: e }); console.log('  ❌ ' + name + ' → ' + e.message); }
}

/* ================================================================
 * Part A —— 面板（content.js）
 * ================================================================ */
function mkPanelEnv() {
    const dom = new JSDOM(
        '<!doctype html><html><head><meta name="_csrf" content="tkn"></head><body></body></html>',
        { runScripts: 'dangerously', url: 'http://localhost/', pretendToBeVisual: true }
    );
    const win = dom.window, doc = win.document;
    win.chrome = {
        storage: {
            local: { get: (k, cb) => cb && cb({}), set: (o, cb) => cb && cb(), remove: (k, cb) => cb && cb() },
            onChanged: { addListener() {}, removeListener() {} },
        },
        runtime: {
            getURL: p => 'chrome-extension://test/' + (p || ''),
            sendMessage() {}, lastError: null,
            onMessage: { addListener() {}, removeListener() {} },
        },
    };
    win.CSS = win.CSS || {};
    if (!win.CSS.escape) win.CSS.escape = s => String(s).replace(/[^a-zA-Z0-9_\u00a0-\uffff-]/g, ch => '\\' + ch);
    if (!win.URL || typeof win.URL.createObjectURL !== 'function') {
        win.URL = Object.assign(win.URL || {}, {
            createObjectURL: () => 'blob:fake-' + Math.random().toString(36).slice(2),
            revokeObjectURL: () => {},
        });
    }
    win.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ rows: [] }) });
    const _origAttach = win.Element.prototype.attachShadow;
    win.Element.prototype.attachShadow = function (init) {
        return _origAttach.call(this, Object.assign({}, init, { mode: 'open' }));
    };
    win.eval(read('core/taskStyle.js'));
    win.eval(read('core/taskManager.js'));
    win.eval(read('core/taskModal.js'));
    win.eval(read('core/runLogger.js'));
    win.eval(read('content.js'));
    return { win, doc };
}

/* ================================================================
 * Part B —— 备用配置页（options.html + options.js）
 * ================================================================ */
function mkOptEnv(seed) {
    const store = Object.assign({}, seed || {});
    const dom = new JSDOM(read('options.html'), {
        runScripts: 'dangerously', url: 'chrome-extension://test/options.html', pretendToBeVisual: true,
    });
    const win = dom.window, doc = win.document;
    win.chrome = {
        storage: {
            local: {
                get: (keys, cb) => {
                    const out = {}, arr = Array.isArray(keys) ? keys : [keys];
                    arr.forEach(k => { if (store[k] !== undefined) out[k] = store[k]; });
                    cb(out);
                },
                set: (obj, cb) => { Object.assign(store, obj); if (cb) cb(); },
                remove: (keys, cb) => { (Array.isArray(keys) ? keys : [keys]).forEach(k => delete store[k]); if (cb) cb(); },
            },
            onChanged: { addListener() {}, removeListener() {} },
        },
        runtime: {
            getURL: p => 'chrome-extension://test/' + (p || ''),
            getManifest: () => ({ version: '4.2.0' }),
            onMessage: { addListener() {}, removeListener() {} },
            lastError: null,
        },
    };
    win.eval(read('options.js'));
    doc.dispatchEvent(new win.Event('DOMContentLoaded'));
    return { win, doc, store };
}

(async () => {

    /* ================= Part A：面板 ================= */
    console.log('\n===== Part A · 面板头部与 CPK 开关（content.js） =====');
    const { win: pwin, doc: pdoc } = mkPanelEnv();
    for (let i = 0; i < 100 && !pdoc.getElementById('calb-mes-panel-host'); i++) await sleep(20);
    const host = pdoc.getElementById('calb-mes-panel-host');
    const shadow = host && host.shadowRoot;
    for (let i = 0; i < 100 && !(shadow && shadow.querySelector('#codes-input')); i++) await sleep(20);
    await sleep(400);

    await T('A1 面板在 shadow DOM 中初始化', () => {
        assert.ok(shadow, '应存在 shadowRoot');
        assert.ok(shadow.querySelector('#codes-input'), '应存在 #codes-input');
    });

    await T('A2 ⚙ 设置按钮是头部最左边的元素（.hd 第一个子节点）', () => {
        const hd = shadow.querySelector('.hd');
        assert.ok(hd, '应存在 .hd');
        const first = Array.from(hd.children)[0];
        assert.ok(first && first.id === 'btn-open-opt',
            '首个元素应为 #btn-open-opt，实际 ' + (first && (first.id || first.className)));
        // 标题紧随其后
        const second = Array.from(hd.children)[1];
        assert.ok(second && second.classList.contains('title'), '第二个元素应为标题');
    });

    await T('A3 ⚙ 已不在右侧按钮区（右侧只剩关闭按钮 + 任务进度）', () => {
        assert.ok(!shadow.querySelector('.hd-right #btn-open-opt'), '⚙ 不应再位于 .hd-right');
        assert.ok(shadow.querySelector('.hd-right #btn-close'), '.hd-right 应含关闭按钮');
        assert.ok(shadow.querySelector('.hd-right .taskmgr-btn'), '.hd-right 应含任务进度按钮');
    });

    await T('A4 ⚙ 在头部最左侧仍然可点击（元素可见且有尺寸语义）', () => {
        const opt = shadow.querySelector('#btn-open-opt');
        assert.ok(opt, '应存在 ⚙ 按钮');
        assert.strictEqual(opt.tagName, 'BUTTON');
        assert.ok(opt.getAttribute('title'), '应保留 title 提示');
    });

    await T('A5 CPK 已改为 switch（checkbox#cpk-switch），且不再有旧 radio', () => {
        const sw = shadow.querySelector('#cpk-switch');
        assert.ok(sw, '应存在 #cpk-switch');
        assert.strictEqual(sw.tagName, 'INPUT');
        assert.strictEqual(sw.getAttribute('type'), 'checkbox');
        assert.strictEqual(sw.checked, true, '默认应开启（计算 CPK）');
        assert.ok(!shadow.querySelector('input[name="cpkEnabled"]'), '不应残留旧 cpkEnabled radio');
    });

    await T('A6 switch 内有 On/Off 文字轨道（iOS 风格）', () => {
        const sw = shadow.querySelector('#cpk-switch');
        const track = sw.parentElement && sw.parentElement.querySelector('.track');
        assert.ok(track, 'switch 应包含 .track');
        const txtOn = track.querySelector('.txt.on');
        const txtOff = track.querySelector('.txt.off');
        assert.ok(txtOn && txtOn.textContent.trim() === 'On', '应含 On 文案');
        assert.ok(txtOff && txtOff.textContent.trim() === 'Off', '应含 Off 文案');
    });

    await T('A7 切换开关 → 右侧文案在「计算/不计算」间同步', () => {
        const sw = shadow.querySelector('#cpk-switch');
        const txt = shadow.querySelector('#cpk-switch-txt');
        assert.ok(txt, '应存在 #cpk-switch-txt');
        assert.ok(txt.textContent.indexOf('计算CPK并生成汇总表') >= 0, '初始应显示计算中，实际 ' + txt.textContent);
        sw.checked = false;
        sw.dispatchEvent(new pwin.Event('change', { bubbles: true }));
        assert.ok(txt.textContent.indexOf('不计算CPK') >= 0, '关闭后应显示不计算，实际 ' + txt.textContent);
        sw.checked = true;
        sw.dispatchEvent(new pwin.Event('change', { bubbles: true }));
        assert.ok(txt.textContent.indexOf('计算CPK并生成汇总表') >= 0, '再次开启应恢复，实际 ' + txt.textContent);
    });

    await T('A8 下发值与日志值走同一出口（避免"日志说关闭、实际已开启"）', () => {
        const src = read('content.js');
        const hits = src.match(/cpkEnabled:\s*readCpkEnabled\(\)/g) || [];
        assert.strictEqual(hits.length, 2, '应为 2 处（payload + 运行日志），实际 ' + hits.length);
        assert.ok(!/input\[name="cpkEnabled"\]/.test(src), '不应残留旧 radio 读取逻辑');
    });

    await T('A9 CPK 行仍属于 .radio-row 区块（与"导出规则"行同区，不被隐藏）', () => {
        const rows = Array.from(shadow.querySelectorAll('.radio-row'));
        const cpk = rows.find(r => r.textContent.indexOf('CPK计算') >= 0);
        assert.ok(cpk, '应存在 CPK 行');
        assert.strictEqual(cpk.id, 'cpk-row');
        assert.notStrictEqual(cpk.style.display, 'none');
    });

    /* ================= Part B：备用配置页 ================= */
    console.log('\n===== Part B · 备用配置页「强制单路串行查询」开关 =====');
    const { win: owin, doc: odoc, store: ostore } = mkOptEnv();
    await sleep(200);

    const optToastText = () => {
        const t = odoc.querySelector('.toast');
        return t ? t.textContent : '';
    };

    await T('B1 接口地址卡片内新增 switch 结构（默认关闭）', () => {
        const cb = odoc.getElementById('forceSerial');
        assert.ok(cb, '应存在 #forceSerial');
        assert.strictEqual(cb.getAttribute('type'), 'checkbox');
        assert.strictEqual(cb.checked, false, '默认应为关闭');
        const line = cb.closest('.switch-line');
        assert.ok(line, '应包裹在 .switch-line 中');
        const txt = odoc.getElementById('forceSerialTxt');
        assert.ok(txt, '应存在状态文案 #forceSerialTxt');
        assert.strictEqual(txt.textContent, '已关闭');
    });

    await T('B2 开关含 On/Off 轨道文字', () => {
        const cb = odoc.getElementById('forceSerial');
        const track = cb.parentElement.querySelector('.track');
        assert.ok(track, '应含 .track');
        assert.ok(track.querySelector('.txt.on').textContent.trim() === 'On');
        assert.ok(track.querySelector('.txt.off').textContent.trim() === 'Off');
    });

    await T('B3 打开开关 → 状态文案变为「已开启（单路串行）」并高亮', () => {
        const cb = odoc.getElementById('forceSerial');
        cb.checked = true;
        cb.dispatchEvent(new owin.Event('change', { bubbles: true }));
        const txt = odoc.getElementById('forceSerialTxt');
        assert.strictEqual(txt.textContent, '已开启（单路串行）');
        assert.ok(txt.classList.contains('on'), '应附加 on 高亮类');
    });

    await T('B4 点击「保存接口配置」→ 落盘 forceSerial=true（同时保留路径）', async () => {
        odoc.getElementById('saveApi').dispatchEvent(new owin.MouseEvent('click', { bubbles: true }));
        await sleep(80);
        const cfg = ostore.calb_api_config || {};
        assert.strictEqual(cfg.forceSerial, true, '存储里 forceSerial 应为 true');
        assert.ok(cfg.measurePath, '接口路径应一并保存');
    });

    await T('B5 点击「恢复默认」→ forceSerial 复位为 false 且 UI 同步', async () => {
        odoc.getElementById('resetApi').dispatchEvent(new owin.MouseEvent('click', { bubbles: true }));
        await sleep(120);
        const cfg = ostore.calb_api_config || {};
        assert.strictEqual(cfg.forceSerial, false, '复位后应为 false');
        assert.strictEqual(odoc.getElementById('forceSerial').checked, false, 'UI 应同步为未勾选');
        assert.strictEqual(odoc.getElementById('forceSerialTxt').textContent, '已关闭');
    });

    await T('B6 重新打开页面时能回显已保存的开启状态', async () => {
        const env2 = mkOptEnv({ calb_api_config: { measurePath: '/a', virtualPath: '/b', tagIdPath: '/c', forceSerial: true } });
        await sleep(200);
        assert.strictEqual(env2.doc.getElementById('forceSerial').checked, true, '应回显为开启');
        assert.strictEqual(env2.doc.getElementById('forceSerialTxt').textContent, '已开启（单路串行）');
        // 路径也回显
        assert.strictEqual(env2.doc.getElementById('measurePath').value, '/a');
    });

    /* ================= Part C：串行内核 ================= */
    console.log('\n===== Part C · 强制单路串行的执行内核（真实 runner） =====');
    const { createEnv } = require('./v4_env');

    const M_ROWS = () => [{ materialLotCode: 'P1', recordDate: '2026-01-01 00:00:00', tagValue: 1 }];
    function rtMulti() {
        return {
            exportMode: 'merge', queryMode: 1, isManual: false,
            models: [{
                model: 'M1', groups: [
                    { fileId: '1', name: '一号组', codes: [{ code: 'A1', id: 'ID1' }] },
                    { fileId: '2', name: '二号组', codes: [{ code: 'A2', id: 'ID2' }] },
                    { fileId: '3', name: '三号组', codes: [{ code: 'A3', id: 'ID3' }] },
                ],
            }],
            codesByModel: { M1: ['P1', 'P2', 'P3'] },
        };
    }

    await T('C1 关闭开关：3 个文件并发下发（请求峰值 > 1）', async () => {
        const env = createEnv({ forceSerial: false, runtime: rtMulti(), pendingCodes: 'P1\nP2\nP3', measureRows: M_ROWS });
        assert.strictEqual(env.CONFIG.FORCE_SINGLE_SERIAL, false, '配置项应为 false');
        await env.RUNNER.main();
        assert.ok(env.doneDetail, '应正常收尾');
        assert.ok(env.maxInflight >= 2, '并发峰值应 > 1，实际 ' + env.maxInflight);
    });

    await T('C2 开启开关：任何时刻只有 1 个请求在飞（严格串行）', async () => {
        const env = createEnv({ forceSerial: true, runtime: rtMulti(), pendingCodes: 'P1\nP2\nP3', measureRows: M_ROWS });
        assert.strictEqual(env.CONFIG.FORCE_SINGLE_SERIAL, true, '配置项应被读到');
        await env.RUNNER.main();
        assert.strictEqual(env.maxInflight, 1, '并发峰值应为 1，实际 ' + env.maxInflight);
    });

    await T('C3 开启开关后任务不丢失：3 个文件全部导出成功', async () => {
        const env = createEnv({ forceSerial: true, runtime: rtMulti(), pendingCodes: 'P1\nP2\nP3', measureRows: M_ROWS });
        await env.RUNNER.main();
        const s = env.snapshot();
        assert.ok(s, '应能取到快照');
        assert.strictEqual(s.files.length, 3, '文件数应为 3，实际 ' + s.files.length);
        s.files.forEach(f => assert.strictEqual(f.state, 'done', f.title + ' 应为 done'));
        assert.strictEqual(env.downloads.length, 3, '应落盘 3 份，实际 ' + env.downloads.length);
    });

    console.log('\n==============================================');
    console.log(`通过 ${pass} / ${pass + fail}`);
    if (fail) failures.forEach(f => console.log('  - ' + f.name + ' → ' + f.err.message));
    process.exit(fail ? 1 : 0);
})().catch(e => { console.error('HARNESS ERROR', e); process.exit(2); });
