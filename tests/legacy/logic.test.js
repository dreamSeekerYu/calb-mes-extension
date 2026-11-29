/* ================================================================
 * logic.test.js —— 代码逻辑测试
 * 目的：对 v3.9.23 改造后的核心判定/过滤/级联函数做单元级验证。
 * 方法：
 *   Part A —— 从 content.js 源码中「原样提取」过滤与选择相关函数，
 *             放进最小 harness（仅注入 state 与桩函数）后直接调用，
 *             验证的是源码真实实现，而非复制品。
 *   Part B —— 在 jsdom 中加载 config/base.js + core/utils.js，
 *             验证时间分片、包码解析、去重等工具函数。
 * 注意：Part B 与 jsdom 同 realm，日期统一用 win.Date 构造，避免跨 realm
 *       「Date + number」被当作字符串拼接导致分片退化为 1 片。
 * ================================================================ */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { JSDOM } = require('jsdom');

const EXT = require('fs').existsSync(path.resolve(__dirname, '../..')) ? path.resolve(__dirname, '../..') : path.resolve(__dirname, '../..');
const CONTENT = fs.readFileSync(path.join(EXT, 'content.js'), 'utf8');

let pass = 0, fail = 0;
const failures = [];
function T(name, fn) {
    try { fn(); pass++; console.log('  ✅ ' + name); }
    catch (e) { fail++; failures.push({ name, err: e }); console.log('  ❌ ' + name + ' → ' + e.message); }
}
function section(t) { console.log('\n===== ' + t + ' ====='); }

/* ---------- 从源码提取具名函数（大括号平衡） ---------- */
function extractFn(src, name) {
    const re = new RegExp('function\\s+' + name + '\\s*\\(', 'g');
    const m = re.exec(src);
    if (!m) throw new Error('源码中未找到函数：' + name);
    let i = src.indexOf('{', m.index);
    let depth = 0, j = i;
    for (; j < src.length; j++) {
        const ch = src[j];
        if (ch === '{') depth++;
        else if (ch === '}') { depth--; if (depth === 0) { j++; break; } }
    }
    return src.slice(m.index, j);
}

const FN_NAMES = [
    'visibleConfigModels',
    'areAllModelsSelected',
    'toggleFileIdSelection',
    'selectAllFilesForConfig',
    'computeEligibleModels',
    'bucketCodesByEligibleModel',
    'countSelectedVisibleFileKeys',
    'countSelectedVisibleCodes',
    'countSelectedModels',
    'extractModelFromCode',
];
const fnBodies = FN_NAMES.map(n => extractFn(CONTENT, n)).join('\n\n');

const harness = new Function(
    'state', 'syncCheckboxes', 'renderSelStats',
    fnBodies + '\nreturn {' + FN_NAMES.join(',') + '};'
);

/* ---------- 构造一份测试配置（2 型号 / 3 编号 / 5 采集项） ---------- */
function buildState() {
    return {
        codes: [],
        parsedModels: {},
        selectedModels: new Set(),
        deselectedModels: new Set(),
        selectedFilesByFileId: new Map(),
        parseRule: { start: 5, len: 4 },
        config: {
            models: [
                {
                    model: 'M1',
                    groups: [
                        { fileId: '1', name: '一号组', virtual: false, codes: [{ code: 'A0001', id: '' }, { code: 'A0002', id: '' }] },
                        { fileId: '2', name: '二号组', virtual: false, codes: [{ code: 'A0003', id: '' }] },
                    ],
                },
                {
                    model: 'M2',
                    groups: [
                        { fileId: '1', name: '一号组', virtual: false, codes: [{ code: 'B0001', id: '' }] },
                        { fileId: '3', name: '三号组', virtual: true, codes: [{ code: 'B0002', id: '' }] },
                    ],
                },
            ],
        },
    };
}

section('Part A · 过滤与选择逻辑（源码函数）');

T('A1 无包码时 visibleConfigModels 返回配置表全部型号（模式②前提）', () => {
    const h = harness(buildState(), () => {}, () => {});
    assert.strictEqual(h.visibleConfigModels().length, 2, '应返回 2 个型号');
});

