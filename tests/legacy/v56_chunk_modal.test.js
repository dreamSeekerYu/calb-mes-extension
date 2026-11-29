/* ================================================================
 * v56_chunk_modal.test.js —— v5.6.0 分片/抽样 与 弹窗信息 回归
 * 运行：CALB_EXT_DIR=<ext> node v56_chunk_modal.test.js [sectionId]
 *
 * 覆盖（对应本轮改动 + 用户反馈的两处缺陷）：
 *   C1 采集项分片大小（queryChunk，步长 110）→ 任务分片数
 *   C2 虚拟码绑定分片大小（virtualChunk，步长 20）
 *   C3 虚拟码随机抽样比例（sampleRatio，1/N）
 *   C4 totalEstimate 预估公式（抽样后再分片）
 *   M1 弹窗 head 副标题：包码模式（模式名 + 包码条数）
 *   M2 弹窗 head 副标题：追加任务后（回归：模式判定 + 信息不丢失）
 *   M3 弹窗 head 副标题：完成态
 * ================================================================ */
'use strict';
const assert = require('assert');
const { createEnv } = require('./v56_env');

let pass = 0, fail = 0; const failures = [];
let SKIP = false; const ONLY = process.argv[2] || '';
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
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** 生成 N 个包码 */
function genCodes(n, prefix) {
    const out = [];
    for (let i = 0; i < n; i++) out.push((prefix || 'C') + String(i + 1).padStart(5, '0'));
    return out;
}

/**
 * 构造单型号单/多分组包码模式 runtime
 * @param {string[]} codes 包码
 * @param {number} groupCount 分组数
 * @param {boolean} withVirtual 是否含虚拟分组
 */
function rtPack(codes, groupCount, withVirtual) {
    const groups = [];
    for (let i = 0; i < (groupCount || 1); i++) {
        groups.push({ fileId: String(i + 1), name: `采集项${i + 1}`, codes: [] });
    }
    if (withVirtual) {
        // 虚拟测点分组需自带「虚拟采集编码」清单，runner 才认为需要跑绑定阶段
        groups.push({ fileId: '99', name: '虚拟采集项', virtual: true, codes: [{ code: 'VCOL1', id: 'VID1' }] });
    }
    return {
        exportMode: 'merge', queryMode: 1, isManual: false,
        models: [{ model: 'M1', groups }],
        codesByModel: { M1: codes.slice() },
    };
}

const M_ROWS = () => [{ materialLotCode: 'P1', recordDate: '2026-01-01 00:00:00', tagValue: 1, tagCode: 'TC1' }];

