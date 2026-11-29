/* ================================================================
 * v4_dynamic_append.test.js —— v4.1.6 针对性测试
 *
 * 覆盖本次修复点：
 *   A. 跨轮去重根因（resetRunId 生成唯一 runId，接收端 seen 表不再跨轮误杀）
 *   B. 动态追加任务必须"实时"纳入并展示（appendFile/appendTasks 在整体完成前送达弹窗）
 *   C. 后续阶段保持（TASKOP.hold/release：虚拟测点阶段期间不自动收尾）
 *   D. hitModels 跨 world 透传（弹窗卡片只展示真实命中型号）
 *   E. 关键流程：包码 + 配置表 + 虚拟测点（bind-then-query）全链路
 *
 * 运行：node v4_dynamic_append.test.js
 * ================================================================ */
'use strict';

const path = require('path');

process.env.CALB_EXT_DIR = process.env.CALB_EXT_DIR
    || path.resolve(__dirname, '../..');

const assert = require('assert');
const { createEnv } = require('./v4_env');

let pass = 0, fail = 0; const failures = [];
async function T(name, fn) {
    try { await fn(); pass++; console.log('  ✅ ' + name); }
    catch (e) { fail++; failures.push({ name, err: e }); console.log('  ❌ ' + name + ' → ' + e.message); }
}
const wait = ms => new Promise(r => setTimeout(r, ms));
/** 跨 realm 数组比较（jsdom 的 Array 原型与 node 不同，deepStrictEqual 会误判） */
const eqArr = (a, b) => { assert.strictEqual(JSON.stringify(a), JSON.stringify(b), '实际 ' + JSON.stringify(a)); };

function mkEnv(cfg) {
    if (cfg && cfg.pendingCodes && cfg.runtime && !cfg.runtime.codesByModel) {
        const codes = String(cfg.pendingCodes).split(/[\r\n,]+/).map(s => s.trim()).filter(Boolean);
        const cbm = {};
        (cfg.runtime.models || []).forEach(mm => { if (mm && mm.model) cbm[mm.model] = codes.slice(); });
        cfg.runtime.codesByModel = cbm;
    }
    return createEnv(cfg);
}
async function runMain(env) { await env.RUNNER.main(); }

/** 挂一个"弹窗 mock"，记录 taskManager 推给弹窗的每一次通知（跨 world 的接收端行为） */
function attachModal(env) {
    const rec = {
        plan: 0, appendTasks: 0, appendFile: [], fileStatus: [],
        done: null, doneAt: null, errors: 0, doneList: [],
    };
    env.win.CALB_MES_TASK_MODAL = {
        onPlan() { rec.plan++; },
        onStatus() {},
        onAppendTasks() { rec.appendTasks++; },
        onAppendFile(d) {
            const s = env.snapshot();
            const f = s && s.files.find(x => x.id === (d && d.fileId));
            rec.appendFile.push({ at: Date.now(), fileId: d && d.fileId, title: f ? f.title : '(未找到)' });
        },
        onFileStatus(d) { rec.fileStatus.push(Object.assign({ at: Date.now() }, d)); },
        onDone(d) {
            const at = Date.now();
            rec.doneList.push({ at, runId: d && d.run && d.run.runId, aborted: !!(d && d.aborted), ok: d && d.ok });
            if (!rec.doneAt) rec.doneAt = at;
            rec.done = d;
        },
        onError(d) { rec.errors++; if (!rec.doneAt) rec.doneAt = Date.now(); rec.done = d; },
    };
    return rec;
}

const M_ROWS = () => [{ materialLotCode: 'P1', recordDate: '2026-01-01 00:00:00', tagValue: 1 }];

/** 包码 + 配置表 + 虚拟测点（单型号 merge，绑定 → 追加虚拟文件） */
function rtVirtualMerge() {
    return {
        exportMode: 'merge', queryMode: 1, isManual: false,
        models: [{
            model: 'M1', groups: [
                { fileId: '1', name: '常规组', codes: [{ code: 'AAA0001', id: 'ID1' }] },
                { fileId: '9', name: '虚拟组', virtual: true, codes: [{ code: 'AAA0009', id: 'ID9' }] },
            ],
        }],
    };
}
function virtualCfg() {
    return {
        runtime: rtVirtualMerge(),
        pendingCodes: 'P1\nP2\nP3',
        measureRows: p => (String(p.tagIdList || '').includes('AAA0009')
            ? [{ materialLotCode: 'V1', recordDate: '2026-01-01 00:00:00', tagValue: 2 }]
            : M_ROWS()),
        bindingRows: () => [
            { materialCode: 'P1', componentCode: 'C1', moduelCode: 'V1' },
            { materialCode: 'P2', componentCode: 'C2', moduelCode: 'V1' },
        ],
        cpkEnabled: false,
    };
}