T('A2 有包码且未选中任何型号时 visibleConfigModels 为空', () => {
    const st = buildState(); st.codes = ['XXX']; st.selectedModels = new Set();
    const h = harness(st, () => {}, () => {});
    assert.strictEqual(h.visibleConfigModels().length, 0);
});

T('A3 勾选文件分组 → 级联把关联型号加入 selectedModels（避免阻断）', () => {
    const st = buildState();
    const h = harness(st, () => {}, () => {});
    h.toggleFileIdSelection('3', true); // 编号3 仅属于 M2
    assert.ok(st.selectedModels.has('M2'), 'M2 应被级联选中');
    assert.ok(!st.selectedModels.has('M1'), 'M1 不应被误选');
    const s = st.selectedFilesByFileId.get('3');
    assert.ok(s && s.has('M2'), 'selectedFilesByFileId 应记录 3→{M2}');
});

T('A4 勾选跨型号的同编号分组 → 关联型号全部级联选中', () => {
    const st = buildState();
    const h = harness(st, () => {}, () => {});
    h.toggleFileIdSelection('1', true); // 编号1 同属 M1 与 M2
    assert.ok(st.selectedModels.has('M1') && st.selectedModels.has('M2'));
    const s = st.selectedFilesByFileId.get('1');
    assert.ok(s.has('M1') && s.has('M2'));
});

T('A5 取消勾选文件分组 → 不清除已级联的型号（不误伤用户选择）', () => {
    const st = buildState();
    const h = harness(st, () => {}, () => {});
    h.toggleFileIdSelection('3', true);
    h.toggleFileIdSelection('3', false);
    assert.ok(!st.selectedFilesByFileId.has('3'), '分组记录应移除');
    assert.ok(st.selectedModels.has('M2'), '已级联的型号应保留');
});

T('A6 级联时清除 deselectedModels 标记，型号可被恢复', () => {
    const st = buildState(); st.deselectedModels = new Set(['M2']); st.selectedModels = new Set();
    const h = harness(st, () => {}, () => {});
    h.toggleFileIdSelection('3', true);
    assert.ok(!st.deselectedModels.has('M2'));
    assert.ok(st.selectedModels.has('M2'));
});

T('A7 computeEligibleModels：三重条件（选中型号 + 配置存在 + 分组已勾选）', () => {
    const st = buildState();
    // 包码模式下（queryMode 默认含包码）还要求"本次包码解析出了该型号"，
    // 否则配置表里存在但包码未覆盖的型号会被排除，故这里给两个型号都补上解析结果。
    st.parsedModels = { M1: [{}], M2: [{}] };
    const h = harness(st, () => {}, () => {});
    h.toggleFileIdSelection('3', true);
    const eligible = h.computeEligibleModels();
    assert.ok(eligible.has('M2'), 'M2 应可拉取');
    assert.ok(!eligible.has('M1'), 'M1 未勾选分组，不应可拉取');
});

T('A8 仅“型号被选中”但未勾选任何分组 → 不可拉取', () => {
    const st = buildState(); st.selectedModels = new Set(['M1']);
    assert.strictEqual(harness(st, () => {}, () => {}).computeEligibleModels().size, 0);
});

T('A9 仅“勾选分组”但型号被移出 selectedModels → 不可拉取', () => {
    const st = buildState();
    st.selectedFilesByFileId = new Map([['3', new Set(['M2'])]]);
    st.selectedModels = new Set();
    assert.strictEqual(harness(st, () => {}, () => {}).computeEligibleModels().size, 0);
});

T('A10 selectAllFilesForConfig 全选所有型号的所有分组', () => {
    const st = buildState();
    harness(st, () => {}, () => {}).selectAllFilesForConfig();
    assert.strictEqual(st.selectedFilesByFileId.size, 3, '应有编号 1/2/3');
    assert.ok(st.selectedFilesByFileId.get('1').has('M1'));
    assert.ok(st.selectedFilesByFileId.get('1').has('M2'));
});

