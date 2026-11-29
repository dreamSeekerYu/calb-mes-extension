/**
 * core/taskManager.js —— v4.0.0 文件驱动状态机（content script 侧，isolated world）
 *
 * 架构三层（以最终导出文件为锚点）：
 *   Run（一次导出运行）
 *     └─ File（一份最终 xlsx 文件，弹窗对应一个卡片）
 *          └─ QueryTask（一个 HTTP 查询请求，弹窗对应一个格子）
 *
 * 设计原则：
 *   1. 文件是第一维度锚点：调度、展示、内存管理、导出都以 File 为单位
 *   2. 同一文件内所有 QueryTask 严格串行链式执行（便于聚合后立刻导出、尽早释放内存）
 *   3. 不同文件之间最多 MAX_FILE_CONCURRENCY（默认 3）并行查询
 *   4. 虚拟码绑定查询（/relation/query）全局单独 1 路串行通道
 *   5. 弹窗卡片标题即文件名（或文件标识），卡片内格子 = 该文件的查询任务
 *
 * 跨 world 接收（主世界 taskOp.js → 这里）：
 *   通道 D：document CustomEvent('__calb_mes_task_evt__')（主通道）
 *   通道 A：DOM #__calb_mes_task_bridge__ data-msg 属性（MutationObserver + 50ms 轮询）
 *   通道 C：window.addEventListener('message')
 *
 * 同 world 内（taskManager → taskModal）：直接函数调用 window.CALB_MES_TASK_MODAL.*
 */
