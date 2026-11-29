/* ================================================================
 * v56_options.test.js —— 备用配置页「通用/页面级」双层分区 + 页签 + 锚点 回归
 * 运行：node v56_options.test.js
 * ================================================================ */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const EXT = process.env.CALB_EXT_DIR
    || path.resolve(__dirname, '../..');

const html = fs.readFileSync(path.join(EXT, 'options.html'), 'utf8');
const dom = new JSDOM(html);
const doc = dom.window.document;

let pass = 0, fail = 0; const failures = [];
function T(name, fn) {
    try { fn(); pass++; console.log('  ✅ ' + name); }
    catch (e) { fail++; failures.push({ name, err: e }); console.log('  ❌ ' + name + ' → ' + e.message); }
}

console.log('\n===== 配置页双层分区 =====');

T('O1 顶层分区：通用设置 / 页面级设置 两个入口与两个面板', () => {
    const tops = [...doc.querySelectorAll('.top-tab')].map(t => t.dataset.top);
    assert.ok(tops.includes('general'), '应有 general 顶层入口，实际 ' + tops.join('/'));
    assert.ok(tops.includes('page'), '应有 page 顶层入口，实际 ' + tops.join('/'));
    const panes = [...doc.querySelectorAll('.top-pane')].map(p => p.dataset.topPane);
    assert.ok(panes.includes('general') && panes.includes('page'), '顶层面板缺失：' + panes.join('/'));
});

T('O2 页面级设置下含「产品加工参数 / 装配实际」两个页签', () => {
    const tabs = [...doc.querySelectorAll('.page-tab')].map(t => t.dataset.page);
    assert.ok(tabs.includes('pm'), '应有 pm 页签，实际 ' + tabs.join('/'));
    assert.ok(tabs.includes('asm'), '应有 asm 页签，实际 ' + tabs.join('/'));
    const panes = [...doc.querySelectorAll('.page-pane')].map(p => p.dataset.pagePane);
    assert.ok(panes.includes('pm') && panes.includes('asm'), '页面级面板缺失：' + panes.join('/'));
});

T('O3 页面级页签/面板位于「页面级设置」顶层分区内', () => {
    const pagePane = doc.querySelector('.top-pane[data-top-pane="page"]');
    assert.ok(pagePane, '页面级顶层面板应存在');
    assert.ok(pagePane.querySelector('.page-tab[data-page="pm"]'), 'pm 页签应在页面级分区内');
    assert.ok(pagePane.querySelector('.page-pane[data-page-pane="pm"]'), 'pm 面板应在页面级分区内');
    assert.ok(pagePane.querySelector('.page-pane[data-page-pane="asm"]'), 'asm 面板应在页面级分区内');
});

console.log('\n===== 锚点归属（AREA_MAP 一致性）=====');

const AREA_MAP = {
    'template':       { top: 'page', page: 'pm' },
    'parse-rule':     { top: 'page', page: 'pm' },
    'config-history': { top: 'page', page: 'pm' },
    'cols':           { top: 'page', page: 'pm' },
    'cache-log':      { top: 'page', page: 'pm' },
    'asm-cols':       { top: 'page', page: 'asm' },
};

T('O4 AREA_MAP 中每个锚点元素都存在于页面中', () => {
    Object.keys(AREA_MAP).forEach(id => {
        assert.ok(doc.getElementById(id), '缺少锚点元素 #' + id);
    });
});

T('O5 每个锚点落在 AREA_MAP 指定的顶层分区内', () => {
    Object.entries(AREA_MAP).forEach(([id, info]) => {
        const el = doc.getElementById(id);
        const topPane = el.closest('.top-pane');
        assert.ok(topPane, `#${id} 应位于某个顶层分区内`);
        assert.strictEqual(topPane.dataset.topPane, info.top, `#${id} 应在 top=${info.top}，实际 ${topPane.dataset.topPane}`);
    });
});

