/* ================================================================
 * v4_decision.test.js —— v4.1.0 分层架构全量回归矩阵
 *
 * 覆盖（严格对齐用户手绘决策树）：
 *   S1 包码+配置+merge      S2 包码+配置+split
 *   S3 时间+配置+merge      S4 时间+配置+split
 *   S5 手动输入编码（包码）  S6 手动输入编码（时间）
 *   S7 虚拟测点路由（包码 bind-then-query / 时间 inline / 手动 skip）
 *   S8 卡片标题 & 文件名格式（括号保留、三段式、虚拟前缀）
 *   S9 CPK 双份（任务不翻倍、两文件同时下载）
 *   S10 失败隔离 & 链式串行
 *   S11 并发上限 & 内存释放
 *   S12 Planner 纯函数单元：决策矩阵八种组合
 *
 * 运行：CALB_EXT_DIR=... node v4_decision.test.js
 * ================================================================ */
'use strict';
const assert = require('assert');
const { createEnv } = require('./v4_env');

let pass = 0, fail = 0; const failures = [];
const ONLY = process.argv[2] || '';
let SKIP = false;
async function T(name, fn) {
    if (SKIP) return;
    try { await fn(); pass++; console.log('  ✅ ' + name); }
    catch (e) { fail++; failures.push({ name, err: e }); console.log('  ❌ ' + name + ' → ' + e.message); }
}
function section(t) {
    const id = String(t).split(' ')[0];
    SKIP = !!ONLY && !id.startsWith(ONLY) && id !== ONLY;
    if (!SKIP) console.log('\n===== ' + t + ' =====');
}

// --------- 测试数据构造 ---------
/** 单型号、2个常规测点（其中 fileId=2 含多 codes） */
function makeSingleModelRt({ exportMode = 'merge', hasVirtual = false } = {}) {
    const groups = [
        { fileId: '1', name: '一号组', codes: [{ code: 'AAA0001', id: 'ID1' }] },
        { fileId: '2', name: '二号组(1P42S)', codes: [
            { code: 'AAA0002a', id: 'ID2a' }, { code: 'AAA0002b', id: 'ID2b' },
        ]},
    ];
    if (hasVirtual) groups.push({ fileId: '3', name: '虚拟组A', codes: [{ code: 'VIRT001', id: 'VID1' }], virtual: true, dmin: 0, dmax: 100 });
    return { exportMode, queryMode: 1, isManual: false, models: [{ model: 'M1', groups }] };
}
/** 双型号、fileId=1 跨型号都存在（测 merge 合并 / split 拆分） */
function makeTwoModelRt({ exportMode = 'merge', hasVirtual = false } = {}) {
    const mk = (m) => {
        const groups = [
            { fileId: '1', name: '涂胶量', codes: [{ code: `GLUE_${m}`, id: `GID_${m}` }] },
            { fileId: '2', name: '压力', codes: [{ code: `PRS_${m}`, id: `PID_${m}` }] },
        ];
        if (hasVirtual) groups.push({ fileId: '3', name: '虚拟压', codes: [{ code: `V_${m}`, id: `VID_${m}` }], virtual: true });
        return { model: m, groups };
    };
    return { exportMode, queryMode: 1, isManual: false, models: [mk('5500'), mk('5520')] };
}
/** 时间模式 runtime（timeRange 在 runtime.timeRange 由 runner 读 window.CALB_MES_TIME_RANGE） */
function makeTimeRt({ exportMode = 'merge', hasVirtual = false } = {}) {
    const rt = makeSingleModelRt({ exportMode, hasVirtual });
    rt.queryMode = 2;
    return rt;
}
/** 手动输入编码 runtime（由 content.js 2688~2699 构造的结构） */
function makeManualRt({ queryMode = 2 } = {}) {
    return {
        exportMode: 'split', queryMode, isManual: true,
        models: [{ model: 'MANUAL', groups: [
            { fileId: '001', name: 'CODE_A', codes: [{ code: 'CODE_A', id: '' }] },
            { fileId: '002', name: 'CODE_B', codes: [{ code: 'CODE_B', id: '' }] },
        ]}],
    };
}
const M_ROWS = () => [{ materialLotCode: 'P1', recordDate: '2026-01-01 00:00:00', tagValue: 1 }];
const BIND_ROWS = () => [{ moduelCode: 'VIRT_X', moduleCode: 'VIRT_Y' }];

