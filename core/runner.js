/* ================================================================
 * core/runner.js — v4.1.0 主流程编排（精简版）
 *
 * 【架构】runner 只做"编排"，决策交给 planner，具体业务 API 调用下沉给各模块：
 *   ┌──────────┐    ┌──────────┐    ┌──────────┐    ┌──────────┐
 *   │ runner   │───▶│ planner  │───▶│scheduler │───▶│ exporter │
 *   │ (编排)   │    │ (决策)   │    │ (并发池) │    │ (导出)   │
 *   └──────────┘    └──────────┘    └──────────┘    └──────────┘
 *        │                                                ▲
 *        ▼                                                │
 *   ┌──────────┐    ┌──────────┐    ┌──────────┐          │
 *   │ TASKOP   │◀──▶│taskModal │    │   CPK    │──────────┘
 *   │ (eventBus)│   │ (弹窗)   │    │ (汇总)   │
 *   └──────────┘    └──────────┘    └──────────┘
 *
 * 主流程 9 步：
 *   1. 读取运行时配置 / 组装全局变量
 *   2. 时间分片（时间模式）
 *   3. 采集编码 ID 链式查询
 *   4. 调 planner.buildPlan(context) → { files, virtualPhase }
 *   5. TASKOP.plan 通知弹窗渲染，并发调度第一阶段 files
 *   6. 根据 virtualPhase.strategy 决定：
 *        - 'skip'          : 跳过（手动模式）
 *        - 'inline'        : 不做（时间模式下虚拟测点已在第一阶段并发）
 *        - 'bind-then-query' : 包码模式 → 跑绑定 → 追加虚拟文件 → 并发查询
 *   7. CPK 汇总
 *   8. （v5.6.13 取消）ID 回填文件导出；仅保留 ID 缓存与运行时回填
 *   9. 汇总 & emitDone
 * ================================================================ */
