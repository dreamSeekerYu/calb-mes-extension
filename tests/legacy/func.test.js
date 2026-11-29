/* ================================================================
 * func.test.js —— 功能可用性测试
 * 目的：加载真实运行时模块（base/utils/api/cpk/exporter/runner），
 *       打桩 fetch，驱动 CALB_MES_RUNNER.fetchAndExport，
 *       验证模式②「每个采集编码独立完成链式分片查询」等改造行为。
 * ================================================================ */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { JSDOM } = require('jsdom');

const EXT = require('fs').existsSync(path.resolve(__dirname, '../..')) ? path.resolve(__dirname, '../..') : path.resolve(__dirname, '../..');
let pass = 0, fail = 0; const failures = [];
function T(name, fn) {
    try { fn(); pass++; console.log('  ✅ ' + name); }
    catch (e) { fail++; failures.push({ name, err: e }); console.log('  ❌ ' + name + ' → ' + e.message); }
}
function A(name, fn) { return T(name, fn); }
async function AT(name, fn) {
    try { await fn(); pass++; console.log('  ✅ ' + name); }
    catch (e) { fail++; failures.push({ name, err: e }); console.log('  ❌ ' + name + ' → ' + e.message); }
}

const dom = new JSDOM('<!doctype html><html><head><meta name="_csrf" content="tkn"></head><body></body></html>', {
    runScripts: 'dangerously', url: 'http://localhost/', pretendToBeVisual: true,
});
const win = dom.window;
const evalFile = f => win.eval(fs.readFileSync(path.join(EXT, f), 'utf8'));
['config/base.js', 'core/utils.js', 'core/api.js', 'core/cpk.js', 'core/exporter.js', 'core/runner.js'].forEach(evalFile);

const RUNNER = win.CALB_MES_RUNNER;
const API = win.CALB_MES_API;
const CONFIG = win.CALB_MES_CONFIG;
CONFIG.CHUNK_PAUSE_MS = 1; // 加速测试

/* ---------- 打桩 fetch，记录每次请求参数 ---------- */
let requests = [];
let inflight = 0, maxInflight = 0;
let rowFactory = null;
win.fetch = async function (url, opts) {
    inflight++; maxInflight = Math.max(maxInflight, inflight);
    const body = opts && opts.body; // URLSearchParams
    const p = {};
    if (body && typeof body.forEach === 'function') body.forEach((v, k) => { p[k] = v; });
    requests.push({ url: String(url), params: p, t: Date.now() });
    await new Promise(r => win.setTimeout(r, 1));
    inflight--;
    const rows = rowFactory ? rowFactory(p, requests.length) : [];
    return { ok: true, status: 200, text: async () => JSON.stringify({ rows }) };
};

/* 捕获导出结果，替换真实的 xlsx 下载 */
let exported = [];
win.CALB_MES_EXPORTER.exportCSV = (data, opt) => { exported.push({ data, opt }); };

function reset(rf) { requests = []; exported = []; inflight = 0; maxInflight = 0; rowFactory = rf || null; }

function mkSlices(n) {
    const from = new win.Date(2026, 0, 1, 0, 0, 0);
    return Array.from({ length: n }, (_, i) => ({
        from: new win.Date(from.getTime() + i * 86400000),
        to: new win.Date(from.getTime() + (i + 1) * 86400000 - 1),
    }));
}