T('A11 bucketCodesByEligibleModel 只保留可拉取型号的包码', () => {
    const st = buildState();
    st.parseRule = { start: 0, len: 4 };
    st.codes = ['AAAAM1XX001', 'BBBBM2XX002', 'CCCCM3XX003'];
    const h = harness(st, () => {}, () => {});
    h.toggleFileIdSelection('1', true); // 关联 M1/M2，但不含 AAAA/BBBB 片段
    const bucketed = h.bucketCodesByEligibleModel(h.computeEligibleModels());
    assert.strictEqual(bucketed.codes.length, 0, '无匹配型号时不应保留任何包码');
});

T('A12 bucketCodesByEligibleModel 正确按型号归集并剔除不可拉取型号', () => {
    const st = buildState();
    st.parseRule = { start: 0, len: 2 };
    st.codes = ['M1-001', 'M2-002', 'M2-003', 'M9-004'];
    const h = harness(st, () => {}, () => {});
    const bucketed = h.bucketCodesByEligibleModel(new Set(['M1', 'M2']));
    assert.strictEqual(bucketed.codesByModel['M2'].length, 2, 'M2 应归集 2 条');
    assert.strictEqual(bucketed.codesByModel['M1'].length, 1, 'M1 应归集 1 条');
    assert.strictEqual(bucketed.codes.length, 3, 'M9 的包码应被剔除');
    assert.ok(!bucketed.codes.includes('M9-004'));
});

T('A13 countSelectedVisibleFileKeys：整组恰好全选才计数，部分选中标记 partial', () => {
    const st = buildState();
    const h = harness(st, () => {}, () => {});
    let c = h.countSelectedVisibleFileKeys();
    assert.strictEqual(c.total, 3, '可见编号应为 1/2/3');
    assert.strictEqual(c.selected, 0);
    h.toggleFileIdSelection('2', true); // 编号2 仅属 M1 → 整组选中
    c = h.countSelectedVisibleFileKeys();
    assert.strictEqual(c.selected, 1);
    assert.strictEqual(c.partial, false);
});

T('A14 countSelectedVisibleCodes：采集项 已选/总数 统计', () => {
    const st = buildState();
    const h = harness(st, () => {}, () => {});
    let c = h.countSelectedVisibleCodes();
    assert.strictEqual(c.total, 5, '2+1+1+1 = 5 项');
    assert.strictEqual(c.selected, 0);
    h.toggleFileIdSelection('1', true); // 编号1 覆盖 M1(2项)+M2(1项) = 3
    assert.strictEqual(h.countSelectedVisibleCodes().selected, 3);
    h.toggleFileIdSelection('3', true); // + M2 的 1 项
    assert.strictEqual(h.countSelectedVisibleCodes().selected, 4);
});

T('A15 extractModelFromCode：起始/长度取值与边界', () => {
    const h = harness(buildState(), () => {}, () => {});
    assert.strictEqual(h.extractModelFromCode('0123456789', 5, 4), '5678');
    assert.strictEqual(h.extractModelFromCode('123', 5, 4), null, '长度不足返回 null');
    assert.strictEqual(h.extractModelFromCode('01234   89', 5, 3), null, '纯空白片段返回 null');
});

/* ---------- Part B：jsdom 加载 base.js + utils.js ---------- */
section('Part B · 工具函数（base.js + utils.js 真实加载）');

const dom = new JSDOM('<!doctype html><html><head><meta name="_csrf" content="tkn"></head><body></body></html>', {
    runScripts: 'dangerously', url: 'http://localhost/', pretendToBeVisual: true,
});
const win = dom.window;
const D = win.Date; // 同 realm 构造日期
win.eval(fs.readFileSync(path.join(EXT, 'config/base.js'), 'utf8'));
win.eval(fs.readFileSync(path.join(EXT, 'core/utils.js'), 'utf8'));
const U = win.CALB_MES_UTILS;
const CONFIG = win.CALB_MES_CONFIG;

T('B1 generateTimeSlices：跨 3 周按 1 周分片 → 3 片', () => {
    const from = new D(2026, 0, 1, 0, 0, 0);
    const to = new D(2026, 0, 22, 0, 0, 0);
    const slices = U.generateTimeSlices(from, to, CONFIG.SLICE_UNIT.WEEK1);
    assert.strictEqual(slices.length, 3, '应切 3 片');
    assert.strictEqual(slices[slices.length - 1].to.getTime(), to.getTime(), '末片终点应为真实 to');
});