(async () => {

    /* ============================================================= */
    console.log('\n===== A · 跨轮去重（resetRunId 唯一化）=====');
    const envA = mkEnv(virtualCfg());
    const recA = attachModal(envA);
    let runId1 = null, runId2 = null;

    await T('A1. resetRunId 连续两次生成不同且非空的 runId', () => {
        const OP = envA.win.CALB_MES_TASK_OP;
        OP.resetRunId(); const a = OP.currentRunId();
        OP.resetRunId(); const b = OP.currentRunId();
        assert.ok(a, 'runId 不应为空：' + a);
        assert.ok(b, 'runId 不应为空：' + b);
        assert.notStrictEqual(a, b, '两次 runId 必须不同');
        assert.ok(!/pre-plan/.test(String(a)) && !/pre-plan/.test(String(b)), 'runId 不应退化为 pre-plan');
    });

    await T('A2. 第一轮 main() 正常，且新增任务被实时推送弹窗', async () => {
        runId1 = envA.TASK.currentRunId();
        const dlPrev = envA.downloads.length;
        await runMain(envA);
        assert.ok(recA.plan >= 1, '弹窗应收到 plan');
        assert.ok(recA.appendFile.length >= 2, '应至少推送 2 次追加入队（绑定文件 + 虚拟文件），实际 ' + recA.appendFile.length);
        assert.ok(recA.appendFile.some(x => /^0-/.test(String(x.title))), '应有编号 0 的虚拟码绑定卡片，实际 ' + recA.appendFile.map(x => x.title).join(' / '));
        assert.ok(recA.appendFile.some(x => /^\[虚拟\]/.test(String(x.title))), '应有 [虚拟] 卡片，实际 ' + recA.appendFile.map(x => x.title).join(' / '));
        assert.ok(envA.downloads.length > dlPrev, '应有落盘');
    });

    await T('A3. 同一页面第二轮 main()：消息不被跨轮去重吞掉（核心修复）', async () => {
        recA.appendFile.length = 0; recA.plan = 0;
        const dlPrev = envA.downloads.length;
        await runMain(envA);
        runId2 = envA.TASK.currentRunId();
        assert.notStrictEqual(runId1, runId2, '两轮 runId 必须不同，实际 ' + runId1 + ' / ' + runId2);
        assert.ok(recA.plan >= 1, '第二轮弹窗应收到 plan（被吞则收不到）');
        assert.ok(recA.appendFile.length >= 2, '第二轮应同样推送追加入队 ≥2 次，实际 ' + recA.appendFile.length);
        assert.ok(envA.downloads.length > dlPrev, '第二轮应同样落盘');
    });

    await T('A4. 第二轮快照完整（文件全部终结，无残留任务）', () => {
        const s = envA.snapshot();
        assert.ok(s, '应存在第二轮快照');
        assert.strictEqual(s.runId, runId2, '快照 runId 应为第二轮');
        const titles = s.files.map(f => f.title);
        assert.ok(s.files.some(f => /^0-/.test(f.title)), '应含虚拟码绑定文件，实际 ' + titles.join(' / '));
        assert.ok(s.files.some(f => /^\[虚拟\]/.test(f.title)), '应含虚拟测点文件，实际 ' + titles.join(' / '));
        s.files.forEach(f => {
            assert.ok(['done', 'skipped'].indexOf(f.state) >= 0, f.title + ' 状态异常：' + f.state);
        });
        assert.strictEqual(s.stats.pending, 0, '不应有残留 pending 任务');
        assert.strictEqual(s.stats.running, 0, '不应有残留 running 任务');
    });

    /* ============================================================= */
    console.log('\n===== B · 动态追加的实时性（完成前纳入）=====');
    {
        // 使用独立干净环境（避免上一轮遗留的收尾计时器干扰时序断言）
        const env = mkEnv(virtualCfg());
        const rec = attachModal(env);
        let resolveAt = null;

        await T('B1. 所有追加入队都发生在 main() 返回之前（不是完成后补）', async () => {
            await runMain(env).then(() => { resolveAt = Date.now(); });
            assert.ok(rec.appendFile.length >= 2, '实际 ' + rec.appendFile.length);
            rec.appendFile.forEach(x => {
                assert.ok(x.at <= resolveAt, '追加事件应早于主流程结束：' + x.title);
            });
        });

        await T('B2. [虚拟] 文件在主流程结束前已入队并出现在快照里', () => {
            const s = env.snapshot();
            const vf = s.files.find(f => /^\[虚拟\]/.test(f.title));
            assert.ok(vf, '快照应含虚拟文件');
            assert.strictEqual(vf.state, 'done', '虚拟文件应 done，实际 ' + vf.state);
        });

        await T('B3. 本轮收尾发生在最后一次追加入队之后，且无上一轮遗留收尾', async () => {
            const lastAppend = rec.appendFile[rec.appendFile.length - 1].at;
            await wait(2800);   // 静默窗口 2.5s
            const curRun = env.TASK.currentRunId();
            const mine = rec.doneList.filter(x => x.runId === curRun);
            const foreign = rec.doneList.filter(x => x.runId && x.runId !== curRun);
            assert.strictEqual(foreign.length, 0, '不应收到上一轮遗留的收尾通知：' + JSON.stringify(foreign));
            assert.strictEqual(mine.length, 1, '本轮应恰好收尾一次，实际 ' + JSON.stringify(rec.doneList));
            assert.ok(mine[0].at >= lastAppend, '收尾不应早于最后一次追加');
        });
    }

    /* ============================================================= */
    console.log('\n===== C · 后续阶段保持（hold / release）=====');
    {
        const env = mkEnv({ runtime: rtVirtualMerge(), pendingCodes: 'P1', measureRows: M_ROWS, cpkEnabled: false });
        const rec = attachModal(env);
        const TK = env.TASK;

        await T('C1. hold 期间即使全部任务完结也不自动收尾', async () => {
            TK.plan({
                mode: 'code', isManual: false, cpkEnabled: false, timeRangeLabel: '-', codeCount: 1,
                files: [{ id: 'fa', fileKey: 'fa', title: 'A组', fileName: 'A组', tasks: [{ id: 't1', label: 't1' }] }],
            });
            TK.hold('虚拟测点阶段');
            assert.strictEqual(TK.isHeld(), true, '应处于 held');
            TK.start('t1');
            TK.succeed('t1', { rows: 1 });
            TK.fileDone('fa');
            await wait(2800);
            assert.strictEqual(rec.doneAt, null, 'held 期间不应触发收尾');
        });

        await T('C2. release 后重新评估并正常收尾', async () => {
            TK.release();
            assert.strictEqual(TK.isHeld(), false, '应已释放');
            await wait(2800);
            assert.ok(rec.doneAt, 'release 后应触发收尾');
            assert.strictEqual(rec.errors, 0, '不应有错误收尾');
        });

        await T('C3. 新的一轮 plan 会自动清掉残留 held 标志', () => {
            TK.plan({ files: [{ id: 'fb', fileKey: 'fb', title: 'B组', tasks: [{ id: 't2', label: 't2' }] }] });
            assert.strictEqual(TK.isHeld(), false, 'plan 后 held 应为 false');
        });
    }

    /* ============================================================= */
    console.log('\n===== D · hitModels 跨 world 透传（只展示真实命中型号）=====');
    {
        const env = mkEnv({
            runtime: {
                exportMode: 'split', queryMode: 1, isManual: false,
                models: [
                    { model: 'M1', groups: [{ fileId: '1', name: '一号组', codes: [{ code: 'AAA0001', id: 'ID1' }] }] },
                    { model: 'M2', groups: [{ fileId: '2', name: '二号组', codes: [{ code: 'AAA0002', id: 'ID2' }] }] },
                ],
            },
            pendingCodes: 'P1',
            measureRows: p => (String(p.tagIdList || '').includes('AAA0001') ? M_ROWS() : []),
            cpkEnabled: false,
        });
        const rec = attachModal(env);
        await runMain(env);

        await T('D1. 有数据型号的文件 hitModels = [该型号]', () => {
            const s = env.snapshot();
            const f1 = s.files.find(f => /-M1-/.test(f.title));
            assert.ok(f1, '应存在 M1 文件，实际 ' + s.files.map(f => f.title).join(' / '));
            eqArr(f1.hitModels, ['M1']);
            assert.strictEqual(f1.state, 'done', '实际 ' + f1.state);
        });

        await T('D2. 无数据型号的文件被跳过的同时 hitModels 为空（不误展示型号）', () => {
            const s = env.snapshot();
            const f2 = s.files.find(f => /-M2-/.test(f.title));
            assert.ok(f2, '应存在 M2 文件');
            assert.strictEqual(f2.state, 'skipped', '实际 ' + f2.state);
            eqArr(f2.hitModels, []);
        });

        await T('D3. 弹窗收到 fileDone 时携带 hitModels', () => {
            const done = rec.fileStatus.filter(d => d && d.state === 'done' && d.extra);
            assert.ok(done.length >= 1, '应收到 done 状态通知');
            eqArr(done[0].extra.hitModels, ['M1']);
        });
    }

    /* ============================================================= */
    console.log('\n===== E · 关键流程：包码 + 配置表 + 虚拟测点（split 分型号）=====');
    {
        const env = mkEnv({
            runtime: {
                exportMode: 'split', queryMode: 1, isManual: false,
                models: [
                    {
                        model: 'M1', groups: [
                            { fileId: '1', name: '常规组', codes: [{ code: 'AAA0001', id: 'ID1' }] },
                            { fileId: '9', name: '虚拟组', virtual: true, codes: [{ code: 'AAA0009', id: 'ID9' }] },
                        ],
                    },
                    { model: 'M2', groups: [{ fileId: '2', name: '二号组', codes: [{ code: 'AAA0002', id: 'ID2' }] }] },
                ],
            },
            pendingCodes: 'P1\nP2\nP3',
            measureRows: p => (String(p.tagIdList || '').includes('AAA0009')
                ? [{ materialLotCode: 'V1', recordDate: '2026-01-01 00:00:00', tagValue: 2 }]
                : (String(p.tagIdList || '').includes('AAA0002') ? [] : M_ROWS())),
            bindingRows: () => [
                { materialCode: 'P1', componentCode: 'C1', moduelCode: 'V1' },
                { materialCode: 'P2', componentCode: 'C2', moduelCode: 'V1' },
            ],
            cpkEnabled: false,
        });
        const rec = attachModal(env);
        await runMain(env);

        await T('E1. 绑定阶段可见：编号 0 的《虚拟码绑定》卡片被追加', () => {
            const s = env.snapshot();
            const bf = s.files.find(f => /^0-/.test(f.title) && /虚拟码绑定/.test(f.title));
            assert.ok(bf, '实际 ' + s.files.map(f => f.title).join(' / '));
            assert.ok(['done', 'skipped'].indexOf(bf.state) >= 0, '实际 ' + bf.state);
            assert.ok(rec.appendFile.some(x => /^0-/.test(String(x.title))), '绑定卡片应经追加通道入队');
        });

        await T('E2. 绑定结果导出《虚拟码清单》(xlsx)', () => {
            const hit = env.downloads.find(d => /虚拟码清单/.test(String(d.fileName)));
            assert.ok(hit, '实际下载：' + env.downloads.map(d => d.fileName).join(' / '));
            assert.ok(/\.xlsx$/.test(String(hit.fileName)), '实际 ' + hit.fileName);
        });

        await T('E3. 虚拟测点文件在主阶段之后被动态追加并完成', () => {
            const s = env.snapshot();
            const vfs = s.files.filter(f => /^\[虚拟\]/.test(f.title));
            assert.ok(vfs.length >= 1, '实际 ' + s.files.map(f => f.title).join(' / '));
            vfs.forEach(f => assert.strictEqual(f.state, 'done', f.title + ' 实际 ' + f.state));
        });

        await T('E4. 虚拟测点以反查出的虚拟码查询', () => {
            const vReq = env.measureReqs().find(r => String(r.params.materialLotCode || '').includes('V1'));
            assert.ok(vReq, '应发出以虚拟码 V1 的查询');
            assert.ok(String(vReq.params.tagIdList || '').includes('AAA0009'), '实际 ' + vReq.params.tagIdList);
        });

        await T('E5. 无数据型号文件 skipped，其余全部完成、总耗时已固化', () => {
            const s = env.snapshot();
            const f2 = s.files.find(f => /-M2-/.test(f.title));
            assert.ok(f2, '应存在 M2 文件');
            assert.strictEqual(f2.state, 'skipped', '实际 ' + f2.state);
            assert.strictEqual(s.stats.pending, 0);
            assert.strictEqual(s.stats.failed, 0, '实际失败 ' + s.stats.failed);
            assert.ok(env.doneDetail, '应触发 calb-mes-done');
        });

        await T('E6. 全流程无全局错误', () => {
            assert.strictEqual(env.errors.length, 0, '实际 ' + env.errors.join(' | '));
        });
    }

    /* ============================================================= */
    console.log('\n================ 汇总 ================');
    console.log(`通过 ${pass} / ${pass + fail}`);
    if (fail) {
        console.log('失败用例：');
        failures.forEach(f => console.log('  · ' + f.name + ' → ' + f.err.message));
        process.exit(1);
    }
})();
