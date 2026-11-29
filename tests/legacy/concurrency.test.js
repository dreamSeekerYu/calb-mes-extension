/**
 * concurrency.test.js —— 多通道并发池专项
 * 直接加载 core/runner.js 的 IIFE 拿到生产环境 concurrency 实例（隔离沙箱，避免真实网络/存储依赖）
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '../..');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function loadPool() {
    const lines = fs.readFileSync(path.join(ROOT, 'core/runner.js'), 'utf8').split('\n');
    // 找到 "const concurrency = (function makePool() {" 起始行
    let startLine = -1, endLine = -1;
    for (let i = 0; i < lines.length; i++) {
        if (startLine < 0 && /const concurrency = \(function makePool\(\)/.test(lines[i])) { startLine = i; continue; }
        if (startLine >= 0 && /^\s*\}\)\(\);\s*$/.test(lines[i])) { endLine = i; break; }
    }
    if (startLine < 0 || endLine < 0) throw new Error(`makePool 边界未找到 start=${startLine} end=${endLine}`);
    let iife = lines.slice(startLine, endLine + 1).join('\n');
    iife = iife.replace(/^\s*const concurrency\s*=\s*/, '');
    // 说明：runner.js 里对宽限轮询 timer 调用了 unref()（Node 专用优化，浏览器不存在）。
    // 在无其它 ref 句柄的测试进程中，unref 的 timer 不会被驱动，会误判为"调度死锁"。
    // 这里包一层：保留 clearInterval 语义，同时屏蔽 unref，还原浏览器（content script）真实行为。
    const wrapInterval = (fn, ms) => { const t = setInterval(fn, ms); return { _t: t, unref() {}, ref() {} }; };
    const wrapClear = (t) => { if (t && t._t) clearInterval(t._t); else clearInterval(t); };
    const sandbox = {
        console, setTimeout, clearTimeout, setInterval: wrapInterval, clearInterval: wrapClear,
        Math, Promise, Map, Set, Date, JSON,
        performance: global.performance || { now: () => Date.now() },
        Object, Array, String, Number, Boolean, RegExp, TypeError, Error,
        CONFIG: { MAX_CONCURRENCY: 3, CHUNK_PAUSE_MS: 300 },
    };
    vm.createContext(sandbox);
    return vm.runInContext('(function(){return ' + iife + ';})()', sandbox);
}

let pass = 0, fail = 0;
const failures = [];
function check(cond, name) {
    if (cond) { pass++; console.log('✅ ' + name); }
    else { fail++; failures.push(name); console.log('❌ ' + name); }
}