(async () => {

    /* ============================================================= */
    section('C1 · 采集项分片大小 queryChunk');
    {
        const codes = genCodes(1100);
        const env = createEnv({
            apiConfig: { queryChunk: 330, virtualChunk: 20, sampleRatio: 8 },
            runtime: rtPack(codes, 1, false),
            pendingCodes: codes.join('\n'),
            measureRows: M_ROWS,
        });
        await T('C1.1 1100 包码 / 330 → 4 个分片任务', async () => {
            await env.RUNNER.main();
            const s = env.snapshot();
            assert.strictEqual(s.files.length, 1, '应有 1 个文件，实际 ' + s.files.length);
            assert.strictEqual(s.files[0].tasks.length, 4, '分片数应为 4，实际 ' + s.files[0].tasks.length);
        });
        await T('C1.2 每个分片最多 330 条包码（末片剩余）', () => {
            const reqs = env.measureReqs();
            const sizes = reqs.map(r => String(r.params.materialLotCode || '').split(',').filter(Boolean).length);
            assert.ok(sizes.every(n => n <= 330), '单分片包码数应 ≤330，实际 ' + JSON.stringify(sizes));
            assert.strictEqual(sizes.reduce((a, b) => a + b, 0), 1100, '分片合计应 =1100');
        });
    }
    {
        const codes = genCodes(1100);
        const env = createEnv({
            apiConfig: { queryChunk: 110, virtualChunk: 20, sampleRatio: 8 },
            runtime: rtPack(codes, 1, false),
            pendingCodes: codes.join('\n'),
            measureRows: M_ROWS,
        });
        await T('C1.3 1100 包码 / 110 → 10 个分片任务', async () => {
            await env.RUNNER.main();
            const s = env.snapshot();
            assert.strictEqual(s.files[0].tasks.length, 10, '分片数应为 10，实际 ' + s.files[0].tasks.length);
        });
    }

    /* ============================================================= */
    section('C2 · 虚拟码绑定分片大小 virtualChunk');
    {
        const codes = genCodes(400);
        const env = createEnv({
            apiConfig: { queryChunk: 330, virtualChunk: 20, sampleRatio: 1 },
            runtime: rtPack(codes, 1, true),
            pendingCodes: codes.join('\n'),
            measureRows: M_ROWS,
            bindingRows: () => [{ materialLotCode: 'P1', virtualCode: 'V1' }],
        });
        await T('C2.1 400 包码 / 抽样 1/1 / 分片 20 → 20 个绑定批次', async () => {
            await env.RUNNER.main();
            const reqs = env.bindingReqs();
            // 绑定请求按 20 条一批：400/20 = 20
            assert.strictEqual(reqs.length, 20, '绑定批次数应为 20，实际 ' + reqs.length);
        });
    }
    {
        const codes = genCodes(400);
        const env = createEnv({
            apiConfig: { queryChunk: 330, virtualChunk: 40, sampleRatio: 1 },
            runtime: rtPack(codes, 1, true),
            pendingCodes: codes.join('\n'),
            measureRows: M_ROWS,
            bindingRows: () => [{ materialLotCode: 'P1', virtualCode: 'V1' }],
        });
        await T('C2.2 virtualChunk=40 → 400/40 = 10 个绑定批次', async () => {
            await env.RUNNER.main();
            assert.strictEqual(env.bindingReqs().length, 10, '绑定批次数应为 10，实际 ' + env.bindingReqs().length);
        });
    }

    /* ============================================================= */
    section('C3 · 虚拟码随机抽样比例 sampleRatio');
    {
        const codes = genCodes(800);
        const env = createEnv({
            apiConfig: { queryChunk: 330, virtualChunk: 20, sampleRatio: 8 },
            runtime: rtPack(codes, 1, true),
            pendingCodes: codes.join('\n'),
            measureRows: M_ROWS,
            bindingRows: () => [{ materialLotCode: 'P1', virtualCode: 'V1' }],
        });
        await T('C3.1 800 包码 / 抽样 1/8 → 100 条参与绑定 / 分片 20 → 5 批次', async () => {
            const plan = env.PLANNER.buildPlan({
                queryMode: 1, isManual: false, exportMode: 'merge',
                measurePoints: env.win.CALB_MES_MEASURE_POINTS,
                virtualPoints: env.win.CALB_MES_VIRTUAL_POINTS,
                allCodes: codes, codesByModel: { M1: codes }, timeSlices: [], idMap: {},
                CONFIG: env.CONFIG, utils: env.UTILS,
            });
            assert.strictEqual(plan.virtualPhase.strategy, 'bind-then-query');
            const bg = plan.virtualPhase.bindGroups;
            const totalBindCodes = bg.reduce((a, g) => a + g.codes.length, 0);
            // 抽样在 runner 阶段做，planner 层 bindGroups 保留全量包码，这里只校验策略与分组
            assert.strictEqual(totalBindCodes, 800, 'planner 层 bindGroups 应为全量包码 800，实际 ' + totalBindCodes);
            const est = plan.totalEstimate;
            const expMeasure = Math.ceil(800 / 330);              // 3
            const expBindBatches = Math.ceil(Math.ceil(800 / 8) / 20); // ceil(100/20)=5
            assert.strictEqual(est, expMeasure + expBindBatches, `totalEstimate 应=常规分片(${expMeasure})+绑定批次(${expBindBatches})，实际 ${est}`);
        });
    }

    /* ============================================================= */
    section('C4 · totalEstimate 预估公式（抽样后再分片）');
    {
        const codes = genCodes(1100);
        const env = createEnv({
            apiConfig: { queryChunk: 330, virtualChunk: 20, sampleRatio: 8 },
            runtime: rtPack(codes, 1, true),
            pendingCodes: codes.join('\n'),
            measureRows: M_ROWS,
            bindingRows: () => [{ materialLotCode: 'P1', virtualCode: 'V1' }],
        });
        await T('C4.1 常规 4 分片 + 绑定 ceil(ceil(1100/8)/20)=7 → 11', async () => {
            const plan = env.PLANNER.buildPlan({
                queryMode: 1, isManual: false, exportMode: 'merge',
                measurePoints: env.win.CALB_MES_MEASURE_POINTS,
                virtualPoints: env.win.CALB_MES_VIRTUAL_POINTS,
                allCodes: codes, codesByModel: { M1: codes }, timeSlices: [], idMap: {},
                CONFIG: env.CONFIG, utils: env.UTILS,
            });
            const expBind = Math.ceil(Math.ceil(1100 / 8) / 20); // 7
            assert.strictEqual(plan.totalEstimate, 4 + expBind, `应=${4 + expBind}，实际 ${plan.totalEstimate}`);
        });
    }

    /* ============================================================= */
    section('M1 · 弹窗信息：包码模式');
    {
        const codes = genCodes(300);
        const env = createEnv({
            apiConfig: { queryChunk: 330, virtualChunk: 20, sampleRatio: 8 },
            runtime: rtPack(codes, 1, false),
            pendingCodes: codes.join('\n'),
            measureRows: M_ROWS,
        });
        let run = null;
        await T('M1.0 跑完整流程并等待弹窗挂载', async () => {
            await env.RUNNER.main();
            await sleep(200); // 等 taskModal waitShadow 挂载
            run = env.snapshot();
            assert.ok(run, '应拿到 run 快照');
            assert.ok(env.MODAL, '弹窗模块应就绪');
        });
        await T('M1.1 onPlan 后副标题含「电池包条码+采集项」与「包码：N 条」', () => {
            env.MODAL.onPlan({ run });
            const sub = env.subText();
            assert.ok(/电池包条码\+采集项/.test(sub), '应含模式名，实际：' + JSON.stringify(sub));
            assert.ok(/包码：300 条/.test(sub), '应含包码条数，实际：' + JSON.stringify(sub));
            assert.ok(!/时间区间/.test(sub), '不应出现时间区间，实际：' + JSON.stringify(sub));
        });
        await T('M1.2 统计栏「总请求」= 1 个文件 1 分片', () => {
            const st = env.stats();
            assert.strictEqual(st.total, '1', '总请求应为 1，实际 ' + st.total);
        });
    }

    /* ============================================================= */
    section('M2 · 弹窗信息：追加任务后（回归修复点）');
    {
        const codes = genCodes(300);
        const env = createEnv({
            apiConfig: { queryChunk: 330, virtualChunk: 20, sampleRatio: 8 },
            runtime: rtPack(codes, 1, false),
            pendingCodes: codes.join('\n'),
            measureRows: M_ROWS,
        });
        let run = null;
        await T('M2.0 跑流程 + 触发截图（置 screenshotDownloaded）', async () => {
            await env.RUNNER.main();
            await sleep(200);
            run = env.snapshot();
            env.MODAL.onPlan({ run });
            // setRunResult 会置 screenshotDownloaded=true（决定 onAppendTasks 是否重写副标题）
            env.MODAL.setRunResult({ startedAt: run.startedAt || Date.now() - 3000, finishedAt: Date.now(), durationMs: 3000, durationText: '3s' });
            await sleep(50);
        });
        await T('M2.1 追加后副标题仍为「电池包条码+采集项」，且保留「包码：300 条」', () => {
            env.MODAL.onAppendTasks({});
            const sub = env.subText();
            assert.ok(!/时间区间/.test(sub), '模式被误判为时间区间：' + JSON.stringify(sub));
            assert.ok(/电池包条码\+采集项/.test(sub), '应含正确模式名，实际：' + JSON.stringify(sub));
            assert.ok(/包码：300 条/.test(sub), '应保留包码条数，实际：' + JSON.stringify(sub));
            assert.ok(/追加新任务/.test(sub), '应含「追加新任务」提示，实际：' + JSON.stringify(sub));
        });
    }

    /* ============================================================= */
    section('M3 · 弹窗信息：完成态');
    {
        const codes = genCodes(300);
        const env = createEnv({
            apiConfig: { queryChunk: 330, virtualChunk: 20, sampleRatio: 8 },
            runtime: rtPack(codes, 1, false),
            pendingCodes: codes.join('\n'),
            measureRows: M_ROWS,
        });
        let run = null;
        await T('M3.0 准备', async () => {
            await env.RUNNER.main();
            await sleep(200);
            run = env.snapshot();
            env.MODAL.onPlan({ run });
        });
        await T('M3.1 onDone 全部成功 → 「✅ 全部完成」', () => {
            env.MODAL.onDone({ run, ok: true });
            const sub = env.subText();
            assert.ok(/全部完成/.test(sub), '应显示全部完成，实际：' + JSON.stringify(sub));
        });
    }

    /* ============================================================= */
    console.log(`\n${'='.repeat(52)}`);
    console.log(`结果：${pass} 通过 / ${fail} 失败`);
    if (failures.length) {
        console.log('\n失败明细：');
        failures.forEach(f => console.log(`  · ${f.name}\n    ${f.err.stack.split('\n').slice(0, 3).join('\n    ')}`));
    }
    console.log('='.repeat(52));
    process.exit(fail ? 1 : 0);
})();
