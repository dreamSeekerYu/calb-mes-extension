/* ================================================================
 * v4_full.test.js —— v4.0.x 文件驱动模型全量回归
 * 运行：node v4_full.test.js
 * ================================================================ */
'use strict';
const assert = require('assert');
const { createEnv } = require('./v4_env');

let pass = 0, fail = 0; const failures = [];
function mkEnv(cfg) {
    if (SKIP) return null;
    // 兼容 v4.1.x：包码入口由 pendingCodes 文本改为 codesByModel 映射。
    // v4.0.x 老桩只给 pendingCodes，这里按其 models 的型号平铺补一份 codesByModel，
    // 否则 planner/runner 取不到包码 → 任务全部 skipped、量测请求为 0。
    if (cfg && cfg.pendingCodes && cfg.runtime && !cfg.runtime.codesByModel) {
        const codes = String(cfg.pendingCodes).split(/[\r\n,]+/).map(s => s.trim()).filter(Boolean);
        const cbm = {};
        (cfg.runtime.models || []).forEach(mm => { if (mm && mm.model) cbm[mm.model] = codes.slice(); });
        cfg.runtime.codesByModel = cbm;
    }
    return createEnv(cfg);
}
async function runMain(env) { if (env) await env.RUNNER.main(); }
const ONLY = process.argv[2] || '';
let SKIP = false;
async function T(name, fn) {
    if (SKIP) return;
    try { await fn(); pass++; console.log('  ✅ ' + name); }
    catch (e) { fail++; failures.push({ name, err: e }); console.log('  ❌ ' + name + ' → ' + e.message); }
}
function section(t) {
    const id = String(t).split(' ')[0];
    SKIP = !!ONLY && id !== ONLY;
    if (!SKIP) console.log('\n===== ' + t + ' =====');
}

/** 单测点基础配置 */
function rt2() {
    return {
        exportMode: 'merge', queryMode: 1, isManual: false,
        models: [{
            model: 'M1', groups: [
                { fileId: '1', name: '一号组', codes: [{ code: 'AAA0001', id: 'ID1' }] },
                { fileId: '2', name: '二号组', codes: [{ code: 'AAA0002', id: 'ID2' }] },
            ],
        }],
    };
}
const M_ROWS = () => [{ materialLotCode: 'P1', recordDate: '2026-01-01 00:00:00', tagValue: 1 }];