(function () {
    'use strict';
    const U = window.CALB_MES_UTILS;
    const {
        sliceArray, sleep, randomExtract, parsePastedCodes, formatDateTime,
        deduplicateRows, parseDateTime, generateTimeSlices, buildFileName,
        stats, emitProgress, emitDone, emitError, loadCache, saveCache, appendLogs,
        printSummary, resetStats, finalizeStats, CONFIG,
    } = U;
    const API = window.CALB_MES_API;
    const { queryMeasure, queryVirtualBinding, queryTagIdChain } = API;
    const EXPORTER = window.CALB_MES_EXPORTER;
    const CPK = window.CALB_MES_CPK;
    const PLANNER = window.CALB_MES_PLANNER;
    const TASKOP = window.CALB_MES_TASK_OP || {
        plan() {}, start() {}, succeed() {}, fail() {}, skip() {}, retry() {}, abort() {},
        fileExporting() {}, fileDone() {}, fileFail() {}, fileSkip() {},
        appendTasks() {}, appendFile() {}, resetRunId() {}, hold() {}, release() {},
    };

    // ===== 运行日志内存收集（v5.4.7：不刷屏控制台，任务结束后导出 txt） =====
    let _runLogs = [];
    let _tRunStart = 0;
    function _logReset() { _runLogs = []; _tRunStart = Date.now(); }
    function _addLog(level, msg) {
        try {
            const ts = ((Date.now() - _tRunStart) / 1000).toFixed(2);
            _runLogs.push('[' + ts + 's][' + level + '] ' + msg);
        } catch (_) {}
    }
    function _exportRunLogs() {
        try {
            const now = new Date();
            const pad = function (n) { return n < 10 ? '0' + n : '' + n; };
            const tsStr = '' + now.getFullYear() + pad(now.getMonth()+1) + pad(now.getDate()) + '_' + pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds());
            const lines = [];
            lines.push('==== CALB MES 产品加工参数 · 运行日志 ====');
            lines.push('导出时间：' + now.toLocaleString());
            lines.push('总耗时：' + ((Date.now() - _tRunStart) / 1000).toFixed(2) + 's');
            lines.push('日志条数：' + _runLogs.length);
            lines.push('=========================================');
            lines.push('');
            lines.push.apply(lines, _runLogs);
            const blob = new Blob([lines.join('\n')], { type: 'text/plain;charset=utf-8' });
            const fn = '产品加工运行日志_' + tsStr + '.txt';
            if (U && typeof U.triggerDownload === 'function') {
                U.triggerDownload(blob, fn);
            } else {
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a'); a.href = url; a.download = fn;
                document.body.appendChild(a); a.click(); a.remove();
                setTimeout(function () { try { URL.revokeObjectURL(url); } catch (_) {} }, 1000);
            }
        } catch (e) { /* 日志导出失败不影响主流程 */ }
    }

    // ===== 异步队列：优先 shared/queue.js；不可用时退化为同步 FIFO（不丢数据，但解耦效果减弱）=====
    function _makeQ() {
        try {
            if (window.SHARED_ASYNC_QUEUE && typeof window.SHARED_ASYNC_QUEUE.makeAsyncQueue === 'function') {
                return window.SHARED_ASYNC_QUEUE.makeAsyncQueue();
            }
        } catch (_) {}
        const buf = [], waiters = []; let ended = false, closed = false;
        return {
            push(v) { if (closed) return false; buf.push(v); while (waiters.length && buf.length) { const w = waiters.shift(); w({ value: buf.shift(), done: false }); } return true; },
            take() { return new Promise(res => { if (closed) return res({ value: undefined, done: true }); if (buf.length) return res({ value: buf.shift(), done: false }); if (ended) return res({ value: undefined, done: true }); waiters.push(res); }); },
            done() { ended = true; while (waiters.length) { const w = waiters.shift(); w({ value: undefined, done: true }); } },
            shutdown() { closed = true; buf.length = 0; while (waiters.length) { const w = waiters.shift(); w({ value: undefined, done: true }); } },
            size() { return buf.length; },
            isEnded() { return ended && buf.length === 0; },
        };
    }

    // ===== ID 分配 =====
    let _fSeq = 0;
    const idAllocator = { next() { _fSeq++; return 'f_' + Date.now().toString(36) + '_' + _fSeq; } };

    // ================================================================
    // v5.2.4 调度优化：端点限流 + 启动错峰 + 失败熔断
    //
    // 【背景】v5.2.3 全局 3 路并发是"只要有空位就立刻 dispatch 下一个"，
    // 导致同一个 URL 的请求在同一毫秒尖刺式发起，网关/后端瞬时压力过大，
    // 出现"3 个请求同时 45s 超时、后面挂起"的雪崩（截图现象）。
    //
    // 【三层保护】
    //   1) 端点级上限（per-endpoint cap）：同一接口路径（如 .../query/ui）
    //      最多 N 路同时在飞（默认 MAX_PER_ENDPOINT=4，见 config/base.js），超出则排队等待；
    //      不同接口（query ui / binding / assembly）互不影响——绑定通道
    //      仍可跑 1 路，不会被数据查询占满。
    //   2) 启动错峰（stagger）：任务真正被派发去跑网络前，强制等待
    //      LAUNCH_STAGGER_MS（默认 150ms，见 config/base.js）+ 随机抖动，避免多个任务在
    //      同一毫秒同时发出 fetch，把并发压力从"尖刺"拉成"斜坡"。
    //   3) 失败熔断（circuit breaker）：同一端点连续 CONSECUTIVE_FAIL_THRESHOLD
    //      次失败（默认 3 次），进入"开路"状态——后续对该端点的请求排队等待
    //      BREAK_OPEN_MS（默认 8s），之后放行 1 个"探测请求"，成功则恢复，
    //      失败则继续开路。避免网关限流时还在狂发请求浪费 45s 超时。
    //
    // 所有保护都遵循：FORCE_SINGLE_SERIAL 开关优先级最高（开启时全局共用
    // 1 路串行池，端点限流/错峰仍生效但 max=1）；同文件链式优先的原则不变
    // （因为 runFileUnit 内部是 for await 串行，只有跨文件才并发）。
    // ================================================================
    const _endpointRunning = Object.create(null);   // endpointKey -> running count
    const _endpointQueue = Object.create(null);     // endpointKey -> [resolve,...]
    const _endpointCB = Object.create(null);        // endpointKey -> {state:'closed'|'open'|'half',failCount,openUntil}
    let _lastLaunchAt = 0;
    let _launchSeq = 0;

    // 兜底值需与 config/base.js 的默认值保持一致（CONFIG 缺失时才走到兜底）
    // v5.6.20 并发调优：
    //   - 默认并发从 4 降回 3（后端实测 4 路同时压 /ui 会集体 45s 超时）
    //   - 端点级（同一路径）并发上限从 4 降为 2（单接口 2 路稳定，3 路即开始抖动）
    //   - 错峰间隔压缩到 150ms，并修复"原子令牌"bug（见 staggerLaunch 注释）
    //   - 失败熔断阈值从 3 降到 2，尽早止血（后端一过载就 45s 超时，等 3 次会拖垮整轮任务）
    const MAX_PER_ENDPOINT = (CONFIG && CONFIG.MAX_PER_ENDPOINT) || 2;
    // 对重量级"数据查询"接口（路径以 /ui 结尾，即 measure query / assembly query / assembly dl）
    // 进一步收紧并发上限：默认仅 1 路在飞，避免 4 条 45s 超时挂死的悲剧
    const HEAVY_UI_PATH_RE = /\/ui(?:\?|$|\/)/;
    const MAX_HEAVY_UI_PER_ENDPOINT = (CONFIG && CONFIG.MAX_HEAVY_UI_PER_ENDPOINT) || 1;
    const LAUNCH_STAGGER_MS = (CONFIG && CONFIG.LAUNCH_STAGGER_MS != null) ? CONFIG.LAUNCH_STAGGER_MS : 150;
    const STAGGER_JITTER_MS = (CONFIG && CONFIG.STAGGER_JITTER_MS != null) ? CONFIG.STAGGER_JITTER_MS : 100;
    const CONSECUTIVE_FAIL_THRESHOLD = (CONFIG && CONFIG.CONSECUTIVE_FAIL_THRESHOLD) || 2;
    const BREAK_OPEN_MS = (CONFIG && CONFIG.BREAK_OPEN_MS) || 8000;
    const BREAK_PROBE_MS = (CONFIG && CONFIG.BREAK_PROBE_MS) || 2000;

    function endpointCapFor(epKey) {
        // 强制单路串行：所有端点都是 1
        if (FORCE_SINGLE) return 1;
        // /ui 结尾的重查询端点：单独收紧
        if (HEAVY_UI_PATH_RE.test(epKey)) return MAX_HEAVY_UI_PER_ENDPOINT;
        return MAX_PER_ENDPOINT;
    }

    function endpointKeyFromUrl(url) {
        // 只取 pathname，忽略 query——同一接口（即使参数不同）视为同端点
        try {
            const u = new URL(url, location.origin);
            return u.pathname;
        } catch (_) {
            // URL 构造失败时退化为"取最后一个 / 前路径"，确保总能归类
            const m = String(url).match(/\/([^\/?#]+\/[^\/?#]+)(?:\?|$|\/)?/);
            return m ? m[1] : String(url).slice(0, 80);
        }
    }

    function getCB(epKey) {
        if (!_endpointCB[epKey]) {
            _endpointCB[epKey] = { state: 'closed', failCount: 0, openUntil: 0 };
        }
        return _endpointCB[epKey];
    }

    function acquireEndpoint(epKey) {
        return new Promise(res => {
            // 熔断检查
            const cb = getCB(epKey);
            const now = Date.now();
            if (cb.state === 'open') {
                if (now < cb.openUntil) {
                    // 开路期：延时到 half-open 时再检查
                    const wait = cb.openUntil - now + BREAK_PROBE_MS;
                    setTimeout(() => {
                        cb.state = 'half';
                        // 放行一个探测请求
                        _endpointRunning[epKey] = (_endpointRunning[epKey] || 0) + 1;
                        res();
                    }, wait);
                    return;
                } else {
                    // 开路时间到，进入 half-open，放行一个探测
                    cb.state = 'half';
                    _endpointRunning[epKey] = (_endpointRunning[epKey] || 0) + 1;
                    res();
                    return;
                }
            }
            const running = _endpointRunning[epKey] || 0;
            // 强制单路串行模式下：端点上限强制为 1，和全局池一致；
            // 其他场景按端点类型分档（重查询 /ui 路径额外收紧）
            const cap = endpointCapFor(epKey);
            if (running < cap) {
                _endpointRunning[epKey] = running + 1;
                res();
            } else {
                if (!_endpointQueue[epKey]) _endpointQueue[epKey] = [];
                _endpointQueue[epKey].push(res);
            }
        });
    }

    function releaseEndpoint(epKey, success) {
        const running = (_endpointRunning[epKey] || 1) - 1;
        _endpointRunning[epKey] = Math.max(0, running);
        const cb = getCB(epKey);
        if (success) {
            // 成功：failCount 重置；half-open 成功 → 回到 closed
            cb.failCount = 0;
            if (cb.state === 'half') cb.state = 'closed';
        } else {
            cb.failCount++;
            if (cb.state === 'half' || (cb.state === 'closed' && cb.failCount >= CONSECUTIVE_FAIL_THRESHOLD)) {
                // half-open 探测失败 → 立即开路；closed 连续失败达阈值 → 开路
                cb.state = 'open';
                cb.openUntil = Date.now() + BREAK_OPEN_MS;
                console.warn(`[scheduler] 端点 ${epKey} 连续失败 ${cb.failCount} 次，熔断 ${BREAK_OPEN_MS}ms`);
            }
        }
        // 放行下一个排队的请求
        const q = _endpointQueue[epKey];
        if (q && q.length) {
            const next = q.shift();
            _endpointRunning[epKey] = (_endpointRunning[epKey] || 0) + 1;
            // 熔断状态下不放行（由 acquireEndpoint 自己延时）
            const cb2 = getCB(epKey);
            if (cb2.state === 'open') {
                // 回退计数，交给 acquireEndpoint 的超时回调去放行探测
                _endpointRunning[epKey] = Math.max(0, (_endpointRunning[epKey] || 1) - 1);
                // 重新走 acquire 流程处理 open 状态
                acquireEndpoint(epKey).then(next);
            } else {
                next();
            }
        }
    }

    // 全局启动错峰：任务真正开始执行前等一小段时间，避免同一毫秒尖刺
    // v5.6.20 关键修复：原先在 sleep 结束后才更新 _lastLaunchAt，存在竞态——
    //   4 个文件几乎同时调用 staggerLaunch()，都读到 _lastLaunchAt=0，算出相同 wait，
    //   最终在 ~100ms 内集体 fetch 出去，错峰完全失效，网关一下被打挂集体 45s 超时。
    // 改为"原子令牌"模型：调用时**同步**领取一个发射时刻、同步推进 _lastLaunchAt，
    // 然后再 sleep 到该时刻发射。这样无论多少任务同时启动，都会被严格排成等间隔队列。
    async function staggerLaunch() {
        _launchSeq++;
        const now = Date.now();
        const jitter = Math.floor(Math.random() * STAGGER_JITTER_MS);
        // 同步领取本任务的发射时刻（关键：在 sleep 之前就把 _lastLaunchAt 推进）
        const baseAt = Math.max(_lastLaunchAt + LAUNCH_STAGGER_MS, now);
        const fireAt = baseAt + jitter;
        _lastLaunchAt = fireAt;
        const wait = fireAt - now;
        if (wait > 0) await sleep(wait);
    }

    // ===== 并发池：文件级并发上限（同文件链式串行，跨文件并发） =====
    function makePool(max) {
        let running = 0;
        const queue = [];
        return {
            acquire() {
                return new Promise(res => {
                    if (running < max) { running++; res(); }
                    else queue.push(res);
                });
            },
            release() {
                running--;
                if (queue.length) { running++; queue.shift()(); }
            },
            get running() { return running; },
        };
    }
    const FORCE_SINGLE = !!(CONFIG && CONFIG.FORCE_SINGLE_SERIAL);
    const MAX_FILE_CONCURRENCY = FORCE_SINGLE ? 1 : ((CONFIG && CONFIG.MAX_CONCURRENCY) || 3);
    // 强制单路串行时，数据查询与虚拟码绑定共用同一个全局 max=1 池，
    // 任何接口（含后续动态追加的虚拟测点任务）都不得并发；
    // 非强制模式下，绑定走独立 bindPool(max=1)，与主池并行。
    const globalSerialPool = FORCE_SINGLE ? makePool(1) : null;
    const filePool = FORCE_SINGLE ? globalSerialPool : makePool(MAX_FILE_CONCURRENCY);
    const bindPool = FORCE_SINGLE ? globalSerialPool : makePool(1);

    // v5.2.4：把端点闸门 + 启动错峰挂到 window，供 api.js（以及 assembly-api.js）
    // 在真正发 fetch 前 acquire、finally 里 release。api 层不感知调度策略，
    // 所有限流/熔断/错峰/抖动都统一由这里实现。
    window.__CALB_MES_ENDPOINT_GATE__ = {
        keyOf: endpointKeyFromUrl,
        async acquire(epKey) {
            // 先等端点槽位（端点并发上限 + 熔断半开探测），再做启动错峰（全局串行的 stagger）
            await acquireEndpoint(epKey);
            try { await staggerLaunch(); } catch (_) {}
        },
        release(epKey, success) { releaseEndpoint(epKey, !!success); },
        // 调试/状态查询用
        _debug() {
            return {
                running: Object.assign({}, _endpointRunning),
                queueLen: Object.keys(_endpointQueue).reduce((o, k) => { o[k] = (_endpointQueue[k] || []).length; return o; }, {}),
                cb: Object.assign({}, _endpointCB),
                MAX_PER_ENDPOINT_CAP: MAX_PER_ENDPOINT,
                MAX_HEAVY_UI_PER_ENDPOINT,
                LAUNCH_STAGGER_MS, STAGGER_JITTER_MS,
                FORCE_SINGLE,
            };
        },
        // 每次 run 开始重置状态（避免上一次熔断状态残留到下一次 run）
        _reset() {
            Object.keys(_endpointRunning).forEach(k => { _endpointRunning[k] = 0; });
            Object.keys(_endpointQueue).forEach(k => { _endpointQueue[k] = []; });
            Object.keys(_endpointCB).forEach(k => {
                _endpointCB[k] = { state: 'closed', failCount: 0, openUntil: 0 };
            });
            _lastLaunchAt = 0; _launchSeq = 0;
        },
    };

    // ================================================================
    // 工具：主动让出主线程（v5.4.4：优先用 CALB_MES_SCHEDULER 的 MessageChannel nextTick，
    // 绕开 setTimeout(0) 的 4ms 嵌套惩罚；scheduler 未加载时兜底 setTimeout）
    // ================================================================
    const SCHED = window.CALB_MES_SCHEDULER;
    const yieldToMain = function () {
        if (SCHED && typeof SCHED.yieldToMain === 'function') return SCHED.yieldToMain();
        return new Promise(function (res) { setTimeout(res, 0); });
    };
    const yieldMicrotask = function () {
        if (SCHED && typeof SCHED.yieldMicrotask === 'function') return SCHED.yieldMicrotask();
        return Promise.resolve();
    };
    const schedTask = function (prio, fn) {
        if (SCHED && typeof SCHED.scheduleTask === 'function') {
            SCHED.scheduleTask(prio, fn);
        } else {
            setTimeout(function () { try { fn(); } catch (e) { console.warn('[runner] schedTask error:', e); } }, 0);
        }
    };
    const waitWithTimeout = function (p, ms, label) {
        if (SCHED && typeof SCHED.waitWithTimeout === 'function') return SCHED.waitWithTimeout(p, ms, label);
        let timer;
        return Promise.race([
            p,
            new Promise(function (_, rej) { timer = setTimeout(function () { rej(new Error('[runner] ' + label + ' 超时（' + ms + 'ms）')); }, ms); })
        ]).finally(function () { clearTimeout(timer); });
    };
    const yieldTick = function (fn, ...args) {
        schedTask((SCHED && SCHED.PRIO && SCHED.PRIO.UI) || 20, function () {
            try { fn(...args); } catch (e) { console.warn('[runner] yieldTick error:', e); }
        });
    };

    // ================================================================
    // v5.4.0 三通道解耦（生产者-消费者架构，彻底消除"请求返回→CPU处理→卡主线程→
    // 新请求发不出/响应等不到→并发掉下来→挂起一片"的卡顿周期）
    //
    //   ┌──────────────┐    push raw rows     ┌──────────────┐    push export jobs   ┌──────────────┐
    //   │ 请求通道     │ ──────────────────▶  │ resultWorker │ ──────────────────▶   │ flushWorker  │
    //   │ (纯网络IO)   │   不做任何数据处理   │ (数据处理通道)│   不阻塞请求通道       │ (写盘通道)   │
    //   │ acquire→fetch│   立刻 release 槽位  │ 行预处理/累积 │   立刻返回             │ XLSX 异步写  │
    //   │ →丢队列→release                     │ dedup/切批/  │                        │ 每批yield    │
    //   └──────────────┘                       hitModels收集  └──────────────┘
    //        ▲                                   每批 yieldToMain
    //        │ 下一个请求立刻发起
    //   并发池/端点闸门/错峰保护
    //
    // 关键保证：
    //   1. 请求回调（Promise 链）里只做「发请求→拿原始 JSON→丢队列→succeed→release」，
    //      零 forEach/Object.assign/dedup/字段补全，耗时 <1ms，不会占住主线程；
    //   2. resultWorker 独立异步循环消费结果队列，做所有 CPU 活塞（字段补全/
    //      hitModels扫描/累积/dedup/加溯源列），每处理完一个 task 结果就 yieldToMain；
    //   3. flushWorker 独立异步消费导出队列（绑定文件/非合并导出/合并导出），
    //      前后都 yieldToMain，和请求/处理彻底解耦；
    //   4. 三通道都是单消费者+单生产者，保证执行顺序和原同步版本一致，不会错序；
    //   5. 同文件内仍然是 for 循环链式串行（await query → push → next），
    //      "同文件请求优先"原则不变，不破坏原调度语义。
    // ================================================================

    // 全局导出队列 + flushWorker（整次 run 生命周期共享）
    let _exportQueue = null;
    let _flushRunning = false;
    let _flushDrainWaiters = [];
    const WAIT_FLUSH_TIMEOUT_MS = 120000;

    function enqueueExport(job) {
        if (!_exportQueue) _exportQueue = _makeQ();
        _exportQueue.push(job);
        runFlushWorker();
    }

    async function _doExport(job) {
        // v5.4.8：写盘已整体下沉至 Web Worker。
        // 产品加工的导出经隔离世界 calb-mes-xlsx-export → 后台线程
        // （整表 aoa 模式）完成，列宽自适应与 XLSX 序列化均不再占用主线程；
        // 这里只把行数据交给导出层，主线程不再产生写盘级卡顿。
        return await EXPORTER.exportCSV(job.rows, job.opt);
    }

    async function runFlushWorker() {
        if (_flushRunning) return;
        _flushRunning = true;
        try {
            while (_exportQueue) {
                await yieldToMain(); // 写盘前先让道给网络/UI
                const { value: job, done } = await _exportQueue.take();
                if (done || !job) break;
                try {
                    const result = await _doExport(job);
                    if (typeof job.onDone === 'function') {
                        try { job.onDone(null, result); } catch (_) {}
                    }
                } catch (err) {
                    console.warn('[runner] flushWorker 导出失败：', job.opt && job.opt.fileName, err);
                    if (typeof job.onDone === 'function') {
                        try { job.onDone(err, null); } catch (_) {}
                    }
                }
                await yieldToMain(); // 写盘后再次让道
            }
        } finally {
            _flushRunning = false;
            // 唤醒等待 drain 的 awaiter
            const waiters = _flushDrainWaiters.slice();
            _flushDrainWaiters.length = 0;
            waiters.forEach(function (w) { try { w(); } catch (_) {} });
        }
    }

    function waitFlushDrain() {
        if (!_exportQueue || (_exportQueue.size() === 0 && !_flushRunning)) return Promise.resolve();
        return waitWithTimeout(new Promise(function (res) { _flushDrainWaiters.push(res); }), WAIT_FLUSH_TIMEOUT_MS, '等待flushWorker写盘完成');
    }

    // ================================================================
    // 执行单个 FileUnit（三通道版）
    // · 请求通道：for 循环串行链式发请求（同文件链式优先），拿结果立刻丢 resultQueue
    // · resultWorker：独立异步循环，消费结果做预处理/累积/dedup，结束后触发导出/收集
    // · flushWorker：异步写盘（由 resultWorker 提交 export job）
    // ================================================================
    async function runFileUnit(def, ctx) {
        const { cpkEnabled, exportMode, mergeAllEnabled } = ctx;
        const pointDef = def.pointDef || {};

        // 每个文件独立的结果队列 + 状态容器
        const resultQueue = _makeQ();
        const state = {
            allRows: [],
            hitModelSet: new Set(),
            aborted: false,
            failReason: '',
            processedCount: 0,
            resultWorkerDone: false,
        };

        // --- 启动 resultWorker（独立异步，不阻塞请求通道）---
        const resultWorkerPromise = (async () => {
            try {
                while (true) {
                    const { value: item, done } = await resultQueue.take();
                    if (done) break;
                    if (!item) continue;
                    // item: { kind:'row'|'taskFail', ... }
                    if (item.kind === 'taskFail') {
                        state.aborted = true;
                        state.failReason = item.reason || '';
                        continue;
                    }
                    if (item.kind === 'rows') {
                        const { rows, meta } = item;
                        if (rows && rows.length > 0) {
                            // —— 字段补全（只在单码场景，避免多码逗号串污染）——
                            if (meta.tagCode && meta.tagCode.indexOf(',') === -1) {
                                for (let k = 0; k < rows.length; k++) {
                                    const r = rows[k];
                                    if (r && !r.tagCode) r.tagCode = meta.tagCode;
                                }
                            }
                            // —— 命中型号收集 ——
                            if (def.model) state.hitModelSet.add(String(def.model).trim());
                            if (meta._model) state.hitModelSet.add(String(meta._model).trim());
                            for (let k = 0; k < rows.length; k++) {
                                const r = rows[k];
                                if (!r) continue;
                                const m = r.model || r.productModel || r.产品型号 || r['Model'] || '';
                                if (m) state.hitModelSet.add(String(m).trim());
                            }
                            // —— 累积（只做 push，不做 dedup——dedup 放到最后一次做，避免每批 O(n²)）——
                            for (let k = 0; k < rows.length; k++) {
                                if (rows[k]) state.allRows.push(rows[k]);
                            }
                        }
                        state.processedCount++;
                    }
                    // 每个 task 结果处理完都主动让出主线程，避免长时间 CPU 占住
                    await yieldToMain();
                }
            } catch (err) {
                console.warn('[runner] resultWorker 异常：', err);
                state.aborted = true;
                state.failReason = (err && err.message) ? err.message : String(err);
            } finally {
                state.resultWorkerDone = true;
            }
        })();

        // —— 请求通道（原 for 循环，大幅瘦身：只发请求 + 丢队列 + 状态更新 + release）——
        let poolReleased = false;
        const releasePool = () => {
            if (poolReleased) return;
            poolReleased = true;
            try {
                if (def.isBinding) bindPool.release();
                else filePool.release();
            } catch (_) {}
        };

        try {
            for (let i = 0; i < def.tasks.length; i++) {
                if (state.aborted) {
                    // 剩余任务 skip（不在 for 循环里 await，丢进微任务不阻塞）
                    for (let j = i; j < def.tasks.length; j++) {
                        try { TASKOP.skip(def.tasks[j].id, '同文件前置任务失败'); } catch (_) {}
                    }
                    break;
                }
                const t = def.tasks[i];
                const meta = t.meta || {};
                if (meta.skip) {
                    try { TASKOP.skip(t.id, meta.skipReason || '跳过'); } catch (_) {}
                    continue;
                }

                try { TASKOP.start(t.id); } catch (_) {}
                const t0 = Date.now();
                let rows = [];
                let queryError = null;
                try {
                    const makeOptWithRetry = (baseOpt) => {
                        const callOpt = Object.assign({}, baseOpt || {});
                        callOpt.onRetry = (info) => {
                            try { TASKOP.retry(t.id, `第${info.attempt}/${info.max}次重试：${info.reason}`); } catch (_) {}
                        };
                        return callOpt;
                    };
                    if (meta.kind === 'virtualBinding') {
                        rows = await queryVirtualBinding(makeOptWithRetry(meta.opt || { fileName: '虚拟码绑定' }), meta.codeStr);
                    } else {
                        rows = await queryMeasure(makeOptWithRetry(meta.opt), meta.codeStr, meta.timeSlice || null);
                    }
                    // ✅ 关键：拿到原始 rows 后立刻丢进结果队列（不处理、不拷贝引用、不扫描字段）
                    resultQueue.push({ kind: 'rows', rows, meta });
                    try {
                        TASKOP.succeed(t.id, { tookMs: Date.now() - t0, rows: (rows && rows.length) || 0 });
                        stats.completedTasks++;
                    } catch (_) {}
                } catch (err) {
                    queryError = err;
                    const msg = err && err.message ? err.message : String(err);
                    resultQueue.push({ kind: 'taskFail', reason: msg });
                    try {
                        TASKOP.fail(t.id, msg);
                        stats.failedTasks++;
                        stats.failedList.push({ point: def.title, error: msg });
                    } catch (_) {}
                    // 剩余任务 skip
                    for (let j = i + 1; j < def.tasks.length; j++) {
                        try { TASKOP.skip(def.tasks[j].id, '同文件前置任务失败'); } catch (_) {}
                    }
                    break;
                }
                // 每个请求完成立刻 yield 一下再继续下一个，避免同一文件连续请求时把主线程占死
                await yieldToMain();
            }
        } catch (err) {
            state.aborted = true;
            state.failReason = err && err.message ? err.message : String(err);
        }

        // —— 请求通道结束：标记 resultQueue.done()，等待 resultWorker 消费完所有已入队结果 ——
        resultQueue.done();
        await resultWorkerPromise;

        // —— 此时 allRows 已累积完成，hitModels 已收集；按原有分支逻辑继续走后续处理 ——
        //   （dedup/加溯源列/导出 全部放进 flushWorker 异步执行，不阻塞主调度）
        // 有序 hitModels（按原配置表顺序）
        const ordered = (Array.isArray(def.models) ? def.models : []).filter(m => state.hitModelSet.has(String(m).trim()));
        if (!ordered.length && state.allRows.length > 0 && def.model && def.exportMode === 'split') {
            ordered.push(String(def.model).trim());
        }
        def.hitModels = ordered;

        // 失败文件：直接 fileFail，返回 failed
        if (state.aborted) {
            try { TASKOP.fileFail(def.id, state.failReason); } catch (_) {}
            releasePool();
            state.allRows.length = 0;
            return { rows: [], exportResult: null, failed: true };
        }

        // 空数据：fileSkip
        if (state.allRows.length === 0) {
            def.hitModels = [];
            try { TASKOP.fileSkip(def.id, '无数据'); } catch (_) {}
            releasePool();
            return { rows: [], exportResult: null };
        }

        // —— 绑定通道文件：导出虚拟码清单 ——
        if (def.isBinding) {
            try { TASKOP.fileExporting(def.id); } catch (_) {}
            await sleep(10);
            // 补 _model 列（split 模式）
            if (def.bindingModel) {
                for (let k = 0; k < state.allRows.length; k++) {
                    const r = state.allRows[k];
                    if (r) r._model = def.bindingModel;
                }
            }
            def.hitModels = def.bindingModel ? [def.bindingModel] : [];
            const allRowsSnapshot = state.allRows.slice(); // 快照，避免被清空后影响
            const codes = extractVirtualCodes(allRowsSnapshot);
            // 导出丢进 flushWorker 异步
            enqueueExport({
                rows: allRowsSnapshot,
                opt: {
                    fileNameId: '0',
                    fileName: def.fileName,
                    name: def.title,
                    model: def.bindingModel || '',
                    exportMode: def.exportMode || exportMode,
                    virtual: false,
                },
                onDone: (err) => {
                    if (err) {
                        try { TASKOP.fileFail(def.id, '导出失败：' + (err.message || String(err))); } catch (_) {}
                    } else {
                        try { TASKOP.fileDone(def.id, { rows: allRowsSnapshot.length, fileName: def.fileName, hitModels: def.hitModels }); } catch (_) {}
                    }
                },
            });
            releasePool();
            state.allRows.length = 0;
            return { rows: allRowsSnapshot, exportResult: { filterResKey: codes }, isBinding: true };
        }

        // —— 非绑定文件：dedup + 溯源列 + 按 mergeAllEnabled 决定是否立即导出 ——
        const skipNowExport = mergeAllEnabled && !def.isBinding;
        const allRowsSnapshot = state.allRows.slice();
        state.allRows.length = 0; // 立刻释放原数组

        // dedup 单独做（CPU 活塞）—— 在文件级别做一次，避免每批累积期间重复 O(n) 扫描；
        // 这里不在 await 里同步 await dedup，但为了保持 release 前状态稳定，同步做（dedup 在单文件内，十万级数据约几十ms，影响极小）
        const deduped = deduplicateRows(allRowsSnapshot);
        if (mergeAllEnabled && deduped.length) {
            const srcFileName = String(def.fileName || def.exportName || def.title || '').trim();
            const srcCodeList = Array.isArray(def.codes) ? def.codes.map(c => c && c.code).filter(Boolean).join(',') : '';
            for (let k = 0; k < deduped.length; k++) {
                const r = deduped[k];
                if (r && typeof r === 'object') {
                    if (!('_来源文件' in r)) r['_来源文件'] = srcFileName;
                    if (!('_采集项编码' in r)) r['_采集项编码'] = srcCodeList;
                }
            }
        }

        if (skipNowExport) {
            // 合并导出模式：只收集，不立即导出（最后 main 里统一合并）
            try {
                TASKOP.fileDone(def.id, { rows: deduped.length, fileName: def.fileName, hitModels: def.hitModels, merged: true });
            } catch (_) {}
            releasePool();
            return { rows: deduped, exportResult: null, merged: true };
        }

        // 常规独立导出：丢给 flushWorker 异步写盘
        try { TASKOP.fileExporting(def.id); } catch (_) {}
        const exportOpt = Object.assign({}, pointDef, {
            fileNameId: def.fileNameId,
            fileName: def.fileName,
            name: def.exportName || pointDef.name,
            model: def.model || pointDef.model,
            exportMode: def.exportMode || exportMode,
            virtual: !!def.isVirtual,
        });
        enqueueExport({
            rows: deduped,
            opt: exportOpt,
            onDone: (err) => {
                if (err) {
                    try { TASKOP.fileFail(def.id, '导出失败：' + (err.message || String(err))); } catch (_) {}
                } else {
                    try { TASKOP.fileDone(def.id, { rows: deduped.length, fileName: def.fileName, hitModels: def.hitModels }); } catch (_) {}
                }
            },
        });
        releasePool();
        return { rows: deduped, exportResult: null };
    }

    // 从绑定接口返回行里抽取唯一虚拟码
    function extractVirtualCodes(rows) {
        const set = new Set();
        (rows || []).forEach(r => {
            const code = r && (r.moduelCode || r.moduleCode || r.virtualCode);
            if (code) set.add(String(code).trim());
        });
        return Array.from(set);
    }

    function launchFile(def, ctx) {
        if (!def.id) def.id = idAllocator.next();
        return filePool.acquire().then(() => runFileUnit(def, ctx))
            .catch(err => { try { console.warn('[runner] 文件异常：', err); } catch (_) {} });
    }

    // 绑定通道专用 launch：走独立 bindPool（串行），不占主文件并发
    function launchBindingFile(def, ctx) {
        if (!def.id) def.id = idAllocator.next();
        return bindPool.acquire().then(() => runFileUnit(def, ctx))
            .catch(err => { try { console.warn('[runner] 绑定通道异常：', err); } catch (_) {} });
    }

    // ================================================================
    // 【v4.1.2 新设计】包码模式虚拟码绑定阶段：
    //   · 在主文件并发启动的同时就异步启动，不阻塞主调度；
    //   · split 模式下按型号分别抽样包码、分别发绑定请求，结果按型号归集；
    //   · merge 模式下一次抽样 allCodes 绑定；
    //   · 绑定通道走独立串行池（bindPool），接口本身也是串行；
    //   · 主文件全部完成后 await 绑定结果，再启动第二阶段虚拟测点查询。
    // 返回 Promise<{ virtualCodesByModel: { model|'__ALL__': [code,...] } }>
    // ================================================================
    function startVirtualBindingEarly(ctx, allCodes, codesByModel, virtualPhase) {
        const bindGroups = virtualPhase.bindGroups || [];
        if (!bindGroups.length || !virtualPhase.bindCodes.length) {
            return Promise.resolve({ virtualCodesByModel: {} });
        }
        emitProgress(8, `虚拟码绑定：按型号抽样启动（${bindGroups.length} 组，与主查询并行）…`);

        // 为每个型号构造一个独立的绑定 FileUnit（弹窗显示进度 + 跑完导出虚拟码清单 xlsx）
        const bindDefs = [];
        bindGroups.forEach((bg, idx) => {
            const sample = randomExtract(bg.codes, CONFIG.VIRTUAL_SAMPLE_RATIO);
            if (!sample.length) return;
            const def = PLANNER.buildBindingFileUnit({
                sampleCodes: sample,
                model: bg.model,
                idMap: ctx.idMap, CONFIG,
                utils: { sliceArray, buildFileName },
                exportMode: ctx.exportMode,
                batchIndex: idx + 1,
                batchTotal: bindGroups.length,
            });
            def.id = idAllocator.next();
            bindDefs.push(def);
        });

        if (!bindDefs.length) {
            return Promise.resolve({ virtualCodesByModel: {} });
        }

        // 追加到弹窗（绑定文件用自身 title「0-<型号>-虚拟码绑定」渲染为独立卡片）
        // v5.6.4 回退 v5.6.2 的 internal 标记：绑定文件由 buildBindingFileUnit 生成时
        // 已带正确 title（并非「未命名文件」），被误诊为需要过滤；过滤后其任务仍计入
        // 顶部统计却不渲染卡片，造成「统计数 > 可见格子数」的口径不一致。
        bindDefs.forEach(d => TASKOP.appendFile(d));

        // 立即并发启动——但 bindPool 上限是 1，实际会串行执行；与 filePool 并行
        const bindPromises = bindDefs.map(d => launchBindingFile(d, ctx));

        // 返回一个 Promise，等所有绑定完成后按型号归集虚拟码
        return Promise.all(bindPromises).then(results => {
            const virtualCodesByModel = {};
            results.forEach((res, i) => {
                const model = bindDefs[i].bindingModel || '';
                const key = model || '__ALL__';
                const codes = (res && res.exportResult && res.exportResult.filterResKey) || [];
                virtualCodesByModel[key] = codes;
                console.log(`%c虚拟码绑定完成（${model || '全部型号'}）：抽样 ${bindDefs[i].tasks[0] ? (bindDefs[i].tasks.reduce((a,t)=>a+(t.meta.codeStr?t.meta.codeStr.split(',').length:0),0)) : 0} 包码 → ${codes.length} 条虚拟码`, 'color:#f59e0b');
            });
            return { virtualCodesByModel };
        }).catch(err => {
            console.warn('[runner] 虚拟码绑定阶段异常：', err);
            return { virtualCodesByModel: {}, error: err };
        });
    }

    // ================================================================
    // 回填配置表 ID（v5.6.13：已取消「回填配置表文件」的导出）
    // ================================================================
    // 说明：原先在此把 queryTagIdChain 得到的 tagId 回填进配置表并导出
    //       `…_ID回填_日期.xlsx` 文件；现在不再生成/下载该导出文件。
    //       采集编码 ID 的获取、按域名缓存、以及回填运行时配置与历史
    //       （exporter.applyTagIdUpdates / utils.loadCache·saveCache）全部保留。

    // ================================================================
    // 包码模式虚拟测点第二阶段：等待提前并行启动的绑定结果 → 按型号构造虚拟文件 → 并发查询
    // ================================================================
    async function finalizeVirtualPhase(ctx, bindPhasePromise, virtualPhase) {
        // 等待绑定通道完成（如果绑定早已并行完成，这里会立刻 resolve）
        emitProgress(88, '等待虚拟码绑定完成…');
        const { virtualCodesByModel } = await bindPhasePromise;

        // 统计所有虚拟码总数
        let totalVCodes = 0;
        Object.keys(virtualCodesByModel).forEach(k => { totalVCodes += (virtualCodesByModel[k] || []).length; });
        if (!totalVCodes) {
            console.log('虚拟码绑定：未获取到虚拟码，跳过虚拟测点查询');
            return;
        }

        console.log(`%c虚拟码全部反查完成：共 ${totalVCodes} 条，开始按型号构造虚拟测点文件`, 'color:red');

        // 按型号构造虚拟文件
        const vFiles = PLANNER.buildVirtualFilesForBindPhase({
            virtualPointsForQuery: virtualPhase.virtualPointsForQuery,
            virtualCodesByModel,
            idMap: ctx.idMap, CONFIG,
            utils: { formatDateTime, sliceArray, buildFileName },
            exportMode: ctx.exportMode,
        });
        vFiles.forEach(f => { f.id = idAllocator.next(); });

        if (!vFiles.length) { console.log('虚拟测点：无需要查询的文件（可能型号虚拟码都为空）'); return; }

        emitProgress(93, `虚拟测点查询（${vFiles.length} 个文件）…`);
        vFiles.forEach(f => TASKOP.appendFile(f));
        stats.totalTasks += vFiles.reduce((a, f) => a + f.tasks.length, 0);
        await sleep(200);
        // 虚拟文件查询走主并发池（和普通文件一样，3路并发）
        await Promise.all(vFiles.map(f => launchFile(f, ctx)));
    }

    // ================================================================
    // 主入口
    // ================================================================
    async function main() {
        try {
            _fSeq = 0;
            TASKOP.resetRunId();
            resetStats();
            _logReset(); // v5.4.7：重置运行日志收集器
            // v5.4.0：重置全局导出队列，保证每次 run 独立
            _exportQueue = _makeQ();
            _flushDrainWaiters = [];
            _flushRunning = false;
            // v5.0.1 修复：每次 run 先重置 CPK 累积结果，避免上次运行数据污染本次汇总表
            if (CPK && typeof CPK.reset === 'function') CPK.reset();
            // v5.2.4：每次 run 开始重置端点闸门状态（清空上次 run 的 running/队列/熔断计数），
            // 避免上一次运行结束时正好熔断的状态被带到这一次，导致第一批请求被无故拦在 open 状态
            if (window.__CALB_MES_ENDPOINT_GATE__ && typeof window.__CALB_MES_ENDPOINT_GATE__._reset === 'function') {
                window.__CALB_MES_ENDPOINT_GATE__._reset();
            }

            // ---- 1. 运行时准备 ----
            if (window.CALB_MES_RUNTIME && typeof window.CALB_MES_RUNTIME.ready === 'function') {
                window.CALB_MES_RUNTIME.ready();
            }
            const rt = window.__CALB_MES_RUNTIME_CONFIG__;
            if (!rt) throw new Error('运行时配置未就绪');

            const MEASURE_POINTS = window.CALB_MES_MEASURE_POINTS || [];
            const VIRTUAL_POINTS = window.CALB_MES_VIRTUAL_POINTS || [];

            const queryMode = window.CALB_MES_QUERY_MODE || 1;
            const timeRange = window.CALB_MES_TIME_RANGE || {};
            const sliceUnitKey = window.CALB_MES_SLICE_UNIT || CONFIG.DEFAULT_SLICE_UNIT;
            const isManual = window.CALB_MES_IS_MANUAL === true;
            const cpkEnabled = window.__CALB_MES_CPK_ENABLED__ !== false;
            const mergeAllEnabled = window.__CALB_MES_MERGE_ALL_ENABLED__ === true;
            const exportMode = isManual ? 'split' : (window.CALB_MES_EXPORT_MODE || rt.exportMode || 'merge');

            const allCodes = parsePastedCodes(CONFIG.MATERIAL_LOT_CODES_RAW);
            const codesByModel = (rt.codesByModel && typeof rt.codesByModel === 'object') ? rt.codesByModel : {};

            // ---- 2. 时间分片 ----
            let timeSlices = [];
            let timeRangeLabel = '-';
            const isTimeMode = queryMode === 2;
            if (isTimeMode) {
                const fromDate = parseDateTime(timeRange.fromFormatted);
                const toDate = parseDateTime(timeRange.toFormatted);
                const stepMs = (CONFIG.SLICE_UNIT && CONFIG.SLICE_UNIT[sliceUnitKey]) || CONFIG.MAX_SLICE_SPAN;
                timeSlices = generateTimeSlices(fromDate, toDate, stepMs);
                timeRangeLabel = `${timeRange.fromFormatted || ''} ~ ${timeRange.toFormatted || ''}`;
                console.log(`📌 时间区间：${timeRangeLabel}，共 ${timeSlices.length} 片`);
            }
            console.log(`📌 查询模式：${isTimeMode ? '② 时间区间+采集项' : '① 包码+采集项'}，导出模式：${exportMode}${isManual ? '（手动输入）' : ''}`);

            // ---- 3. 采集编码 ID 链式查询 ----
            const tagCodeSet = new Set();
            MEASURE_POINTS.forEach(p => (p.codes || []).forEach(c => tagCodeSet.add(c.code)));
            // 时间+配置表模式：虚拟测点也要查 ID；包码模式下虚拟测点走绑定反查，但其 tagCode 也需要 ID
            VIRTUAL_POINTS.forEach(p => (p.codes || []).forEach(c => tagCodeSet.add(c.code)));
            const tagCodeList = Array.from(tagCodeSet).filter(Boolean);

            let idMap = {};
            if (tagCodeList.length) {
                emitProgress(3, `采集编码 ID 链式查询（0/${tagCodeList.length}）…`);
                let cache = {};
                try { const loaded = await loadCache(); cache = (loaded && loaded.cache) || {}; } catch (_) {}
                let idRes = { results: {}, updates: [], failed: [], log: [] };
                try { idRes = (await queryTagIdChain(tagCodeList, cache)) || idRes; }
                catch (err) { console.warn('[runner] ID 链式查询异常：', err); }
                idMap = idRes.results || {};
                if (Object.keys(idMap).length) { try { await saveCache(idMap); } catch (_) {} }
                if (idRes.updates && idRes.updates.length) { try { EXPORTER.applyTagIdUpdates(idRes.updates); } catch (_) {} }
                if (idRes.log && idRes.log.length) { try { appendLogs(idRes.log); } catch (_) {} }
                if (idRes.failed && idRes.failed.length) console.warn(`⚠️ ${idRes.failed.length} 个编码未查询到 ID，将跳过其对应查询`);
            }
            // 回填 tagIdList
            const fillTagIdList = (p) => {
                if (!p || !p.codes) return;
                p.codes.forEach(c => { if ((!c.id) && idMap[c.code]) c.id = idMap[c.code]; });
                const ids = p.codes.map(c => idMap[c.code] || c.id).filter(Boolean);
                if (ids.length) p.tagIdList = ids.join(',');
            };
            MEASURE_POINTS.forEach(fillTagIdList);
            VIRTUAL_POINTS.forEach(fillTagIdList);
            window.CALB_MES_TAG_ID_MAP = idMap;

            // ---- 4. 交给 planner 做决策 ----
            const plan = PLANNER.buildPlan({
                queryMode, isManual, exportMode, cpkEnabled,
                measurePoints: MEASURE_POINTS,
                virtualPoints: VIRTUAL_POINTS,
                allCodes, codesByModel, timeSlices, idMap, CONFIG,
                utils: { formatDateTime, sliceArray, buildFileName },
            });
            const files = plan.files;
            files.forEach(f => { if (!f.id) f.id = idAllocator.next(); });

            // ---- 4b. 预估请求数安全阀（v4.0.x 行为，重写 runner 时漏补）----
            // 目的：在真正发请求前先按规划结果估算总量，超过硬阈值直接阻断，
            // 避免一次点导出就把网关打爆（比 MAX_RETRY 重试更有意义的是根本不发）。
            // 估算值来自 planner.totalEstimate（常规任务 + 绑定批次），是下发前的纯计算，无副作用。
            const estTotalRequests = plan.totalEstimate || 0;
            console.log(`📊 预估总请求数：约 ${estTotalRequests} 次`);
            if (estTotalRequests > CONFIG.MAX_REQUEST_BLOCK) {
                const msg = `预估请求数过多（约 ${estTotalRequests} 次），超过安全阈值，请缩小时间范围或减少包码数量`;
                console.error('[CALB_MES] ' + msg);
                emitError(msg);
                return;
            }
            if (estTotalRequests > CONFIG.MAX_REQUEST_WARNING) {
                console.log(`ℹ️ 预估请求数较多（约 ${estTotalRequests} 次），查询可能耗时较长，请耐心等待`);
            }

            // ---- 5. TASKOP.plan → 并发调度第一阶段 ----
            TASKOP.plan({
                mode: isTimeMode ? 'time' : 'code',
                isManual, cpkEnabled, timeRangeLabel,
                codeCount: isManual ? MEASURE_POINTS.length : allCodes.length,
                files,
            });
            const totalFirstPhase = files.reduce((a, f) => a + f.tasks.length, 0);
            stats.totalTasks = totalFirstPhase;
            console.log(`📦 文件规划完成：共 ${files.length} 个文件，${totalFirstPhase} 个任务（策略：${plan.virtualPhase.strategy}）`);

            const ctx = { cpkEnabled, exportMode, mergeAllEnabled, idMap, queryMode, timeSlices, isManual };
            emitProgress(10, FORCE_SINGLE
                ? `开始查询（${files.length} 个文件，全局单路串行，同文件优先）…`
                : `开始查询（${files.length} 个文件，并发上限 ${MAX_FILE_CONCURRENCY}）…`);

            // 【关键改动：虚拟码绑定提前并行启动】
            // 如果是包码模式 + 存在虚拟测点，绑定通道在主文件启动的同时就开始跑，
            // 走独立 bindPool（串行），不占主 3 路并发，与主查询并行，尽早完成。
            let bindPhasePromise = Promise.resolve({ virtualCodesByModel: {} });
            const vstrat = plan.virtualPhase.strategy;
            const hasVirtual = VIRTUAL_POINTS && VIRTUAL_POINTS.length > 0;
            const needLaterPhase = (vstrat === 'bind-then-query' && hasVirtual);
            // 【v4.1.6】后续还有虚拟测点阶段时先 "hold"：
            // 主阶段最后一批文件跑完，到虚拟文件被追加进弹窗之间有一段空档（等绑定 +
            // 构造文件），若不 hold，接收端的静默窗口会把这段空档判定为"全部完成"，
            // 提前触发自动长截图，导致截图与统计漏掉后续追加的虚拟文件。
            if (needLaterPhase) TASKOP.hold('虚拟测点阶段');
            if (vstrat === 'bind-then-query' && hasVirtual) {
                bindPhasePromise = startVirtualBindingEarly(ctx, allCodes, codesByModel, plan.virtualPhase);
            }

            // 主文件并发启动
            const mainResults = [];
            const mainPromises = files.map(f => launchFile(f, ctx).then(r => { mainResults.push(r); return r; }));
            const mainPhasePromise = Promise.all(mainPromises);

            // 等待主文件完成
            await mainPhasePromise;

            // ---- 6.5 所有文件合并导出（v5.3.0）：收集所有非绑定文件的 deduped 数据，统一导出一份 Excel ----
            if (mergeAllEnabled) {
                try {
                    emitProgress(92, '正在合并所有文件数据并导出…');
                    // 给每个文件 card 显示"导出中"状态
                    files.forEach(f => {
                        if (f && !f.isBinding) TASKOP.fileExporting(f.id);
                    });
                    await sleep(10);
                    const mergedRows = [];
                    (mainResults || []).forEach(r => {
                        if (r && r.merged && Array.isArray(r.rows) && r.rows.length && !r.failed) {
                            mergedRows.push.apply(mergedRows, r.rows);
                        }
                    });
                    if (mergedRows.length > 0) {
                        // 全文件去重（按内容一致性）——同步做一次（十万级约几十ms，不影响调度）
                        const seen = new Set();
                        const finalMerged = [];
                        mergedRows.forEach(r => {
                            if (!r || typeof r !== 'object') return;
                            // 用一个简单 key 去重：tagCode+recordTime+materialLotCode+tagValue 四元组
                            const k = [r.tagCode, r.recordTime, r.materialLotCode, r.tagValue].join('|');
                            if (seen.has(k)) return;
                            seen.add(k);
                            finalMerged.push(r);
                        });
                        const ts = new Date();
                        const pad = n => String(n).padStart(2, '0');
                        const stamp = `${ts.getFullYear()}${pad(ts.getMonth()+1)}${pad(ts.getDate())}_${pad(ts.getHours())}${pad(ts.getMinutes())}${pad(ts.getSeconds())}`;
                        const mergedFileName = `全量合并数据_${stamp}`;
                        // 丢给 flushWorker 异步写盘（不阻塞主调度），用 Promise 等待结果再 fileDone/fileFail
                        await new Promise(resolveMerge => {
                            enqueueExport({
                                rows: finalMerged,
                                opt: {
                                    fileNameId: 'merge-all',
                                    fileName: mergedFileName,
                                    name: '所有文件合并导出',
                                    model: '',
                                    exportMode: 'merge',
                                    virtual: false,
                                },
                                onDone: (err) => {
                                    if (err) {
                                        console.warn('[runner] 所有文件合并导出失败：', err);
                                        files.forEach(f => {
                                            if (f && !f.isBinding) TASKOP.fileFail(f.id, '合并导出失败：' + (err && err.message ? err.message : String(err)));
                                        });
                                    } else {
                                        console.log(`%c✅ 所有文件合并导出完成，共 ${finalMerged.length} 行`, 'color:#10b981;font-weight:bold');
                                        files.forEach(f => {
                                            if (f && !f.isBinding) {
                                                TASKOP.fileDone(f.id, { rows: finalMerged.length, fileName: mergedFileName, hitModels: f.hitModels || [], merged: true });
                                            }
                                        });
                                    }
                                    resolveMerge();
                                },
                            });
                        });
                    } else {
                        console.warn('[runner] 合并导出模式下无有效数据');
                        files.forEach(f => {
                            if (f && !f.isBinding) TASKOP.fileSkip(f.id, '无数据');
                        });
                    }
                } catch (err) {
                    console.warn('[runner] 合并导出阶段异常：', err);
                }
            }

            // ---- 6. 虚拟测点第二阶段（按 planner 给出的策略路由）----
            if (vstrat === 'bind-then-query') {
                if (hasVirtual) {
                    await sleep(CONFIG.STAGE_GAP_MS);
                    try {
                        await finalizeVirtualPhase(ctx, bindPhasePromise, plan.virtualPhase);
                    } catch (err) {
                        console.warn('[runner] 虚拟测点阶段异常：', err);
                    } finally {
                        // 【v4.1.6】后续阶段结束，恢复自动收尾（正常/异常/无虚拟码都要释放）
                        TASKOP.release();
                    }
                } else {
                    console.log('无虚拟测点配置，跳过绑定阶段');
                }
            } else if (vstrat === 'inline') {
                console.log(`虚拟测点：${VIRTUAL_POINTS.length} 项已随常规测点并发查询`);
            } else {
                // skip：手动模式无虚拟阶段
            }

            // ---- 7. CPK 汇总 ----
            if (cpkEnabled) {
                try { CPK.exportCpkSummary(); } catch (err) { console.warn('[runner] CPK 汇总导出失败：', err); }
            }

            // ---- 8. ID 回填文件导出已取消（v5.6.13）----
            // 采集编码 ID 已在第 6 步按域名缓存并回填运行时配置/历史，此处不再产出回填文件。

            // ---- 8.5 等待所有异步写盘队列排空（v5.4.0：flushWorker 异步执行，必须等它写完再收尾）----
            if (_exportQueue) _exportQueue.done();
            await waitFlushDrain();

            // ---- 9. 汇总 ----
            const finalStats = finalizeStats();
            console.log('%c==================== 全部任务完成 ====================', 'color:#10b981;font-weight:bold');
            printSummary();
            _exportRunLogs(); // v5.4.7：导出运行日志 TXT
            emitDone({ stats: finalStats });
        } catch (err) {
            console.error('[runner] 主流程异常：', err);
            emitError(err && err.message ? err.message : String(err));
            TASKOP.abort(err && err.message ? err.message : String(err));
        }
    }

    window.CALB_MES_RUNNER = { main };

    function waitRuntime() {
        return new Promise(resolve => {
            const check = () => { if (window.__CALB_MES_RUNTIME_CONFIG__) resolve(); else setTimeout(check, 50); };
            check();
        });
    }
    document.addEventListener('calb-mes-start', async () => {
        try { await waitRuntime(); await main(); }
        catch (err) { console.error('[runner] start 异常：', err); emitError(err && err.message ? err.message : String(err)); }
    });
})();
