// 测试 split 模式下分组是否按每个采集编码（每个文件）独立建组
const vm = require('vm');
const fs = require('fs');
const path = require('path');

const extDir = path.resolve(__dirname, '../..');

const sandbox = {
    console,
    window: {
        CALB_MES_EXPORT_MODE: 'split',
    },
    setTimeout, clearTimeout, setInterval, clearInterval,
    Date, Math, JSON, Object, Array, Number, String, Boolean,
    Promise, Error, Symbol, Map, Set, RegExp,
    TASKOP: {
        _lastGroups: null,
    },
};
sandbox.global = sandbox;
vm.createContext(sandbox);

// 仅提取 buildTaskPlan 相关代码
const runnerSrc = fs.readFileSync(path.join(extDir, 'core/runner.js'), 'utf8');
// 截取需要的部分（computeHitModels / buildTaskPlan / 辅助函数）
const excerpt = runnerSrc.match(/function computeHitModels[\s\S]*?return groups;\s*\n\s*\};/);
if (!excerpt) { console.error('未找到 buildTaskPlan 段'); process.exit(1); }

// 先构造 computeHitModels & 依赖
const prep = `
const CONFIG = { VIRTUAL_CODES: [] };
const VIRTUAL_CODES = new Set(CONFIG.VIRTUAL_CODES);
function isVirtualCode(c) { return VIRTUAL_CODES.has(c); }
function makeTaskId(gid, seq) { return gid + '_' + seq; }
function computeHitModels(p, codes) {
    const models = [];
    const seen = new Set();
    (codes || []).forEach(c => {
        const m = (c && c.model) || (p && p.model);
        if (!m) return;
        const parts = String(m).split('/');
        parts.forEach(part => {
            const pm = part.trim();
            if (pm && !seen.has(pm)) { seen.add(pm); models.push(pm); }
        });
    });
    return models;
}
function fmtSlice(ts) { return (ts && ts.label) || ''; }
function sliceArray() { return []; }
function randomExtract() { return []; }
`;

vm.runInContext(prep + excerpt[0], sandbox);

// 构造 2-单个模组涂胶量，6 个采集编码（5500/5510/5520/5800/5810/A0M1W）
const measurePlan = [{
    point: {
        fileNameId: 2,
        fileName: '单个模组涂胶量',
        name: '单个模组涂胶量',
        model: '5500/5510/5520/5800/5810/A0M1W',
        codes: [
            { code: 'C5500', model: '5500' },
            { code: 'C5510', model: '5510' },
            { code: 'C5520', model: '5520' },
            { code: 'C5800', model: '5800' },
            { code: 'C5810', model: '5810' },
            { code: 'CA0M1W', model: 'A0M1W' },
        ],
        virtual: false,
    },
    codes: [
        { code: 'C5500', model: '5500' },
        { code: 'C5510', model: '5510' },
        { code: 'C5520', model: '5520' },
        { code: 'C5800', model: '5800' },
        { code: 'C5810', model: '5810' },
        { code: 'CA0M1W', model: 'A0M1W' },
    ],
}];

const timeSlices = Array.from({length: 8}, (_, i) => ({ label: '分片'+(i+1) }));

const groups = vm.runInContext(`buildTaskPlan({
    queryMode: 2,
    isManual: false,
    measurePlan: ${JSON.stringify(measurePlan)},
    timeSlices: ${JSON.stringify(timeSlices)},
    cpkEnabled: true,
    timeRangeLabel: '09:25~17:25',
    codeCount: 1334,
    vPlan: null,
    virtualPoints: [],
})`, sandbox);

console.log('=== split 模式分组数（期望：6 个独立文件，不含主 g_2 分组）===');
console.log('总分组数：', groups.length);
console.log('分组 ID 列表：', groups.map(g => g.id));
console.log();
groups.forEach(g => {
    console.log(`- [${g.id}] 标题="${g.title}" | 格数=${g.tasks.length} | 型号徽标=[${(g.hitModels||[]).join(',')}]`);
});

// 检查：不应有 g_2 主分组
const hasMainGroup = groups.some(g => g.id === 'g_2');
console.log();
console.log(hasMainGroup ? '❌ 仍然包含主分组 g_2（合并展示 bug）' : '✅ 主分组 g_2 已正确 bypass，只保留各型号独立子分组');
const allSubGroups = groups.filter(g => g.id.startsWith('gs_2_'));
console.log(allSubGroups.length === 6 ? '✅ 6 个采集编码各对应一个独立分组' : '❌ 子分组数=' + allSubGroups.length + '（期望6）');
const everyHasModelInTitle = allSubGroups.every(g => /\((5500|5510|5520|5800|5810|A0M1W)\)/.test(g.title));
console.log(everyHasModelInTitle ? '✅ 每个子分组标题都带型号后缀' : '❌ 部分子分组标题未带型号后缀');
const everyTasksEq8 = allSubGroups.every(g => g.tasks.length === 8);
console.log(everyTasksEq8 ? '✅ 每个子分组格数=8（时间分片数）' : '❌ 部分子分组格数不是 8');
