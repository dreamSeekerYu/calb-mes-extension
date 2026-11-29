/* ================================================================
 * v4_split_cpk.test.js —— 用户截图复现：时间区间 + split + CPK 开启 + 同一测点多编码
 * 回归点（v4.1.0 新规则）：
 *   1. split 模式下严格「一个采集编码 = 一个导出文件」，同一 fileId 多 codes
 *      必须按 code 拆成独立文件卡片，保证同一型号下所有文件格子数完全一致
 *      （= 时间片数），不会出现"某个文件 7×8=56 格其他 8 格"的不对称排布；
 *   2. CPK 预处理有删减 → 每个文件各导出双份（_源数据 + _预处理后），
 *      共用同一套请求队列，请求数 = 文件数 × 时间片数（单倍），不会因为 CPK 翻倍；
 *   3. 每个量测请求只携带一个 tagId，不把多编码合并在一次请求里。
 * 运行：node v4_split_cpk.test.js
 * ================================================================ */
'use strict';
const assert = require('assert');
const { createEnv } = require('./v4_env');

let pass = 0, fail = 0; const failures = [];
async function T(name, fn) {
    try { await fn(); pass++; console.log('  ✅ ' + name); }
    catch (e) { fail++; failures.push({ name, err: e }); console.log('  ❌ ' + name + ' → ' + e.message); }
}

/** 构造用户场景：时间区间（24 小时）+ split + CPK 开启
 *  2 号 fileId（单个模组涂胶量 1P42S）有 2 个采集编码；
 *  3 号 fileId（单个模组涂胶量 1P50S）有 2 个采集编码；
 *  9 号 fileId（入箱后长度过压力）1 个采集编码；
 *  共 5 个采集编码 → split 模式应拆成 5 张文件卡片，每张 2 时间片 = 2 格。 */
function userSceneRt() {
    return {
        exportMode: 'split', queryMode: 2, isManual: false,
        timeRange: {
            from: '2026-10-27T00:52:00+08:00', to: '2026-10-28T00:52:00+08:00',
            fromFormatted: '2026-10-27 00:52:00', toFormatted: '2026-10-28 00:52:00',
        },
        sliceUnit: 'HOUR12', // 24 小时 = 2 片
        models: [{
            model: '5500',
            groups: [
                {
                    fileId: '2', name: '单个模组涂胶量(1P42S)',
                    codes: [
                        { code: 'C2_P42S', id: 'ID_P42S_1' },
                        { code: 'C2_P42S_2', id: 'ID_P42S_2' },
                    ],
                },
                {
                    fileId: '3', name: '单个模组涂胶量(1P50S)',
                    codes: [
                        { code: 'C3_P50S_1', id: 'ID_P50S_1' },
                        { code: 'C3_P50S_2', id: 'ID_P50S_2' },
                    ],
                },
                {
                    fileId: '9', name: '入箱后长度过压力',
                    codes: [{ code: 'C9_1', id: 'ID9_1' }],
                },
            ],
        }],
    };
}

const MEASURE_ROWS = () => [{
    materialLotCode: 'P1', recordDate: '2026-10-27 01:00:00', tagValue: 1.23,
    tagCalculateResult: 'OK', minimumValue: 0, maximalValue: 10, tagDescription: '测点',
}];