T('B2 generateTimeSlices：from >= to → 空数组', () => {
    const d = new D(2026, 0, 1);
    assert.strictEqual(U.generateTimeSlices(d, d, 1000).length, 0);
});

T('B3 generateTimeSlices：双闭区间不重叠（相邻片起点 = 上片终点 + 1s）', () => {
    const from = new D(2026, 0, 1, 0, 0, 0);
    const to = new D(2026, 0, 1, 0, 0, 30);
    const slices = U.generateTimeSlices(from, to, 10000);
    assert.ok(slices.length >= 3, '30 秒 / 10 秒步长应至少 3 片，实际 ' + slices.length);
    for (let i = 1; i < slices.length; i++) {
        assert.strictEqual(slices[i].from.getTime(), slices[i - 1].to.getTime() + 1000);
    }
});

T('B4 sliceArray 按长度切片', () => {
    const out = U.sliceArray([1, 2, 3, 4, 5], 2);
    assert.strictEqual(JSON.stringify(out), JSON.stringify([[1, 2], [3, 4], [5]]));
});

T('B5 deduplicateRows：按 包码+采集项+recordDate 去重', () => {
    const rows = [
        { materialLotCode: 'P1', tagCode: 'C1', recordDate: 'T1', tagValue: 1 },
        { materialLotCode: 'P1', tagCode: 'C1', recordDate: 'T1', tagValue: 2 },
        { materialLotCode: 'P1', tagCode: 'C2', recordDate: 'T1', tagValue: 3 },
    ];
    const out = U.deduplicateRows(rows);
    assert.strictEqual(out.length, 2);
    assert.strictEqual(out[0].tagValue, 1, '保留首条');
});

T('B6 parseDateTime 解析 YYYY-MM-DD HH:mm:ss 与 T 分隔', () => {
    const d = U.parseDateTime('2026-10-01 08:09:10');
    assert.strictEqual(d.getFullYear(), 2026);
    assert.strictEqual(d.getMonth(), 9);
    assert.strictEqual(d.getSeconds(), 10);
    const d2 = U.parseDateTime('2026-10-01T08:09:10');
    assert.strictEqual(d2.getHours(), 8);
    assert.strictEqual(U.parseDateTime('bad'), null);
});

T('B7 randomExtract 抽取数量 = ceil(len/ratio) 且不重复', () => {
    const arr = Array.from({ length: 100 }, (_, i) => 'P' + i);
    const out = U.randomExtract(arr, 8);
    assert.strictEqual(out.length, Math.ceil(100 / 8));
    assert.strictEqual(new Set(out).size, out.length, '不应有重复');
});

T('B8 配置节奏参数符合防限流改造预期', () => {
    // v3.9.35+：CHUNK_PAUSE_MS 改为 0，依靠并发池的续片预占机制保护后端，300ms sleep 会制造 reserved 空窗
    assert.strictEqual(CONFIG.CHUNK_PAUSE_MS, 0, '分片间隔应为 0ms（依靠并发池续片预占保护后端）');
    assert.strictEqual(CONFIG.TAG_ID_CHAIN_INTERVAL, 80, 'ID 链式间隔 80ms');
    assert.strictEqual(CONFIG.MAX_SLICE_SPAN, 7 * 24 * 60 * 60 * 1000, '单片上限 7 天');
    assert.strictEqual(CONFIG.QUERY_CHUNK_SIZE, 200, '分片查询默认 200 条/批（面板可调 100~600）');
});

