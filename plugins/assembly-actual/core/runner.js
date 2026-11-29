/* ================================================================
 * plugins/assembly-actual/core/runner.js — 装配实际主流程编排 v5.4.4
 *
 * 三种导出模式（mode）：
 *   1 (nameOnly)   只导物料名称(电池包号)：仅一阶段分片查询
 *   2 (full)       导出全量数据：一阶段查询 → 拿到所有eoId → 每个eoId二阶段联查
 *   3 (relation)   导出对应关系：一阶段查询 → 每个eoId联查 → 过滤materialLotCode
 *
 * v5.4.4 事件循环级重构（对照 JS 单线程/微任务/宏任务模型）：
 *   1. 并发池用 scheduler.makeConcurrencyPool（中央 ISR 心跳、心跳日志、drain 保证），
 *      替换 v5.4.3 手写的 runTaskQueueV2——旧实现存在 acquire 后 running++ 不同步、
 *      微任务链堆积导致的死锁风险；scheduler 版本经过单测验证，0 丢任务。
 *   2. 请求通道单任务 <1ms（只做 TASKOP.start → fetch → 丢队列 → TASKOP.succeed → release）。
 *   3. resultWorker 用 scheduler.runInTimeSlice 做 4ms 时间片轮转，
 *      微任务 yield + 宏任务 yield 组合，不霸占主线程。
 *   4. flushWorker 优先用 CALB_MES_XLSX.exportToFile（Web Worker 后台写盘，主线程零 CPU 开销），
 *      Worker 不可用时降级为主线程分批同步导出；导出后前后 yieldToMain。
 *   5. 所有 wait 信号都加 waitWithTimeout（30s/60s）兜底，避免静默死锁。
 *   6. 端点闸门事件驱动（已在 endpoint-gate.js 里改为事件驱动，无 50~130ms 轮询）。
 *
 * 三通道：
 *   请求通道（纯网络IO） ────push原始rows───▶ resultWorker（数据处理+切批）
 *                                                    │
 *                                                    ▼ enqueue批次
 *                                              flushWorker（异步写盘：Worker优先，主线程降级）
 * ================================================================ */