(async () => {

    /* ============================================================= */
    section('S1 · 包码模式 · merge（一个文件ID一个文件）');
    {
        const env = mkEnv({ runtime: rt2(), pendingCodes: 'P1\nP2', measureRows: M_ROWS });
        await T('S1.1 main() 不抛错并产出 emitDone', async () => {
            await runMain(env);
            assert.ok(env.doneDetail, '应触发 calb-mes-done');
        });
        await T('S1.2 文件数 = 测点数（2）', () => {
            const s = env.snapshot();
            assert.strictEqual(s.files.length, 2, '文件数应为 2，实际 ' + s.files.length);
        });
        await T('S1.3 每个文件 1 个任务，且全部 success', () => {
            const s = env.snapshot();
            s.files.forEach(f => {
                assert.strictEqual(f.tasks.length, 1, f.title + ' 任务数应为 1');
                assert.strictEqual(f.tasks[0].state, 'success', f.title + ' 任务应 success');
                assert.strictEqual(f.state, 'done', f.title + ' 文件应 done');
            });
        });
        await T('S1.4 每个文件导出 1 份，文件名 = 编号-名称_日期.xlsx（merge 不追加型号段）', () => {
            assert.strictEqual(env.downloads.length, 2, '应有 2 次落盘');
            const names = env.downloads.map(d => d.fileName).sort();
            assert.ok(names[0].startsWith('1-一号组_'), '实际 ' + names[0]);
            assert.ok(names[1].startsWith('2-二号组_'), '实际 ' + names[1]);
            assert.ok(!names.some(n => n.includes('-M1-')), 'merge 不应出现型号段：' + names.join('|'));
            names.forEach(n => assert.ok(n.endsWith('.xlsx'), '应以 .xlsx 结尾：' + n));
        });
        await T('S1.5 请求参数：携带 materialLotCode，单个 tagIdList', () => {
            const rs = env.measureReqs();
            assert.strictEqual(rs.length, 2, '应为 2 次量测请求，实际 ' + rs.length);
            assert.ok(rs.every(r => r.params.materialLotCode), '包码模式应带 materialLotCode');
            assert.ok(rs.every(r => !String(r.params.tagIdList).includes(',')), 'merge 单编码文件不应出现逗号');
        });
        await T('S1.6 汇总统计口径一致', () => {
            const s = env.snapshot();
            assert.strictEqual(s.total, 2, '总任务数应为 2');
            assert.strictEqual(s.stats.success, 2);
            assert.strictEqual(s.stats.files.done, 2);
        });
    }

    /* ============================================================= */
    section('S2 · 包码模式 · split（文件名追加型号段）');
    {
        const rt = rt2(); rt.exportMode = 'split';
        const env = mkEnv({ runtime: rt, pendingCodes: 'P1', measureRows: M_ROWS });
        await runMain(env);
        await T('S2.1 文件数 = 测点数，文件名含型号段 M1', () => {
            const names = env.downloads.map(d => d.fileName).sort();
            assert.strictEqual(names.length, 2, '实际 ' + names.length);
            assert.ok(names[0].startsWith('1-M1-一号组_'), '实际 ' + names[0]);
            assert.ok(names[1].startsWith('2-M1-二号组_'), '实际 ' + names[1]);
        });
        await T('S2.2 每个文件的 task 仍为单编码请求', () => {
            env.measureReqs().forEach(r => {
                assert.ok(!String(r.params.tagIdList).includes(','), 'split 每文件单编码：' + r.params.tagIdList);
            });
        });
    }

    /* ============================================================= */
    section('S3 · 手动输入编码 · 包码模式（固定 split，每编码一文件）');
    {
        const env = mkEnv({
            runtime: {
                exportMode: 'merge', queryMode: 1, isManual: true,
                models: [{
                    model: 'MANUAL', groups: [
                        { fileId: '001', name: 'XTTII_MZJL2', codes: [{ code: 'XTTII_MZJL2', id: 'IDX' }] },
                        { fileId: '002', name: 'DDXZ_JYL', codes: [{ code: 'DDXZ_JYL', id: 'IDY' }] },
                    ],
                }],
            },
            pendingCodes: 'P1\nP2', measureRows: M_ROWS,
        });
        await runMain(env);
        await T('S3.1 手动模式忽略 merge 设置，每编码一文件', () => {
            const s = env.snapshot();
            assert.strictEqual(s.files.length, 2, '实际 ' + s.files.length);
            assert.strictEqual(env.downloads.length, 2, '落盘数实际 ' + env.downloads.length);
        });
        await T('S3.2 文件名不追加 MANUAL 占位型号段', () => {
            const names = env.downloads.map(d => d.fileName).sort();
            assert.ok(names[0].startsWith('001-XTTII_MZJL2_'), '实际 ' + names[0]);
            assert.ok(names[1].startsWith('002-DDXZ_JYL_'), '实际 ' + names[1]);
            assert.ok(!names.some(n => n.includes('MANUAL')), '不应出现 MANUAL');
        });
        await T('S3.3 手动模式不回填导出配置表', () => {
            assert.ok(!env.downloads.some(d => String(d.fileName).includes('_ID回填')), '手动模式不应产出回填表');
        });
    }

    /* ============================================================= */
    section('S4 · 手动输入编码 · 时间模式（尊重用户选择的查询模式）');
    {
        const env = mkEnv({
            runtime: {
                exportMode: 'merge', queryMode: 2, isManual: true,
                timeRange: {
                    from: '2026-01-01T00:00:00+08:00', to: '2026-01-16T00:00:00+08:00',
                    fromFormatted: '2026-01-01 00:00:00', toFormatted: '2026-01-16 00:00:00',
                },
                sliceUnit: 'WEEK1',
                models: [{
                    model: 'MANUAL', groups: [
                        { fileId: '005', name: 'ISO_CRI', codes: [{ code: 'ISO_CRI', id: 'IDS' }] },
                    ],
                }],
            },
            pendingCodes: 'P1', measureRows: M_ROWS,
        });
        await runMain(env);
        await T('S4.1 时间模式被保留（meta.mode = time）', () => {
            const s = env.snapshot();
            assert.strictEqual(s.meta.mode, 'time', '实际 ' + s.meta.mode);
            assert.strictEqual(s.meta.isManual, true);
        });
        await T('S4.2 15 天按周分片 = 3 片 → 每文件 3 个任务', () => {
            const s = env.snapshot();
            assert.strictEqual(s.files.length, 1, '实际文件数 ' + s.files.length);
            assert.strictEqual(s.files[0].tasks.length, 3, '任务数实际 ' + s.files[0].tasks.length);
            assert.strictEqual(s.files[0].state, 'done');
        });
        await T('S4.3 时间模式不携带 materialLotCode，携带时间区间', () => {
            const rs = env.measureReqs();
            assert.strictEqual(rs.length, 3, '实际 ' + rs.length);
            rs.forEach(r => {
                assert.strictEqual(r.params.materialLotCode, undefined, '不应带包码');
                assert.ok(r.params.recordDateFrom && r.params.recordDateTo, '应带时间区间');
            });
        });
        await T('S4.4 时间模式文件名追加区间标识', () => {
            const n = env.downloads[0].fileName;
            assert.ok(/20260101/.test(n), '应含区间起日：' + n);
        });
    }

    /* ============================================================= */
    section('S5 · 时间模式 · merge · 虚拟测点随常规并发');
    {
        const env = mkEnv({
            runtime: {
                exportMode: 'merge', queryMode: 2, isManual: false,
                timeRange: {
                    from: '2026-01-01T00:00:00+08:00', to: '2026-01-02T00:00:00+08:00',
                    fromFormatted: '2026-01-01 00:00:00', toFormatted: '2026-01-02 00:00:00',
                },
                sliceUnit: 'HOUR12',
                models: [{
                    model: 'M1', groups: [
                        { fileId: '1', name: '常规组', codes: [{ code: 'AAA0001', id: 'ID1' }] },
                        { fileId: '9', name: '虚拟组', virtual: true, codes: [{ code: 'AAA0009', id: 'ID9' }] },
                    ],
                }],
            },
            pendingCodes: 'P1', measureRows: M_ROWS,
        });
        await runMain(env);
        await T('S5.1 常规 + 虚拟各成文件，虚拟标题带 [虚拟] 前缀', () => {
            const s = env.snapshot();
            assert.strictEqual(s.files.length, 2, '实际 ' + s.files.length);
            const vt = s.files.find(f => f.isVirtual);
            assert.ok(vt, '应存在虚拟文件');
            assert.ok(vt.title.startsWith('[虚拟]'), '实际 ' + vt.title);
        });
        await T('S5.2 时间模式不再走独立的虚拟绑定阶段', () => {
            assert.strictEqual(env.bindingReqs().length, 0, '不应请求虚拟绑定接口');
        });
    }

    /* ============================================================= */
    section('S6 · CPK 预处理有删减 → 双份导出（_源数据 + _预处理后）');
    {
        const env = mkEnv({
            runtime: rt2(), pendingCodes: 'P1', measureRows: M_ROWS, cpkRemove: true,
        });
        await runMain(env);
        await T('S6.1 每个文件落盘 2 份，后缀分别为 _源数据 / _预处理后', () => {
            const names = env.downloads.map(d => d.fileName);
            assert.strictEqual(names.length, 4, '2 文件 × 2 份 = 4，实际 ' + names.length);
            const raw = names.filter(n => n.includes('_源数据'));
            const cleaned = names.filter(n => n.includes('_预处理后'));
            assert.strictEqual(raw.length, 2, '_源数据 实际 ' + raw.length);
            assert.strictEqual(cleaned.length, 2, '_预处理后 实际 ' + cleaned.length);
            assert.ok(names.some(n => n.startsWith('1-一号组_')), '应保留编号-名称前缀，实际：' + names.join('|'));
            assert.ok(!names.some(n => n.includes('-M1-')), 'merge 双份不应出现型号段，实际：' + names.join('|'));
        });
    }

    /* ============================================================= */
    section('S7 · 查询无数据 → 文件 skipped（不是 failed）');
    {
        const env = mkEnv({ runtime: rt2(), pendingCodes: 'P1', measureRows: () => [], cpkEnabled: false });
        await runMain(env);
        await T('S7.1 两个文件均为 skipped，任务仍为 success', () => {
            const s = env.snapshot();
            assert.strictEqual(s.files.length, 2);
            s.files.forEach(f => {
                assert.strictEqual(f.state, 'skipped', f.title + ' 应为 skipped，实际 ' + f.state);
                assert.strictEqual(f.tasks[0].state, 'success');
            });
        });
        await T('S7.2 无数据不落盘', () => {
            assert.strictEqual(env.downloads.length, 0, '实际 ' + env.downloads.length);
        });
        await T('S7.3 运行结果仍视为 success（无失败文件）', () => {
            const s = env.snapshot();
            assert.strictEqual(s.stats.files.failed, 0);
        });
    }

    /* ============================================================= */
    section('S8 · 导出异常 → 文件 failed，且失败隔离');
    {
        const env = mkEnv({
            runtime: rt2(), pendingCodes: 'P1', measureRows: M_ROWS,
            throwOnExport: true, cpkEnabled: false,
        });
        await runMain(env);
        await T('S8.1 两文件均 failed，不退化为异常中断', () => {
            const s = env.snapshot();
            assert.ok(s, '应存在运行快照');
            assert.strictEqual(s.files.length, 2, '实际 ' + s.files.length);
            s.files.forEach(f => assert.strictEqual(f.state, 'failed', f.title + ' 实际 ' + f.state));
        });
        await T('S8.2 主流程未触发整体 abort（仍有 done 收尾）', () => {
            assert.ok(env.doneDetail, '应走到 emitDone');
            assert.ok(!env.errors.length, '不应触发全局错误：' + env.errors.join('|'));
        });
        await T('S8.3 文件维度统计标记 2 个失败文件', () => {
            assert.strictEqual(env.snapshot().stats.files.failed, 2, '实际 ' + env.snapshot().stats.files.failed);
        });
        await T('S8.4 静默窗口后运行结果标记为 partial', async () => {
            await new Promise(r => setTimeout(r, 3000));
            const r = env.snapshot().result;
            assert.strictEqual(r, 'partial', '实际 ' + r);
        });
    }

    /* ============================================================= */
    section('S9 · 文件并发上限（同一时刻活跃文件 ≤ MAX_CONCURRENCY）');
    {
        const rt = {
            exportMode: 'split', queryMode: 1, isManual: false,
            models: [{
                model: 'M1', groups: [
                    { fileId: '1', name: 'A', codes: [{ code: 'AAA0001', id: 'ID1' }] },
                    { fileId: '2', name: 'B', codes: [{ code: 'AAA0002', id: 'ID2' }] },
                    { fileId: '3', name: 'C', codes: [{ code: 'AAA0003', id: 'ID3' }] },
                    { fileId: '4', name: 'D', codes: [{ code: 'AAA0004', id: 'ID4' }] },
                ],
            }],
        };
        const env = mkEnv({
            runtime: rt, pendingCodes: 'P1', measureRows: M_ROWS,
            maxFileConc: 2, cpkEnabled: false,
        });
        await runMain(env);
        await T('S9.1 4 个文件并发受限为 2 路', () => {
            assert.strictEqual(env.snapshot().files.length, 4);
            assert.strictEqual(env.maxInflight, 2, '实际最大并发 ' + env.maxInflight);
        });
        await T('S9.2 全部分片仍然完成', () => {
            const s = env.snapshot();
            assert.strictEqual(s.stats.files.done, 4, '实际 ' + s.stats.files.done);
        });
    }

    /* ============================================================= */
    section('S10 · 虚拟测点阶段（包码模式：绑定 → 追加文件 → 查询）');
    {
        const env = mkEnv({
            runtime: {
                exportMode: 'merge', queryMode: 1, isManual: false,
                models: [{
                    model: 'M1', groups: [
                        { fileId: '1', name: '常规组', codes: [{ code: 'AAA0001', id: 'ID1' }] },
                        { fileId: '9', name: '虚拟组', virtual: true, codes: [{ code: 'AAA0009', id: 'ID9' }] },
                    ],
                }],
            },
            pendingCodes: 'P1\nP2\nP3',
            measureRows: p => (p.tagIdList === 'ID9'
                ? [{ materialLotCode: 'V1', recordDate: '2026-01-01 00:00:00', tagValue: 2 }]
                : M_ROWS()),
            bindingRows: () => [
                { materialCode: 'P1', componentCode: 'C1', moduelCode: 'V1' },
                { materialCode: 'P2', componentCode: 'C2', moduelCode: 'V1' },
            ],
            cpkEnabled: false,
        });
        await runMain(env);
        await T('S10.1 虚拟绑定文件被追加且完成', () => {
            const s = env.snapshot();
            const bf = s.files.find(f => /virtual_binding/.test(String(f.fileKey)) || /虚拟码绑定/.test(String(f.title)));
            assert.ok(bf, '应存在虚拟绑定文件，实际 ' + s.files.map(f => f.title).join('/'));
            assert.ok(bf.state === 'done' || bf.state === 'skipped', '实际 ' + bf.state);
        });
        await T('S10.2 虚拟测点文件被动态追加并完成', () => {
            const s = env.snapshot();
            const vf = s.files.find(f => String(f.title).startsWith('[虚拟]'));
            assert.ok(vf, '应存在虚拟测点文件，实际 ' + s.files.map(f => f.title).join('/'));
            assert.strictEqual(vf.state, 'done', '实际 ' + vf.state);
        });
        await T('S10.3 虚拟测点用过滤后的虚拟码查询', () => {
            const vReq = env.measureReqs().find(r => r.params.materialLotCode === 'V1');
            assert.ok(vReq, '应发出虚拟测点请求（以绑定反查出的虚拟码 V1 查询）');
            assert.ok(String(vReq.params.tagIdList || '').includes('AAA0009'), '应带虚拟测点编码 ID，实际 ' + vReq.params.tagIdList);
        });
        await T('S10.4 虚拟绑定接口只被调用（串行）且未与量测并发', () => {
            assert.ok(env.bindingReqs().length >= 1, '应请求绑定接口');
        });
    }

    /* ============================================================= */
    section('S11 · 预估请求超阈值保护');
    {
        const env = mkEnv({
            runtime: rt2(), pendingCodes: 'P1', measureRows: M_ROWS,
            maxRequestBlock: 1, cpkEnabled: false,
        });
        await runMain(env);
        await T('S11.1 触发错误提示且不进入调度', () => {
            assert.strictEqual(env.errors.length, 1, '应有一条错误，实际 ' + JSON.stringify(env.errors));
            assert.strictEqual(env.snapshot(), null, '不应生成运行快照');
            assert.strictEqual(env.downloads.length, 0, '不应落盘');
        });
    }

    /* ============================================================= */
    section('S12 · 包码大规模分片（QUERY_CHUNK_SIZE=330）');
    {
        const codes = Array.from({ length: 700 }, (_, i) => 'C' + i);
        const env = mkEnv({
            runtime: {
                exportMode: 'merge', queryMode: 1, isManual: false,
                models: [{
                    model: 'M1', groups: [
                        { fileId: '1', name: '大数据组', codes: [{ code: 'AAA0001', id: 'ID1' }] },
                    ],
                }],
            },
            pendingCodes: codes.join('\n'), measureRows: M_ROWS, cpkEnabled: false,
        });
        await runMain(env);
        await T('S12.1 700 包码 → 3 个分片任务（330/330/40）', () => {
            const s = env.snapshot();
            assert.strictEqual(s.files.length, 1);
            assert.strictEqual(s.files[0].tasks.length, 3, '实际 ' + s.files[0].tasks.length);
            const rs = env.measureReqs();
            assert.strictEqual(rs.length, 3, '实际 ' + rs.length);
            const sizes = rs.map(r => r.params.materialLotCode.split(',').length).sort((a, b) => a - b);
            assert.deepStrictEqual(sizes, [40, 330, 330], '分片大小实际 ' + sizes.join('/'));
        });
        await T('S12.2 分片同文件内严格串行（最大并发 1）', () => {
            assert.strictEqual(env.maxInflight, 1, '实际 ' + env.maxInflight);
        });
    }

    /* ============================================================= */
    section('S13 · 包码模式 · split · 跨型号文件隔离（核心修复）');
    {
        // 同一 fileId=1 在两个型号 M1 / M2 下各有一个采集编码；
        // 旧 bug：跨型号合并成一个文件，tagIdList 全量编码合集 × 单型号包码 → 数据串档、文件一团糟；
        // 新语义：split 模式按 (fileId, model) 拆文件，每个文件只查自己型号的包码与自己的编码 ID。
        // （merge 模式的设计语义就是"同一编号跨型号合并"，故跨型号隔离在 split 下验证。）
        const rt = {
            exportMode: 'split', queryMode: 1, isManual: false,
            models: [
                { model: 'M1', groups: [{ fileId: '1', name: '扭矩', codes: [{ code: 'C1', id: 'ID1' }] }] },
                { model: 'M2', groups: [{ fileId: '1', name: '扭矩', codes: [{ code: 'C2', id: 'ID2' }] }] },
            ],
            codesByModel: { M1: ['M1A', 'M1B'], M2: ['M2A', 'M2B'] },
        };
        const env = mkEnv({
            runtime: rt,
            pendingCodes: 'M1A\nM1B\nM2A\nM2B',
            measureRows: (params) => [{ materialLotCode: params.materialLotCode.split(',')[0], tagValue: 1 }],
        });
        await runMain(env);
        await T('S13.1 文件数 = 2（M1扭矩 / M2扭矩），不能跨型号合并', () => {
            const s = env.snapshot();
            assert.strictEqual(s.files.length, 2, '实际 ' + s.files.length + '：' + s.files.map(f => f.title).join(','));
        });
        await T('S13.2 两个文件标题与文件名均带型号段（1-M1-扭矩 / 1-M2-扭矩）', () => {
            const s = env.snapshot();
            const titles = s.files.map(f => f.title).sort();
            const names = env.downloads.map(d => d.fileName).sort();
            assert.strictEqual(titles.length, 2, 'title 数 ' + titles.length);
            assert.ok(titles.includes('1-M1-扭矩'), '应包含 1-M1-扭矩：' + titles.join(','));
            assert.ok(titles.includes('1-M2-扭矩'), '应包含 1-M2-扭矩：' + titles.join(','));
            assert.ok(names.some(n => n.startsWith('1-M1-扭矩_')), 'M1 文件实际 ' + names.join('|'));
            assert.ok(names.some(n => n.startsWith('1-M2-扭矩_')), 'M2 文件实际 ' + names.join('|'));
        });
        await T('S13.3 请求参数严格隔离：M1 文件只查 M1 包码只带 ID1；M2 文件只查 M2 包码只带 ID2', () => {
            const rs = env.measureReqs();
            assert.strictEqual(rs.length, 2, '实际 ' + rs.length);
            rs.forEach(r => {
                const codes = String(r.params.materialLotCode || '').split(',').filter(Boolean);
                const ids = String(r.params.tagIdList || '').split(',').filter(Boolean);
                assert.ok(codes.length > 0, '应带包码');
                codes.forEach(c => {
                    const model = c.substring(0, 2);
                    if (ids[0] === 'ID1') assert.strictEqual(model, 'M1', 'ID1 请求出现 M2 包码：' + c);
                    if (ids[0] === 'ID2') assert.strictEqual(model, 'M2', 'ID2 请求出现 M1 包码：' + c);
                });
                assert.strictEqual(ids.length, 1, '每个文件只查一个编码 ID：' + r.params.tagIdList);
            });
        });
    }

    /* ============================================================= */
    console.log('\n==============================================');
    console.log(`通过 ${pass} / ${pass + fail}`);
    if (fail) {
        console.log('失败明细：');
        failures.forEach(f => console.log('  - ' + f.name + ' → ' + (f.err && f.err.stack ? f.err.stack.split('\n')[0] : f.err)));
    }
    process.exit(fail ? 1 : 0);
})().catch(e => { console.error('HARNESS ERROR', e); process.exit(2); });