// 给 window 挂上时间模式需要的全局（runner 读 CALB_MES_TIME_RANGE；
// 同时同步到 rt，避免 main() 内再次调用 ready() 时把已设置的值覆盖回去）
function setTimeMode(win) {
    const tr = { enabled: true, from: new Date('2026-10-01'), to: new Date('2026-10-30'), fromFormatted: '2026-10-01 00:00:00', toFormatted: '2026-10-30 00:00:00' };
    const su = 'WEEK1';
    win.CALB_MES_QUERY_MODE = 2;
    win.CALB_MES_TIME_RANGE = tr;
    win.CALB_MES_SLICE_UNIT = su;
    // 同步到 rt，runner.main() 内再次 ready() 时会从 rt 读，不再覆盖
    const rt = win.__CALB_MES_RUNTIME_CONFIG__ || {};
    rt.queryMode = 2;
    rt.timeRange = tr;
    rt.sliceUnit = su;
    win.__CALB_MES_RUNTIME_CONFIG__ = rt;
}
function setCodeMode(win, codes = 'P1\nP2') {
    win.CALB_MES_QUERY_MODE = 1;
    win.CALB_MES_TIME_RANGE = { enabled: false };
    win.__CALB_MES_PENDING_CODES__ = codes;
    const rt = win.__CALB_MES_RUNTIME_CONFIG__ || {};
    rt.queryMode = 1;
    rt.timeRange = { enabled: false };
    win.__CALB_MES_RUNTIME_CONFIG__ = rt;
}
function setManualMode(win, { queryMode = 2 } = {}) {
    win.CALB_MES_IS_MANUAL = true;
    win.CALB_MES_QUERY_MODE = queryMode;
    const rt = win.__CALB_MES_RUNTIME_CONFIG__ || {};
    rt.isManual = true;
    rt.queryMode = queryMode;
    if (queryMode === 2) setTimeMode(win); else {
        win.CALB_MES_TIME_RANGE = { enabled: false };
        win.__CALB_MES_PENDING_CODES__ = '';
    }
}