T('O6 页面级锚点落在 AREA_MAP 指定的页面 pane 内', () => {
    Object.entries(AREA_MAP).forEach(([id, info]) => {
        if (!info.page) return;
        const el = doc.getElementById(id);
        const pagePane = el.closest('.page-pane');
        assert.ok(pagePane, `#${id} 应位于某个页面级 pane 内`);
        assert.strictEqual(pagePane.dataset.pagePane, info.page, `#${id} 应在 page=${info.page}，实际 ${pagePane.dataset.pagePane}`);
    });
});

console.log('\n===== 关键卡片归属（本轮改动）=====');

T('O7 配置表标准模板、采集编码 ID 缓存&改动日志 均归入「产品加工参数」', () => {
    ['template', 'cache-log'].forEach(id => {
        const pane = doc.getElementById(id).closest('.page-pane');
        assert.strictEqual(pane.dataset.pagePane, 'pm', `#${id} 应归入产品加工参数，实际 ${pane.dataset.pagePane}`);
    });
});

T('O8 导出列配置拆分为「产品加工(#cols)」与「装配实际(#asm-cols)」两套', () => {
    const pm = doc.getElementById('cols').closest('.page-pane');
    const asm = doc.getElementById('asm-cols').closest('.page-pane');
    assert.strictEqual(pm.dataset.pagePane, 'pm', '#cols 应在产品加工参数');
    assert.strictEqual(asm.dataset.pagePane, 'asm', '#asm-cols 应在装配实际');
    assert.ok(doc.getElementById('colsBody'), '产品加工列配置容器应存在');
    assert.ok(doc.getElementById('asmColsBody'), '装配实际列配置容器应存在');
});

T('O9 通用设置含「默认启动 Tab」卡片（defaultTab 下拉 + 保存按钮）', () => {
    const card = doc.getElementById('default-tab-card');
    assert.ok(card, '应有默认启动 Tab 卡片');
    const genPane = card.closest('.top-pane');
    assert.strictEqual(genPane.dataset.topPane, 'general', '应位于通用设置分区');
    const sel = doc.getElementById('defaultTab');
    assert.ok(sel, '应有 defaultTab 下拉');
    const vals = [...sel.querySelectorAll('option')].map(o => o.value);
    assert.ok(vals.includes('product-measure'), '下拉应含 product-measure，实际 ' + vals.join('/'));
    assert.ok(vals.includes('assembly-actual'), '下拉应含 assembly-actual，实际 ' + vals.join('/'));
    assert.ok(doc.getElementById('saveDefaultTab'), '应有保存默认 Tab 按钮');
});

T('O10 通用设置含「强制单路串行」开关', () => {
    const cb = doc.getElementById('forceSerial');
    assert.ok(cb, '应有 forceSerial 开关');
    assert.strictEqual(cb.closest('.top-pane').dataset.topPane, 'general', '应位于通用设置');
    assert.ok(doc.getElementById('forceSerialTxt'), '应有开关文案元素');
});

T('O11 接口地址卡片字段齐全（baseUrl/measurePath/virtualPath/tagIdPath）', () => {
    ['baseUrl', 'measurePath', 'virtualPath', 'tagIdPath'].forEach(id => {
        assert.ok(doc.getElementById(id), '缺少接口地址字段 #' + id);
    });
});

T('O12 产品加工列配置不再出现于「通用设置」分区', () => {
    const genPane = doc.querySelector('.top-pane[data-top-pane="general"]');
    assert.ok(!genPane.querySelector('#cols'), '通用设置不应含 #cols');
    assert.ok(!genPane.querySelector('#template'), '通用设置不应含 #template');
    assert.ok(!genPane.querySelector('#cache-log'), '通用设置不应含 #cache-log');
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (failures.length) failures.forEach(f => console.log(`  · ${f.name}\n    ${f.err.stack.split('\n').slice(0, 3).join('\n    ')}`));
process.exit(fail ? 1 : 0);
