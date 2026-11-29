/* ================================================================
 * v56_cpk_fallback.test.js —— CPK 开关读取链路回归（v5.6.0）
 *
 * 覆盖点：
 *   1) 主通道 window.__CALB_MES_CPK_ENABLED__ 的开关语义
 *   2) 兜底通道：读取面板影子根 #cpk-switch（v4.2.0 起 CPK 由 radio 改为 switch）
 *      —— 修复前选择器写作 'calb-mes-fab'（既非标签名也非 id），且该元素没有影子根，
 *         兜底恒失效并直接返回「默认开启」，用户关闭 CPK 会在兜底路径被吞掉。
 *
 * 观测方式：exportCpkSummary() 在 CPK 开启时会追加 CPK 统计列（含 'mean'），
 *          关闭时不含 —— 据此判断开关是否被正确读到。
 * ================================================================ */
'use strict';
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const EXT = process.env.CALB_EXT_DIR
    || path.resolve(__dirname, '../..');

let pass = 0, fail = 0;
function check(name, ok, detail) {
    if (ok) { pass++; console.log('  ✅ ' + name); }
    else { fail++; console.log('  ❌ ' + name + (detail ? '  → ' + detail : '')); }
}

/**
 * @param {Object} o
 *   o.cpkGlobal   —— 'true' | 'false' | 'unset'   是否设置 window.__CALB_MES_CPK_ENABLED__
 *   o.shadow      —— 'open' | 'closed' | 'none'   面板影子根形态
 *   o.switchOn    —— 影子根内 #cpk-switch 是否勾选
 */
function buildEnv(o) {
    o = o || {};
    const dom = new JSDOM('<!doctype html><html><body></body></html>',
        { runScripts: 'dangerously', url: 'https://mes.example.com/calb_mes/index' });
    const win = dom.window;

    // 面板宿主（id 必须为 calb-mes-panel-host）
    const host = win.document.createElement('div');
    host.id = 'calb-mes-panel-host';
    win.document.body.appendChild(host);

    if (o.shadow !== 'none') {
        const sr = host.attachShadow({ mode: o.shadow || 'open' });
        sr.innerHTML = '<input type="checkbox" id="cpk-switch"' + (o.switchOn ? ' checked' : '') + '>';
    }

    if (o.cpkGlobal === 'true') win.__CALB_MES_CPK_ENABLED__ = true;
    else if (o.cpkGlobal === 'false') win.__CALB_MES_CPK_ENABLED__ = false;

    const captured = [];
    win.eval(fs.readFileSync(path.join(EXT, 'config/base.js'), 'utf8'));
    win.eval(fs.readFileSync(path.join(EXT, 'core/utils.js'), 'utf8'));
    // cpk.js 加载时会解构触发下载函数，必须在加载前替换
    win.CALB_MES_UTILS.triggerXlsxDownload = (fileName, columnsConfig) => captured.push({ fileName, columnsConfig });
    win.eval(fs.readFileSync(path.join(EXT, 'core/cpk.js'), 'utf8'));

    return { win, captured };
}

/** 返回汇总表列 key 列表 */
function summaryColKeys(env) {
    env.win.CALB_MES_CPK.reset();
    env.win.CALB_MES_CPK.collectEmpty({ type: 'CPK_XBar', fileNameId: 'f1', fileName: '测点A' });
    env.win.CALB_MES_CPK.exportCpkSummary();
    const cap = env.captured[env.captured.length - 1];
    if (!cap) return null;
    return cap.columnsConfig.map(c => c.key);
}

console.log('=== CPK 开关读取链路回归 (v56_cpk_fallback) ===');

// ---------- C1 主通道：显式开启 ----------
{
    const env = buildEnv({ cpkGlobal: 'true' });
    const keys = summaryColKeys(env);
    check('C1 全局开关=true 时，汇总表含 CPK 统计列(mean)',
        !!keys && keys.includes('mean'), keys ? keys.join(',') : '未捕获到导出调用');
}