(async () => {
    console.log('\n===== 场景一 · 模式②：仅时间区间 + 采集项（单编码独立链式分片） =====');

    const point2 = {
        fileNameId: '8', name: '常规测点A', fileName: '常规测点A',
        tagCode: 'TAG-A', virtual: false, tagIdList: '',
        codes: [{ code: 'C1', id: 'ID1' }, { code: 'C2', id: 'ID2' }],
    };

    await AT('F1 每个采集编码单独发起请求：请求数 = 编码数 × 分片数', async () => {
        reset(() => [{ materialLotCode: '', recordDate: '2026-01-01 00:00:00', tagValue: 1 }]);
        await RUNNER.fetchAndExport(point2, [], mkSlices(3), { C1: 'ID1', C2: 'ID2' });
        const reqs = requests.filter(r => r.url.includes('measurePath') || r.url.includes('/report/product/data/query/ui'));
        assert.strictEqual(reqs.length, 6, '2 编码 × 3 分片 = 6 次，实际 ' + reqs.length);
    });

    await AT('F2 严格按“一个编码查完所有分片，再查下一个编码”，编码不交叉', async () => {
        reset(() => [{ recordDate: 'x', tagValue: 1 }]);
        await RUNNER.fetchAndExport(point2, [], mkSlices(3), { C1: 'ID1', C2: 'ID2' });
        const order = requests.map(r => r.params.tagIdList);
        assert.strictEqual(JSON.stringify(order), JSON.stringify(['ID1', 'ID1', 'ID1', 'ID2', 'ID2', 'ID2']),
            '请求顺序应为 ' + JSON.stringify(order));
    });

    await AT('F3 每个请求的 tagIdList 只含单个编码 ID（不再合并查询）', async () => {
        reset(() => [{ recordDate: 'x' }]);
        await RUNNER.fetchAndExport(point2, [], mkSlices(3), { C1: 'ID1', C2: 'ID2' });
        requests.forEach(r => {
            assert.ok(!r.params.tagIdList.includes(','), 'tagIdList 不应含逗号：' + r.params.tagIdList);
        });
        assert.strictEqual(new Set(requests.map(r => r.params.tagIdList)).size, 2);
    });

    await AT('F4 模式② 不传 materialLotCode（纯时间区间）', async () => {
        reset(() => [{ recordDate: 'x' }]);
        await RUNNER.fetchAndExport(point2, [], mkSlices(3), { C1: 'ID1', C2: 'ID2' });
        requests.forEach(r => assert.strictEqual(r.params.materialLotCode, undefined, '不应携带 materialLotCode'));
    });

    await AT('F5 每个分片携带正确的 recordDateFrom / recordDateTo', async () => {
        reset(() => [{ recordDate: 'x' }]);
        const slices = mkSlices(3);
        await RUNNER.fetchAndExport(point2, [], slices, { C1: 'ID1', C2: 'ID2' });
        const c1reqs = requests.filter(r => r.params.tagIdList === 'ID1');
        c1reqs.forEach((r, i) => {
            assert.strictEqual(r.params.recordDateFrom, win.CALB_MES_UTILS.formatDateTime(slices[i].from));
            assert.strictEqual(r.params.recordDateTo, win.CALB_MES_UTILS.formatDateTime(slices[i].to));
        });
    });

    await AT('F6 查询严格串行（最大并发 = 1）', async () => {
        reset(() => [{ recordDate: 'x' }]);
        await RUNNER.fetchAndExport(point2, [], mkSlices(3), { C1: 'ID1', C2: 'ID2' });
        assert.strictEqual(maxInflight, 1, '不应并发，实际最大并发 ' + maxInflight);
    });

    await AT('F7 每行结果标记所属采集编码 tagCode，单编码单独导出', async () => {
        // 用分片起点作为 recordDate，保证各分片行可区分、不被去重
        reset((p) => [{ recordDate: p.recordDateFrom, tagValue: p.tagIdList, tagDescription: p.tagIdList==='ID1'?'真实测点A':'真实测点B' }]);
        exported.length = 0;
        // 构造手动输入模式的point：初始name等于采集编码，会被接口返回名称覆盖
        const manualPoint = {
            fileNameId: '8', name: 'C1', fileName: 'C1', exportMode: 'split',
            tagCode: 'TAG-A', virtual: false, tagIdList: '',
            codes: [{ code: 'C1', id: 'ID1' }, { code: 'C2', id: 'ID2' }],
        };
        await RUNNER.fetchAndExport(manualPoint, [], mkSlices(3), { C1: 'ID1', C2: 'ID2' });
        // 分开导出（split）：每个采集编码单独导出，共2个文件
        assert.strictEqual(exported.length, 2, '两个采集编码单独导出为2个文件');
        const fileC1 = exported[0];
        const fileC2 = exported[1];
        assert.strictEqual(fileC1.data.length, 3, 'C1 文件应包含3行（3个分片）');
        assert.strictEqual(fileC2.data.length, 3, 'C2 文件应包含3行（3个分片）');
        // 文件名已更新为接口返回的采集项名称
        assert.ok(fileC1.opt.fileName === '真实测点A' || fileC2.opt.fileName === '真实测点A', '文件名使用接口返回的采集项名称，不再是编码');
        assert.ok(fileC1.opt.fileName === '真实测点B' || fileC2.opt.fileName === '真实测点B', '文件名使用接口返回的采集项名称，不再是编码');

        // ===== 合并导出（merge）：同一文件分组下的所有编码 × 分片汇总为一个文件 =====
        exported.length = 0;
        const mergePoint = Object.assign({}, manualPoint, { exportMode: 'merge' });
        await RUNNER.fetchAndExport(mergePoint, [], mkSlices(3), { C1: 'ID1', C2: 'ID2' });
        assert.strictEqual(exported.length, 1, '合并导出：同一分组只产出1个文件');
        assert.strictEqual(exported[0].data.length, 6, '合并导出：2编码×3分片=6行汇总在一个文件');
        // 同一分组的所有行都带 tagCode，便于去重/CPK 识别
        exported[0].data.forEach(r => assert.ok(r.tagCode, '每行应带所属采集编码 tagCode'));
        
        // 验证导入配置表模式：初始name是配置表分组名称，不会被接口返回值覆盖
        exported.length = 0;
        const configPoint = {
            fileNameId: '9', name: '配置表定义的分组名称', fileName: '配置表定义的分组名称', exportMode: 'merge',
            tagCode: 'TAG-B', virtual: false, tagIdList: '',
            codes: [{ code: 'C1', id: 'ID1' }],
        };
        await RUNNER.fetchAndExport(configPoint, [], mkSlices(1), { C1: 'ID1' });
        assert.strictEqual(exported.length, 1, '导入配置表模式导出1个文件');
        assert.strictEqual(exported[0].opt.fileName, '配置表定义的分组名称', '导入配置表模式文件名始终使用配置表名称，不被接口覆盖');
    });

    await AT('F8 缺少 ID 的采集编码被跳过（不发起请求）', async () => {
        reset(() => [{ recordDate: 'x', tagDescription: '测点A' }]);
        exported.length = 0;
        await RUNNER.fetchAndExport(point2, [], mkSlices(3), { C1: 'ID1' }); // C2 无 ID
        assert.strictEqual(requests.length, 3, '仅 C1 的 3 次请求');
        requests.forEach(r => assert.strictEqual(r.params.tagIdList, 'ID1'));
        assert.strictEqual(exported.length, 1, '仅导出C1一个文件');
    });

    await AT('F9 分片结果按 包码+采集项+recordDate 去重后再导出', async () => {
        // 所有请求返回完全相同的行（同包码/同 recordDate），同编码的多个分片应被去重
        reset(() => [{ materialLotCode: 'P1', recordDate: '2026-01-01 00:00:00', tagValue: 9, tagDescription:'测点A' }]);
        exported.length = 0;
        await RUNNER.fetchAndExport(Object.assign({}, point2, { exportMode: 'split' }), [], mkSlices(1), { C1: 'ID1', C2: 'ID2' });
        // 分开导出：每个文件1行，共2个文件
        assert.strictEqual(exported.length, 2, '两个编码单独导出为2个文件');
        exported.forEach(f => assert.strictEqual(f.data.length, 1, '每个文件去重后保留1行'));
    });

    console.log('\n===== 场景二 · 模式①：仅产品条码 + 采集项（原行为回归） =====');

    await AT('F10 模式① 走包码分片：携带 materialLotCode，不带时间参数', async () => {
        reset(() => [{ materialLotCode: 'P1', recordDate: 'x' }]);
        const p1 = {
            fileNameId: '8', name: '常规测点A', tagCode: 'TAG-A', virtual: false,
            tagIdList: 'ID1,ID2', codes: [{ code: 'C1', id: 'ID1' }, { code: 'C2', id: 'ID2' }],
        };
        await RUNNER.fetchAndExport(p1, ['P1', 'P2'], [], { C1: 'ID1', C2: 'ID2' });
        assert.strictEqual(requests.length, 1, '两个包码同一分片 = 1 次');
        assert.strictEqual(requests[0].params.materialLotCode, 'P1,P2');
        assert.strictEqual(requests[0].params.recordDateFrom, undefined, '不应携带时间参数');
        assert.strictEqual(requests[0].params.tagIdList, 'ID1,ID2', '模式①保持合并 tagIdList');
    });

    await AT('F11 模式① + 有型号匹配（codesByModel）：codesForPoint 正确按型号筛选包码，不抛 out.add is not a function', async () => {
        // mock fetch：ID 查询返回对应 id，数据查询返回空行（避免额外 CPK 干扰，只断言包码筛选）
        reset((p) => {
            if (p.tagCode) {
                // ID 查询接口
                return [{ tagCode: p.tagCode, tagId: 'ID' + p.tagCode.slice(1) }];
            }
            return [{ materialLotCode: 'X', recordDate: 'x' }];
        });
        exported.length = 0;
        // 设置包码原文（全量包码）
        win.__CALB_MES_PENDING_CODES__ = 'P-5510-01\nP-5510-02\nP-5511-01';
        // 设置查询模式 = 1 包码模式
        win.CALB_MES_QUERY_MODE = 1;
        win.CALB_MES_TIME_RANGE = {};
        win.CALB_MES_SLICE_UNIT = 'day';
        // 构造两个测点：一个型号 5510、一个型号 5511、一个型号 5512（无对应包码应被跳过）
        win.CALB_MES_MEASURE_POINTS = [
            { fileNameId: '10', name: '型号5510测点', fileName: '型号5510测点', tagCode: 'A', virtual: false, model: '5510', tagIdList: '', codes: [{ code: 'C1', id: 'ID1' }] },
            { fileNameId: '11', name: '型号5511测点', fileName: '型号5511测点', tagCode: 'B', virtual: false, model: '5511', tagIdList: '', codes: [{ code: 'C2', id: 'ID2' }] },
            { fileNameId: '12', name: '型号5512测点', fileName: '型号5512测点', tagCode: 'C', virtual: false, model: '5512', tagIdList: '', codes: [{ code: 'C3', id: 'ID3' }] },
        ];
        win.CALB_MES_VIRTUAL_POINTS = [];
        win.CALB_MES_VIRTUAL_BINDING = null;
        win.CALB_MES_TAG_ID_MAP = { C1: 'ID1', C2: 'ID2', C3: 'ID3' };
        // runtimeConfig：非手动模式 + 分型号包码字典
        win.__CALB_MES_RUNTIME_CONFIG__ = {
            isManual: false,
            queryMode: 1,
            models: [], // 空数组，避免 applyTagIdUpdates 遍历崩溃
            codesByModel: { '5510': ['P-5510-01', 'P-5510-02'], '5511': ['P-5511-01'] },
        };
        // mock runtime.ready
        win.CALB_MES_RUNTIME = { ready: () => {} };
        // 进度/事件桩
        win.CALB_MES_EMITTER = { emit: () => {} };
        try { await RUNNER.main(); } catch(e) { assert.fail('main() 抛出异常：' + e.message + '\n' + e.stack); }
        // 断言：应只发出 2 次请求（5510 / 5511 各一次，5512 因无包码被跳过）
        const dataReqs = requests.filter(r => r.url.includes('/report/product/data/query/ui'));
        assert.strictEqual(dataReqs.length, 2, '应为 5510 和 5511 各发 1 次请求，实际 ' + dataReqs.length);
        // 5510 测点的请求包码应只含 P-5510-01,P-5510-02
        const req5510 = dataReqs.find(r => r.params.tagIdList === 'ID1');
        assert.ok(req5510, '应有型号 5510 测点的请求');
        assert.deepStrictEqual(req5510.params.materialLotCode.split(',').sort(), ['P-5510-01', 'P-5510-02'],
            '5510 测点只应发 5510 包码，实际：' + req5510.params.materialLotCode);
        // 5511 测点只含 P-5511-01
        const req5511 = dataReqs.find(r => r.params.tagIdList === 'ID2');
        assert.ok(req5511, '应有型号 5511 测点的请求');
        assert.strictEqual(req5511.params.materialLotCode, 'P-5511-01',
            '5511 测点只应发 5511 包码，实际：' + req5511.params.materialLotCode);
        // 5512 测点无包码 → 不应有 tagIdList=ID3 的请求
        const req5512 = dataReqs.find(r => r.params.tagIdList === 'ID3');
        assert.ok(!req5512, '5512 无包码应被跳过，不应发请求');
        // 清理
        win.__CALB_MES_PENDING_CODES__ = '';
        win.CALB_MES_MEASURE_POINTS = [];
        win.CALB_MES_VIRTUAL_POINTS = [];
        win.__CALB_MES_RUNTIME_CONFIG__ = {};
        win.CALB_MES_QUERY_MODE = 1;
    });

    // ===== 场景三已移除：混合模式不再支持 =====

    console.log('\n===== 场景四 · 采集编码 ID 严格链式查询（api.queryTagIdChain） =====');

    await AT('F12 queryTagIdChain 串行且按缓存判定 新增/不变，并产生回填更新', async () => {
        reset(() => []);
        let inflight2 = 0, max2 = 0;
        win.fetch = async (url, opts) => {
            inflight2++; max2 = Math.max(max2, inflight2);
            const p = {}; opts.body.forEach((v, k) => { p[k] = v; });
            await new Promise(r => win.setTimeout(r, 1));
            inflight2--;
            // 返回与采集编码同名 ID，便于断言
            return { ok: true, status: 200, text: async () => JSON.stringify({ rows: [{ id: 'NEW-' + p.tagCode }] }) };
        };
        const res = await API.queryTagIdChain(['C1', 'C2', 'C3'], { C1: 'NEW-C1' });
        assert.strictEqual(max2, 1, 'ID 查询必须严格串行');
        assert.strictEqual(res.results.C2, 'NEW-C2');
        assert.strictEqual(res.unchanged >= 1, true, 'C1 命中缓存 → unchanged');
        assert.strictEqual(res.added, 2, 'C2/C3 新增');
    });

    // ===== 场景五：手动输入采集编码 + 时间区间模式 =====
    await AT('F13 手动输入编码 + 时间模式：时间参数、采集编码全部参与、不抛异常', async () => {
        requests = []; exported = []; inflight = 0; maxInflight = 0; rowFactory = null;
        const rtCfg = {
            codes: [
                { code: 'C1', model: 'MANUAL', fileId: '001', tagId: '', name: 'C1' },
                { code: 'C2', model: 'MANUAL', fileId: '002', tagId: '', name: 'C2' },
            ],
            codesByModel: { MANUAL: [] },
            eligibleModels: ['MANUAL'],
            exportMode: 'merge',
            parseRule: { start: 0, len: 4 },
            exportColumns: {},
            extraColumns: [],
            selectedModels: ['MANUAL'],
            timeRange: { enabled: true, from: new Date('2026-10-24T18:00:00').getTime(), to: new Date('2026-10-24T19:00:00').getTime(), fromFormatted: '2026-10-24 18:00:00', toFormatted: '2026-10-24 19:00:00' },
            sliceUnit: 'WEEK1',
            queryMode: 2,
            inputMode: 'manual',
            isManual: true,
            models: [{
                model: 'MANUAL',
                groups: [
                    { fileId: '001', name: 'C1', virtual: false, dmin: null, dmax: null, codes: [{ code: 'C1', id: 'ID1' }] },
                    { fileId: '002', name: 'C2', virtual: false, dmin: null, dmax: null, codes: [{ code: 'C2', id: 'ID2' }] },
                ],
            }],
            fullConfigForExport: { fileName: '手动采集编码导出', alias: '', originalFileName: '', importedAt: Date.now(), models: [] },
        };
        win.__CALB_MES_RUNTIME_CONFIG__ = rtCfg;
        win.__CALB_MES_PENDING_CODES__ = '';
        win.__CALB_MES_CPK_ENABLED__ = false;
        // ★ 直接设置 runner 依赖的全局变量（模拟 runtime.js 已执行）
        win.CALB_MES_QUERY_MODE = 2;
        win.CALB_MES_IS_MANUAL = true;
        win.CALB_MES_INPUT_MODE = 'manual';
        win.CALB_MES_TIME_RANGE = rtCfg.timeRange;
        win.CALB_MES_SLICE_UNIT = 'WEEK1';
        win.CALB_MES_EXPORT_MODE = 'merge';
        win.CALB_MES_PARSE_RULE = { start: 0, len: 4 };
        win.CALB_MES_COLUMNS = { normal: [], virtual: [] };
        // 构造 MEASURE_POINTS（直接用 runtimeConfig 里的 codes）
        win.CALB_MES_MEASURE_POINTS = rtCfg.codes.map((c, i) => ({
            id: i+1, fileNameId: c.fileId, model: 'MANUAL', models:['MANUAL'],
            name: c.name, tagCode: c.code, tagIdList: 'ID'+(i+1),
            codes: [{ code: c.code, id: 'ID'+(i+1) }],
            defaultMinValue: 0, defaultMaxValue: 100, virtual: false, type:'CPK_XBar', exportMode:'merge',
        }));
        win.CALB_MES_VIRTUAL_POINTS = [];
        win.CALB_MES_VIRTUAL_BINDING = null;
        win.fetch = async function (url, opts) {
            inflight++; maxInflight = Math.max(maxInflight, inflight);
            const body = opts && opts.body;
            const p = {};
            if (body && typeof body.forEach === 'function') body.forEach((v, k) => { p[k] = v; });
            requests.push({ url: String(url), params: p });
            await new Promise(r => win.setTimeout(r, 1));
            inflight--;
            // tagId 接口：返回对应ID
            if (String(url).includes('/tag/query')) {
                return { ok: true, status: 200, text: async () => JSON.stringify({ rows: [{ id: 'ID_' + p.tagCode }] }) };
            }
            return { ok: true, status: 200, text: async () => JSON.stringify({ rows: [{ materialLotCode:'PKG1', tagCode:p.tagCode, tagDescription:p.tagCode, recordDate:'2026-10-24 18:30:00', numberValue:1 }] }) };
        };
        // stub EXPORTER/CPK 避免真实依赖
        win.CALB_MES_EXPORTER && (win.CALB_MES_EXPORTER.writeCsv = async () => ({}));
        win.CALB_MES_EXPORTER && (win.CALB_MES_EXPORTER.exportCSV = async () => []);
        win.CALB_MES_CPK = { exportCpkSummary: () => {} };
        await win.CALB_MES_RUNNER.main();
        await new Promise(r => setTimeout(r, 200));
        const measureReqs = requests.filter(r => r.url.includes('query/ui'));
        assert.strictEqual(measureReqs.length, 2, '两个编码都应发起查询（实际 '+measureReqs.length+' 次）');
        measureReqs.forEach(r => {
            assert.ok(r.params.recordDateFrom, '应携带 recordDateFrom');
            assert.ok(r.params.recordDateTo, '应携带 recordDateTo');
            assert.ok(!r.params.materialLotCode, '时间模式不应带 materialLotCode');
        });
    });

    // ===== 场景六：手动输入采集编码 + 包码模式 =====
    await AT('F14 手动输入编码 + 包码模式：包码下发、codesForPoint返回allCodes、不抛异常', async () => {
        requests = []; exported = []; inflight = 0; maxInflight = 0; rowFactory = null;
        const rtCfg = {
            codes: [
                { code: 'C1', model: 'MANUAL', fileId: '001', tagId: '', name: 'C1' },
                { code: 'C2', model: 'MANUAL', fileId: '002', tagId: '', name: 'C2' },
            ],
            codesByModel: { MANUAL: ['PKG5510001','PKG5510002'] },
            eligibleModels: ['MANUAL'],
            exportMode: 'merge',
            parseRule: { start: 3, len: 4 },
            exportColumns: {},
            extraColumns: [],
            selectedModels: ['MANUAL'],
            timeRange: { enabled: false, from: null, to: null, fromFormatted: '', toFormatted: '' },
            sliceUnit: 'WEEK1',
            queryMode: 1,
            inputMode: 'manual',
            isManual: true,
            models: [{
                model: 'MANUAL',
                groups: [
                    { fileId: '001', name: 'C1', virtual: false, dmin: null, dmax: null, codes: [{ code: 'C1', id: 'ID1' }] },
                    { fileId: '002', name: 'C2', virtual: false, dmin: null, dmax: null, codes: [{ code: 'C2', id: 'ID2' }] },
                ],
            }],
            fullConfigForExport: { fileName: '手动采集编码导出', alias: '', originalFileName: '', importedAt: Date.now(), models: [] },
        };
        win.__CALB_MES_RUNTIME_CONFIG__ = rtCfg;
        win.__CALB_MES_PENDING_CODES__ = 'PKG5510001\nPKG5510002';
        win.__CALB_MES_CPK_ENABLED__ = false;
        win.CALB_MES_QUERY_MODE = 1;
        win.CALB_MES_IS_MANUAL = true;
        win.CALB_MES_INPUT_MODE = 'manual';
        win.CALB_MES_TIME_RANGE = rtCfg.timeRange;
        win.CALB_MES_SLICE_UNIT = 'WEEK1';
        win.CALB_MES_EXPORT_MODE = 'merge';
        win.CALB_MES_PARSE_RULE = { start: 3, len: 4 };
        win.CALB_MES_COLUMNS = { normal: [], virtual: [] };
        win.CALB_MES_MEASURE_POINTS = rtCfg.codes.map((c, i) => ({
            id: i+1, fileNameId: c.fileId, model: 'MANUAL', models:['MANUAL'],
            name: c.name, tagCode: c.code, tagIdList: 'ID'+(i+1),
            codes: [{ code: c.code, id: 'ID'+(i+1) }],
            defaultMinValue: 0, defaultMaxValue: 100, virtual: false, type:'CPK_XBar', exportMode:'merge',
        }));
        win.CALB_MES_VIRTUAL_POINTS = [];
        win.CALB_MES_VIRTUAL_BINDING = null;
        win.fetch = async function (url, opts) {
            inflight++; maxInflight = Math.max(maxInflight, inflight);
            const body = opts && opts.body;
            const p = {};
            if (body && typeof body.forEach === 'function') body.forEach((v, k) => { p[k] = v; });
            requests.push({ url: String(url), params: p });
            await new Promise(r => win.setTimeout(r, 1));
            inflight--;
            if (String(url).includes('/tag/query')) {
                return { ok: true, status: 200, text: async () => JSON.stringify({ rows: [{ id: 'ID_' + p.tagCode }] }) };
            }
            return { ok: true, status: 200, text: async () => JSON.stringify({ rows: [{ materialLotCode:'PKG5510001', tagCode:p.tagCode, tagDescription:p.tagCode, recordDate:'2026-10-24 18:30:00', numberValue:1 }] }) };
        };
        win.CALB_MES_EXPORTER && (win.CALB_MES_EXPORTER.writeCsv = async () => ({}));
        win.CALB_MES_EXPORTER && (win.CALB_MES_EXPORTER.exportCSV = async () => []);
        win.CALB_MES_CPK = { exportCpkSummary: () => {} };
        await win.CALB_MES_RUNNER.main();
        await new Promise(r => setTimeout(r, 200));
        const measureReqs = requests.filter(r => r.url.includes('query/ui'));
        assert.strictEqual(measureReqs.length, 2, '两个编码都应发起查询（实际 '+measureReqs.length+' 次）');
        measureReqs.forEach(r => {
            assert.ok(r.params.materialLotCode, '包码模式应携带 materialLotCode');
            const codes = r.params.materialLotCode.split(',');
            assert.strictEqual(codes.length, 2, '手动模式 codesForPoint 应返回全部 2 个包码（实际 '+codes.length+' 个）');
            assert.ok(!r.params.recordDateFrom, '包码模式不应带时间参数');
        });
    });

    // ===== F15 空 sheets 派发 xlsx-export 不抛错（Workbook is empty 兜底）=====
    await AT('F15 空 sheets 派发不触发 Workbook is empty 报错', async () => {
        let threw = false;
        const origErr = win.console.error;
        const errs = [];
        win.console.error = (...args) => { errs.push(args.join(' ')); origErr.apply(win.console, args); };
        try {
            win.dispatchEvent(new win.CustomEvent('calb-mes-xlsx-export', {
                detail: { sheets: [], fileName: 'empty.xlsx' }
            }));
            await new Promise(r => setTimeout(r, 100));
        } catch (e) { threw = true; }
        win.console.error = origErr;
        if (threw) assert.fail('空 sheets 派发抛异常');
        const hasWbErr = errs.some(m => /Workbook is empty/.test(m));
        if (hasWbErr) assert.fail('仍报 Workbook is empty');
    });

    // ===== F16 非空多 sheet xlsx 导出正常工作（write 分支不回归）=====
    await AT('F16 非空多 sheet xlsx 正常写文件（单/多 sheet 路径回归）', async () => {
        let threw = false;
        try {
            win.dispatchEvent(new win.CustomEvent('calb-mes-xlsx-export', {
                detail: {
                    sheets: [
                        { name: '型号A', aoa: [['导出文件编号','采集编码','采集编码ID'],['001','C-A','ID_A']] },
                        { name: '型号B', aoa: [['导出文件编号','采集编码','采集编码ID'],['002','C-B','ID_B']] },
                    ],
                    fileName: '回填测试.xlsx'
                }
            }));
            await new Promise(r => setTimeout(r, 200));
        } catch (e) { threw = true; }
        assert.ok(!threw, '非空 sheets 导出不应抛错');
    });

    // ===== F17 文件名区分标识：源数据 / 预处理后 / 无后缀 =====
    T('F17 buildFileName 区分 tag：无后缀/源数据/预处理后 三种命名正确', () => {
        const U = win.CALB_MES_UTILS;
        const point = { fileNameId: '001', model: 'M1', name: '一号测点' };
        // 单份（正式结果，tag 为空/假值）→ 无区分后缀
        const fSingle = U.buildFileName(point, '', 'merge');
        assert.ok(!fSingle.includes('_源数据') && !fSingle.includes('_预处理后'),
            '单份文件名不应带区分标识，实际=' + fSingle);
        assert.ok(/\.xlsx$/.test(fSingle));
        // 双份-源数据（tag='raw' 或 true）→ _源数据
        const fRaw = U.buildFileName(point, 'raw', 'merge');
        assert.ok(fRaw.includes('_源数据') && !fRaw.includes('_预处理后'),
            'raw 标识应得到 _源数据，实际=' + fRaw);
        const fRaw2 = U.buildFileName(point, true, 'merge');
        assert.ok(fRaw2.includes('_源数据'), 'true 也应得到 _源数据');
        // 双份-预处理后（tag='cleaned'）→ _预处理后
        const fClean = U.buildFileName(point, 'cleaned', 'merge');
        assert.ok(fClean.includes('_预处理后') && !fClean.includes('_源数据'),
            'cleaned 标识应得到 _预处理后，实际=' + fClean);
        // 主体保持一致：去掉后缀后两者同主体
        const base = fSingle.replace(/\.xlsx$/, '');
        assert.ok(fRaw.startsWith(base + '_源数据'), '源数据文件名应在单份主体后加 _源数据');
        assert.ok(fClean.startsWith(base + '_预处理后'), '预处理后文件名应在单份主体后加 _预处理后');
    });

    console.log('\n===== 结果 =====');
    console.log(`通过 ${pass} / 失败 ${fail}`);
    if (failures.length) {
        failures.forEach(f => console.log('  ✗ ' + f.name + '\n     ' + f.err.stack.split('\n').slice(0, 4).join('\n     ')));
        process.exit(1);
    }
    process.exit(0);
})();