section('L — 文件名时间格式逻辑测试');
T('L01 非时间模式文件名带分隔符日期格式 YYYY-MM-DD', () => {
    win.CALB_MES_QUERY_MODE = 1;
    win.CALB_MES_TIME_RANGE = {};
    // 源数据文件：tag='raw' → 带 _源数据 后缀
    const name = U.buildFileName({fileNameId:'001',model:'ModelA',name:'测试数据'}, 'raw');
    assert.ok(name.match(/\d{4}-\d{2}-\d{2}/), '文件名导出日期应带短横线分隔');
    assert.ok(name.endsWith('_源数据.xlsx'), '源数据文件应带_源数据后缀');
    // 单份正式结果：tag='' → 不带任何区分后缀
    const single = U.buildFileName({fileNameId:'001',model:'ModelA',name:'测试数据'}, '');
    assert.ok(!single.includes('_源数据') && !single.includes('_预处理后'),
        '单份正式结果不应带区分后缀，实际=' + single);
    assert.ok(single.endsWith('.xlsx'));
    // 预处理后文件：tag='cleaned' → 带 _预处理后 后缀
    const cleaned = U.buildFileName({fileNameId:'001',model:'ModelA',name:'测试数据'}, 'cleaned');
    assert.ok(cleaned.endsWith('_预处理后.xlsx'), '预处理后文件应带_预处理后后缀，实际=' + cleaned);
});

T('L02 同一天时间区间文件名格式正确：_YYYYMMDD_HHmm-HHmm', () => {
    win.CALB_MES_QUERY_MODE = 2;
    win.CALB_MES_TIME_RANGE = {
        from: '2026-10-24T08:30:00',
        to: '2026-10-24T17:30:00'
    };
    const name = U.buildFileName({fileNameId:'001',model:'ModelA',name:'测试数据'}, 'raw');
    assert.ok(name.includes('_20261024_0830-1730'), '同一天格式应为_YYYYMMDD_HHmm-HHmm');
    assert.ok(name.match(/\d{4}-\d{2}-\d{2}/), '导出日期应带短横线分隔');
    assert.ok(name.includes('_源数据'), '源数据标识应在时间后缀之后');
});

T('L03 跨天时间区间文件名格式正确：_YYYYMMDD_HHmm至YYYYMMDD_HHmm', () => {
    win.CALB_MES_QUERY_MODE = 2;
    win.CALB_MES_TIME_RANGE = {
        from: '2026-10-20T08:30:00',
        to: '2026-10-24T17:30:00'
    };
    const name = U.buildFileName({fileNameId:'001',model:'ModelA',name:'测试数据'}, 'cleaned');
    assert.ok(name.includes('20261020_0830至20261024_1730'), '跨天格式应使用"至"连接');
    assert.ok(name.includes('_预处理后'), '预处理后标识应追加在时间后缀之后');
});

T('L04 模式③（包码+时间混合）也追加时间后缀', () => {
    win.CALB_MES_QUERY_MODE = 3;
    win.CALB_MES_TIME_RANGE = {
        from: '2026-10-24T08:30:00',
        to: '2026-10-24T12:30:00'
    };
    const name = U.buildFileName({fileNameId:'001',model:'ModelA',name:'测试数据'}, '');
    assert.ok(name.includes('_20261024_0830-1230'), '模式3应追加时间后缀');
    assert.ok(!name.includes('_源数据') && !name.includes('_预处理后'), '单份正式结果不应带区分后缀');
});

T('L05 手动输入编码模式（型号占位 MANUAL）即使分离导出也不追加型号段', () => {
    win.CALB_MES_QUERY_MODE = 1;
    win.CALB_MES_TIME_RANGE = {};
    // 手动输入编码：编号=序号，名称=采集编码，型号为占位 "MANUAL"
    const name = U.buildFileName({fileNameId:'001',model:'MANUAL',name:'XTTTJ_MZJL2'}, '', 'split');
    assert.ok(name.indexOf('MANUAL') === -1, '不应出现 MANUAL 型号段，实际=' + name);
    assert.ok(name.startsWith('001-XTTTJ_MZJL2_'), '应为「序号-采集编码_日期」，实际=' + name);
});

T('L06 分型号导出（真实型号）仍追加型号段', () => {
    win.CALB_MES_QUERY_MODE = 1;
    win.CALB_MES_TIME_RANGE = {};
    const name = U.buildFileName({fileNameId:'001',model:'5510',name:'测试数据'}, '', 'split');
    assert.ok(name.startsWith('001-5510-测试数据_'), 'split 应带型号段，实际=' + name);
});

