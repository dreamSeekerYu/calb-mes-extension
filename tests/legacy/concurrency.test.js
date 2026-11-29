/**
 * concurrency.test.js —— 并发控制专项（对齐 v5.6.34 架构）
 *
 * v5.6.35 重写：原用例针对一个已废弃的「多通道并发池」对象（measure / binding
 * 双通道 + _diag()），该对象在 v5.6.27 的调度重构后已不再存在，导致脚本整体
 * 无法运行。现改为分别验证当前两套真实机制：
 *   A. core/runner.js 的 makePool(max) —— 文件级并发池语义（同文件串行/跨文件并发）；
 *   B. shared/endpoint-gate.js —— 端点级闸门（默认 cap、三档 traceTier、熔断）。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '../..');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

let pass = 0, fail = 0;
const failures = [];
function check(cond, name) {
    if (cond) { pass++; console.log('✅ ' + name); }
    else { fail++; failures.push(name); console.log('❌ ' + name); }
}

// ── A. 提取生产环境 makePool 并用 vm 隔离运行 ─────────────────────
function loadPool(max) {
    const src = fs.readFileSync(path.join(ROOT, 'core/runner.js'), 'utf8');
    const start = src.indexOf('function makePool(max) {');
    if (start < 0) throw new Error('makePool 未找到（core/runner.js 结构可能已变更）');
    let depth = 0, end = -1;
    for (let i = src.indexOf('{', start); i < src.length; i++) {
        const ch = src[i];
        if (ch === '{') depth++;
        else if (ch === '}') { depth--; if (depth === 0) { end = i + 1; break; } }
    }
    if (end < 0) throw new Error('makePool 花括号未闭合');
    const fnSrc = src.slice(start, end);
    const sandbox = {
        console, setTimeout, clearTimeout, setInterval, clearInterval,
        Math, Promise, Map, Set, Date, JSON,
        performance: global.performance || { now: () => Date.now() },
        Object, Array, String, Number, Boolean, RegExp, TypeError, Error,
    };
    vm.createContext(sandbox);
    return vm.runInContext('(' + fnSrc + ')', sandbox)(max || 3);
}

// ── B. 在干净沙箱里加载端点闸门 ──────────────────────────────────
function loadGate(cfg) {
    const src = fs.readFileSync(path.join(ROOT, 'shared/endpoint-gate.js'), 'utf8');
    const win = { CALB_MES_CONFIG: Object.assign({}, cfg || {}) };
    win.addEventListener = () => {};
    const sandbox = {
        window: win,
        document: { addEventListener: () => {}, removeEventListener: () => {} },
        location: { href: 'http://mes.local/calb/ly/product/process/dataView' },
        URL,
        setTimeout, clearTimeout, setInterval, clearInterval,
        Promise, Math, Date, JSON, Object, Array, String, Number, Boolean, RegExp, Error, TypeError, Map, Set,
        console,
    };
    vm.createContext(sandbox);
    vm.runInContext(src, sandbox);
    return win.__CALB_MES_ENDPOINT_GATE__;
}

const URL1 = 'http://mes.local/api/measure/query';
const URL2 = 'http://mes.local/api/binding/query';
const inflightOf = (gate, url) => gate._endpoints[gate.keyOf(url)].inflight;

(async () => {
    console.log('=== 并发控制专项测试（makePool + 端点闸门）===\n');

    // ---------------- A. makePool 语义 ----------------
    console.log('--- A. runner.makePool(max) ---');
    {
        const pool = loadPool(2);
        const order = [];
        await pool.acquire(); order.push('a');          // running=1
        await pool.acquire(); order.push('b');          // running=2
        let cDone = false;
        const pc = pool.acquire().then(() => { cDone = true; });
        await sleep(20);
        check(pool.running === 2, `池上限生效（max=2，running=${pool.running}）`);
        check(cDone === false, '第 3 个 acquire 在满员时挂起等待');
        pool.release();
        await pc;
        check(cDone === true && pool.running === 2, 'release 后队首被唤醒并占位');
    }
    {
        const pool = loadPool(3);
        const seq = [];
        const job = async (tag) => {
            await pool.acquire();
            seq.push(tag + 's'); await sleep(15); seq.push(tag + 'e');
            pool.release();
        };
        await Promise.all([job('A'), job('B'), job('C')]);
        // 三个任务并发进入（都先 push 了 "s"）
        const starts = seq.filter(x => x.endsWith('s')).length;
        check(starts === 3, `max=3 时三个任务齐头并进（starts=${starts}）`);
        check(pool.running === 0, `全部完成后 running 归零（running=${pool.running}）`);
    }

    // ---------------- B. 端点闸门 ----------------
    console.log('\n--- B1. 默认端点上限 ---');
    {
        const gate = loadGate({});
        await gate.acquire(URL1);
        await gate.acquire(URL1);
        let third = false;
        gate.acquire(URL1).then(() => { third = true; });
        await sleep(20);
        check(inflightOf(gate, URL1) === 2, `默认 MAX_PER_ENDPOINT=2（inflight=${inflightOf(gate, URL1)}）`);
        check(third === false, '第 3 个请求排队等待');
    }

    console.log('\n--- B2. 客供条码追溯三档 traceTier ---');
    {
        const gate = loadGate({});
        // parent 严格串行 = 1
        await gate.acquire(URL1, { traceTier: 'parent' });
        let second = false;
        gate.acquire(URL1, { traceTier: 'parent' }).then(() => { second = true; });
        await sleep(20);
        check(inflightOf(gate, URL1) === 1 && second === false, 'parent 档 cap=1（第二个排队）');
    }
    {
        const gate = loadGate({});
        for (let i = 0; i < 2; i++) await gate.acquire(URL1, { traceTier: 'material' });
        let extra = false;
        gate.acquire(URL1, { traceTier: 'material' }).then(() => { extra = true; });
        await sleep(20);
        check(inflightOf(gate, URL1) === 2 && extra === false, 'material 档 cap=2（第三个排队）');
    }
    {
        const gate = loadGate({});
        for (let i = 0; i < 4; i++) await gate.acquire(URL1, { traceTier: 'kMaterial' });
        let fifth = false;
        gate.acquire(URL1, { traceTier: 'kMaterial' }).then(() => { fifth = true; });
        await sleep(20);
        check(inflightOf(gate, URL1) === 4 && fifth === false, 'kMaterial 档 cap=4（第五个排队）');
    }
    {
        const gate = loadGate({ FORCE_SINGLE_SERIAL: true });
        await gate.acquire(URL1, { traceTier: 'kMaterial' });
        let blocked = false;
        gate.acquire(URL1, { traceTier: 'kMaterial' }).then(() => { blocked = true; });
        await sleep(20);
        check(inflightOf(gate, URL1) === 1 && blocked === false, 'FORCE_SINGLE_SERIAL 强制全部串行（cap=1）');
    }
    {
        const gate = loadGate({ TRACE_KMATERIAL_CONCURRENCY: 2 });
        for (let i = 0; i < 2; i++) await gate.acquire(URL1, { traceTier: 'kMaterial' });
        check(inflightOf(gate, URL1) === 2, 'TRACE_KMATERIAL_CONCURRENCY 可覆盖档位上限');
    }

    console.log('\n--- B3. 端点隔离与释放 ---');
    {
        const gate = loadGate({});
        await gate.acquire(URL1);
        await gate.acquire(URL1);
        await gate.acquire(URL2);
        check(inflightOf(gate, URL1) === 2 && inflightOf(gate, URL2) === 1,
            '不同端点各自独立计数');
        await gate.acquire(URL2);         // 让 URL2 也到达默认上限 2
        let blocked = false;
        gate.acquire(URL2).then(() => { blocked = true; });
        await sleep(20);
        check(inflightOf(gate, URL2) === 2 && blocked === false,
            'URL2 到达上限后新请求挂起（与 URL1 互不影响）');
    }

    console.log('\n--- B4. 失败熔断 ---');
    {
        const gate = loadGate({});
        for (let i = 0; i < 3; i++) {
            const rel = await gate.acquire(URL1);
            rel(false);
            await sleep(5);
        }
        const ep = gate._endpoints[gate.keyOf(URL1)];
        check(ep.state === 'open', `连续 3 次失败后熔断打开（state=${ep.state}）`);
        let resolved = false;
        gate.acquire(URL1).then(() => { resolved = true; });
        await sleep(20);
        check(resolved === false, '熔断期间新请求被挡在门外');
        gate.resetCircuit();
        await sleep(20);
        check(gate._endpoints[gate.keyOf(URL1)].state === 'closed', 'resetCircuit 后可恢复');
    }

    console.log(`\n=== 通过 ${pass} / 失败 ${fail} ===`);
    if (failures.length) { failures.forEach(n => console.log('  ✗ ' + n)); process.exit(1); }
    process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