(function () {
    'use strict';

    const U = window.CALB_MES_UTILS;
    const {
        sliceArray, sleep, emitProgress, emitDone, emitError,
        stats, resetStats, finalizeStats, printSummary,
        CONFIG, formatDate,
    } = U;
    const ASM_API = window.CALB_MES_ASSEMBLY_API;
    const ASM_COLS = window.CALB_MES_ASSEMBLY_COLUMNS;
    const SCHED = window.CALB_MES_SCHEDULER;
    const XLSX_EXPORTER = window.CALB_MES_XLSX;

    // ========== 调度/让出工具（统一走 scheduler） ==========
    function yieldToMain() {
        if (SCHED && typeof SCHED.yieldToMain === 'function') return SCHED.yieldToMain();
        return new Promise(function (r) { setTimeout(r, 0); });
    }
    function yieldMicrotask() {
        if (SCHED && typeof SCHED.yieldMicrotask === 'function') return SCHED.yieldMicrotask();
        return Promise.resolve();
    }
    function nextTick(cb, prio) {
        if (SCHED && typeof SCHED.scheduleTask === 'function') {
            SCHED.scheduleTask((typeof prio === 'number') ? prio : SCHED.PRIO.NET, cb);
        } else {
            setTimeout(function () { try { cb(); } catch (e) { console.warn('[asm] nextTick error:', e); } }, 0);
        }
    }
    function waitWithTimeout(promise, ms, label) {
        if (SCHED && typeof SCHED.waitWithTimeout === 'function') {
            return SCHED.waitWithTimeout(promise, ms, label);
        }
        let timer;
        return Promise.race([
            promise,
            new Promise(function (_, rej) {
                timer = setTimeout(function () { rej(new Error('[asm] ' + label + ' 超时（' + ms + 'ms）')); }, ms);
            })
        ]).finally(function () { clearTimeout(timer); });
    }

    // ========== 异步队列（复用 shared/queue.js，带降级） ==========
    function makeFallbackQueue() {
        const buf = []; const waiters = []; let closed = false; let ended = false;
        function wake() {
            while (waiters.length && (buf.length || closed || ended)) {
                const w = waiters.shift();
                if (closed) return w({ value: undefined, done: true, error: 'shutdown' });
                if (buf.length) return w({ value: buf.shift(), done: false });
                if (ended) return w({ value: undefined, done: true });
            }
        }
        return {
            push(v) { if (closed) return false; buf.push(v); wake(); return true; },
            take() {
                return new Promise(function (res) {
                    if (closed) return res({ value: undefined, done: true, error: 'shutdown' });
                    if (buf.length) return res({ value: buf.shift(), done: false });
                    if (ended) return res({ value: undefined, done: true });
                    waiters.push(res);
                });
            },
            done() { ended = true; wake(); },
            shutdown() { closed = true; buf.length = 0; wake(); },
            size() { return buf.length; },
            isClosed() { return closed; },
            isEnded() { return ended && buf.length === 0; },
        };
    }
    function makeQueue() {
        try {
            if (window.SHARED_ASYNC_QUEUE && typeof window.SHARED_ASYNC_QUEUE.makeAsyncQueue === 'function') {
                return window.SHARED_ASYNC_QUEUE.makeAsyncQueue();
            }
        } catch (_) {}
        return makeFallbackQueue();
    }

    const TASKOP = window.CALB_MES_TASK_OP || {
        plan() {}, start() {}, succeed() {}, fail() {}, skip() {}, retry() {}, abort() {},
        fileExporting() {}, fileDone() {}, fileFail() {}, fileSkip() {},
        appendTasks() {}, appendFile() {}, resetRunId() {}, hold() {}, release() {},
    };

    // ===== 常量 =====
    const CHUNK_SIZE = 300;
    const EFFECTIVE_CHUNK = (CONFIG && CONFIG.ASSEMBLY_CHUNK_SIZE) || CHUNK_SIZE;
    const DL_CONCURRENCY_DEFAULT = 6;
    const DL_BATCH_ROWS_DEFAULT = 100000;
    const INFER_SAMPLE_ROWS = 200;
    const CPU_BUDGET_MS = SCHED ? (SCHED.BUDGET_MS || 4) : 4;
    const PROGRESS_EVERY = 30;
    const WAIT_STAGE1_TIMEOUT_MS = 60000;
    const WAIT_STAGE2_TIMEOUT_MS = 180000;
    const WAIT_FLUSH_TIMEOUT_MS = 120000;

    // ===== ID 分配 =====
    let _fSeq = 0, _tSeq = 0;
    const nextFileId = function () { _fSeq++; return 'asm_f_' + Date.now().toString(36) + '_' + _fSeq; };
    const nextTaskId = function () { _tSeq++; return 'asm_t_' + Date.now().toString(36) + '_' + _tSeq; };

    const FORCE_SINGLE = !!(CONFIG && CONFIG.FORCE_SINGLE_SERIAL);
    const MAX_FILE_CONCURRENCY = FORCE_SINGLE ? 1 : ((CONFIG && CONFIG.MAX_CONCURRENCY) || 3);
    const DL_CONCURRENCY = FORCE_SINGLE ? 1 : ((CONFIG && CONFIG.ASSEMBLY_DL_MAX_CONCURRENCY) || DL_CONCURRENCY_DEFAULT);
    const DL_BATCH_ROWS = ((CONFIG && CONFIG.ASSEMBLY_DL_BATCH_ROWS) | 0) || DL_BATCH_ROWS_DEFAULT;
    const STAGGER_MS = ((CONFIG && CONFIG.ASSEMBLY_STAGGER_MS) | 0) || 30;

    // ================================================================
    // 列/文件名工具
    // ================================================================
    function inferColumns(rows) {
        const keys = [];
        const seen = new Set();
        const sampleLen = Math.min(rows.length, INFER_SAMPLE_ROWS);
        for (let i = 0; i < sampleLen; i++) {
            const r = rows[i];
            if (!r || typeof r !== 'object') continue;
            const rk = Object.keys(r);
            for (let j = 0; j < rk.length; j++) {
                const k = rk[j];
                if (!seen.has(k)) { seen.add(k); keys.push(k); }
            }
        }
        return keys.map(function (k) { return { key: k, title: k, name: k, field: k, headerName: k, width: 12 }; });
    }
    function buildTableByColumns(rows, modeName, opts) {
        if (!ASM_COLS || typeof ASM_COLS.buildTableByColumns !== 'function') return null;
        return ASM_COLS.buildTableByColumns(rows, modeName, opts);
    }
    function buildExportFileName(modeName, batchSeq) {
        const date = formatDate();
        const suffix = {
            nameOnly: '只导物料名称',
            full: '全量数据',
            relation: '对应关系',
        }[modeName] || '源数据';
        const base = '装配实际_原材料反向查询包码_' + date + '_' + suffix;
        if (batchSeq && batchSeq > 0) return base + '_第' + batchSeq + '批.xlsx';
        return base + '.xlsx';
    }

    // ===== 运行日志内存收集（不刷屏控制台，任务结束后导出 txt） =====
    let _runLogs = [];
    let _tRunStart = 0;
    function _logReset() { _runLogs = []; _tRunStart = Date.now(); }
    function addLog(level, msg) {
        try {
            const ts = ((Date.now() - _tRunStart) / 1000).toFixed(2);
            _runLogs.push('[' + ts + 's][' + level + '] ' + msg);
        } catch (_) {}
    }
    // 暴露给同插件 api.js（api 先加载、runner 后加载，故 api 通过 window 钩子写日志）
    window.__CALB_ASM_ADD_LOG__ = addLog;
    function exportRunLogs() {
        try {
            const now = new Date();
            const pad = function (n) { return n < 10 ? '0' + n : '' + n; };
            const tsStr = '' + now.getFullYear() + pad(now.getMonth() + 1) + pad(now.getDate()) + '_' + pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds());
            const lines = [];
            lines.push('==== CALB MES 装配实际 · 运行日志 ====');
            lines.push('导出时间：' + now.toLocaleString());
            lines.push('总耗时：' + ((Date.now() - _tRunStart) / 1000).toFixed(2) + 's');
            lines.push('日志条数：' + _runLogs.length);
            lines.push('====================================');
            lines.push('');
            lines.push.apply(lines, _runLogs);
            const blob = new Blob([lines.join('\n')], { type: 'text/plain;charset=utf-8' });
            const fn = '装配实际运行日志_' + tsStr + '.txt';
            if (window.CALB_MES_UTILS && typeof window.CALB_MES_UTILS.triggerDownload === 'function') {
                window.CALB_MES_UTILS.triggerDownload(blob, fn);
            } else {
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a'); a.href = url; a.download = fn;
                document.body.appendChild(a); a.click(); a.remove();
                setTimeout(function () { try { URL.revokeObjectURL(url); } catch (_) {} }, 1000);
            }
            addLog('INFO', '运行日志已导出 → ' + fn);
        } catch (e) { /* 日志导出失败不影响主流程 */ }
    }

    /**
     * 优先走 Web Worker 异步导出；Worker 不可用时降级主线程同步导出（exportRawSync）。
     * 主线程路径保持兼容，但在 10 万行级别可能短暂阻塞——Worker 模式是首选。
     */
    async function exportRowsAsync(rows, fileName, modeName, colOpts) {
        if (!rows || !rows.length) return 0;

        // 构造列配置（根据 compact/extraState 过滤默认/拓展列）
        let cols = null;
        let header = null;
        let body = null;

        const t = buildTableByColumns(rows, modeName, colOpts || null);
        if (t && t.cols && t.cols.length) {
            // ASM_COLS 固定列模式：导出通道按 field 取值，故需把列配置的 key 映射为 field
            // （缺失该映射会导致 Worker 异步导出时所有数据列取不到值 → 只有表头没有内容）
            cols = t.cols.map(function (c) {
                return { field: c.key, headerName: c.title, title: c.title, width: c.width };
            });
            header = t.header;
            body = t.body;
        } else {
            const keys = inferColumns(rows);
            cols = keys.map(function (k) { return { field: k.field, headerName: k.headerName, width: 12 }; });
            header = keys.map(function (k) { return k.headerName; });
            body = rows.map(function (r) {
                return cols.map(function (c) {
                    const v = r[c.field];
                    return (v == null ? '' : v);
                });
            });
        }

        // 构造 XLSX bridge 需要的 rows（对象数组，field 对应字段名）
        const aoaRows = [header].concat(body || []);
        const objRows = new Array(aoaRows.length - 1);
        for (let i = 1; i < aoaRows.length; i++) {
            const line = aoaRows[i];
            const obj = {};
            for (let j = 0; j < cols.length; j++) {
                obj[cols[j].field] = line[j];
            }
            objRows[i - 1] = obj;
        }

        // 优先 Worker 异步导出
        if (XLSX_EXPORTER && typeof XLSX_EXPORTER.exportToFile === 'function') {
            try {
                await XLSX_EXPORTER.exportToFile({
                    rows: objRows,
                    columns: cols,
                    filename: fileName,
                    sheetName: '装配实际',
                });
                addLog('INFO', '导出成功（Worker异步）：' + cols.length + ' 列 × ' + rows.length + ' 行 → ' + fileName);
                return rows.length;
            } catch (werr) {
                addLog('WARN', 'Worker 导出失败，降级主线程导出：' + (werr && werr.message));
                console.warn('[装配实际] Worker 导出失败，降级主线程导出：', werr && werr.message);
            }
        }

        // 降级：主线程同步 XLSX（保留原有 triggerXlsxDownload 路径）
        if (typeof U.triggerXlsxDownload === 'function') {
            U.triggerXlsxDownload(fileName, cols, aoaRows, '装配实际');
            addLog('INFO', '导出成功（同步降级）：' + cols.length + ' 列 × ' + rows.length + ' 行 → ' + fileName);
            return rows.length;
        }
        addLog('ERROR', '无可用导出通道');
        console.error('[装配实际] 无可用导出通道');
        return 0;
    }

    // ================================================================
    // flushWorker：独立异步写盘通道（Worker 优先）
    // ================================================================
    function makeFlushWorker(fileId) {
        const q = makeQueue();
        let running = false;
        let drainWaiters = [];
        const state = { seq: 0, totalExported: 0 };

        // v5.6.5：meta.afterTaskId = 本批数据最后落到的任务格 id，供弹窗把分隔条插到对应位置
        function enqueue(rows, modeName, colOpts, meta) {
            state.seq++;
            const fileName = buildExportFileName(modeName, state.seq);
            q.push({
                rows: rows, fileName: fileName, modeName: modeName, colOpts: colOpts || null, seq: state.seq,
                afterTaskId: (meta && meta.afterTaskId != null) ? meta.afterTaskId : null
            });
            if (!running) nextTick(run, SCHED ? SCHED.PRIO.FLUSH : 10);
        }
        function finalize() {
            q.done();
            return drain();
        }

        async function run() {
            if (running) return;
            running = true;
            try {
                while (true) {
                    // 写盘前先让出主线程，避免和请求通道争 CPU
                    await yieldToMain();
                    const { value: item, done } = await q.take();
                    if (done) break;
                    if (!item) continue;
                    try {
                        const n = await exportRowsAsync(item.rows, item.fileName, item.modeName, item.colOpts);
                        state.totalExported += n;
                        stats.normalCount++;
                        // 每批导出完成 → 通过 taskOp 通知弹窗绘制「✓ 已导出第N批」分隔条，
                        // 同时下一批从新行开始，导出截图也能同步展示该分隔
                        try {
                            if (TASKOP && typeof TASKOP.batchDone === 'function') {
                                TASKOP.batchDone(fileId, {
                                    seq: item.seq,
                                    fileName: item.fileName,
                                    rows: n,
                                    afterTaskId: item.afterTaskId != null ? item.afterTaskId : null
                                });
                            }
                        } catch (_) {}
                        // 释放大数组引用
                        item.rows = null;
                    } catch (e) {
                        console.error('[装配实际] 分批导出异常（第' + item.seq + '批）：', e);
                    }
                    // 写盘后再让出，给请求通道/UI 时间
                    await yieldToMain();
                }
            } catch (err) {
                console.error('[asm] flushWorker 异常：', err);
            } finally {
                running = false;
                const waiters = drainWaiters.slice();
                drainWaiters.length = 0;
                waiters.forEach(function (w) { nextTick(w, 0); });
            }
        }

        function drain() {
            const self = this;
            return new Promise(function (resolve) {
                const start = Date.now();
                (function wait() {
                    if (!running && q.size() === 0) {
                        return resolve({ totalBatches: state.seq, totalExported: state.totalExported });
                    }
                    if (Date.now() - start > WAIT_FLUSH_TIMEOUT_MS) {
                        console.warn('[asm] flushWorker drain 超时，已导出 ' + state.totalExported + ' 行');
                        return resolve({ totalBatches: state.seq, totalExported: state.totalExported, timeout: true });
                    }
                    drainWaiters.push(wait);
                })();
            });
        }
        function shutdown() { try { q.shutdown(); } catch (_) {} }

        return { enqueue, finalize, drain, shutdown, getSeq: function () { return state.seq; }, getTotal: function () { return state.totalExported; } };
    }

    // ================================================================
    // resultWorker：独立异步数据处理通道，4ms 时间片轮转
    //   · stage1-chunk：收集 stage1Rows + eoId 去重
    //   · stage2-dl：relation 过滤 → 累积 activeBuf → 10 万行切批 enqueue flush
    //   · 三缓冲环形切换（active/flushing/free）：O(1) 指针切批
    // ================================================================
    function makeResultWorker(fileDef, flushWorker, stage2State, colOpts) {
        const resultQ = makeQueue();
        let running = false;
        // 三缓冲
        let activeBuf = [];
        let flushingBuf = null;
        let freeBuf = null;
        let activeBufCount = 0;
        // 一阶段收集
        const stage1Rows = [];
        const seenEoIds = new Set();
        const pendingEoIds = [];
        // eoId → 一阶段父级信息（电池包条码 / 作业号），供二阶段结果行回填「条码」「执行作业」
        const eoIdToParent = new Map();
        let stage1Done = false;
        let stage2Done = false;
        const finishWaiters = [];
        let stage1Count = 0;
        let stage2Count = 0;
        // 阶段同步
        const stage1ReadyWaiters = [];
        const stage2FlushedWaiters = [];
        let stage1InQueueCount = 0;
        let stage2InQueueCount = 0;
        let lastDlTaskId = null;   // v5.6.5：最近处理过的二阶段任务格 id（末批分隔条的落位依据）

        function enqueueChunk(task, rawRows) {
            stage1InQueueCount++;
            resultQ.push({ kind: 'chunk', task, rows: rawRows || [] });
            if (!running) nextTick(run, SCHED ? SCHED.PRIO.RESULT : 0);
        }
        function enqueueDl(task, rawRows) {
            stage2InQueueCount++;
            resultQ.push({ kind: 'dl', task, rows: rawRows || [] });
            if (!running) nextTick(run, SCHED ? SCHED.PRIO.RESULT : 0);
        }
        function enqueueTaskFail(task, err, stage) {
            resultQ.push({ kind: 'fail', task, err, stage });
            if (!running) nextTick(run, SCHED ? SCHED.PRIO.RESULT : 0);
        }
        function markStage1Done() { stage1Done = true; if (!running) nextTick(run, SCHED ? SCHED.PRIO.RESULT : 0); }
        function markStage2Done() { stage2Done = true; if (!running) nextTick(run, SCHED ? SCHED.PRIO.RESULT : 0); }

        function checkAndCut(afterTaskId) {
            if (activeBufCount < DL_BATCH_ROWS) return;
            flushingBuf = activeBuf;
            activeBuf = freeBuf || [];
            freeBuf = null;
            activeBufCount = 0;
            // v5.6.5：记录本批数据最后落到的任务格，弹窗据此把分隔条插到对应点阵位置
            flushWorker.enqueue(flushingBuf, fileDef.mode, colOpts, { afterTaskId: afterTaskId });
            flushingBuf = null;  // 释放引用，便于 GC
        }

        function checkStage1Ready() { return stage1Done && stage1InQueueCount <= 0; }
        function signalStage1ReadyIfNeeded() {
            if (!checkStage1Ready()) return;
            const waiters = stage1ReadyWaiters.slice();
            stage1ReadyWaiters.length = 0;
            waiters.forEach(function (w) { nextTick(w, SCHED ? SCHED.PRIO.RESULT : 0); });
        }
        function checkStage2Flushed() { return stage2Done && stage2InQueueCount <= 0; }
        function signalStage2FlushedIfNeeded() {
            if (!checkStage2Flushed()) return;
            if (activeBuf.length > 0) {
                flushWorker.enqueue(activeBuf, fileDef.mode, colOpts, { afterTaskId: lastDlTaskId });
                activeBuf = [];
                activeBufCount = 0;
            }
            const waiters = stage2FlushedWaiters.slice();
            stage2FlushedWaiters.length = 0;
            waiters.forEach(function (w) { nextTick(w, SCHED ? SCHED.PRIO.RESULT : 0); });
        }

        async function run() {
            if (running) return;
            running = true;
            try {
                while (true) {
                    signalStage1ReadyIfNeeded();
                    if (checkStage2Flushed()) { signalStage2FlushedIfNeeded(); break; }

                    // stage1 done 且队列空且 stage2 未开始 → 先退出，等主流程触发 stage2
                    if (resultQ.size() === 0 && stage1Done && !stage2Done) {
                        signalStage1ReadyIfNeeded();
                        break;
                    }
                    if (resultQ.size() === 0) {
                        await yieldToMain();
                        continue;
                    }

                    // 时间片内批量处理当前队列里积压的项
                    await processOneTick();
                    await yieldToMain();
                }
            } catch (err) {
                console.warn('[asm] resultWorker 异常：', err);
            } finally {
                running = false;
                const waiters = finishWaiters.slice();
                finishWaiters.length = 0;
                waiters.forEach(function (w) { nextTick(w, 0); });
                signalStage1ReadyIfNeeded();
                signalStage2FlushedIfNeeded();
            }
        }

        async function processOneTick() {
            const tStart = performance.now();
            const isRelation = (fileDef.mode === 'relation');
            const inputSet = fileDef.inputCodeSet;

            while ((performance.now() - tStart) < CPU_BUDGET_MS) {
                if (resultQ.size() === 0) break;

                const { value: item, done } = await resultQ.take();
                if (done) break;
                if (!item) continue;

                if (item.kind === 'chunk') {
                    stage1InQueueCount--;
                    stage1Count++;
                    const raw = item.rows || [];
                    for (let i = 0; i < raw.length; i++) {
                        const r = raw[i];
                        stage1Rows.push(r);
                        const eoId = r && (r.eoId || r.eoid || r.EOID);
                        if (eoId != null && eoId !== '' && !seenEoIds.has(String(eoId))) {
                            seenEoIds.add(String(eoId));
                            pendingEoIds.push(eoId);
                            // 记录该 eoId 的父级信息：条码=电池包条码，执行作业=作业号
                            eoIdToParent.set(String(eoId), {
                                barcode: r.materialLotCode || r.materiallotcode || r.MATERIALLOTCODE || '',
                                eoNum: r.eoNum || r.eonum || r.EONUM || '',
                            });
                        }
                    }
                } else if (item.kind === 'dl') {
                    stage2InQueueCount--;
                    stage2Count++;
                    const raw = item.rows || [];
                    // 按 eoId 取一阶段父级信息，用于回填「条码」「执行作业」两列
                    const parent = (item.task && item.task.eoId != null)
                        ? eoIdToParent.get(String(item.task.eoId))
                        : null;
                    for (let i = 0; i < raw.length; i++) {
                        const r = raw[i];
                        if (!r) continue;
                        if (isRelation) {
                            const mlc = r.materialLotCode || r.materiallotcode || r.MATERIALLOTCODE;
                            if (mlc == null || !inputSet.has(String(mlc).trim())) continue;
                        }
                        // 二次联查接口不返回电池包条码/作业号，由一阶段结果回填（零拷贝，直接挂属性）
                        if (parent) {
                            if (r.parentBarcode === undefined) r.parentBarcode = parent.barcode;
                            if (r.parentEoNum === undefined) r.parentEoNum = parent.eoNum;
                        }
                        activeBuf.push(r);
                        activeBufCount++;
                    }
                    // v5.6.5：记录本批数据最后落到的任务格，随分隔条一起上报
                    if (item.task && item.task.id != null) lastDlTaskId = item.task.id;
                    checkAndCut(item.task && item.task.id != null ? item.task.id : null);
                    if (stage2State && (stage2Count === 1 || stage2Count % PROGRESS_EVERY === 0)) {
                        reportProgress(stage2Count, stage2State.total);
                    }
                } else if (item.kind === 'fail') {
                    if (item.stage === 2 && stage2State) stage2State.stage2FailedCount++;
                }
                // 每处理一个项清一次微任务（不清宏任务，保吞吐）
                await yieldMicrotask();
            }
            if (stage2State && stage2State.total && stage2Count > 0) {
                reportProgress(stage2Count, stage2State.total);
            }
        }

        function reportProgress(done, total) {
            try {
                const pct = Math.round(done / total * 100);
                emitProgress(
                    35 + Math.round(55 * done / total),
                    '二阶段联查 ' + done + '/' + total + '（' + pct + '%），缓冲 ' + (activeBufCount + (flushingBuf ? flushingBuf.length : 0)) + ' 行，已导出 ' + flushWorker.getSeq() + ' 批…'
                );
            } catch (_) {}
        }

        function waitStage1Ready() {
            return waitWithTimeout(new Promise(function (res) {
                if (checkStage1Ready()) return nextTick(res, 0);
                stage1ReadyWaiters.push(res);
                if (!running) nextTick(run, SCHED ? SCHED.PRIO.RESULT : 0);
            }), WAIT_STAGE1_TIMEOUT_MS, '等待stage1数据处理完成');
        }
        function waitStage2Flushed() {
            return waitWithTimeout(new Promise(function (res) {
                if (checkStage2Flushed()) {
                    if (activeBuf.length > 0) {
                        flushWorker.enqueue(activeBuf, fileDef.mode, colOpts, { afterTaskId: lastDlTaskId });
                        activeBuf = []; activeBufCount = 0;
                    }
                    return nextTick(res, 0);
                }
                stage2FlushedWaiters.push(res);
                if (!running) nextTick(run, SCHED ? SCHED.PRIO.RESULT : 0);
            }), WAIT_STAGE2_TIMEOUT_MS, '等待stage2数据处理+切批完成');
        }
        function waitFinish() {
            return new Promise(function (res) { finishWaiters.push(res); });
        }
        function shutdown() { try { resultQ.shutdown(); } catch (_) {} }

        // 注册心跳（调试用）
        if (SCHED && typeof SCHED.registerHeartbeat === 'function') {
            SCHED.registerHeartbeat('asm-rw', function () {
                return { qSize: resultQ.size(), s1q: stage1InQueueCount, s2q: stage2InQueueCount, active: activeBufCount, s1Done: stage1Done, s2Done: stage2Done };
            });
        }

        return {
            enqueueChunk, enqueueDl, enqueueTaskFail,
            markStage1Done, markStage2Done,
            waitStage1Ready, waitStage2Flushed,
            getStage1Rows: function () { return stage1Rows; },
            getPendingEoIds: function () { return pendingEoIds.slice(); },
            getActiveBufCount: function () { return activeBufCount; },
            getStage2Count: function () { return stage2Count; },
            waitFinish, shutdown,
        };
    }

    // ================================================================
    // 请求通道任务执行——纯网络 IO，单任务 <1ms
    // ================================================================
    function fireStartFactory(task, startedBox) {
        return function fireStart() {
            if (startedBox.v) return;
            startedBox.v = true;
            try { TASKOP.start(task.id); } catch (_) {}
        };
    }

    async function runChunkTask(task, rw) {
        const started = { v: false };
        const fireStart = fireStartFactory(task, started);
        fireStart();
        const t0 = Date.now();
        try {
            const codeStr = task.codes.join(',');
            const rows = await ASM_API.queryAssembly({
                fileName: '装配实际',
                onStart: fireStart,
                onRetry: function (info) {
                    try { TASKOP.retry(task.id, '第' + info.attempt + '/' + info.max + '次重试：' + info.reason); } catch (_) {}
                },
            }, codeStr);
            const raw = rows || [];
            rw.enqueueChunk(task, raw);
            try { TASKOP.succeed(task.id, { tookMs: Date.now() - t0, rowCount: raw.length }); stats.completedTasks++; } catch (_) {}
            addLog('INFO', '一阶段分片第' + ((task.meta && task.meta.chunkIndex != null) ? task.meta.chunkIndex + 1 : '?') + '片查询成功，' + (task.codes ? task.codes.length : 0) + '条原材料码，返回 ' + raw.length + ' 行，耗时 ' + (Date.now() - t0) + 'ms');
            return { ok: true };
        } catch (err) {
            rw.enqueueTaskFail(task, err, 1);
            try { TASKOP.fail(task.id, err); stats.failedTasks++; } catch (_) {}
            return { ok: false, err };
        }
    }

    async function runDlTask(task, rw) {
        const started = { v: false };
        const fireStart = fireStartFactory(task, started);
        fireStart();
        const t0 = Date.now();
        try {
            // 启动前微错峰（真实 setTimeout，时间维度错峰拉平并发尖刺）
            if (STAGGER_MS > 0) {
                const jitter = Math.floor(Math.random() * STAGGER_MS);
                if (jitter > 0) await new Promise(function (r) { setTimeout(r, jitter); });
            }
            const rows = await ASM_API.queryDl({
                fileName: '装配实际',
                onStart: fireStart,
                onRetry: function (info) {
                    try { TASKOP.retry(task.id, '第' + info.attempt + '/' + info.max + '次重试：' + info.reason); } catch (_) {}
                },
            }, task.eoId);
            const raw = rows || [];
            rw.enqueueDl(task, raw);
            try { TASKOP.succeed(task.id, { tookMs: Date.now() - t0 }); stats.completedTasks++; } catch (_) {}
            addLog('INFO', '二次联查 eoId=' + task.eoId + ' 成功，返回 ' + raw.length + ' 行，耗时 ' + (Date.now() - t0) + 'ms');
            return { ok: true };
        } catch (err) {
            rw.enqueueTaskFail(task, err, 2);
            try { TASKOP.fail(task.id, err); stats.failedTasks++; } catch (_) {}
            return { ok: false, err };
        }
    }

    // ================================================================
    // 用 scheduler.makeConcurrencyPool 驱动任务队列
    // ================================================================
    function runTaskQueue(tasks, concurrency, runFn, opts) {
        opts = opts || {};
        return new Promise(function (resolve) {
            let done = 0, failed = 0, aborted = false;
            const total = tasks.length;

            function onSucceed(task, result) {
                done++;
                if (result && result.ok === false) {
                    failed++;
                    if (opts.abortOnFail && !aborted) {
                        aborted = true;
                        if (opts.onTaskFail) { try { opts.onTaskFail(task, result.err); } catch (_) {} }
                        // 熔断时把剩余标 skip
                        for (let i = 0; i < tasks.length; i++) {
                            try { TASKOP.skip(tasks[i].id, '前置任务失败，已熔断'); } catch (_) {}
                        }
                    }
                }
            }
            function onFail(task, err) {
                done++; failed++;
                if (opts.abortOnFail && !aborted) {
                    aborted = true;
                    if (opts.onTaskFail) { try { opts.onTaskFail(task, err); } catch (_) {} }
                }
            }

            const pool = SCHED && typeof SCHED.makeConcurrencyPool === 'function'
                ? SCHED.makeConcurrencyPool(concurrency, function (task) { return runFn(task); }, {
                    onSucceed: onSucceed,
                    onFail: onFail,
                })
                : null;

            if (pool) {
                pool.pushBatch(tasks.slice());
                pool.drain().then(function () {
                    resolve({ done, failed, total, aborted });
                }).catch(function (err) {
                    console.warn('[asm] pool drain 异常：', err);
                    resolve({ done, failed, total, aborted, err });
                });
            } else {
                // 降级：简单 Promise.all（并发无上限，保底跑通）
                Promise.all(tasks.map(function (t) {
                    return runFn(t).then(function (r) { onSucceed(t, r); return r; }).catch(function (e) { onFail(t, e); });
                })).then(function () {
                    resolve({ done, failed, total, aborted });
                });
            }
        });
    }

    // ================================================================
    // 主入口
    // ================================================================
    async function main() {
        let flushWorker = null;
        let rw = null;
        _logReset();
        try {
            _fSeq = 0; _tSeq = 0;
            TASKOP.resetRunId();
            resetStats();

            if (window.CALB_MES_RUNTIME && typeof window.CALB_MES_RUNTIME.ready === 'function') {
                try { window.CALB_MES_RUNTIME.ready(); } catch (_) {}
            }

            // 1. 读取输入
            const rawCodes = (window.__CALB_MES_PENDING_CODES__ || '').toString();
            const exportMode = Number(window.__CALB_MES_EXPORT_MODE__ || 1);
            const modeMap = { 1: 'nameOnly', 2: 'full', 3: 'relation' };
            const mode = modeMap[exportMode] || 'nameOnly';
            const codes = rawCodes.split(/[\s,;，；\r\n]+/).map(function (s) { return s.trim(); }).filter(Boolean);
            const seenCode = new Set();
            const uniqCodes = [];
            for (let i = 0; i < codes.length; i++) {
                if (!seenCode.has(codes[i])) { seenCode.add(codes[i]); uniqCodes.push(codes[i]); }
            }
            const inputCodeSet = new Set(uniqCodes);

            if (!uniqCodes.length) {
                emitError('请先粘贴原材料条码');
                return;
            }
            // 读取「表头精简」开关与拓展列勾选（面板 → bootstrap → window 全局）
            // · compact=true（默认）：仅导出默认 8 列
            // · compact=false：在默认 8 列基础上，按 extraState 追加勾选的拓展列
            //   （extraState 中未设置的拓展列默认不勾选，与配置页/面板语义一致）
            const asmCompact = (window.__CALB_MES_ASM_COMPACT__ !== false); // 默认 true
            const asmExtraState = (window.__CALB_MES_ASM_EXTRA_STATE__ && typeof window.__CALB_MES_ASM_EXTRA_STATE__ === 'object')
                ? window.__CALB_MES_ASM_EXTRA_STATE__ : {};
            const colOpts = (mode === 'nameOnly')
                ? { compact: true, extraState: {} } // nameOnly 固定 3 列，不受开关影响
                : { compact: asmCompact, extraState: asmExtraState };

            addLog('INFO', '原材料条码共 ' + uniqCodes.length + ' 条（去重后），分片 ' + EFFECTIVE_CHUNK + '/片，模式 ' + mode +
                '，表头精简=' + asmCompact);
            // 启动关键信息只入内存日志，不刷控制台（大批量 3500+ 请求控制台会被刷屏）

            // 2. 分片
            const chunks = sliceArray(uniqCodes, EFFECTIVE_CHUNK);
            const totalStage1 = chunks.length;
            addLog('INFO', '一阶段预估分片数：' + totalStage1 + ' 次');

            // 3. FileUnit + 任务
            const fileId = nextFileId();
            const stage1Tasks = chunks.map(function (c, idx) {
                return {
                    id: nextTaskId(), idx, codes: c,
                    meta: { kind: 'assemblyChunk', chunkIndex: idx, chunkSize: c.length, stage: 1 },
                };
            });
            const fileDef = {
                id: fileId, fileNameId: 'A1',
                name: '原材料反向查询包码（' + (mode === 'nameOnly' ? '一层' : '二层联查') + '）',
                model: '', virtual: false,
                tasks: stage1Tasks,
                inputCodeSet, mode,
            };

            TASKOP.plan({
                mode: 'code', isManual: false, cpkEnabled: false, pluginId: 'assembly-actual',
                timeRangeLabel: '-', codeCount: uniqCodes.length,
                files: [fileDef],
            });
            stats.totalTasks = stage1Tasks.length;

            emitProgress(5, FORCE_SINGLE
                ? '开始一阶段查询（' + totalStage1 + ' 片，全局单路串行）…'
                : '开始一阶段查询（' + totalStage1 + ' 片，并发 ' + MAX_FILE_CONCURRENCY + '）…');

            // 初始化三通道
            flushWorker = makeFlushWorker(fileDef.id);
            const stage2StateRef = { total: 0, stage2FailedCount: 0 };
            rw = makeResultWorker(fileDef, flushWorker, stage2StateRef, colOpts);

            // 4. 一阶段：中央调度
            TASKOP.hold('assembly_stage1');
            let stage1Fail = false;
            let failReason = '';
            TASKOP.fileExporting(fileDef.id);

            const s1res = await runTaskQueue(stage1Tasks, MAX_FILE_CONCURRENCY, function (t) {
                return runChunkTask(t, rw);
            }, {
                abortOnFail: true,
                onTaskFail: function (t, err) {
                    stage1Fail = true;
                    failReason = (err && err.message) || '一阶段查询失败';
                },
            });

            rw.markStage1Done();
            await waitWithTimeout(rw.waitStage1Ready(), WAIT_STAGE1_TIMEOUT_MS, '一阶段请求→resultWorker同步');
            await yieldToMain();

            if (stage1Fail || s1res.aborted) {
                try { rw.shutdown(); } catch (_) {}
                try { flushWorker.shutdown(); } catch (_) {}
                TASKOP.fileFail(fileDef.id, failReason || '一阶段查询失败');
                stats.failedFiles++;
                TASKOP.release('assembly_stage1_fail');
                const finalStats = finalizeStats();
                printSummary();
                emitDone({ stats: finalStats });
                return;
            }

            const stage1Rows = rw.getStage1Rows();
            const pendingEoIds = rw.getPendingEoIds();
            emitProgress(30, '一阶段完成，共查询到 ' + stage1Rows.length + ' 条记录');

            // 5. 模式 2/3：二阶段 6 路并发
            if (mode !== 'nameOnly') {
                const totalStage2 = pendingEoIds.length;
                stage2StateRef.total = totalStage2;
                addLog('INFO', '二阶段 eoId 数：' + totalStage2 + '，并发 ' + DL_CONCURRENCY);
                if (totalStage2 === 0) {
                    addLog('WARN', '一阶段未返回eoId，跳过二阶段');
                    console.warn('[装配实际] 一阶段未返回eoId，跳过二阶段');
                    rw.markStage2Done();
                } else {
                    emitProgress(35, FORCE_SINGLE
                        ? '开始二阶段联查（' + totalStage2 + ' 个eoId，全局单路串行）…'
                        : '开始二阶段联查（' + totalStage2 + ' 个eoId，并发 ' + DL_CONCURRENCY + '）…');

                    const stage2Tasks = pendingEoIds.map(function (eoId, idx) {
                        return {
                            id: nextTaskId(),
                            idx: stage1Tasks.length + idx,
                            eoId,
                            meta: { kind: 'assemblyDl', eoId, dlIndex: idx, stage: 2 },
                        };
                    });
                    TASKOP.appendTasks(fileDef.id, stage2Tasks);
                    stats.totalTasks += stage2Tasks.length;
                    TASKOP.release('assembly_stage2_start');

                    // 等两帧让弹窗 Canvas 把格子绘制完
                    await yieldToMain();
                    await yieldToMain();

                    await runTaskQueue(stage2Tasks, DL_CONCURRENCY, function (t) {
                        return runDlTask(t, rw);
                    }, { abortOnFail: false });

                    rw.markStage2Done();
                    await waitWithTimeout(rw.waitStage2Flushed(), WAIT_STAGE2_TIMEOUT_MS, '二阶段数据处理+切批');
                    const batchInfo = await flushWorker.finalize();
                    emitProgress(90, '二阶段完成：成功 ' + (totalStage2 - stage2StateRef.stage2FailedCount) + '、失败 ' + stage2StateRef.stage2FailedCount + '；共导出 ' + batchInfo.totalBatches + ' 批（' + batchInfo.totalExported + ' 行）');
                }
            } else {
                TASKOP.release('assembly_mode1_done');
            }

            // 6. 收尾
            if (mode === 'nameOnly') {
                if (stage1Rows.length === 0) {
                    TASKOP.fileSkip(fileDef.id, '无匹配数据');
                    stats.emptyFiles++;
                } else {
                    await yieldToMain();
                    flushWorker.enqueue(stage1Rows.slice(), mode, colOpts);
                    const info = await flushWorker.finalize();
                    if (info.totalExported > 0) stats.normalCount++;
                    TASKOP.fileDone(fileDef.id, { rowCount: info.totalExported || stage1Rows.length });
                }
            } else {
                const bs = { batches: flushWorker.getSeq(), total: flushWorker.getTotal() };
                if (bs.total === 0) {
                    TASKOP.fileSkip(fileDef.id, '无匹配数据');
                    stats.emptyFiles++;
                } else {
                    TASKOP.fileDone(fileDef.id, { rowCount: bs.total, batchCount: bs.batches });
                }
            }

            // 注销心跳
            if (SCHED && typeof SCHED.unregisterHeartbeat === 'function') {
                SCHED.unregisterHeartbeat('asm-rw');
            }

            const finalStats = finalizeStats();
            addLog('INFO', '全部任务完成。成功=' + stats.completedTasks + ' 失败=' + stats.failedTasks + ' 导出=' + stats.totalExported + ' 行');
            console.log('%c==================== [装配实际] 全部任务完成 ====================', 'color:#10b981;font-weight:bold');
            printSummary();
            exportRunLogs();
            emitDone({ stats: finalStats });
        } catch (err) {
            addLog('ERROR', '主流程异常：' + (err && err.message ? err.message : String(err)));
            console.error('[装配实际] 主流程异常：', err);
            emitError(err && err.message ? err.message : String(err));
            TASKOP.abort(err && err.message ? err.message : String(err));
            try { if (rw) rw.shutdown(); } catch (_) {}
            try { if (flushWorker) flushWorker.shutdown(); } catch (_) {}
            try { TASKOP.release('assembly_main_err'); } catch (_) {}
            if (SCHED && typeof SCHED.unregisterHeartbeat === 'function') {
                try { SCHED.unregisterHeartbeat('asm-rw'); } catch (_) {}
            }
        }
    }

    window.CALB_MES_RUNNER = { main };
    window.CALB_MES_ASSEMBLY_RUNNER = { main };
})();
