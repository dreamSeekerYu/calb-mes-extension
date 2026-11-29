/* ================================================================
 * v56_asm_columns.test.js —— 装配实际 19 列字段映射 / 表头精简 回归
 * 运行：CALB_EXT_DIR=<ext> node v56_asm_columns.test.js
 * ================================================================ */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const EXT = process.env.CALB_EXT_DIR
    || path.resolve(__dirname, '../..');

// 模块依赖 window，用最小全局桩加载
global.window = global;
const src = fs.readFileSync(path.join(EXT, 'plugins/assembly-actual/core/columns.js'), 'utf8');
(0, eval)(src);
const COL = global.CALB_MES_ASSEMBLY_COLUMNS;

let pass = 0, fail = 0; const failures = [];
function T(name, fn) {
    try { fn(); pass++; console.log('  ✅ ' + name); }
    catch (e) { fail++; failures.push({ name, err: e }); console.log('  ❌ ' + name + ' → ' + e.message); }
}

console.log('\n===== 装配实际列映射 =====');

T('A1 模块已挂载且导出必要接口', () => {
    assert.ok(COL, 'CALB_MES_ASSEMBLY_COLUMNS 应存在');
    ['getColumns', 'getEffectiveColumns', 'buildTableByColumns', 'getExtraColumnsMeta', 'getDefaultKeys']
        .forEach(k => assert.strictEqual(typeof COL[k], 'function', k + ' 应为函数'));
});

T('A2 full 模式共 19 列（默认 8 + 拓展 11）', () => {
    const all = COL.getColumns('full');
    assert.strictEqual(all.length, 19, '应为 19 列，实际 ' + all.length);
    const def = all.filter(c => c.group === 'default');
    const ext = all.filter(c => c.group === 'extra');
    assert.strictEqual(def.length, 8, '默认列应 8，实际 ' + def.length);
    assert.strictEqual(ext.length, 11, '拓展列应 11，实际 ' + ext.length);
});

T('A3 nameOnly 模式严格 3 列（产品条码/物料名称/物料编码）', () => {
    const all = COL.getColumns('nameOnly');
    assert.strictEqual(all.length, 3, '应为 3 列，实际 ' + all.length);
    const titles = all.map(c => c.title);
    assert.deepStrictEqual(titles, ['产品条码', '物料名称', '物料编码'], '实际 ' + titles.join('/'));
});

T('A4 表头精简开启（compact=true）→ 只导出 8 个默认列', () => {
    const eff = COL.getEffectiveColumns('full', { compact: true });
    assert.strictEqual(eff.length, 8, '应 8 列，实际 ' + eff.length);
    assert.ok(eff.every(c => c.group === 'default'), '不应含拓展列');
});

T('A5 表头精简关闭 + 全部拓展列勾选 → 19 列', () => {
    const extraState = {};
    COL.getColumns('full').filter(c => c.group === 'extra').forEach(c => { extraState[c.key] = true; });
    const eff = COL.getEffectiveColumns('full', { compact: false, extraState });
    assert.strictEqual(eff.length, 19, '应 19 列，实际 ' + eff.length);
});

T('A6 表头精简关闭但未勾选拓展列 → 仍为 8 列（拓展列默认不勾）', () => {
    const eff = COL.getEffectiveColumns('full', { compact: false });
    assert.strictEqual(eff.length, 8, '应 8 列，实际 ' + eff.length);
});

T('A7 nameOnly 不受表头精简与拓展勾选影响，恒 3 列', () => {
    const extraState = {};
    COL.getColumns('full').filter(c => c.group === 'extra').forEach(c => { extraState[c.key] = true; });
    [true, false].forEach(compact => {
        const eff = COL.getEffectiveColumns('nameOnly', { compact, extraState });
        assert.strictEqual(eff.length, 3, `compact=${compact} 应 3 列，实际 ${eff.length}`);
    });
});

T('A8 列序与模板一致：条码→装配时间→原材料条码→物料编码→物料名称→装配数量→强制装配→替代装配', () => {
    const def = COL.getColumns('full').filter(c => c.group === 'default').map(c => c.title);
    assert.deepStrictEqual(def,
        ['条码', '装配时间', '原材料条码', '物料编码', '物料名称', '装配数量', '强制装配', '替代装配'],
        '实际 ' + def.join('/'));
});

T('A9 拓展列包含「执行作业」「工艺」等关键列', () => {
    const ext = COL.getColumns('full').filter(c => c.group === 'extra').map(c => c.title);
    ['执行作业', '工艺', '工艺描述', '工作单元', '设备编码', '操作人']
        .forEach(t => assert.ok(ext.includes(t), '缺少拓展列：' + t));
});

T('A10 Y/N 字段翻译为「是/否」（强制装配 / 替代装配）', () => {
    const rows = [{ parentBarcode: 'PB1', assembleExcessFlag: 'Y', substituteFlag: 'N' }];
    const t = COL.buildTableByColumns(rows, 'full', { compact: true });
    const header = t.header;
    const iOver = header.indexOf('强制装配');
    const iSub = header.indexOf('替代装配');
    assert.ok(iOver >= 0 && iSub >= 0, '应含强制装配/替代装配表头：' + header.join('/'));
    const row = t.body[0];
    assert.strictEqual(row[iOver], '是', '强制装配 Y 应翻译为「是」，实际 ' + row[iOver]);
    assert.strictEqual(row[iSub], '否', '替代装配 N 应翻译为「否」，实际 ' + row[iSub]);
});

T('A11 表头精简开启时，拓展列即便有值也不导出（严格过滤）', () => {
    const rows = [{ materialLotCode: 'M1', materialName: '物料A', operationName: 'OP1', userName: 'u1' }];
    const t = COL.buildTableByColumns(rows, 'full', { compact: true });
    const header = t.header;
    assert.ok(!header.includes('工艺'), '精简模式不应含「工艺」列');
    assert.ok(!header.includes('操作人'), '精简模式不应含「操作人」列');
    assert.strictEqual(header.length, 8, '应 8 列，实际 ' + header.length);
});

T('A12 nameOnly 严格三列，其余字段被过滤', () => {
    const rows = [{ materialLotCode: 'M1', materialName: '物料A', materialCode: 'C1', operationName: 'OP1', eventTime: 'T' }];
    const t = COL.buildTableByColumns(rows, 'nameOnly', { compact: false });
    assert.deepStrictEqual(t.header, ['产品条码', '物料名称', '物料编码'], '实际 ' + t.header.join('/'));
    assert.deepStrictEqual(t.body[0], ['M1', '物料A', 'C1'], '实际 ' + t.body[0].join('/'));
});

T('A13 别名容错：不同大小写/别名键均可取值', () => {
    const rows = [{ MATERIALCODE: 'C9', matName: '别名物料' }];
    const t = COL.buildTableByColumns(rows, 'nameOnly', {});
    const header = t.header;
    const ic = header.indexOf('物料编码'), iname = header.indexOf('物料名称');
    assert.strictEqual(t.body[0][ic], 'C9', '别名 MATERIALCODE 应取到值');
    assert.strictEqual(t.body[0][iname], '别名物料', '别名 matName 应取到值');
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (failures.length) failures.forEach(f => console.log(`  · ${f.name}\n    ${f.err.stack.split('\n').slice(0, 3).join('\n    ')}`));
process.exit(fail ? 1 : 0);
