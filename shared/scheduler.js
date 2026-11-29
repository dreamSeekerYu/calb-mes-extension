/**
 * shared/scheduler.js  v5.4.4
 * -----------------------------------------------------------
 * 基于 JS 单线程事件循环模型的协作式主线程调度器
 *
 * 核心特性：
 *   1) MessageChannel 实现 nextTick 真 0 延迟宏任务 yield（绕开 setTimeout 0 的 4ms 嵌套惩罚）
 *   2) 中央 ISR 驱动的并发池（事件唤醒，非递归 spawn，零死锁风险）
 *   3) 优先级任务队列：NET(最高)>RESULT>FLUSH>UI>IDLE(最低)
 *   4) 时间片 budget（默认 4ms / 片），长任务拆分，不阻塞主线程超过 RAIL 阈值
 *   5) 微任务 yield（queueMicrotask）只清微任务队列、不切宏任务，保吞吐
 *   6) 超时兜底 waitWithTimeout，所有 wait 信号都有超时保护，避免静默死锁
 *   7) 心跳日志 + 队列状态 dump，便于排查
 * -----------------------------------------------------------
 */
(function () {
  if (window.CALB_MES_SCHEDULER) return;  // 幂等

  // ---------- 1) MessageChannel 真 0 延迟 nextTick ----------
  // Vue/React 同款方案：postMessage 触发的宏任务无 4ms 嵌套惩罚
  const mc = new MessageChannel();
  const pendingTicks = [];
  mc.port1.onmessage = function (e) {
    const cb = pendingTicks.shift();
    if (cb) {
      try { cb(); } catch (err) { console.error('[scheduler] nextTick 回调异常:', err); }
    }
    // 连锁唤醒：如果排队还有任务，立即再 post，不丢
    if (pendingTicks.length > 0) mc.port2.postMessage(null);
  };
  mc.port1.start();

  function nextTick(cb) {
    if (typeof cb !== 'function') {
      return new Promise(resolve => nextTick(resolve));
    }
    pendingTicks.push(cb);
    if (pendingTicks.length === 1) mc.port2.postMessage(null);
  }

  // ---------- 2) yield 工具 ----------
  // 微任务级 yield：只清微任务队列，不切宏任务，保吞吐（批量处理中间用）
  function yieldMicrotask() {
    return new Promise(resolve => queueMicrotask(resolve));
  }
  // 宏任务级 yield：切到下一个宏任务，让浏览器有机会处理网络/UI/渲染（每个时间片结束用）
  function yieldToMain() {
    return nextTick();
  }

  // RAIL 模型：留 ≥6ms 给浏览器做渲染和输入，单次 JS 执行 ≤4ms
  const DEFAULT_CPU_BUDGET_MS = 4;

  /**
   * 在当前宏任务内消耗 budget 时间处理任务，到点自动 yield
   * @param {() => boolean} pullOne  返回 true 表示还有任务要继续，false 表示本批结束
   * @param {number} budgetMs        时间片预算毫秒
   */
  async function runInTimeSlice(pullOne, budgetMs = DEFAULT_CPU_BUDGET_MS) {
    const tStart = performance.now();
    let processed = 0;
    while (performance.now() - tStart < budgetMs) {
      const hasMore = pullOne();
      if (!hasMore) break;
      processed++;
      // 每处理一个小项，清一次微任务（fetch响应、Promise链），但不切宏任务
      await yieldMicrotask();
    }
    // 到点让出宏任务
    if (processed > 0) await yieldToMain();
    return processed;
  }

  // ---------- 3) 优先级任务队列 ----------
  const PRIO = {
    NET:     -10,   // 端点闸门唤醒、拉新请求、网络回调收尾
    RESULT:   0,    // resultWorker 数据处理
    FLUSH:   10,    // flushWorker XLSX 主进程收尾/下载触发
    UI:      20,    // 点阵/进度条/日志
    IDLE:   100     // 空闲任务（长截图等）
  };

  // 按优先级最小堆（简化为分桶数组，更快）
  const taskBuckets = new Map();
  let isrPending = false;

  function scheduleTask(priority, fn) {
    if (typeof fn !== 'function') return;
    if (!taskBuckets.has(priority)) taskBuckets.set(priority, []);
    taskBuckets.get(priority).push(fn);
    kickISR();
  }
  // 幂等：一个宏任务内只排一次 ISR
  function kickISR() {
    if (isrPending) return;
    isrPending = true;
    nextTick(_runISR);
  }
  function _runISR() {
    isrPending = false;
    const tStartISR = performance.now();
    // 按优先级从高到低执行，总时间不超过 budget
    const priorities = Array.from(taskBuckets.keys()).sort((a, b) => a - b);
    let ran = 0;
    outer: for (const prio of priorities) {
      const bucket = taskBuckets.get(prio);
      while (bucket && bucket.length > 0) {
        // 超过 ISR 时间片预算，让出，下个 nextTick 继续
        if (performance.now() - tStartISR > DEFAULT_CPU_BUDGET_MS) {
          kickISR();
          break outer;
        }
        const fn = bucket.shift();
        try {
          const r = fn();
          // 如果返回 Promise，异步等待（不阻塞同步队列）
          if (r && typeof r.then === 'function') {
            r.catch(err => console.error('[scheduler] 任务异常 prio=' + prio, err));
          }
          ran++;
        } catch (err) {
          console.error('[scheduler] 任务同步异常 prio=' + prio, err);
        }
      }
      if (bucket && bucket.length === 0) taskBuckets.delete(prio);
    }
    // 如果还有任务，继续唤醒
    if (taskBuckets.size > 0) kickISR();
  }

  // ---------- 4) 中央 ISR 驱动的并发池 ----------
  /**
   * 创建一个并发池
   * @param {number} concurrency  最大并发数
   * @param {(task:any) => Promise<any>} worker 执行单任务的异步函数
   * @param {object} opts         { onStart, onSucceed, onFail }
   */
  function makeConcurrencyPool(concurrency, worker, opts = {}) {
    const queue = [];
    let running = 0;
    let paused = false;
    let drainCb = null;
    let taskSeq = 0;

    function kick() {
      // 唤醒由 scheduler 优先级 NET 队列统一调度
      scheduleTask(PRIO.NET, _pull);
    }

    function _pull() {
      while (!paused && running < concurrency && queue.length > 0) {
        const t = queue.shift();
        running++;
        if (opts.onStart) {
          try { opts.onStart(t); } catch (e) { console.error('[pool] onStart 异常:', e); }
        }
        const p = (async () => {
          try {
            const r = await worker(t);
            running--;
            if (opts.onSucceed) {
              try { opts.onSucceed(t, r); } catch (e) { console.error('[pool] onSucceed 异常:', e); }
            }
            return r;
          } catch (err) {
            running--;
            console.error('[pool] 任务执行失败 id=' + (t && t._id), err);
            if (opts.onFail) {
              try { opts.onFail(t, err); } catch (e) { console.error('[pool] onFail 异常:', e); }
            }
            throw err;
          } finally {
            // 任务完成后立即拉新任务（nextTick 让 finally 完全收尾后再拉）
            nextTick(kick);
            if (running === 0 && queue.length === 0 && drainCb) {
              const cb = drainCb;
              drainCb = null;
              nextTick(cb);
            }
          }
        })();
        // 给任务挂个 id 便于排查
        t._promise = p;
      }
    }

    return {
      push(task) {
        task._id = ++taskSeq;
        queue.push(task);
        kick();
      },
      pushBatch(tasks) {
        for (const t of tasks) {
          t._id = ++taskSeq;
          queue.push(t);
        }
        kick();
      },
      pause() { paused = true; },
      resume() { paused = false; kick(); },
      /** 等待所有在队+在跑任务完成 */
      drain() {
        if (running === 0 && queue.length === 0) return Promise.resolve();
        return new Promise(resolve => { drainCb = resolve; });
      },
      get size() { return queue.length; },
      get runningCount() { return running; },
      debug() { return { queued: queue.length, running, paused }; }
    };
  }

  // ---------- 5) 超时兜底 wait ----------
  function waitWithTimeout(promise, timeoutMs, label = 'wait') {
    let timer;
    return Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`[scheduler] ${label} 超时（${timeoutMs}ms）`));
        }, timeoutMs);
      })
    ]).finally(() => clearTimeout(timer));
  }

  // ---------- 6) 心跳日志（每秒输出一次 worker 状态，调试用） ----------
  let heartbeatInterval = null;
  const heartbeats = new Map();  // name -> { lastAlive, getStatus }
  function registerHeartbeat(name, getStatusFn) {
    heartbeats.set(name, getStatusFn);
    if (!heartbeatInterval) {
      heartbeatInterval = setInterval(() => {
        // 只有在至少有一个 worker 存活时打日志
        const parts = [];
        for (const [name, fn] of heartbeats) {
          try { parts.push(`${name}=${JSON.stringify(fn())}`); } catch(e) {}
        }
        if (parts.length > 0) {
          console.debug('[scheduler] 心跳 ' + parts.join(' '));
        }
      }, 5000);
    }
  }
  function unregisterHeartbeat(name) {
    heartbeats.delete(name);
    if (heartbeats.size === 0 && heartbeatInterval) {
      clearInterval(heartbeatInterval);
      heartbeatInterval = null;
    }
  }

  window.CALB_MES_SCHEDULER = Object.freeze({
    nextTick,
    yieldToMain,
    yieldMicrotask,
    runInTimeSlice,
    scheduleTask,
    kickISR,
    makeConcurrencyPool,
    waitWithTimeout,
    registerHeartbeat,
    unregisterHeartbeat,
    PRIO: Object.freeze(PRIO),
    BUDGET_MS: DEFAULT_CPU_BUDGET_MS
  });
})();