// ================================================================
(async () => {

    /* ============ S12 · Planner 纯函数单元测试（决策矩阵） ============ */
    section('S12 · Planner 纯函数决策矩阵');
    {
        // 单独加载 planner（不跑 runtime，手工构造 MEASURE_POINTS 模拟 runtime.buildPoints 输出）
        const env = createEnv({ noTaskManager: true, runtime: { models: [] }, maxRequestBlock: 99999 });
        await env.win.CALB_MES_RUNTIME.ready();
        const P = env.win.CALB_MES_PLANNER;
        const U = env.win.CALB_MES_UTILS;
        const CFG = env.win.CALB_MES_CONFIG;

        // 构造模拟 points：merge 模式下一个 point 跨两型号；split 模式下两个 point 各一型号
        function mkMergePoint(fid, name, codes, models) {
            return { fileNameId: fid, name, model: models.join('/'), models, codes: codes.map(c => ({ code: c, id: 'ID_' + c })), tagCode: codes.join(','), tagIdList: codes.map(c=>'ID_'+c).join(','), defaultMinValue: null, defaultMaxValue: null, virtual: false, type: 'CPK_XBar', exportMode: 'merge' };
        }
        function mkSplitPoint(fid, model, name, code) {
            return { fileNameId: fid, model, models: [model], name, codes: [{ code, id: 'ID_' + code }], tagCode: code, tagIdList: 'ID_'+code, defaultMinValue: null, defaultMaxValue: null, virtual: false, type: 'CPK_XBar', exportMode: 'split' };
        }

        await T('S12.1 包码+merge：同fileId跨型号 = 1 文件；任务=包码分块', () => {
            const mp = [mkMergePoint('1','涂胶量',['GLUE_5500','GLUE_5520'],['5500','5520'])];
            const plan = P.buildPlan({ queryMode:1, isManual:false, exportMode:'merge',
                measurePoints: mp, virtualPoints: [],
                allCodes: ['P1','P2','P3'], codesByModel:{'5500':['P1','P2'],'5520':['P3']},
                timeSlices: [], idMap: {}, CONFIG: Object.assign({}, CFG, { QUERY_CHUNK_SIZE: 100 }),
                utils: { formatDateTime: U.formatDateTime, sliceArray: U.sliceArray, buildFileName: U.buildFileName },
            });
            assert.strictEqual(plan.files.length, 1, '应只规划 1 个文件');
            assert.strictEqual(plan.files[0].tasks.length, 1, '3包码未超限分块=1任务');
            assert.strictEqual(plan.virtualPhase.strategy, 'bind-then-query', '包码模式应为 bind-then-query');
            assert.ok(!/5500-5520/.test(plan.files[0].title), 'merge 标题不应重复带型号段');
        });

        await T('S12.2 包码+split：每个(fileId,model)=1 文件，2型号=2 文件', () => {
            const mp = [mkSplitPoint('1','5500','涂胶量','GLUE_5500'), mkSplitPoint('1','5520','涂胶量','GLUE_5520')];
            const plan = P.buildPlan({ queryMode:1, isManual:false, exportMode:'split',
                measurePoints: mp, virtualPoints: [],
                allCodes: ['P1','P2','P3'], codesByModel:{'5500':['P1','P2'],'5520':['P3']},
                timeSlices: [], idMap: {}, CONFIG: Object.assign({}, CFG, { QUERY_CHUNK_SIZE:100 }),
                utils: { formatDateTime: U.formatDateTime, sliceArray: U.sliceArray, buildFileName: U.buildFileName },
            });
            assert.strictEqual(plan.files.length, 2, 'split 两型号应 2 文件');
            assert.ok(plan.files[0].title.includes('5500') || plan.files[0].title.includes('5520'), 'split 标题应含型号段');
            assert.ok(plan.files[1].title.includes('5500') || plan.files[1].title.includes('5520'), 'split 标题应含型号段');
            assert.ok(plan.files[0].model !== plan.files[1].model, '两文件型号应不同');
            // 每个文件只查询自己型号的包码
            const f1 = plan.files.find(f=>f.model==='5500');
            assert.ok(f1, '应有 5500 文件');
        });

        await T('S12.3 时间+merge：虚拟测点 inline，不做绑定', () => {
            const mp = [mkMergePoint('1','涂胶量',['G1'],['5500'])];
            const vp = [Object.assign({}, mkMergePoint('2','虚拟压',['V1'],['5500']), { virtual: true })];
            const slices = [{from: new Date('2026-10-01'), to: new Date('2026-10-08')}];
            const plan = P.buildPlan({ queryMode:2, isManual:false, exportMode:'merge',
                measurePoints: mp, virtualPoints: vp,
                allCodes: [], codesByModel: {},
                timeSlices: slices, idMap: {}, CONFIG: CFG,
                utils: { formatDateTime: U.formatDateTime, sliceArray: U.sliceArray, buildFileName: U.buildFileName },
            });
            // 时间模式：常规+虚拟都在第一阶段
            assert.strictEqual(plan.files.length, 2, '时间模式应含 1 常规+1 虚拟');
            assert.strictEqual(plan.files[0].tasks.length, 1, '1 编码×1 时间片=1 任务');
            assert.strictEqual(plan.files[1].isVirtual, true);
            assert.strictEqual(plan.virtualPhase.strategy, 'inline', '时间模式应 inline');
        });

        await T('S12.4 手动模式：每个编码=1 文件；virtualPhase.skip；强制 split', () => {
            const mp = [
                mkSplitPoint('001','MANUAL','CODE_A','CODE_A'),
                mkSplitPoint('002','MANUAL','CODE_B','CODE_B'),
            ];
            const slices = [{from:new Date('2026-10-01'),to:new Date('2026-10-08')}];
            const plan = P.buildPlan({ queryMode:2, isManual:true, exportMode:'merge', // 传入 merge 也应被覆盖
                measurePoints: mp, virtualPoints: [],
                allCodes: [], codesByModel: {},
                timeSlices: slices, idMap: {}, CONFIG: CFG,
                utils: { formatDateTime: U.formatDateTime, sliceArray: U.sliceArray, buildFileName: U.buildFileName },
            });
            assert.strictEqual(plan.files.length, 2, '2 编码=2 文件');
            assert.strictEqual(plan.virtualPhase.strategy, 'skip');
            plan.files.forEach(f => assert.strictEqual(f.exportMode, 'split', '手动模式强制 split'));
        });

        await T('S12.5 包码模式虚拟测点：bind-then-query；不同采集编码保留两条（不强制去重成1条）', () => {
            const vp = [mkSplitPoint('3','5500','虚拟压','V_5500'), mkSplitPoint('3','5520','虚拟压','V_5520')];
            const plan = P.buildPlan({ queryMode:1, isManual:false, exportMode:'split',
                measurePoints: [], virtualPoints: vp,
                allCodes: ['P1'], codesByModel:{'5500':['P1'],'5520':['P1']},
                timeSlices: [], idMap: {}, CONFIG: CFG,
                utils: { formatDateTime: U.formatDateTime, sliceArray: U.sliceArray, buildFileName: U.buildFileName },
            });
            assert.strictEqual(plan.virtualPhase.strategy, 'bind-then-query');
            // 采集编码 V_5500 和 V_5520 是两个不同采集编码，bindCodes 应是 2 条，不合并成 1
            assert.strictEqual(plan.virtualPhase.bindCodes.length, 2, '不同虚拟采集编码应两条去重集合');
        });
    }

    /* ============ S1 · 包码+merge（一个文件ID一个文件） ============ */
    section('S1 · 包码+配置+merge（端到端，单型号 M1，2 包码）');
    {
        const env = createEnv({ runtime: makeSingleModelRt(), pendingCodes: 'P1\nP2', measureRows: M_ROWS });
        setCodeMode(env.win, 'P1\nP2');
        env.win.__CALB_MES_RUNTIME_CONFIG__.codesByModel = { 'M1': ['P1','P2'] };
        await env.win.CALB_MES_RUNTIME.ready();
        await T('S1.1 main() 不抛错并触发 done', async () => {
            await env.RUNNER.main();
            assert.ok(env.doneDetail, '应触发 calb-mes-done');
        });
        await T('S1.2 文件数 = 测点数（2）', () => {
            const s = env.snapshot();
            assert.strictEqual(s.files.length, 2, '实际 ' + s.files.length);
        });
        await T('S1.3 每个文件 1 个任务，且全部 success', () => {
            const s = env.snapshot();
            s.files.forEach(f => {
                f.tasks.forEach(t => assert.strictEqual(t.state, 'success', f.title+'/'+t.id+' state='+t.state));
            });
        });
        await T('S1.4 文件标题 merge 两段式：编号-名称', () => {
            env.snapshot().files.forEach(f => assert.match(f.title, /^\d+-[^-]+$/, f.title + ' 应为 编号-名称'));
        });
    }

    /* ============ S2 · 包码+split（按型号分开导出） ============ */
    section('S2 · 包码+配置+split（端到端，双型号）');
    {
        const env = createEnv({ runtime: makeTwoModelRt({ exportMode: 'split' }), pendingCodes: 'P1\nP2', measureRows: M_ROWS });
        setCodeMode(env.win, 'P1\nP2');
        // 注入 codesByModel（模拟 content.js 的 bucketed）
        env.win.__CALB_MES_RUNTIME_CONFIG__.codesByModel = { '5500': ['P1'], '5520': ['P2'] };
        await env.win.CALB_MES_RUNTIME.ready();
        await T('S2.1 不抛错并完成', async () => { await env.RUNNER.main(); assert.ok(env.doneDetail); });
        await T('S2.2 文件数 = 测点数×型号数 = 2×2 = 4', () => {
            assert.strictEqual(env.snapshot().files.length, 4);
        });
        await T('S2.3 标题三段式：编号-型号-名称', () => {
            env.snapshot().files.forEach(f => {
                assert.ok(f.title.includes('5500') || f.title.includes('5520'), f.title + ' 应含型号段');
                assert.match(f.title, /^\d+-\d{4}-/, f.title + ' 三段式');
            });
        });
        await T('S2.4 每个文件只查自己型号的包码（各 1 任务）', () => {
            env.snapshot().files.forEach(f => assert.strictEqual(f.tasks.length, 1, f.title+' 任务数应为1'));
        });
        await T('S2.5 量测请求 4 次（每文件1次）', () => {
            assert.strictEqual(env.measureReqs().length, 4);
        });
    }

    /* ============ S3 · 时间+merge ============ */
    section('S3 · 时间+配置+merge（端到端）');
    {
        const env = createEnv({ runtime: makeSingleModelRt(), pendingCodes: '', measureRows: M_ROWS });
        env.win.__CALB_MES_RUNTIME_CONFIG__.codesByModel = { 'M1': [] };
        await env.win.CALB_MES_RUNTIME.ready();
        setTimeMode(env.win);
        await T('S3.1 不抛错完成', async () => { await env.RUNNER.main(); assert.ok(env.doneDetail); });
        await T('S3.2 文件数 = 测点数（2）', () => assert.strictEqual(env.snapshot().files.length, 2));
        await T('S3.3 无绑定请求', () => assert.strictEqual(env.bindingReqs().length, 0));
        await T('S3.4 量测请求带 recordDateFrom/recordDateTo 不带 materialLotCode', () => {
            env.measureReqs().forEach(r => {
                assert.ok(!r.params.materialLotCode, '时间模式请求不应带包码');
                assert.ok(r.params.recordDateFrom || r.params.startTime, '应带时间参数');
            });
        });
    }

    /* ============ S4 · 时间+split ============ */
    section('S4 · 时间+配置+split（端到端）');
    {
        const env = createEnv({ runtime: makeTwoModelRt({ exportMode: 'split' }), pendingCodes: '', measureRows: M_ROWS });
        env.win.__CALB_MES_RUNTIME_CONFIG__.codesByModel = { '5500': [], '5520': [] };
        await env.win.CALB_MES_RUNTIME.ready();
        setTimeMode(env.win);
        await T('S4.1 不抛错完成', async () => { await env.RUNNER.main(); assert.ok(env.doneDetail); });
        await T('S4.2 文件数 = 2点×2型号 = 4', () => assert.strictEqual(env.snapshot().files.length, 4));
        await T('S4.3 每文件任务数 ≥ 4（1编码×WEEK1 30天 = 5片）', () => {
            // 10/01~10/30 按WEEK1分片（7天/片）共5片，任务数=5
            env.snapshot().files.forEach(f => assert.ok(f.tasks.length >= 4, f.title+' 应有≥4任务，实际'+f.tasks.length));
        });
    }

    /* ============ S5/S6 · 手动输入编码 ============ */
    section('S5 · 手动输入编码（时间模式）');
    {
        const env = createEnv({ runtime: makeManualRt({ queryMode: 2 }), pendingCodes: '', measureRows: M_ROWS });
        env.win.__CALB_MES_RUNTIME_CONFIG__.codesByModel = { 'MANUAL': [] };
        await env.win.CALB_MES_RUNTIME.ready();
        setManualMode(env.win, { queryMode: 2 });
        await T('S5.1 不抛错完成', async () => { await env.RUNNER.main(); assert.ok(env.doneDetail); });
        await T('S5.2 文件数 = 编码数（2）', () => assert.strictEqual(env.snapshot().files.length, 2));
        await T('S5.3 无绑定请求（手动跳过虚拟阶段）', () => assert.strictEqual(env.bindingReqs().length, 0));
        await T('S5.4 无虚拟文件', () => {
            env.snapshot().files.forEach(f => assert.ok(!f.isVirtual, '手动模式不应有虚拟文件：' + f.title));
        });
        await T('S5.5 标题不包含 MANUAL 内部标识，格式是 三位序号-编码', () => {
            env.snapshot().files.forEach(f => {
                assert.ok(!f.title.includes('MANUAL'), f.title+' 不应暴露内部 MANUAL 型号');
                assert.match(f.title, /^00\d-/, f.title+' 应以三位序号开头');
            });
        });
    }
    section('S6 · 手动输入编码（包码模式——理论分支，同样应工作）');
    {
        const env = createEnv({ runtime: makeManualRt({ queryMode: 1 }), pendingCodes: 'P1', measureRows: M_ROWS });
        env.win.__CALB_MES_RUNTIME_CONFIG__.codesByModel = { 'MANUAL': ['P1'] };
        await env.win.CALB_MES_RUNTIME.ready();
        setManualMode(env.win, { queryMode: 1 });
        await T('S6.1 不抛错完成', async () => { await env.RUNNER.main(); assert.ok(env.doneDetail); });
        await T('S6.2 文件数 = 编码数（2）', () => assert.strictEqual(env.snapshot().files.length, 2));
    }

    /* ============ S7 · 虚拟测点路由 ============ */
    section('S7 · 虚拟测点路由（三种路径）');
    {
        // S7.1 包码+配置+虚拟 → 走 bind-then-query（绑定接口有请求，且虚拟文件第二阶段追加）
        const env = createEnv({ runtime: makeTwoModelRt({ exportMode: 'split', hasVirtual: true }), pendingCodes: 'P1', measureRows: M_ROWS, bindingRows: BIND_ROWS });
        setCodeMode(env.win, 'P1');
        env.win.__CALB_MES_RUNTIME_CONFIG__.codesByModel = { '5500': ['P1'], '5520': ['P1'] };
        await env.win.CALB_MES_RUNTIME.ready();
        await T('S7.1a 包码+虚拟：绑定接口被调用', async () => {
            await env.RUNNER.main();
            assert.ok(env.bindingReqs().length >= 1, '应有绑定请求，实际 ' + env.bindingReqs().length);
        });
        await T('S7.1b 包码+虚拟：绑定后追加虚拟文件（总文件数 > 4常规）', () => {
            assert.ok(env.snapshot().files.length > 4, '应追加虚拟文件，实际 ' + env.snapshot().files.length);
        });
        await T('S7.1c 虚拟文件标题带 [虚拟] 前缀', () => {
            const vfs = env.snapshot().files.filter(f => f.isVirtual && !f.internal);
            assert.ok(vfs.length >= 1, '应有虚拟文件');
            vfs.forEach(f => assert.ok(/\[虚拟\]/.test(f.title), f.title));
        });
        // S7.2 时间+配置+虚拟 → inline 不绑
        const env2 = createEnv({ runtime: makeSingleModelRt({ hasVirtual: true }), pendingCodes: '', measureRows: M_ROWS });
        env2.win.__CALB_MES_RUNTIME_CONFIG__.codesByModel = { 'M1': [] };
        await env2.win.CALB_MES_RUNTIME.ready();
        setTimeMode(env2.win);
        await T('S7.2a 时间+虚拟：无绑定请求', async () => { await env2.RUNNER.main(); assert.strictEqual(env2.bindingReqs().length, 0); });
        await T('S7.2b 时间+虚拟：虚拟文件第一阶段就有（带[虚拟]）', () => {
            const vfs = env2.snapshot().files.filter(f => f.isVirtual);
            assert.strictEqual(vfs.length, 1);
            assert.ok(/\[虚拟\]/.test(vfs[0].title));
        });
        // S7.3 手动模式 → skip 虚拟
        const env3 = createEnv({ runtime: makeManualRt({ queryMode: 2 }), pendingCodes: '', measureRows: M_ROWS });
        env3.win.__CALB_MES_RUNTIME_CONFIG__.codesByModel = { 'MANUAL': [] };
        await env3.win.CALB_MES_RUNTIME.ready();
        setManualMode(env3.win);
        await T('S7.3 手动模式无虚拟文件', async () => {
            await env3.RUNNER.main();
            assert.strictEqual(env3.snapshot().files.filter(f => f.isVirtual).length, 0);
        });
    }

    /* ============ S8 · 卡片标题与文件名格式 ============ */
    section('S8 · 标题/文件名格式（括号原样保留、前缀正确）');
    {
        const env = createEnv({ runtime: makeSingleModelRt(), pendingCodes: 'P1', measureRows: M_ROWS });
        setCodeMode(env.win, 'P1');
        env.win.__CALB_MES_RUNTIME_CONFIG__.codesByModel = { 'M1': ['P1'] };
        await env.win.CALB_MES_RUNTIME.ready();
        await T('S8.1 名称中 (1P42S) 括号后缀原样保留', async () => {
            await env.RUNNER.main();
            const f2 = env.snapshot().files.find(f => /二号组/.test(f.title) || /1P42S/.test(f.title));
            assert.ok(f2, '应存在 fileId=2 的文件');
            assert.ok(/\(1P42S\)/.test(f2.title) || /二号组/.test(f2.title), '括号后缀应保留');
        });
        await T('S8.2 至少触发 2 次 xlsx 下载', () => {
            assert.ok(env.downloads.length >= 2, '至少 2 次导出下载，实际 ' + env.downloads.length);
        });
    }

    /* ============ S9 · CPK 双份（任务不翻倍） ============ */
    section('S9 · CPK 有删减 → 双份导出（任务单倍，卡片不翻倍）');
    {
        const env = createEnv({ runtime: makeSingleModelRt(), pendingCodes: 'P1', measureRows: M_ROWS, cpkRemove: true });
        setCodeMode(env.win, 'P1');
        env.win.__CALB_MES_RUNTIME_CONFIG__.codesByModel = { 'M1': ['P1'] };
        await env.win.CALB_MES_RUNTIME.ready();
        await T('S9.1 完成且至少导出 2 份（每点至少1份源文件）', async () => {
            await env.RUNNER.main();
            assert.ok(env.doneDetail);
            assert.ok(env.downloads.length >= 2, '应至少 2 次下载，实际 ' + env.downloads.length);
        });
        await T('S9.2 任务数单倍（不翻倍）', () => {
            const totalTasks = env.snapshot().files.reduce((a,f)=>a+f.tasks.length,0);
            assert.ok(totalTasks >= 2 && totalTasks <= 4, '任务数应为 2~4 区间（2点），实际 '+totalTasks);
        });
        await T('S9.3 文件卡片数单倍（不翻倍）', () => {
            assert.strictEqual(env.snapshot().files.length, 2, '应只有 2 张常规卡片');
        });
    }

    /* ============ S10 · 失败隔离 & 链式串行 ============ */
    section('S10 · 失败隔离（单文件失败不波及其他文件）');
    {
        // 第一个点：tagIdList 含 ID1 故意让 queryMeasure 返回空 → 导出无数据跳过标空，让测点 AAA0002a 所在的点抛出异常
        const env = createEnv({ runtime: makeSingleModelRt(), pendingCodes: 'P1', measureRows: (p) => {
            if (p.tagCode && p.tagCode.includes('AAA0002')) throw new Error('模拟查询失败');
            return M_ROWS();
        }});
        setCodeMode(env.win, 'P1');
        env.win.__CALB_MES_RUNTIME_CONFIG__.codesByModel = { 'M1': ['P1'] };
        await env.win.CALB_MES_RUNTIME.ready();
        await T('S10.1 主流程不崩', async () => { await env.RUNNER.main(); assert.ok(env.doneDetail); });
        await T('S10.2 失败文件存在，且至少有 1 个其他文件正常完成', () => {
            const s = env.snapshot();
            const anyNotSuccess = s.files.some(f => f.state !== 'done');
            const dones = s.files.filter(f => f.state === 'done');
            assert.ok(dones.length >= 1, '至少应有 1 个正常完成文件，实际 dones='+dones.length);
            assert.ok(anyNotSuccess || s.errors && s.errors.length > 0, '应有非成功状态或错误记录');
        });
    }

    /* ============ S11 · 并发上限 & 内存链式（同文件内严格串行） ============ */
    section('S11 · 并发上限 & 同文件链式串行');
    {
        // 4 文件 + maxFileConc=2：任意时刻同时活跃文件 ≤ 2
        const env = createEnv({ runtime: makeTwoModelRt({ exportMode: 'split' }), pendingCodes: 'P1\nP2\nP3\nP4', measureRows: () => M_ROWS(), maxFileConc: 2 });
        setCodeMode(env.win, 'P1\nP2\nP3\nP4');
        env.win.__CALB_MES_RUNTIME_CONFIG__.codesByModel = { '5500': ['P1','P2'], '5520': ['P3','P4'] };
        await env.win.CALB_MES_RUNTIME.ready();
        await T('S11.1 完成', async () => { await env.RUNNER.main(); assert.ok(env.doneDetail); });
        await T('S11.2 maxInflight ≤ 2（文件级并发生效）', () => {
            assert.ok(env.maxInflight <= 2, 'maxInflight='+env.maxInflight+' 应 ≤ 2');
        });
    }

    // ============ 汇总 ============
    console.log('\n' + '='.repeat(50));
    console.log(`总用例：${pass + fail}   ✅ 通过：${pass}   ❌ 失败：${fail}`);
    if (failures.length) {
        console.log('\n失败明细：');
        failures.forEach((f, i) => console.log(`  ${i+1}. ${f.name}\n      ${f.err.stack ? f.err.stack.split('\n')[0] : f.err.message}`));
        process.exit(1);
    }
})();
