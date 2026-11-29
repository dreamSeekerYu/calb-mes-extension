/**
 * core/taskOp.js —— v4.0.0 主世界侧任务事件发送器
 *
 * 负责：构建 plan 消息、发送 task 状态变化、发送 file 状态变化、跨 world 发送到 taskManager。
 *
 * v4.0.0 文件驱动模型：接口围绕 File 锚点组织
 *   - sendPlan({mode,isManual,cpkEnabled,timeRangeLabel,codeCount,files})
 *   - sendStart/sendSucceed/sendFail/sendSkip/sendRetry(taskId, extra/err/reason)
 *   - sendFileExporting(fileId)     // 文件查询完成、开始导出
 *   - sendFileDone(fileId, extra)   // 文件导出成功
 *   - sendFileFail(fileId, reason)  // 文件导出失败
 *   - sendFileSkip(fileId, reason)  // 文件无数据跳过
 *   - sendAppendTasks(fileId, tasks)// 向文件追加查询任务
 *   - sendAppendFile(fileDef)       // 新增一个文件
 *   - sendAbort(reason)
 */
(function () {
  'use strict';

  let __seq = 0;
  function nextSeq() { return ++__seq; }

  /**
   * 生成一次运行的唯一 ID。
   * 【v4.1.6 修复】接收端（taskManager）用 `runId|seq` 做消息去重，若每轮 run 的
   * runId 相同且 seq 归零（此前恒为 'pre-plan' + __seq=0），则同一页面第二次运行发出的
   * 全部消息会与上一轮 key 完全重复而被整批丢弃 —— 表现为"追加的任务/后续任务不展示"。
   * 每次 run 生成新 runId 即可从根上避免跨轮冲突。
   */
  function newRunId() { return 'r_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8); }

  /** 当前运行 ID（每次 run 开始由 resetRunId() 刷新为唯一值） */
  let _currentRunId = newRunId();

  /** 最后一次发送的文件快照（调试用） */
  let _lastGroups = null;

  function buildMsg(op, payload) {
    return {
      __calb_mes_task__: true,
      runId: _currentRunId,
      seq: nextSeq(),
      op: op,
      payload: payload || {}
    };
  }

  /** 向 isolated world 发送消息（三通道并行冗余） */
  function emit(msg) {
    try {
      // 通道 D：CustomEvent（主通道，延迟最低）
      const ev = new CustomEvent('__calb_mes_task_evt__', { detail: msg });
      document.dispatchEvent(ev);
    } catch (e) {
      try { console.warn('[CALB][taskOp] CustomEvent 发送失败：', e); } catch (_) {}
    }
    try {
      // 通道 A：DOM bridge 节点 data 属性
      let el = document.getElementById('__calb_mes_task_bridge__');
      if (!el) {
        el = document.createElement('span');
        el.id = '__calb_mes_task_bridge__';
        el.style.display = 'none';
        (document.documentElement || document.head || document.body).appendChild(el);
      }
      const ts = String(Date.now()) + '_' + Math.random().toString(36).slice(2, 5);
      el.setAttribute('data-msg', JSON.stringify(msg));
      el.setAttribute('data-ts', ts);
    } catch (e) {
      try { console.warn('[CALB][taskOp] DOM bridge 写入失败：', e); } catch (_) {}
    }
    try {
      // 通道 C：window.postMessage
      window.postMessage(msg, '*');
    } catch (e) {
      try { console.warn('[CALB][taskOp] postMessage 发送失败：', e); } catch (_) {}
    }
  }

  // ===== 外部 API =====
  const OP = {
    sendPlan: function (params) {
      _lastGroups = params && params.files ? params.files.slice() : null;
      const msg = buildMsg('plan', params || {});
      emit(msg);
      return msg.runId;
    },
    sendStart: function (taskId) { emit(buildMsg('start', { taskId: taskId })); },
    sendSucceed: function (taskId, extra) { emit(buildMsg('succeed', { taskId: taskId, extra: extra || null })); },
    sendFail: function (taskId, err) {
      emit(buildMsg('fail', {
        taskId: taskId,
        error: err ? (err.message || String(err)) : '未知错误'
      }));
    },
    sendSkip: function (taskId, reason) { emit(buildMsg('skip', { taskId: taskId, reason: reason || '' })); },
    sendRetry: function (taskId, reason) {
      emit(buildMsg('retry', { taskId: taskId, reason: reason || '' }));
    },

    sendFileExporting: function (fileId) { emit(buildMsg('fileExporting', { fileId: fileId })); },
    sendFileDone: function (fileId, extra) { emit(buildMsg('fileDone', { fileId: fileId, extra: extra || null })); },
    sendFileFail: function (fileId, reason) { emit(buildMsg('fileFail', { fileId: fileId, reason: reason || '' })); },
    sendFileSkip: function (fileId, reason) { emit(buildMsg('fileSkip', { fileId: fileId, reason: reason || '' })); },

    sendAppendTasks: function (fileId, tasks) { emit(buildMsg('appendTasks', { fileId: fileId, tasks: tasks || [] })); },
    sendAppendFile: function (fileDef) { emit(buildMsg('appendFile', { file: fileDef || null })); },

    /**
     * 【v5.6.1】单批文件导出完成（10w 行分批场景）：通知弹窗在当前文件点阵末尾
     * 画一条「✓ 第 N 批已导出」分隔条，下一批从新行开始，截图同步展示。
     */
    sendBatchDone: function (fileId, extra) { emit(buildMsg('batchDone', { fileId: fileId, extra: extra || {} })); },

    /**
     * 【v4.1.6 新增】保持/释放"仍有后续阶段"的语义。
     * 主阶段文件全部跑完、但虚拟测点第二阶段尚未开始时，接收端的静默窗口会自动判定
     * "全部完成"并触发自动长截图，导致截图漏掉后续追加的虚拟文件。
     * hold 期间接收端不做自动收尾；release 后重新评估。
     */
    sendHold: function (reason) { emit(buildMsg('hold', { reason: reason || '' })); },
    sendRelease: function () { emit(buildMsg('release', {})); },

    sendAbort: function (reason) {
      emit(buildMsg('abort', { reason: reason || '用户中止' }));
    }
  };

  // ===== runner.js 直接使用的简名 API（位置参数，与 v4 runner 调用一致）=====
  // v4.0.1 修复：此前 OP 只暴露 sendXxx，而 runner 调用的是 TASKOP.plan/start/... 导致
  // “TASKOP.abort is not a function”等 TypeError，主流程在收尾/异常分支直接崩。
  OP.plan = OP.sendPlan;
  OP.start = OP.sendStart;
  OP.succeed = OP.sendSucceed;
  OP.fail = OP.sendFail;
  OP.skip = OP.sendSkip;
  OP.retry = OP.sendRetry;
  OP.fileExporting = OP.sendFileExporting;
  OP.fileDone = OP.sendFileDone;
  OP.fileFail = OP.sendFileFail;
  OP.fileSkip = OP.sendFileSkip;
  OP.appendTasks = OP.sendAppendTasks;
  OP.appendFile = OP.sendAppendFile;
  OP.batchDone = OP.sendBatchDone;
  OP.hold = OP.sendHold;
  OP.release = OP.sendRelease;
  OP.abort = OP.sendAbort;

  // 暴露到 window（主世界 cpk.js/runner.js 调用）
  window.CALB_MES_TASK_OP = OP;

  // 兼容旧 API 名称（过渡期，runner/cpk 里如仍使用旧名，不报错）
  OP.sendGroupStatus = function (groupId, status) {
    // v4 已移除 group 概念，降级：根据 status 映射 file 状态
    // 不做实际逻辑，仅打印 warn
    console.warn('[CALB][taskOp] sendGroupStatus（旧API）在 v4 文件驱动模型中已失效，groupId=', groupId, 'status=', status);
  };
  OP.sendAppendTask = function (groupId, task) {
    console.warn('[CALB][taskOp] sendAppendTask（旧API）在 v4 中已改为 sendAppendTasks，需要 fileId');
  };
  OP.sendResetGroup = function (groupId, removedIds) {
    console.warn('[CALB][taskOp] sendResetGroup（旧API）在 v4 文件驱动模型中已不再需要');
  };

  // 重置运行 ID（plan 开始前外部可调用）
  // 【v4.1.6】重置为"新生成"的唯一 runId，而不是 null —— null 会让所有 run 的消息
  // 共用同一个 runId，接收端 seen 去重跨轮误杀后续 run 的全部消息。
  OP.resetRunId = function () { _currentRunId = newRunId(); _lastGroups = null; __seq = 0; };
  OP.currentRunId = function () { return _currentRunId; };
  OP.lastFiles = function () { return _lastGroups; };
})();