(function () {
  'use strict';
  const EVT_NAME = '__calb_mes_task_evt__';
  const DEBUG = false;
  const log = (...a) => { try { if (DEBUG) console.log('%c[CALB][taskMgr]', 'color:#8b5cf6;font-weight:bold', ...a); } catch(_){} };

  const TASK = (window.CALB_MES_TASK = window.CALB_MES_TASK || {});

  /** 单个查询任务状态 */
  const STATE = {
    PENDING: 'pending',     // 未开始
    RUNNING: 'running',     // 执行中
    RETRY: 'retry',         // 失败重试中
    SUCCESS: 'success',     // 成功
    FAILED: 'failed',       // 最终失败
    SKIPPED: 'skipped'      // 跳过（如已完成/被中止）
  };
  /** 文件状态 */
  const FILE_STATE = {
    PENDING: 'pending',     // 未开始（等待前置如虚拟码绑定）
    RUNNING: 'running',     // 查询中
    EXPORTING: 'exporting', // 查询全部完成，正在导出
    DONE: 'done',           // 导出成功
    FAILED: 'failed',       // 导出失败（有失败任务或导出异常）
    SKIPPED: 'skipped'      // 跳过（无数据）
  };
  TASK.STATE = STATE;
  TASK.FILE_STATE = FILE_STATE;

  let currentRun = null;
  const seen = new Set();
  let bridgeCursor = '';
  /** 【v4.1.6】最近一次运行的 runId；用于在新一轮首条消息到达时切换去重表 */
  let lastRunId = null;
  let autoFinishTimer = null;
  const AUTO_FINISH_GRACE_MS = 2500; // 静默窗口：动态追加任务的等待时间
  /**
   * 【v4.1.6】后续阶段保持标志。
   * 主阶段文件全部跑完、但后续阶段（虚拟码绑定 → 虚拟测点查询）尚未开始时，
   * 静默窗口会把"暂时无任务"误判为"全部完成"并触发自动长截图，导致截图与统计
   * 漏掉后续追加的文件。hold 期间不做自动收尾，release 后重新评估。
   */
  let held = false;

  // ===== 工具函数 =====
  function uuid() { return 'r_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8); }
  function fid() { return 'f_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6); }
  function tid() { return 't_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6); }

  function clearAutoFinish() {
    if (autoFinishTimer) { clearTimeout(autoFinishTimer); autoFinishTimer = null; }
  }

  /** 进入"后续阶段"（此期间不自动收尾） */
  function hold(reason) {
    held = true;
    clearAutoFinish();
    log('hold：', reason || '');
  }
  /** 退出"后续阶段"，重新评估是否需要收尾 */
  function release() {
    held = false;
    const run = currentRun;
    if (run) tryAutoFinish(run);
  }

  function computeRunStats(run) {
    const s = { pending:0, running:0, retry:0, success:0, failed:0, skipped:0, done:0, pct:0 };
    Object.values(run.tasks).forEach(t => { s[t.state] = (s[t.state] || 0) + 1; });
    s.done = s.success + s.failed + s.skipped;
    s.pct = run.total === 0 ? 0 : Math.round((s.done / run.total) * 100);
    // 文件维度统计
    s.files = { pending:0, running:0, exporting:0, done:0, failed:0, skipped:0, total: run.files.length };
    run.files.forEach(f => { s.files[f.state] = (s.files[f.state] || 0) + 1; });
    return s;
  }

  function snapshot(run) {
    if (!run) return null;
    return {
      runId: run.runId,
      meta: { ...run.meta },
      files: run.files.map(f => ({
        id: f.id,
        fileKey: f.fileKey,
        title: f.title,
        fileName: f.fileName,
        models: [...(f.models || [])],
        codes: [...(f.codes || [])],
        isVirtual: !!f.isVirtual,
        internal: !!f.internal,
        hitModels: Array.isArray(f.hitModels) ? [...f.hitModels] : [],
        state: f.state,
        totalRows: f.totalRows,
        tasks: f.tasks.map(t => ({ ...t }))
      })),
      fileOrder: run.fileOrder.slice(),
      total: run.total,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      result: run.result,
      stats: computeRunStats(run)
    };
  }

  function notifyModal(method, arg) {
    try {
      const M = window.CALB_MES_TASK_MODAL;
      if (M && typeof M[method] === 'function') M[method](arg);
      else log('notifyModal:', method, '→ modal 未就绪');
    } catch (e) { log('notifyModal error:', method, e); }
  }

  function scheduleAutoFinish(run) {
    clearAutoFinish();
    autoFinishTimer = setTimeout(() => {
      autoFinishTimer = null;
      // 【v4.1.6】上一轮的计时器可能在下一轮准备阶段才到点：此时 currentRun 已换人，
      // 若照旧推送 onDone，会把"上一轮已结束"的收尾通知打到新弹窗上（表现为新任务
      // 刚开始就显示"全部完成"）。计时器只在仍属于当前运行时才生效。
      if (run !== currentRun) return;
      if (held) return; // v4.1.6：后续阶段进行中，不自动收尾
      const s = computeRunStats(run);
      if (s.pending === 0 && s.running === 0 && s.retry === 0 && s.files.running === 0 && s.files.exporting === 0 && !run.finishedAt) {
        run.finishedAt = Date.now();
        const ok = s.failed === 0 && s.files.failed === 0;
        run.result = ok ? 'success' : 'partial';
        log('autoFinish ok=', ok, 'stats=', s);
        notifyModal(ok ? 'onDone' : 'onError', { run: snapshot(run), ok, stats: s });
      }
    }, AUTO_FINISH_GRACE_MS);
  }

  function findTask(run, taskId) {
    return run.tasks[taskId] || null;
  }

  function findFileByTask(run, taskId) {
    for (const f of run.files) {
      if (f.taskIndex.has(taskId)) return f;
    }
    return null;
  }

  function transition(taskId, state, extra) {
    const run = currentRun;
    if (!run) { log('transition 无 currentRun, taskId=', taskId); return null; }
    const t = run.tasks[taskId];
    if (!t) {
      console.warn('[CALB][taskManager] transition: 未找到 task', taskId);
      return null;
    }
    t.state = state;
    t.history.push({ state, ts: Date.now(), extra: extra || null });
    // v5.6.18 U5：失败时打上时间戳，供弹窗动画层做 2s 闪烁提示（不影响终态颜色）
    if (state === STATE.FAILED) {
      t._failAt = Date.now();
    } else if (state === STATE.SUCCESS || state === STATE.SKIPPED) {
      // 任务回到终态后清除闪烁时间戳（防止 retry→fail→succeed 误触发）
      if (t._failAt) t._failAt = 0;
    }
    if (state === STATE.RUNNING && !run.startedAt) run.startedAt = Date.now();
    if (extra) {
      if (extra.rows != null) t.rows = extra.rows;
      if (extra.tookMs != null) t.tookMs = (t.tookMs || 0) + extra.tookMs;
      if (extra.error) t.error = extra.error;
    }
    // 更新文件状态
    const f = findFileByTask(run, taskId);
    if (f) updateFileState(f);

    notifyModal('onStatus', { task: { ...t }, fileId: f ? f.id : null, stats: computeRunStats(run) });
    tryAutoFinish(run);
    return t;
  }

  /** 基于其下 tasks 状态重算文件状态 */
  function updateFileState(f) {
    const tasks = f.tasks;
    const hasRunning = tasks.some(t => t.state === STATE.RUNNING || t.state === STATE.RETRY);
    const hasPending = tasks.some(t => t.state === STATE.PENDING);
    const hasFailed = tasks.some(t => t.state === STATE.FAILED);
    const allDone = tasks.every(t => t.state === STATE.SUCCESS || t.state === STATE.SKIPPED || t.state === STATE.FAILED);

    if (f.state === FILE_STATE.EXPORTING || f.state === FILE_STATE.DONE || f.state === FILE_STATE.SKIPPED) {
      // 终态/导出中，不再被 task 状态回滚
      return;
    }
    if (hasRunning) { f.state = FILE_STATE.RUNNING; return; }
    if (allDone) {
      // 任务全部结束，等导出信号；不自动切 EXPORTING/DONE
      if (hasFailed) f.state = FILE_STATE.FAILED;
      return;
    }
    if (hasPending) { f.state = FILE_STATE.PENDING; }
  }

  // ===== 外部接口 =====

  /**
   * plan：建立一次运行的文件-任务规划
   * payload.files = [
   *   {
   *     fileKey: 唯一键（用于去重/追加判断）
   *     title:   弹窗卡片标题（一般为采集项名称，或带型号后缀）
   *     fileName:最终 xlsx 文件名（含前后缀，不含扩展名）
   *     models:  [型号, ...]（卡片上展示的型号徽标）
   *     codes:   [采集编码, ...]（该文件涉及的所有采集编码）
   *     isVirtual: bool（是否为虚拟码）
   *     tasks:   [ { id, label, kind, meta } ]  // kind: 'measure'|'virtual'|'tagId'|'binding'
   *   }
   * ]
   */
  function plan(params) {
    clearAutoFinish();
    // 【v4.1.6】新一轮运行开始：复位"后续阶段保持"标志（held 若上一轮异常退出仍为 true，
    // 会让本轮永远不触发自动收尾）。
    // 跨轮去重表不在这里清 —— 若在这里 clear()，同一条 plan 消息从另一条通道再来一次
    // 就会被当成新消息重复处理；改由 handleMsg 在"runId 变化"时切换去重表。
    held = false;
    // v5.6.22：新增透传 fieldType（客供条码追溯用来区分 原材料/客供件/产品条码 三类输入，
    // 供 taskModal.buildSubtitle 显示「客供条码追溯 · xxx条码追溯」专属副标题）。
    const { mode, isManual, cpkEnabled, timeRangeLabel = '-', codeCount = 0, files = [], pluginId, fieldType } = params || {};
    const tasks = {};
    const fileOrder = [];
    const allFiles = [];
    let flatIndex = 0;

    files.forEach(fDef => {
      const fId = fDef.id || fid();
      const file = {
        id: fId,
        fileKey: fDef.fileKey || fId,
        // v5.6.3 兼容装配实际插件传 name 字段（不传 title）的场景，避免标题被强行显示为「未命名文件」
        title: fDef.title || fDef.name || '未命名文件',
        fileName: fDef.fileName || fDef.title || fDef.name || 'export',
        models: Array.isArray(fDef.models) ? fDef.models : [],
        codes: Array.isArray(fDef.codes) ? fDef.codes : [],
        isVirtual: !!fDef.isVirtual,
        internal: !!fDef.internal,
        hitModels: Array.isArray(fDef.hitModels) ? fDef.hitModels.slice() : [],
        state: FILE_STATE.PENDING,
        tasks: [],
        taskIndex: new Set(),
        totalRows: 0,
        createdAt: Date.now()
      };
      (fDef.tasks || []).forEach(tDef => {
        const tId = tDef.id || tid();
        const task = {
          id: tId,
          fileId: fId,
          index: flatIndex++,
          label: tDef.label || '',
          kind: tDef.kind || 'measure',
          meta: tDef.meta || {},
          state: STATE.PENDING,
          retries: 0,
          rows: 0,
          tookMs: 0,
          history: []
        };
        file.tasks.push(task);
        file.taskIndex.add(tId);
        tasks[tId] = task;
      });
      allFiles.push(file);
      fileOrder.push(fId);
    });

    currentRun = {
      runId: (params && params.runId) || uuid(),
      meta: { mode, isManual, cpkEnabled, timeRangeLabel, codeCount, fieldType: fieldType || '', plannedAt: Date.now(), pluginId: pluginId || '' },
      files: allFiles,
      fileOrder,
      tasks,
      total: flatIndex,
      startedAt: null,
      finishedAt: null,
      result: null
    };
    log('plan 完成：files=', allFiles.length, 'tasks=', flatIndex);
    notifyModal('onPlan', { run: snapshot(currentRun) });
    return currentRun.runId;
  }

  function start(taskId) { transition(taskId, STATE.RUNNING, { at: Date.now() }); }
  function succeed(taskId, extra) {
    const t = transition(taskId, STATE.SUCCESS, Object.assign({ at: Date.now() }, extra || {}));
    if (t) {
      const f = findFileByTask(currentRun, taskId);
      if (f && extra && extra.rows != null) f.totalRows += extra.rows;
    }
  }
  function fail(taskId, err) {
    transition(taskId, STATE.FAILED, { error: err ? String(err.message || err) : '未知错误', at: Date.now() });
  }
  function skip(taskId, reason) { transition(taskId, STATE.SKIPPED, { reason: reason || '', at: Date.now() }); }
  function retry(taskId, reason) {
    const run = currentRun; if (!run) return;
    const t = run.tasks[taskId]; if (!t) return;
    t.retries = (t.retries || 0) + 1;
    transition(taskId, STATE.RETRY, { error: reason || '', retries: t.retries, at: Date.now() });
  }

  /** 标记某个文件开始导出（查询全部完成、正在写 xlsx） */
  function fileExporting(fileId) {
    const run = currentRun; if (!run) return;
    const f = run.files.find(x => x.id === fileId);
    if (!f) return;
    f.state = FILE_STATE.EXPORTING;
    f.startedExportAt = Date.now();
    notifyModal('onFileStatus', { fileId, state: FILE_STATE.EXPORTING, stats: computeRunStats(run) });
  }

  /** 标记某个文件导出成功 */
  function fileDone(fileId, extra) {
    const run = currentRun; if (!run) return;
    const f = run.files.find(x => x.id === fileId);
    if (!f) return;
    f.state = FILE_STATE.DONE;
    f.doneAt = Date.now();
    if (extra) {
      if (extra.fileSize != null) f.fileSize = extra.fileSize;
      if (extra.fileName) f.fileName = extra.fileName;
      // 【v4.1.6】实际命中型号由 runner 跑完后回传（跨 world 必须显式透传，
      // 否则 modal 只能 fallback 到配置型号，"只展示真实有数据的型号"失效）
      if (Array.isArray(extra.hitModels)) f.hitModels = extra.hitModels.filter(Boolean);
    }
    notifyModal('onFileStatus', { fileId, state: FILE_STATE.DONE, extra, stats: computeRunStats(run) });
    tryAutoFinish(run);
  }

  /** 标记某个文件导出失败/跳过（无数据） */
  function fileFail(fileId, reason) {
    const run = currentRun; if (!run) return;
    const f = run.files.find(x => x.id === fileId);
    if (!f) return;
    f.state = FILE_STATE.FAILED;
    f.error = reason || '';
    notifyModal('onFileStatus', { fileId, state: FILE_STATE.FAILED, reason, stats: computeRunStats(run) });
    tryAutoFinish(run);
  }
  function fileSkip(fileId, reason) {
    const run = currentRun; if (!run) return;
    const f = run.files.find(x => x.id === fileId);
    if (!f) return;
    f.state = FILE_STATE.SKIPPED;
    f.skipReason = reason || '';
    notifyModal('onFileStatus', { fileId, state: FILE_STATE.SKIPPED, reason, stats: computeRunStats(run) });
    tryAutoFinish(run);
  }

  function abort(reason) {
    const run = currentRun; if (!run || run.finishedAt) return;
    clearAutoFinish();
    Object.values(run.tasks).forEach(t => {
      if ([STATE.PENDING, STATE.RUNNING, STATE.RETRY].indexOf(t.state) >= 0) {
        t.state = STATE.SKIPPED;
        t.history.push({ state: STATE.SKIPPED, ts: Date.now(), extra: { reason: reason || '任务被中止' } });
      }
    });
    run.files.forEach(f => {
      if ([FILE_STATE.PENDING, FILE_STATE.RUNNING, FILE_STATE.EXPORTING].indexOf(f.state) >= 0) {
        f.state = FILE_STATE.SKIPPED;
      }
    });
    run.finishedAt = Date.now(); run.result = 'aborted';
    notifyModal('onError', { run: snapshot(run), aborted: true, reason });
  }

  function tryAutoFinish(run) {
    // 【v4.1.6】只对"当前运行"评估收尾，避免上一轮残留信号干扰新一轮
    if (run !== currentRun) { clearAutoFinish(); return; }
    if (held) { clearAutoFinish(); return; } // v4.1.6：后续阶段未就绪，禁止收尾
    const s = computeRunStats(run);
    if (s.pending > 0 || s.running > 0 || s.retry > 0 || s.files.exporting > 0) {
      clearAutoFinish();
      return;
    }
    if (run.finishedAt) return;
    scheduleAutoFinish(run);
  }

  /** 向某个文件追加查询任务（虚拟码绑定后动态追加） */
  function appendTasks(fileId, tasks) {
    const run = currentRun; if (!run) return;
    const f = run.files.find(x => x.id === fileId);
    if (!f || !Array.isArray(tasks) || tasks.length === 0) return;
    if (run.finishedAt) { run.finishedAt = null; run.result = null; }
    clearAutoFinish();
    tasks.forEach(tDef => {
      const tId = tDef.id || tid();
      const t = Object.assign({
        id: tId, fileId: f.id, index: run.total,
        label: tDef.label || '', kind: tDef.kind || 'measure',
        meta: tDef.meta || {},
        state: STATE.PENDING, retries: 0, rows: 0, tookMs: 0, history: []
      }, tDef);
      f.tasks.push(t);
      f.taskIndex.add(tId);
      run.tasks[tId] = t;
      run.total++;
    });
    if (f.state === FILE_STATE.DONE || f.state === FILE_STATE.FAILED || f.state === FILE_STATE.SKIPPED) {
      f.state = FILE_STATE.PENDING;
    }
    notifyModal('onAppendTasks', { run: snapshot(run), fileId, stats: computeRunStats(run) });
  }

  /** 新增一个文件（虚拟码解析后发现新文件） */
  function appendFile(fileDef) {
    const run = currentRun; if (!run) return;
    if (run.finishedAt) { run.finishedAt = null; run.result = null; }
    clearAutoFinish();
    const fId = fileDef.id || fid();
    const f = {
      id: fId,
      fileKey: fileDef.fileKey || fId,
      // v5.6.3：与 plan() 口径一致，兼容 name 字段兜底
      title: fileDef.title || fileDef.name || '未命名文件',
      fileName: fileDef.fileName || fileDef.title || fileDef.name || 'export',
      models: Array.isArray(fileDef.models) ? fileDef.models : [],
      codes: Array.isArray(fileDef.codes) ? fileDef.codes : [],
      isVirtual: !!fileDef.isVirtual,
      internal: !!fileDef.internal,
      hitModels: Array.isArray(fileDef.hitModels) ? fileDef.hitModels.slice() : [],
      state: FILE_STATE.PENDING,
      tasks: [],
      taskIndex: new Set(),
      totalRows: 0,
      createdAt: Date.now()
    };
    (fileDef.tasks || []).forEach(tDef => {
      const tId = tDef.id || tid();
      const t = {
        id: tId, fileId: fId, index: run.total,
        label: tDef.label || '', kind: tDef.kind || 'measure', meta: tDef.meta || {},
        state: STATE.PENDING, retries: 0, rows: 0, tookMs: 0, history: []
      };
      f.tasks.push(t);
      f.taskIndex.add(tId);
      run.tasks[tId] = t;
      run.total++;
    });
    run.files.push(f);
    run.fileOrder.push(fId);
    notifyModal('onAppendFile', { run: snapshot(run), fileId: fId, stats: computeRunStats(run) });
    return fId;
  }

  TASK.snapshot = function () { return snapshot(currentRun); };
  TASK.getTask = function (taskId) { return currentRun ? currentRun.tasks[taskId] : null; };
  TASK.getFile = function (fileId) {
    if (!currentRun) return null;
    return currentRun.files.find(f => f.id === fileId) || null;
  };
  TASK.currentRunId = function () { return currentRun ? currentRun.runId : null; };
  TASK.plan = plan;
  TASK.start = start; TASK.succeed = succeed; TASK.fail = fail; TASK.skip = skip; TASK.retry = retry;
  TASK.abort = abort;
  TASK.fileExporting = fileExporting; TASK.fileDone = fileDone;
  TASK.fileFail = fileFail; TASK.fileSkip = fileSkip;
  TASK.appendTasks = appendTasks;
  TASK.appendFile = appendFile;
  TASK.hold = hold;
  TASK.release = release;
  TASK.isHeld = function () { return held; };

  TASK._diag = function () {
    return {
      currentRun: currentRun && {
        runId: currentRun.runId, total: currentRun.total,
        fileCount: currentRun.files.length,
        stats: computeRunStats(currentRun)
      },
      seenCount: seen.size,
      bridgeCursor,
      modalReady: !!(window.CALB_MES_TASK_MODAL && typeof window.CALB_MES_TASK_MODAL.onPlan === 'function')
    };
  };

  function dispatch(op, payload) {
    switch (op) {
      case 'plan':         plan(payload); break;
      case 'start':        start(payload && payload.taskId); break;
      case 'succeed':      succeed(payload && payload.taskId, payload && payload.extra); break;
      case 'fail':         fail(payload && payload.taskId, payload && payload.error); break;
      case 'skip':         skip(payload && payload.taskId, payload && payload.reason); break;
      case 'retry':        retry(payload && payload.taskId, payload && payload.reason); break;
      case 'abort':        abort(payload && payload.reason); break;
      case 'fileExporting':fileExporting(payload && payload.fileId); break;
      case 'fileDone':     fileDone(payload && payload.fileId, payload && payload.extra); break;
      case 'fileFail':     fileFail(payload && payload.fileId, payload && payload.reason); break;
      case 'fileSkip':     fileSkip(payload && payload.fileId, payload && payload.reason); break;
      case 'appendTasks':  appendTasks(payload && payload.fileId, payload && payload.tasks); break;
      case 'appendFile':   appendFile(payload && payload.file); break;
      case 'batchDone':    batchDone(payload && payload.fileId, payload && payload.extra); break;
      case 'hold':         hold(payload && payload.reason); break;
      case 'release':      release(); break;
      default: log('unknown op:', op);
    }
  }

  // v5.6.1：单批文件导出完成——通知弹窗插入「✓ 第N批已导出」分隔条
  // v5.6.5：一并透传 afterTaskId（该批数据最后落到的任务格），供弹窗把分隔条插到对应点阵位置
  function batchDone(fileId, extra) {
    if (!currentRun || !fileId) return;
    notifyModal('onBatchDone', {
      fileId: fileId,
      seq: extra && extra.seq,
      fileName: extra && extra.fileName,
      rows: extra && extra.rows,
      afterTaskId: extra && extra.afterTaskId,
      stats: computeRunStats(currentRun),
    });
  }

  function handleMsg(msg, src) {
    if (!msg || msg.__calb_mes_task__ !== true) return false;
    const key = (msg.runId || 'no-run') + '|' + (msg.seq || 0);
    if (seen.has(key)) return false;
    // 【v4.1.6】新一轮（runId 变化）到达：整体换表，避免上一轮的去重键误杀本轮消息，
    // 同时不会把"同一条消息的另一通道副本"当成新消息重复处理。
    if (msg.runId && msg.runId !== lastRunId) {
      seen.clear();
      lastRunId = msg.runId;
      log('检测到新一轮 runId=' + msg.runId + '，切换去重表');
    }
    seen.add(key);
    if (seen.size > 5000) {
      const arr = Array.from(seen); seen.clear();
      arr.slice(-2000).forEach(k => seen.add(k));
    }
    log('✓ 收到消息 src=' + src + ' op=' + msg.op + ' seq=' + msg.seq);
    dispatch(msg.op, msg.payload || {});
    return true;
  }

  function tryParseJson(s) { if (!s) return null; try { return JSON.parse(s); } catch (_) { return null; } }

  // ===== 通道 D：document CustomEvent =====
  function listenCustomEvent() {
    try {
      document.addEventListener(EVT_NAME, (e) => {
        if (e && e.detail && typeof e.detail === 'object') handleMsg(e.detail, 'D.CustomEvent');
      }, false);
      log('通道 D 监听就绪');
    } catch (e) { log('通道 D 注册失败：', e); }
  }
  // ===== 通道 A：DOM bridge =====
  function observeBridge() {
    function ensureBridge() {
      let el = document.getElementById('__calb_mes_task_bridge__');
      if (!el) {
        try {
          el = document.createElement('span');
          el.id = '__calb_mes_task_bridge__';
          el.style.display = 'none';
          (document.documentElement || document.head || document.body).appendChild(el);
          el.setAttribute('data-ts', '0'); el.setAttribute('data-msg', '');
        } catch (_) {}
      }
      return el;
    }
    function consume(src) {
      try {
        const el = ensureBridge(); if (!el) return;
        const ts = el.getAttribute('data-ts') || '';
        const raw = el.getAttribute('data-msg');
        if (!ts || !raw) return;
        if (ts === bridgeCursor) return;
        const msg = tryParseJson(raw);
        if (msg) { bridgeCursor = ts; handleMsg(msg, src); }
      } catch (_) {}
    }
    consume('A.initial');
    try {
      const target = document.documentElement || document.body;
      const mo = new MutationObserver((muts) => {
        for (const m of muts) {
          if (m.type === 'attributes' && (m.attributeName === 'data-msg' || m.attributeName === 'data-ts')) { consume('A.MO'); break; }
          if (m.type === 'childList') {
            for (const n of m.addedNodes) { if (n && n.id === '__calb_mes_task_bridge__') { consume('A.MO-child'); break; } }
          }
        }
      });
      mo.observe(target, { subtree: true, attributes: true, attributeFilter: ['data-msg','data-ts'], childList: true });
      log('通道 A 监听就绪');
    } catch (e) { log('通道 A MO 失败：', e); }
    setInterval(() => consume('A.poll'), 50);
  }
  // ===== 通道 C：window.postMessage =====
  function listenPostMessage() {
    try {
      window.addEventListener('message', (e) => {
        if (e && e.data && e.source === window) handleMsg(e.data, 'C.postMessage');
      }, false);
      log('通道 C 监听就绪');
    } catch (e) { log('通道 C 注册失败：', e); }
  }

  function boot() { listenCustomEvent(); observeBridge(); listenPostMessage(); log('taskManager v4.0.0 启动'); }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else { boot(); }

  if (window.__CALB_MES_TASK_PROGRESS__ === false) {
    ['plan','start','succeed','fail','skip','retry','abort','fileExporting','fileDone','fileFail','fileSkip','appendTasks','appendFile']
      .forEach(k => { TASK[k] = function () {}; });
  }
})();