T('L07 合并导出（merge）不追加型号段', () => {
    win.CALB_MES_QUERY_MODE = 1;
    win.CALB_MES_TIME_RANGE = {};
    const name = U.buildFileName({fileNameId:'001',model:'5510',name:'测试数据'}, '', 'merge');
    assert.ok(name.indexOf('5510') === -1, 'merge 不应带型号段，实际=' + name);
    assert.ok(name.startsWith('001-测试数据_'), '应为「编号-名称_日期」，实际=' + name);
});
T('M01 BASE_URL 跟随页面origin，路径为/calb_mes/*时自动拼接/calb_mes上下文', () => {
    // 创建模拟dom验证deriveBaseUrl逻辑
    const domCtx = new JSDOM('<!doctype html><html><body></body></html>', {
        runScripts: 'dangerously', url: 'http://10.79.4.133/calb_mes/index.html', pretendToBeVisual: true,
    });
    domCtx.window.eval(fs.readFileSync(path.join(EXT, 'config/base.js'), 'utf8'));
    assert.strictEqual(domCtx.window.CALB_MES_CONFIG.BASE_URL, 'http://10.79.4.133/calb_mes', 'calb_mes上下文路径应自动拼接');
    // 验证接口地址拼接逻辑正确（路径在base.js中定义，直接拼接验证）
    const fullUrl = domCtx.window.CALB_MES_CONFIG.BASE_URL + domCtx.window.CALB_MES_CONFIG.MEASURE_PATH;
    assert.strictEqual(fullUrl, 'http://10.79.4.133/calb_mes/report/product/data/query/ui', '接口地址拼接正确');
});

T('M02 BASE_URL 在根路径部署时仅取页面origin', () => {
    const domCtx = new JSDOM('<!doctype html><html><body></body></html>', {
        runScripts: 'dangerously', url: 'https://mes.example.com/dashboard', pretendToBeVisual: true,
    });
    domCtx.window.eval(fs.readFileSync(path.join(EXT, 'config/base.js'), 'utf8'));
    assert.strictEqual(domCtx.window.CALB_MES_CONFIG.BASE_URL, 'https://mes.example.com', '根路径部署仅取origin');
});

T('M03 外部传入的baseUrl配置会被忽略，始终自动推导', () => {
    const domCtx = new JSDOM('<!doctype html><html><body></body></html>', {
        runScripts: 'dangerously', url: 'http://10.1.1.1:8080/calb_mes/home', pretendToBeVisual: true,
    });
    // 模拟注入外部配置，故意传错误的baseUrl
    domCtx.window.__CALB_MES_API_CONFIG__ = { baseUrl: 'http://fake.com/wrong', measurePath: '/custom' };
    domCtx.window.eval(fs.readFileSync(path.join(EXT, 'config/base.js'), 'utf8'));
    assert.strictEqual(domCtx.window.CALB_MES_CONFIG.BASE_URL, 'http://10.1.1.1:8080/calb_mes', '错误的外部baseUrl应被忽略，始终自动推导');
    assert.strictEqual(domCtx.window.CALB_MES_CONFIG.MEASURE_PATH, '/custom', '其他路径配置可正常覆盖');
});

T('M04 接口拼接：BASE_URL + PATH 格式正确无重复斜杠', () => {
    const domCtx = new JSDOM('<!doctype html><html><body></body></html>', {
        runScripts: 'dangerously', url: 'http://10.79.4.133/calb_mes', pretendToBeVisual: true,
    });
    domCtx.window.eval(fs.readFileSync(path.join(EXT, 'config/base.js'), 'utf8'));
    const url = domCtx.window.CALB_MES_CONFIG.BASE_URL + domCtx.window.CALB_MES_CONFIG.MEASURE_PATH;
    assert.ok(!url.match(/\/\/report/), '拼接路径不应出现双斜杠');
    assert.strictEqual(url, 'http://10.79.4.133/calb_mes/report/product/data/query/ui');
});

section('结果');
console.log(`通过 ${pass} / 失败 ${fail}`);
if (failures.length) {
    failures.forEach(f => console.log('  ✗ ' + f.name + '\n     ' + f.err.stack.split('\n').slice(0, 3).join('\n     ')));
    process.exit(1);
}