console.log('===== S13 · 用户截图复现：时间区间+split+CPK+多编码（按code拆单文件） =====');
(async () => {
    const env = createEnv({
        runtime: userSceneRt(),
        pendingCodes: '',
        measureRows: MEASURE_ROWS,
        cpkEnabled: true,
        cpkRemove: true, // 触发 CPK 双份导出
    });
    await env.RUNNER.main();

    const snap = env.snapshot();

    // 5 个采集编码 → 5 张卡片
    await T('S13.1 文件数 = 采集编码数 = 5（按 code 拆分，不按 fileId 合并）', () => {
        assert.strictEqual(snap.files.length, 5, '应为 5 个文件卡片（2+2+1 code），实际 ' + snap.files.length);
    });

    await T('S13.2 每张卡片标题正确：含 1P42S / 1P50S / 过压力，且标题两两不同', () => {
        const titles = snap.files.map(f => f.title);
        const p42 = titles.filter(t => t.includes('1P42S'));
        const p50 = titles.filter(t => t.includes('1P50S'));
        const prs = titles.filter(t => t.includes('入箱后长度'));
        assert.strictEqual(p42.length, 2, '1P42S 应拆成 2 张卡片，实际 ' + p42.length);
        assert.strictEqual(p50.length, 2, '1P50S 应拆成 2 张卡片，实际 ' + p50.length);
        assert.strictEqual(prs.length, 1, '过压力应 1 张卡片，实际 ' + prs.length);
        assert.strictEqual(new Set(titles).size, titles.length, '卡片标题出现重复：' + titles.join(' | '));
    });

    await T('S13.3 每文件任务数 = 时间片数 = 2（所有文件格子数一致，不再出现 4/2 混用）', () => {
        const bad = snap.files.filter(f => f.tasks.length !== 2);
        assert.strictEqual(bad.length, 0,
            '所有文件任务数都应为 2，不一致的有：' + bad.map(f=>`${f.title}(${f.tasks.length})`).join(', '));
        assert.strictEqual(snap.total, 5 * 2, '总任务数应为 10（5×2），实际 ' + snap.total);
    });

    await T('S13.4 量测接口请求数 = 总任务数 = 10（单倍，不是 20）', () => {
        assert.strictEqual(env.measureReqs().length, 10, '请求数应等于任务数 10，实际 ' + env.measureReqs().length);
    });

    await T('S13.5 CPK 删减触发双份导出：5 个文件 × 2 份 = 10 次数据落盘（+ CPK 汇总）', () => {
        const dataDownloads = env.downloads.filter(d => !String(d.fileName).startsWith('CPK_汇总'));
        assert.strictEqual(dataDownloads.length, 10, '应有 10 份数据文件（5×2），实际 ' + dataDownloads.length);
    });

    await T('S13.6 每个数据文件各落盘一份 _源数据 + 一份 _预处理后（各 5 份）', () => {
        const data = env.downloads.filter(d => !String(d.fileName).startsWith('CPK_汇总'));
        const src = data.filter(d => d.fileName.includes('_源数据'));
        const cln = data.filter(d => d.fileName.includes('_预处理后'));
        assert.strictEqual(src.length, 5, '_源数据 应为 5 份，实际 ' + src.length);
        assert.strictEqual(cln.length, 5, '_预处理后 应为 5 份，实际 ' + cln.length);
    });

    await T('S13.7 _源数据 与 _预处理后 的文件基础名一一对应（同一数据源）', () => {
        const data = env.downloads.filter(d => !String(d.fileName).startsWith('CPK_汇总'));
        const base = (n) => n.replace(/_源数据/, '').replace(/_预处理后/, '').replace(/_\d{8}_\d{6}(-\d+)?\.xlsx$/, '');
        const srcSet = new Set(data.filter(d=>d.fileName.includes('_源数据')).map(d => base(d.fileName)));
        const clnSet = new Set(data.filter(d=>d.fileName.includes('_预处理后')).map(d => base(d.fileName)));
        assert.strictEqual(srcSet.size, 5, '_源数据 基础名应为 5 个');
        srcSet.forEach(b => assert.ok(clnSet.has(b), '_预处理后 缺少对应基础名：' + b));
    });

    await T('S13.8 每个请求的 tagIdList 只含一个 ID（按编码逐次查询）', () => {
        env.measureReqs().forEach(r => {
            const ids = String(r.params.tagIdList || '').split(',').filter(Boolean);
            assert.strictEqual(ids.length, 1, '每次请求应只查一个编码 ID，实际 ' + ids.length + '（' + r.params.tagIdList + '）');
        });
    });

    await T('S13.9 所有文件卡片均为 done 状态', () => {
        snap.files.forEach(f => {
            assert.strictEqual(f.state, 'done', f.title + ' 应为 done，实际 ' + f.state);
        });
    });

    await T('S13.10 下载文件名无浏览器重名(1)/(2)后缀（无重复下载）', () => {
        env.downloads.forEach(d => {
            assert.ok(!/\(\d+\)\.xlsx$/.test(d.fileName), '文件名不应出现浏览器自动加的 (N) 后缀：' + d.fileName);
        });
    });

    console.log('\n==============================================');
    if (fail === 0) {
        console.log(`通过 ${pass} / ${pass}`);
    } else {
        console.log(`通过 ${pass} / ${pass+fail}，失败 ${fail}`);
        failures.forEach(f => { console.log('  ✗ ' + f.name); console.log('    ' + f.err.stack); });
        process.exit(1);
    }
})();
