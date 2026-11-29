/* v5.6.15 客供条码追溯 单测（Node 沙箱，不依赖浏览器）
 * 验证：
 *   1) columns 11 列定义完整、字段与 Excel 表头精确匹配
 *   2) buildTableByColumns 按样例返回值正确提取 11 列
 *   3) api.queryOne 构造的表单参数：material → materialLotCode、kMaterial → kMaterialLotCode
 *      且 page=1 pagesize=1000
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const root = path.resolve(__dirname, '../..');
const passed = [];
const failed = [];

function mkCtx(extra) {
    const ctx = {
        console,
        window: {},
        setTimeout, clearTimeout, setInterval, clearInterval,
        fetch: async () => ({ ok: true, text: async () => '{}', json: async () => ({ rows: [] }) }),
        URLSearchParams,
        AbortController: class { constructor(){ this.signal={}; } abort(){} },
        ...extra,
    };
    ctx.window.fetch = ctx.fetch;
    ctx.window.URLSearchParams = URLSearchParams;
    ctx.window.AbortController = ctx.AbortController;
    vm.createContext(ctx);
    return ctx;
}

function runFile(ctx, relPath) {
    const code = fs.readFileSync(path.join(root, relPath), 'utf8');
    vm.runInContext(code, ctx, { filename: relPath });
}

// ============ 测试 1：columns 11 列与表头精确匹配 ============
(function test_columns() {
    const ctx = mkCtx();
    runFile(ctx, 'plugins/material-trace/core/columns.js');
    const cols = ctx.window.CALB_MES_TRACE_COLUMNS;
    try {
        assert.ok(cols, 'CALB_MES_TRACE_COLUMNS 应挂到 window');
        const all = cols.getColumns('all');
        assert.strictEqual(all.length, 11, '应恰好 11 列');
        const expectTitles = ['产品条码','产品物料编码','产品物料描述','原材料条码','原材料编码',
            '客供件条码','客供件编码','客供件描述','原材料描述','操作人','记录时间'];
        const expectKeys = ['parentMaterialLotCode','parentMaterialCode','parentMaterialName',
            'materialLotCode','materialCode','kMaterialLotCode','kMaterialCode','kMaterialName',
            'materialName','employeeName','lastUpdateDate'];
        expectTitles.forEach((t,i)=>{
            assert.strictEqual(all[i].title, t, `列${i} 表头应为 ${t}`);
            assert.strictEqual(all[i].key, expectKeys[i], `列${i} key 应为 ${expectKeys[i]}`);
        });
        passed.push('T1 columns: 11列与表头/字段key精确匹配');
    } catch (e) { failed.push('T1 columns: '+e.message); }
})();

// ============ 测试 2：buildTableByColumns 按样例数据正确取值 ============
(function test_table() {
    const ctx = mkCtx();
    runFile(ctx, 'plugins/material-trace/core/columns.js');
    const cols = ctx.window.CALB_MES_TRACE_COLUMNS;
    try {
        const sampleRow = {
            parentMaterialLotCode: '0B5PEV30A2126WG7E0000015',
            parentMaterialCode: '30010158',
            parentMaterialName: 'D246N74AA_D246N74A电源系统',
            materialLotCode: '10070891-01000876260608SB0026005',
            materialCode: '10070891-0',
            kMaterialLotCode: '000010070891-0100087626070202109',
            kMaterialCode: '10070891-0',
            kMaterialName: '627-014A从控（79616）_UAES-CMC8.3.2HCB-D246N',
            materialName: '627-014A从控（79616）_UAES-CMC8.3.2HCB-D246N',
            employeeName: null,
            lastUpdateDate: '2026-07-16 09:50:31.0',
            parentTraceLevel: null,
            enableFlag: null,
        };
        const t = cols.buildTableByColumns([sampleRow], 'all');
        assert.strictEqual(t.header.length, 11);
        assert.strictEqual(t.body.length, 1);
        // 产品条码
        assert.strictEqual(t.body[0][0], '0B5PEV30A2126WG7E0000015');
        // 客供件条码 = 第 5 列（0-based）= kMaterialLotCode
        assert.strictEqual(t.body[0][5], '000010070891-0100087626070202109');
        // 原材料描述（位置 8）
        assert.strictEqual(t.body[0][8], '627-014A从控（79616）_UAES-CMC8.3.2HCB-D246N');
        // 操作人 null 应转为空字符串
        assert.strictEqual(t.body[0][9], '');
        // 记录时间
        assert.strictEqual(t.body[0][10], '2026-07-16 09:50:31.0');
        passed.push('T2 table: 样例数据取值/空值处理正确');
    } catch (e) { failed.push('T2 table: '+e.message); }
})();

// ============ 测试 3：api.queryOne 构造参数（material/kMaterial 二选一 + page/pagesize） ============
(function test_api_params() {
    let capturedUrl = null, capturedBody = null;
    const ctx = mkCtx({
        fetch: async (url, opt) => {
            capturedUrl = url; capturedBody = opt && opt.body;
            return {
                ok: true,
                text: async () => JSON.stringify({ success:true, total:1, rows:[{materialLotCode:'X'}] }),
            };
        },
    });
    ctx.window.CALB_MES_UTILS = {
        sleep: async () => {},
        CONFIG: {
            BASE_URL: 'https://mes.example.com',
            X_CSRF_TOKEN: 'csrf',
            MAX_RETRY: 0,
            REQUEST_BASE_INTERVAL: 200,
            REQUEST_TIMEOUT_MS: 5000,
        },
    };
    ctx.window.__CALB_MES_ENDPOINT_GATE__ = {
        acquire: async () => 'k', keyOf: (u)=>u, release: ()=>{}, resetCircuit: ()=>{},
    };
    runFile(ctx, 'plugins/material-trace/core/api.js');
    const api = ctx.window.CALB_MES_TRACE_API;
    try {
        (async ()=>{
            // material 分支
            capturedUrl = capturedBody = null;
            await api.queryOne({}, 'material', 'MAT1');
            assert.ok(capturedUrl.endsWith('/calb/material/lot/rel/rawMaterialQuery'), 'URL 应为 rawMaterialQuery');
            const params = new URLSearchParams(capturedBody.toString());
            assert.strictEqual(params.get('materialLotCode'), 'MAT1');
            assert.strictEqual(params.get('kMaterialLotCode'), null);
            assert.strictEqual(params.get('page'), '1');
            assert.strictEqual(params.get('pagesize'), '1000');

            // kMaterial 分支
            capturedUrl = capturedBody = null;
            await api.queryOne({}, 'kMaterial', 'KMAT1');
            const params2 = new URLSearchParams(capturedBody.toString());
            assert.strictEqual(params2.get('kMaterialLotCode'), 'KMAT1');
            assert.strictEqual(params2.get('materialLotCode'), null);
            assert.strictEqual(params2.get('page'), '1');
            assert.strictEqual(params2.get('pagesize'), '1000');

            passed.push('T3 api: material/kMaterial 分支正确，page=1 pagesize=1000');
            console.log('\n[RESULT]');
            console.log('PASS:', passed.length);
            passed.forEach(p=>console.log(' ✓', p));
            console.log('FAIL:', failed.length);
            failed.forEach(p=>console.log(' ✗', p));
            process.exit(failed.length ? 1 : 0);
        })().catch(e=>{ console.error('async err', e); process.exit(2); });
    } catch (e) { failed.push('T3 api setup: '+e.message); console.log(failed); process.exit(2); }
})();