// ---------- C2 主通道：显式关闭 ----------
{
    const env = buildEnv({ cpkGlobal: 'false' });
    const keys = summaryColKeys(env);
    check('C2 全局开关=false 时，汇总表不含 CPK 统计列(mean)',
        !!keys && !keys.includes('mean'), keys ? keys.join(',') : '未捕获到导出调用');
}

// ---------- C3 兜底：未设全局 + 影子根里开关「关闭」 ----------
{
    const env = buildEnv({ cpkGlobal: 'unset', shadow: 'open', switchOn: false });
    const keys = summaryColKeys(env);
    check('C3 未设全局且面板开关关闭 → 兜底读到开关，汇总表不含 mean',
        !!keys && !keys.includes('mean'), keys ? keys.join(',') : '未捕获到导出调用');
}

// ---------- C4 兜底：未设全局 + 影子根里开关「开启」 ----------
{
    const env = buildEnv({ cpkGlobal: 'unset', shadow: 'open', switchOn: true });
    const keys = summaryColKeys(env);
    check('C4 未设全局且面板开关开启 → 汇总表含 mean',
        !!keys && keys.includes('mean'), keys ? keys.join(',') : '未捕获到导出调用');
}

// ---------- C5 兜底：未设全局 + 面板完全不存在 → 默认开启 ----------
{
    const env = buildEnv({ cpkGlobal: 'unset', shadow: 'none' });
    const keys = summaryColKeys(env);
    check('C5 未设全局且取不到面板 → 按默认开启处理（含 mean）',
        !!keys && keys.includes('mean'), keys ? keys.join(',') : '未捕获到导出调用');
}

// ---------- C6 兜底：closed 影子根（正式版形态）→ 取不到 shadowRoot，默认开启 ----------
{
    const env = buildEnv({ cpkGlobal: 'unset', shadow: 'closed', switchOn: false });
    const keys = summaryColKeys(env);
    check('C6 closed 影子根取不到 shadowRoot → 优雅降级为默认开启（含 mean）',
        !!keys && keys.includes('mean'), keys ? keys.join(',') : '未捕获到导出调用');
}

// ---------- C7 兼容：更早版本的 radio 控件 ----------
{
    const dom = new JSDOM('<!doctype html><html><body></body></html>',
        { runScripts: 'dangerously', url: 'https://mes.example.com/calb_mes/index' });
    const win = dom.window;
    const host = win.document.createElement('div');
    host.id = 'calb-mes-panel-host';
    win.document.body.appendChild(host);
    const sr = host.attachShadow({ mode: 'open' });
    sr.innerHTML = '<label><input type="radio" name="cpkEnabled" value="no" checked></label>';

    const captured = [];
    win.eval(fs.readFileSync(path.join(EXT, 'config/base.js'), 'utf8'));
    win.eval(fs.readFileSync(path.join(EXT, 'core/utils.js'), 'utf8'));
    win.CALB_MES_UTILS.triggerXlsxDownload = (f, c) => captured.push({ c });
    win.eval(fs.readFileSync(path.join(EXT, 'core/cpk.js'), 'utf8'));

    const keys = (() => {
        win.CALB_MES_CPK.reset();
        win.CALB_MES_CPK.collectEmpty({ type: 'CPK_XBar', fileNameId: 'f1', fileName: '测点A' });
        win.CALB_MES_CPK.exportCpkSummary();
        const cap = captured[captured.length - 1];
        return cap ? cap.c.map(x => x.key) : null;
    })();
    check('C7 旧版 radio 控件（value=no）也能被兜底识别为关闭（不含 mean）',
        !!keys && !keys.includes('mean'), keys ? keys.join(',') : '未捕获到导出调用');
}

console.log('\n====================================================');
console.log(`结果：${pass} 通过 / ${fail} 失败`);
console.log('====================================================');
process.exit(fail === 0 ? 0 : 1);