(async () => {
    console.log('=== 多通道并发池专项测试（production makePool）===\n');

    // 1. 同文件串行
    console.log('--- 1. 同文件串行 ---');
    {
        const pool = loadPool();
        const order = [];
        async function chunk(i) {
            await pool.acquire('measure', 'fA');
            order.push(`A${i}s`); await sleep(30); order.push(`A${i}e`);
            pool.release('measure', 'fA');
        }
        await Promise.all([0,1,2].map(chunk));
        check(order.join(',') === 'A0s,A0e,A1s,A1e,A2s,A2e',
            `同文件串行：顺序严格（实际 ${order.join(',')}）`);
        await sleep(1700);
        const d = pool._diag().measure;
        check(d.running === 0 && d.activeFiles === 0 && d.newFileWaiting === 0, '完成后归零');
    }

    // 2. 文件级并发上限 3
    console.log('\n--- 2. 文件级并发上限 3 ---');
    {
        const pool = loadPool();
        let peak = 0, peakFiles = 0;
        const track = () => {
            const d = pool._diag().measure;
            peak = Math.max(peak, d.running);
            peakFiles = Math.max(peakFiles, d.activeFiles);
        };
        async function file(fid, n) {
            for (let i = 0; i < n; i++) {
                await pool.acquire('measure', fid); track();
                await sleep(20);
                pool.release('measure', fid); track();
            }
        }
        await Promise.all(['A','B','C','D','E'].map(f => file(f, 3)));
        await sleep(1700);
        check(peak <= 3, `running 峰值 ${peak} ≤ 3`);
        check(peakFiles <= 3, `activeFiles 峰值 ${peakFiles} ≤ 3`);
        const d = pool._diag().measure;
        check(d.running === 0 && d.activeFiles === 0 && d.newFileWaiting === 0, '全完成后归零');
    }

    // 3. 每文件内分片严格顺序
    console.log('\n--- 3. 每文件分片顺序 ---');
    {
        const pool = loadPool();
        const order = [];
        async function file(fid, n) {
            for (let i = 0; i < n; i++) {
                await pool.acquire('measure', fid);
                order.push(`${fid}${i}s`); await sleep(10); order.push(`${fid}${i}e`);
                pool.release('measure', fid);
            }
        }
        await Promise.all(['A','B','C','D','E','F','G','H'].map(f => file(f, 5)));
        await sleep(1700);
        let ok = true;
        ['A','B','C','D','E','F','G','H'].forEach(fid => {
            for (let i = 1; i < 5; i++) {
                if (order.indexOf(`${fid}${i}s`) < order.indexOf(`${fid}${i-1}e`)) ok = false;
            }
        });
        check(ok, '8 文件×5 分片：每文件分片按 0→1→2→3→4 顺序');
        const d = pool._diag().measure;
        check(d.running === 0 && d.activeFiles === 0, '归零');
    }

    // 4. 续片优先（300ms pause）
    console.log('\n--- 4. 续片优先（300ms pause）---');
    {
        const pool = loadPool();
        const log = [];
        async function runChunks(fid, n, gap = 0) {
            for (let i = 0; i < n; i++) {
                await pool.acquire('measure', fid);
                log.push(`${fid}${i}s`);
                await sleep(20);
                log.push(`${fid}${i}e`);
                pool.release('measure', fid);
                if (gap) await sleep(gap);
            }
        }
        await Promise.all([
            runChunks('A', 3, 300),
            runChunks('B', 3, 300),
            runChunks('C', 3, 300),
            (async () => { await sleep(50); await runChunks('D', 2, 300); })(),
            (async () => { await sleep(50); await runChunks('E', 2, 300); })(),
        ]);
        await sleep(2000);
        const a2 = log.indexOf('A2s');
        const e0 = Math.min(log.indexOf('D0s'), log.indexOf('E0s'));
        console.log('  order:', log.join('|'));
        console.log('  A2@' + a2 + ' E0/D0@' + e0);
        check(a2 < e0, `续片优先(300ms pause): A2@${a2} < 新文件首片@${e0}`);
        const d = pool._diag().measure;
        check(d.running === 0 && d.activeFiles === 0, '归零');
    }

    // 5. binding 严格串行
    console.log('\n--- 5. binding 严格串行 ---');
    {
        const pool = loadPool();
        const times = [];
        async function bind(i) {
            await pool.acquire('binding');
            const s = Date.now();
            await sleep(50);
            times.push({ i, s, e: Date.now() });
            pool.release('binding');
        }
        await Promise.all([0,1,2,3].map(bind));
        let ok = true;
        for (let i = 1; i < 4; i++) if (times[i].s < times[i-1].e) ok = false;
        check(ok, 'binding: 4 请求严格串行');
        await sleep(50);
        check(pool._diag().binding.running === 0, 'binding: 完成后归零');
    }

    // 6. 两通道独立
    console.log('\n--- 6. 两通道独立 ---');
    {
        const pool = loadPool();
        let endsBefore = 0;
        const mTask = (async () => {
            for (let i = 0; i < 6; i++) {
                await pool.acquire('measure', 'mA');
                await sleep(40);
                pool.release('measure', 'mA');
            }
        })();
        const bStart = Date.now();
        await pool.acquire('binding');
        await sleep(20);
        pool.release('binding');
        const dur = Date.now() - bStart;
        check(dur < 200, `measure 满 3 路时 binding 立即启动（${dur}ms）`);
        await mTask;
        await sleep(1700);
    }

    // 7. 孤儿立即释放
    console.log('\n--- 7. 孤儿立即释放 ---');
    {
        const pool = loadPool();
        await pool.acquire('measure');
        await sleep(5);
        pool.release('measure');
        await sleep(50);
        const d = pool._diag().measure;
        check(d.running === 0 && d.activeFiles === 0, 'activeFiles=0 running=0');
    }

    // 8. 混合负载归零
    console.log('\n--- 8. 混合负载归零 ---');
    {
        const pool = loadPool();
        const tasks = [];
        ['A','B','C','D'].forEach(fid => {
            tasks.push((async () => {
                for (let i = 0; i < 3; i++) {
                    await pool.acquire('measure', fid); await sleep(10); pool.release('measure', fid);
                }
            })());
        });
        tasks.push((async () => {
            for (let i = 0; i < 2; i++) { await pool.acquire('binding'); await sleep(5); pool.release('binding'); }
        })());
        tasks.push((async () => {
            await pool.acquire('measure'); await sleep(5); pool.release('measure');
        })());
        await Promise.all(tasks);
        await sleep(1700);
        const dm = pool._diag().measure, db = pool._diag().binding;
        check(dm.running === 0 && dm.activeFiles === 0 && dm.newFileWaiting === 0 && db.running === 0, '混合负载归零');
    }

    // --- 9. merge 模式：同一 point 下多编码×多时间片 严格链式串行（单 gKey）---
    await (async () => {
        const pool = loadPool();
        const gKey = 'f_p1_merge';
        const codes = ['C1','C2','C3','C4'];
        const slices = 3;
        let maxInFlight = 0;
        const inflight = new Map();
        const proms = [];
        for (const code of codes) {
            for (let i = 0; i < slices; i++) {
                const p = (async () => {
                    await pool.acquire('measure', gKey);
                    inflight.set(gKey, (inflight.get(gKey)||0)+1);
                    maxInFlight = Math.max(maxInFlight, inflight.get(gKey));
                    await sleep(30);
                    inflight.set(gKey, inflight.get(gKey)-1);
                    setTimeout(()=>pool.release('measure',gKey),0);
                })();
                proms.push(p);
                await sleep(1);
            }
        }
        await Promise.all(proms);
        await sleep(600);
        check(maxInFlight === 1, `merge 模式严格串行（maxInFlight=1，实际 ${maxInFlight}）`);
        const d = pool._diag().measure;
        check(d.running===0 && d.activeFiles===0 && d.newFileWaiting===0, 'merge 后归零');
    })();

    // --- 10. split 模式：每个编码独立 gKey，不同编码并行（≤3），同一编码内串行 ---
    await (async () => {
        const pool = loadPool();
        const codes = ['C1','C2','C3','C4'];
        const slices = 3;
        let maxTotal = 0;
        let maxSameCode = 0;
        const inflight = new Map();
        const proms = codes.map(code => (async () => {
            const gk = `f_p1_split_${code}`;
            for (let i = 0; i < slices; i++) {
                await pool.acquire('measure', gk);
                inflight.set(gk,(inflight.get(gk)||0)+1);
                maxSameCode = Math.max(maxSameCode, inflight.get(gk));
                let tot = 0; inflight.forEach(v=>tot+=v);
                maxTotal = Math.max(maxTotal, tot);
                await sleep(20);
                inflight.set(gk, inflight.get(gk)-1);
                setTimeout(()=>pool.release('measure',gk),0);
                await sleep(300); // CHUNK_PAUSE
            }
        })());
        await Promise.all(proms);
        await sleep(800);
        check(maxSameCode === 1, `split 同编码内串行（maxSameCode=1，实际 ${maxSameCode}）`);
        check(maxTotal <= 3, `split 全局并发 ≤3（实际 ${maxTotal}）`);
        check(maxTotal >= 2, `split 不同编码真正并行（maxTotal>=2，实际 ${maxTotal}）`);
        const d = pool._diag().measure;
        check(d.running===0 && d.activeFiles===0 && d.newFileWaiting===0, 'split 后归零');
    })();

    console.log(`\n=== 共 ${pass+fail} 项：通过 ${pass}，失败 ${fail} ===`);
    if (failures.length) { failures.forEach(n => console.log('  ✗ ' + n)); process.exit(1); }
    process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
