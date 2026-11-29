/* ================================================================
 * plugins/material-trace/core/runner.js — 客供条码追溯 主流程
 *
 * v5.6.18 H4：按「三通道流式 + 10 万行分批导出」架构重构，对齐装配实际。
 *   1. 请求通道（纯网络IO） ──push原始rows──▶ resultWorker（去重+切批）
 *                                                    │
 *                                                    ▼
 *                                         flushWorker（异步写盘：Worker优先，主线程降级）
 *   2. 每 DL_BATCH_ROWS（默认10万）行切一批，每批一个 xlsx 文件，
 *      通过 TASKOP.batchDone 在点阵上画「✓ 已导出第N批」分隔条；
 *   3. 全量导出完成后 TASKOP.fileDone 触发弹窗自动长截图；
 *   4. 不再有 allRows 超大数组累积，避免大数据量 OOM。
 *
 * 字段：
 *   · material / kMaterial：每行一个条码（分片=1，原材料默认 2 路、客供件默认 4 路并发）
 *   · parent：产品条码模式（分片=20，逗号拼接后发请求，严格串行=1 路并发，pagesize=10000）
 *
 * 每个请求对应点阵一格，复用内核任务弹窗 Canvas、进度条、自动长截图、
 * 保存截图、运行日志导出等能力。
 * ================================================================ */
(function () {
    'use strict';

    const U = window.CALB_MES_UTILS;
    const {
        sleep, emitProgress, emitDone, emitError,
        stats, resetStats, finalizeStats, printSummary,
        CONFIG, formatDate,
    } = U;
    const TRACE_API = window.CALB_MES_TRACE_API;
    const TRACE_COLS = window.CALB_MES_TRACE_COLUMNS;
    const SCHED = window.CALB_MES_SCHEDULER;
    const XLSX_EXPORTER = window.CALB_MES_XLSX;

    const TASKOP = window.CALB_MES_TASK_OP || {
        plan() {}, start() {}, succeed() {}, fail() {}, skip() {}, retry() {},
        abort() {}, fileExporting() {}, fileDone() {}, fileFail() {}, fileSkip() {},
        appendTasks() {}, appendFile() {}, resetRunId() {}, hold() {}, release() {},
        batchDone() {},
    };

    // ===== 常量 =====
    const FORCE_SINGLE = !!(CONFIG && CONFIG.FORCE_SINGLE_SERIAL);
    // v5.6.24：客供条码追溯三档并发（业务层上限，与端点网关 cap 保持一致）
    //   · 原材料条码查询（慢、可能批量）：默认 2 路保守并发
    //   · 客供件条码查询（精确查询、返回快）：默认 4 路放宽并发
    //   · 产品条码追溯（最慢、PACK 级联批量）：强制 1 路严格串行
    // 用户可在配置页通过 TRACE_MATERIAL_CONCURRENCY / TRACE_KMATERIAL_CONCURRENCY 覆盖，
    // 但不超过全局 MAX_CONCURRENCY 上界；FORCE_SINGLE_SERIAL 强制全开串行。
    const PARENT_CONCURRENCY = 1;
    const DEFAULT_MATERIAL_CONCURRENCY = 2;
    const DEFAULT_KMATERIAL_CONCURRENCY = 4;
    const CHUNK_CODES_PER_TASK_SINGLE = 1;
    const CHUNK_CODES_PER_TASK_PARENT = 20;
    const CHUNK_CODES_PER_TASK_PARENT_WITH_MATCODE = 300; // v5.6.35：携带物料编码时，产品条码每片300条
    const PARENT_PAGESIZE = 10000;
    const PARENT_WITH_MATCODE_PAGESIZE = 10; // v5.6.35：携带物料编码时pagesize=10
    const SINGLE_PAGESIZE = 1000;
    // v5.6.18 H4：分批导出阈值（对齐装配实际默认 10 万行/批）；支持配置覆盖
    const DL_BATCH_ROWS_DEFAULT = 100000;
    const DL_BATCH_ROWS = ((CONFIG && CONFIG.TRACE_DL_BATCH_ROWS) | 0) || DL_BATCH_ROWS_DEFAULT;
    const WAIT_TIMEOUT_MS = 180000;
    const WAIT_FLUSH_TIMEOUT_MS = 120000;
    const PROGRESS_EVERY = 30;
    const CPU_BUDGET_MS = SCHED ? (SCHED.BUDGET_MS || 4) : 4;
    // 全局总并发上界（由主配置 MAX_CONCURRENCY 决定，默认 3）：
    // 客供件允许放宽到 4，但如果用户手动把全局 MAX_CONCURRENCY 压到更低，则以全局值为准。
    const GLOBAL_MAX_CONCURRENCY = FORCE_SINGLE ? 1 : ((CONFIG && CONFIG.MAX_CONCURRENCY) | 0) || 3;

    // ===== ID 分配 =====
    let _fSeq = 0, _tSeq = 0;
    const nextFileId = function () { _fSeq++; return 'trace_f_' + Date.now().toString(36) + '_' + _fSeq; };
    const nextTaskId = function () { _tSeq++; return 'trace_t_' + Date.now().toString(36) + '_' + _tSeq; };

    // ===== 日志（v5.6.18 O6：上限裁剪，保留最后 LOG_MAX 条） =====
    const LOG_MAX = 10000;
    let _runLogs = [];
    let _tRunStart = 0;
    function _logReset() { _runLogs = []; _tRunStart = Date.now(); }
    function addLog(level, msg) {
        try {
            const ts = ((Date.now() - _tRunStart) / 1000).toFixed(2);
            _runLogs.push('[' + ts + 's][' + level + '] ' + msg);
            // O6：超上限时裁掉最旧的一半
            if (_runLogs.length > LOG_MAX) {
                _runLogs.splice(0, _runLogs.length - LOG_MAX);
            }
        } catch (_) {}
    }
    function exportRunLogs() {
        try {
            if (typeof U.exportRunLogsFromList === 'function') {
                U.exportRunLogsFromList(_runLogs, '客供条码追溯_运行日志_' + formatDate() + '.txt');
                return;
            }
        } catch (_) {}
    }

    // ========== 调度工具（统一走 scheduler） ==========
    function yieldToMain() {
        if (SCHED && typeof SCHED.yieldToMain === 'function') return SCHED.yieldToMain();
        return new Promise(function (r) { setTimeout(r, 0); });
    }
    function nextTick(cb, prio) {
        if (SCHED && typeof SCHED.scheduleTask === 'function') {
            SCHED.scheduleTask((typeof prio === 'number') ? prio : SCHED.PRIO.NET, cb);
        } else {
            setTimeout(function () { try { cb(); } catch (e) { console.warn('[trace] nextTick error:', e); } }, 0);
        }
    }

    // ========== 异步队列 ==========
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

    // ===== 文件名 =====
    function buildExportFileName(fieldType, batchSeq, totalRows, hasMaterialCode) {
        const date = formatDate();
        let label = '原材料条码追溯';
        if (fieldType === 'kMaterial') label = '客供件条码追溯';
        else if (fieldType === 'parent') label = hasMaterialCode ? '产品条码追溯_含物料编码' : '产品条码追溯';
        const base = label + '_' + date;
        if (batchSeq && batchSeq > 0) return base + '_第' + batchSeq + '批.xlsx';
        return base + '.xlsx';
    }
    function fieldLabel(fieldType, hasMaterialCode) {
        if (fieldType === 'kMaterial') return '客供件条码追溯';
        if (fieldType === 'parent') return hasMaterialCode ? '产品条码追溯（含物料编码）' : '产品条码追溯';
        return '原材料条码追溯';
    }
    function sheetNameFor(fieldType) {
        if (fieldType === 'kMaterial') return '客供件条码追溯';
        if (fieldType === 'parent') return '产品条码追溯';
        return '原材料条码追溯';
    }

    // ===== 列构造（Worker/主线程通用，只做一次） =====
    let _colsCache = null;
    function getColumns() {
        if (_colsCache) return _colsCache;
        const t = TRACE_COLS && TRACE_COLS.buildTableByColumns
            ? TRACE_COLS.buildTableByColumns([], 'all')
            : null;
        if (!t || !t.cols) return null;
        _colsCache = t.cols.map(function (c) {
            return { field: c.key, headerName: c.title, title: c.title, width: c.width };
        });
        return _colsCache;
    }
    function rowsToObjRows(rows) {
        const cols = getColumns();
        if (!cols) return [];
        const objRows = new Array(rows.length);
        for (let i = 0; i < rows.length; i++) {
            const r = rows[i] || {};
            const obj = {};
            for (let j = 0; j < cols.length; j++) {
                const v = r[cols[j].field];
                obj[cols[j].field] = (v == null) ? '' : v;
            }
            objRows[i] = obj;
        }
        return objRows;
    }

    // ===== 单批导出（Worker 优先，主线程 XLSX 降级） =====
    async function exportRowsAsync(rows, fileName, fieldType) {
        if (!rows || !rows.length) return 0;
        const cols = getColumns();
        if (!cols) {
            console.error('[客供条码追溯] 列配置不可用');
            return 0;
        }
        const objRows = rowsToObjRows(rows);
        const sheet = sheetNameFor(fieldType);
        if (XLSX_EXPORTER && typeof XLSX_EXPORTER.exportToFile === 'function') {
            try {
                await XLSX_EXPORTER.exportToFile({
                    rows: objRows,
                    columns: cols,
                    filename: fileName,
                    sheetName: sheet,
                });
                addLog('INFO', '导出成功（Worker）：' + cols.length + ' 列 × ' + rows.length + ' 行 → ' + fileName);
                return rows.length;
            } catch (werr) {
                addLog('WARN', 'Worker 导出失败，降级主线程：' + (werr && werr.message));
                console.warn('[客供条码追溯] Worker 导出失败，降级主线程：', werr);
            }
        }
        // 主线程降级：aoa 形式调用 triggerXlsxDownload
        const header = cols.map(function (c) { return c.headerName; });
        const body = rows.map(function (r) {
            return cols.map(function (c) { const v = r[c.field]; return v == null ? '' : v; });
        });
        const aoaRows = [header].concat(body);
        if (typeof U.triggerXlsxDownload === 'function') {
            U.triggerXlsxDownload(fileName, cols, aoaRows, sheet);
            addLog('INFO', '导出成功（主线程）：' + cols.length + ' 列 × ' + rows.length + ' 行 → ' + fileName);
            return rows.length;
        }
        addLog('ERROR', '无可用导出通道');
        return 0;
    }

    // ================================================================
    // flushWorker：独立异步写盘通道（Worker 优先）
    // ================================================================
    function makeFlushWorker(fileId, fieldType, hasMatCode) {
        const q = makeQueue();
        let running = false;
        let drainWaiters = [];
        const state = { seq: 0, totalExported: 0 };
        function enqueue(rows, meta) {
            state.seq++;
            const fileName = buildExportFileName(fieldType, state.seq, 0, hasMatCode);
            q.push({
                rows: rows, fileName: fileName, seq: state.seq,
                afterTaskId: (meta && meta.afterTaskId != null) ? meta.afterTaskId : null,
            });
            if (!running) nextTick(run, SCHED ? SCHED.PRIO.FLUSH : 10);
        }
        function finalize() { q.done(); return drain(); }
        async function run() {
            if (running) return;
            running = true;
            try {
                while (true) {
                    await yieldToMain();
                    const { value: item, done } = await q.take();
                    if (done) break;
                    if (!item) continue;
                    try {
                        const n = await exportRowsAsync(item.rows, item.fileName, fieldType);
                        state.totalExported += n;
                        if (n > 0) stats.normalCount++;
                        try {
                            if (TASKOP && typeof TASKOP.batchDone === 'function') {
                                TASKOP.batchDone(fileId, {
                                    seq: item.seq,
                                    fileName: item.fileName,
                                    rows: n,
                                    afterTaskId: item.afterTaskId != null ? item.afterTaskId : null,
                                });
                            }
                        } catch (_) {}
                        item.rows = null;
                    } catch (e) {
                        console.error('[客供条码追溯] 分批导出异常（第' + item.seq + '批）：', e);
                    }
                    await yieldToMain();
                }
            } catch (err) {
                console.error('[trace] flushWorker 异常：', err);
            } finally {
                running = false;
                const waiters = drainWaiters.slice();
                drainWaiters.length = 0;
                waiters.forEach(function (w) { nextTick(w, 0); });
            }
        }
        function drain() {
            return new Promise(function (resolve) {
                const start = Date.now();
                (function wait() {
                    if (!running && q.size() === 0) {
                        return resolve({ totalBatches: state.seq, totalExported: state.totalExported });
                    }
                    if (Date.now() - start > WAIT_FLUSH_TIMEOUT_MS) {
                        console.warn('[trace] flushWorker drain 超时，已导出 ' + state.totalExported + ' 行');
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
    // resultWorker：数据入缓冲 → 10 万行切批 → enqueue flush
    //   三缓冲环形切换（active/flushing）：O(1) 指针切批，避免每批创建数组
    // ================================================================
    function makeResultWorker(fileDef, flushWorker) {
        const resultQ = makeQueue();
        let running = false;
        let activeBuf = [];
        let activeBufCount = 0;
        let chunkDone = false;
        let chunkInQueueCount = 0;
        const finishWaiters = [];
        let lastTaskId = null;

        function enqueueChunk(task, rawRows) {
            chunkInQueueCount++;
            resultQ.push({ kind: 'chunk', task, rows: rawRows || [] });
            if (!running) nextTick(run, SCHED ? SCHED.PRIO.RESULT : 0);
        }
        function enqueueFail(task, err) {
            resultQ.push({ kind: 'fail', task, err });
            if (!running) nextTick(run, SCHED ? SCHED.PRIO.RESULT : 0);
        }
        function markDone() { chunkDone = true; if (!running) nextTick(run, SCHED ? SCHED.PRIO.RESULT : 0); }

        function checkAndCut(afterTaskId) {
            if (activeBufCount < DL_BATCH_ROWS) return;
            const buf = activeBuf;
            activeBuf = [];
            activeBufCount = 0;
            flushWorker.enqueue(buf, { afterTaskId: afterTaskId });
        }
        function signalFinishedIfNeeded() {
            if (!chunkDone || chunkInQueueCount > 0 || resultQ.size() > 0) return false;
            if (activeBuf.length > 0) {
                flushWorker.enqueue(activeBuf, { afterTaskId: lastTaskId });
                activeBuf = [];
                activeBufCount = 0;
            }
            const waiters = finishWaiters.slice();
            finishWaiters.length = 0;
            waiters.forEach(function (w) { nextTick(w, 0); });
            return true;
        }
        function waitFinished() {
            return new Promise(function (resolve) { finishWaiters.push(resolve); });
        }

        async function run() {
            if (running) return;
            running = true;
            try {
                while (true) {
                    if (signalFinishedIfNeeded()) break;
                    if (resultQ.size() === 0) {
                        if (chunkDone && chunkInQueueCount <= 0) { signalFinishedIfNeeded(); break; }
                        await yieldToMain();
                        continue;
                    }
                    const { value: item, done } = await resultQ.take();
                    if (done) break;
                    if (!item) continue;
                    if (item.kind === 'chunk') {
                        chunkInQueueCount--;
                        const rows = item.rows || [];
                        for (let i = 0; i < rows.length; i++) activeBuf.push(rows[i]);
                        activeBufCount += rows.length;
                        lastTaskId = item.task && item.task.id;
                        checkAndCut(lastTaskId);
                    } else if (item.kind === 'fail') {
                        chunkInQueueCount--;
                        // 失败不阻断流，只是不增加行数
                    }
                    await yieldToMain();
                }
            } catch (err) {
                console.warn('[trace] resultWorker 异常：', err);
            } finally {
                running = false;
                const waiters = finishWaiters.slice();
                finishWaiters.length = 0;
                waiters.forEach(function (w) { nextTick(w, 0); });
            }
        }
        return { enqueueChunk, enqueueFail, markDone, waitFinished };
    }

    // ===== 单任务执行（一个请求一次调用） =====
    async function runOneTask(task, onRetry) {
        const t0 = Date.now();
        try { TASKOP.start(task.id); } catch (_) {}
        let rows;
        const ft = task.fieldType;
        if (ft === 'parent') {
            rows = await TRACE_API.queryParentBatch({
                onRetry: function (info) {
                    try { TASKOP.retry(task.id, '第' + info.attempt + '/' + info.max + '次重试：' + info.reason); }
                    catch (_) {}
                    if (typeof onRetry === 'function') onRetry(info);
                }
            }, task.codes, task.materialCode || null);
        } else {
            rows = await TRACE_API.queryOne({
                onRetry: function (info) {
                    try { TASKOP.retry(task.id, '第' + info.attempt + '/' + info.max + '次重试：' + info.reason); }
                    catch (_) {}
                    if (typeof onRetry === 'function') onRetry(info);
                }
            }, ft, task.code);
        }
        const took = Date.now() - t0;
        try { TASKOP.succeed(task.id, { tookMs: took, rowCount: (rows && rows.length) || 0 }); } catch (_) {}
        stats.completedTasks++;
        return rows || [];
    }

    // ===== 任务队列驱动 =====
    async function runTaskQueue(tasks, concurrency, onTask) {
        let aborted = false;
        if (SCHED && typeof SCHED.makeConcurrencyPool === 'function') {
            let _running = 0;
            const pool = SCHED.makeConcurrencyPool(concurrency, function (task) {
                return onTask(task);
            }, {
                onTaskError: function (task, err) {
                    aborted = true;
                    console.error('[客供条码追溯] 任务异常，中断剩余任务：', err);
                }
            });
            for (let i = 0; i < tasks.length; i++) {
                if (aborted) { try { TASKOP.skip(tasks[i].id, '前置任务失败，已熔断'); } catch (_) {} continue; }
                pool.push(tasks[i]);
            }
            await pool.drain();
            return { aborted: aborted };
        }
        let idx = 0;
        let fail = false;
        async function worker() {
            while (idx < tasks.length && !fail) {
                const i = idx++;
                if (fail) { try { TASKOP.skip(tasks[i].id, '前置任务失败，已熔断'); } catch (_) {} continue; }
                try { await onTask(tasks[i]); }
                catch (e) { fail = true; throw e; }
            }
        }
        const workers = [];
        for (let w = 0; w < Math.min(concurrency, tasks.length); w++) workers.push(worker());
        await Promise.all(workers);
        return { aborted: fail };
    }

    async function main() {
        _logReset();
        let _fSeq0 = _fSeq = 0, _tSeq0 = _tSeq = 0;
        TASKOP.resetRunId();
        resetStats();
        _colsCache = null; // 清空列缓存，避免字段异常

        if (window.CALB_MES_RUNTIME && typeof window.CALB_MES_RUNTIME.ready === 'function') {
            try { window.CALB_MES_RUNTIME.ready(); } catch (_) {}
        }

        let rw = null;
        let flushWorker = null;
        try {
            const rawCodes = (window.__CALB_MES_PENDING_CODES__ || '').toString();
            const rawMaterialCodes = (window.__CALB_MES_PENDING_MATERIAL_CODES__ || '').toString();
            const _rtCfg = window.__CALB_MES_RUNTIME_CONFIG__ || {};
            const cfgFieldType = _rtCfg && _rtCfg.fieldType;
            const cfgChunkSize = Number(_rtCfg && _rtCfg.chunkSize) || 0;
            const cfgMaterialCodes = _rtCfg && Array.isArray(_rtCfg.materialCodes) ? _rtCfg.materialCodes : [];
            let fieldType = 'material';
            if (cfgFieldType === 'kMaterial') fieldType = 'kMaterial';
            else if (cfgFieldType === 'parent') fieldType = 'parent';

            const codes = rawCodes.split(/[\r\n]+/).map(function (s) { return s.trim(); }).filter(Boolean);
            const seen = new Set();
            const uniq = [];
            for (let i = 0; i < codes.length; i++) {
                if (!seen.has(codes[i])) { seen.add(codes[i]); uniq.push(codes[i]); }
            }
            // v5.6.35：解析物料编码列表（副条件，去重）
            const materialCodes = rawMaterialCodes ? rawMaterialCodes.split(/[\r\n]+/).map(function (s) { return s.trim(); }).filter(Boolean) : cfgMaterialCodes;
            const mcSeen = new Set();
            const uniqMaterialCodes = [];
            for (let i = 0; i < materialCodes.length; i++) {
                if (!mcSeen.has(materialCodes[i])) { mcSeen.add(materialCodes[i]); uniqMaterialCodes.push(materialCodes[i]); }
            }
            if (!uniq.length) {
                if (fieldType === 'parent') emitError('请先输入产品条码');
                else if (fieldType === 'kMaterial') emitError('请先输入客供件条码');
                else emitError('请先输入原材料条码');
                return;
            }

            const isParent = (fieldType === 'parent');
            const hasMaterialCode = isParent && uniqMaterialCodes.length > 0;
            const chunkSize = isParent
                ? (cfgChunkSize > 0 ? cfgChunkSize : (hasMaterialCode ? CHUNK_CODES_PER_TASK_PARENT_WITH_MATCODE : CHUNK_CODES_PER_TASK_PARENT))
                : CHUNK_CODES_PER_TASK_SINGLE;
            // v5.6.24：业务层并发池按查询类型分三档，端点网关侧也会按 tier 选 cap，双层对齐：
            //   · parent（产品条码）——严格串行 concurrency=1
            //   · material（原材料）——保守 concurrency=2（或用户配置 TRACE_MATERIAL_CONCURRENCY）
            //   · kMaterial（客供件）——放宽 concurrency=4（或用户配置 TRACE_KMATERIAL_CONCURRENCY）
            // FORCE_SINGLE_SERIAL 全局开关优先级最高，三档全部强制 1。
            let concurrency;
            if (FORCE_SINGLE) {
                concurrency = 1;
            } else if (fieldType === 'parent') {
                concurrency = PARENT_CONCURRENCY;
            } else if (fieldType === 'kMaterial') {
                const userSet = (CONFIG && CONFIG.TRACE_KMATERIAL_CONCURRENCY) | 0;
                const base = userSet > 0 ? userSet : DEFAULT_KMATERIAL_CONCURRENCY;
                concurrency = Math.max(1, Math.min(base, GLOBAL_MAX_CONCURRENCY));
            } else {
                // material（原材料条码）
                const userSet = (CONFIG && CONFIG.TRACE_MATERIAL_CONCURRENCY) | 0;
                const base = userSet > 0 ? userSet : DEFAULT_MATERIAL_CONCURRENCY;
                concurrency = Math.max(1, Math.min(base, GLOBAL_MAX_CONCURRENCY));
            }

            const tasks = [];
            // v5.6.35：携带物料编码时，笛卡尔积生成任务（每个物料编码 × 每片产品条码）
            if (isParent && hasMaterialCode) {
                // 先按chunkSize切分产品条码
                const parentSlices = [];
                for (let i = 0; i < uniq.length; i += chunkSize) {
                    parentSlices.push(uniq.slice(i, Math.min(uniq.length, i + chunkSize)));
                }
                // 每个物料编码遍历所有产品条码分片
                for (let m = 0; m < uniqMaterialCodes.length; m++) {
                    const matCode = uniqMaterialCodes[m];
                    for (let s = 0; s < parentSlices.length; s++) {
                        const sliceCodes = parentSlices[s];
                        const sliceLabel = '#' + (tasks.length + 1) + '（' + sliceCodes.length + '条，物料=' + matCode + '）';
                        const codeSample = sliceCodes.slice(0, 2).join(',') + (sliceCodes.length > 2 ? '…' : '');
                        const task = {
                            id: nextTaskId(),
                            idx: tasks.length,
                            fieldType: fieldType,
                            label: '产品条码+物料编码批量查询',
                            code: 'parentMaterialLotCode + materialCode',
                            sliceLabel: sliceLabel,
                            codeSample: codeSample,
                            materialCode: matCode,
                            meta: {
                                kind: 'traceParentBatchWithMatCode',
                                fieldType: fieldType,
                                chunkIndex: tasks.length,
                                chunkSize: chunkSize,
                                sliceLabel: sliceLabel,
                                codeSample: codeSample,
                                materialCode: matCode,
                            },
                        };
                        task.codes = sliceCodes;
                        task.meta.codes = sliceCodes.slice(0, 3).join(',') + (sliceCodes.length > 3 ? '…' : '');
                        tasks.push(task);
                    }
                }
            } else {
                // 原逻辑：无物料编码，按字段分片
                for (let i = 0; i < uniq.length; i += chunkSize) {
                    const sliceCodes = uniq.slice(i, Math.min(uniq.length, i + chunkSize));
                    const sliceLabel = '#' + (tasks.length + 1) + (isParent ? '（' + sliceCodes.length + '条）' : '');
                    const codeSample = isParent
                        ? (sliceCodes.slice(0, 2).join(',') + (sliceCodes.length > 2 ? '…' : ''))
                        : sliceCodes[0];
                    const task = {
                        id: nextTaskId(),
                        idx: tasks.length,
                        fieldType: fieldType,
                        label: isParent ? '产品条码批量查询' : (fieldType === 'kMaterial' ? '客供件条码查询' : '原材料条码查询'),
                        code: isParent ? 'parentMaterialLotCode（逗号拼接）' : (fieldType === 'kMaterial' ? 'kMaterialLotCode' : 'materialLotCode'),
                        sliceLabel: sliceLabel,
                        codeSample: codeSample,
                        meta: {
                            kind: isParent ? 'traceParentBatch' : 'traceOne',
                            fieldType: fieldType,
                            chunkIndex: tasks.length,
                            chunkSize: chunkSize,
                            sliceLabel: sliceLabel,
                            codeSample: codeSample,
                        },
                    };
                    if (isParent) {
                        task.codes = sliceCodes;
                        task.meta.codes = sliceCodes.slice(0, 3).join(',') + (sliceCodes.length > 3 ? '…' : '');
                    } else {
                        task.code = sliceCodes[0];
                        task.meta.code = sliceCodes[0];
                    }
                    tasks.push(task);
                }
            }

            const fLabel = fieldLabel(fieldType) + (hasMaterialCode ? '（含物料编码副条件）' : '');
            const modeDesc = fieldType === 'parent'
                ? (hasMaterialCode
                    ? '严格串行（并发=1，300条/批，逐物料编码查询）'
                    : '严格串行（并发=1，20条/批）')
                : (fieldType === 'kMaterial'
                    ? ('并发=' + concurrency + '（客供件放宽）')
                    : ('并发=' + concurrency + '（原材料保守）'));
            addLog('INFO', fLabel + '：输入去重后 ' + uniq.length + ' 条产品条码' +
                (hasMaterialCode ? ('，' + uniqMaterialCodes.length + '个物料编码') : '') +
                '，分片=' + chunkSize + '，' + modeDesc +
                '，共 ' + tasks.length + ' 次请求，分批阈值=' + DL_BATCH_ROWS + ' 行/批');

            const fileId = nextFileId();
            const fileDef = {
                id: fileId,
                fileNameId: 'T1',
                name: fLabel,
                model: '',
                virtual: false,
                tasks: tasks,
                inputCodeSet: new Set(uniq),
            };

            TASKOP.plan({
                mode: 'code',
                isManual: true,
                cpkEnabled: false,
                pluginId: 'material-trace',
                fieldType: fieldType,        // 供弹窗副标题区分"原材料/客供件/产品条码追溯"
                materialCodeCount: hasMaterialCode ? uniqMaterialCodes.length : 0,
                timeRangeLabel: '-',
                codeCount: uniq.length,
                files: [fileDef],
            });
            stats.totalTasks = tasks.length;
            const modeProg = fieldType === 'parent'
                ? ('严格串行执行（每批 ' + chunkSize + ' 条' + (hasMaterialCode ? '，逐物料编码查询' : '') + '）')
                : ('并发 ' + concurrency + ' 路' +
                    (fieldType === 'kMaterial' ? '（客供件放宽）' : '（原材料保守）'));
            emitProgress(5, '开始查询（共 ' + tasks.length + ' 次请求，' +
                modeProg + '，每 ' + DL_BATCH_ROWS + ' 行导出一批）…');

            // v5.6.18 H4：三通道架构
            TASKOP.hold('trace_query');
            TASKOP.fileExporting(fileId);
            flushWorker = makeFlushWorker(fileId, fieldType, hasMaterialCode);
            rw = makeResultWorker(fileDef, flushWorker);
            let failedCount = 0;
            let failReason = '';
            let totalRowsSeen = 0;

            const qres = await runTaskQueue(tasks, concurrency, async function (t) {
                try {
                    const rows = await runOneTask(t);
                    if (rows && rows.length) {
                        totalRowsSeen += rows.length;
                        rw.enqueueChunk(t, rows);
                    } else {
                        rw.enqueueChunk(t, []);
                    }
                    if ((t.idx + 1) % PROGRESS_EVERY === 0) {
                        const done = stats.completedTasks + failedCount;
                        const pct = Math.min(85, 5 + Math.floor(done / tasks.length * 80));
                        emitProgress(pct, '已完成 ' + done + '/' + tasks.length +
                            '，累计 ' + totalRowsSeen + ' 行，已导出 ' + flushWorker.getSeq() + ' 批…');
                    }
                } catch (err) {
                    failedCount++;
                    if (!failReason) failReason = (err && err.message) ? err.message : String(err);
                    try { TASKOP.fail(t.id, err); } catch (_) {}
                    stats.failedTasks++;
                    rw.enqueueFail(t, err);
                }
            });

            await yieldToMain();
            rw.markDone();
            // v5.6.22 FIX：必须等 resultWorker 把 activeBuf 全部切给 flushWorker 之后再 finalize flushWorker，
            // 否则 flushWorker 在空队列上 drain 立即返回 totalExported=0 → fileSkip('无匹配数据')
            // 这是 46条/2条等小数据量「接口 200 有数据但弹窗显示无数据、不导出」的真实根因。
            await Promise.race([
                rw.waitFinished(),
                new Promise(function (_, rej) {
                    setTimeout(function () { rej(new Error('客供条码追溯 resultWorker 切批超时')); }, 60000);
                }),
            ]).catch(function (e) { console.warn('[trace] waitFinished 异常：', e); });
            TASKOP.release('trace_query_done');

            // 等 flushWorker 写完所有批
            emitProgress(90, '查询完成（累计 ' + totalRowsSeen + ' 行），等待分批导出完成…');
            const batchInfo = await flushWorker.finalize();

            if (batchInfo.totalExported === 0) {
                const msg = failedCount > 0 ? ('查询失败：' + failReason) : '无匹配数据';
                TASKOP.fileSkip(fileId, msg);
                stats.emptyFiles++;
                addLog(failedCount > 0 ? 'ERROR' : 'WARN', msg);
            } else {
                TASKOP.fileDone(fileId, {
                    rowCount: batchInfo.totalExported,
                    batchCount: batchInfo.totalBatches,
                    hitModels: [],
                });
                emitProgress(100, '导出完成：共 ' + batchInfo.totalBatches + ' 批 / ' + batchInfo.totalExported + ' 行');
            }

            const finalStats = finalizeStats();
            addLog('INFO', '全部任务完成。成功=' + stats.completedTasks +
                ' 失败=' + stats.failedTasks + ' 导出=' + batchInfo.totalExported + ' 行 / ' + batchInfo.totalBatches + ' 批');
            console.log('%c==================== [客供条码追溯] 全部任务完成 ====================',
                'color:#10b981;font-weight:bold');
            printSummary();
            exportRunLogs();
            emitDone({ stats: finalStats });
        } catch (err) {
            console.error('[客供条码追溯] 主流程异常：', err);
            addLog('ERROR', '主流程异常：' + (err && err.message ? err.message : String(err)));
            emitError(err && err.message ? err.message : String(err));
            TASKOP.abort(err && err.message ? err.message : String(err));
            try { TASKOP.release('trace_main_err'); } catch (_) {}
        } finally {
            // v5.6.18 H4：保证 worker 被关闭，即使异常路径也不会泄漏
            try { if (rw && typeof rw.shutdown === 'function') rw.shutdown(); } catch (_) {}
            try { if (flushWorker) flushWorker.shutdown(); } catch (_) {}
        }
    }

    window.CALB_MES_RUNNER = { main };
})();
