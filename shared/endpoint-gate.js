/**
 * shared/endpoint-gate.js
 * 端点级并发闸门（单例）：acquire/release + 启动错峰 + 失败熔断
 * 以外部脚本形式注入 main world，规避页面 CSP 对 inline script 的限制。
 * 必须在 shared/scheduler.js 之后、core/api.js 与各插件 api.js 之前加载。
 *
 * v5.4.4 事件循环级优化：
 *   · acquire 等待队列从 "setTimeout(50~130ms) 轮询" 改为事件驱动：release/half-open
 *     定时器到期时，通过 scheduler.schedule(PRIO_NET) 立刻在当前宏任务末尾的 ISR
 *     里唤醒下一个等待者，不再有 50~130ms 的额外延迟；
 *   · launchJitter 在错峰到期后通过 scheduler 唤醒，而不是嵌套 setTimeout；
 *   · pump(key) 不做递归 spawn，只把"唤醒该端点等待队列"的动作排进 ISR；
 *   · 全部状态变更都在主线程同步执行，不引入任何微任务递归。
 *
 * 通过 CustomEvent '__calb_mes_gate_cmd__' 接收 isolated world 命令：
 *   detail.cmd = 'reset'  → resetCircuit()
 *   detail.cmd = 'config' → _config(detail.cfg)
 */
(function () {
  'use strict';
  if (window.__CALB_MES_ENDPOINT_GATE__) return; // 幂等

  var CFG = (window.CALB_MES_CONFIG) || {};
  var MAX_PER_ENDPOINT = 2;
  var LAUNCH_STAGGER_MS = 150;   // v5.6.21：与 config/base.js 对齐，总错峰区间 150~250ms
  var STAGGER_JITTER_MS = 100;
  var CONSECUTIVE_FAIL_THRESHOLD = 3;
  var BREAK_OPEN_MS = 8000;
  var BREAK_PROBE_MS = 2000;
  var endpoints = {};
  var lastLaunchAt = 0;
  var pumpScheduled = Object.create(null); // key -> true，幂等

  function getEP(name) {
    if (!endpoints[name]) endpoints[name] = { inflight: 0, waiters: [], fails: 0, state: 'closed', probeTimer: null, openUntil: 0 };
    return endpoints[name];
  }
  function pathKey(url) {
    try { var u = new URL(url, location.href); return u.pathname; } catch (e) { return String(url); }
  }
  function waitMs(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function sched() { return (window.CALB_MES_SCHEDULER); }

  // 在当前宏任务末尾调度一次该端点的"试放行"（比 setTimeout 快，无 4ms 惩罚）
  function schedulePump(key) {
    if (pumpScheduled[key]) return;
    pumpScheduled[key] = true;
    var s = sched();
    var run = function () { pumpOne(key); };
    if (s && typeof s.scheduleTask === 'function') {
      s.scheduleTask(s.PRIO.NET, run);
    } else {
      // 兜底：scheduler 未加载时用 nextTick（MessageChannel 真 0 延迟）
      if (s && typeof s.nextTick === 'function') s.nextTick(run);
      else setTimeout(run, 0);
    }
  }

  function pumpOne(key) {
    pumpScheduled[key] = false;
    var ep = endpoints[key];
    if (!ep) return;
    if (ep.waiters.length === 0) return;
    var now = Date.now();

    // 熔断状态：open 且还没到 half-open 时间 → 不唤醒
    if (ep.state === 'open' && now < ep.openUntil) return;

    // half-open 只允许放 1 个探测请求
    if (ep.state === 'open' && now >= ep.openUntil) {
      ep.state = 'half-open';
    }

    // 在一次 ISR tick 内尽可能多地放行（不超过 cap），避免一个请求 release 只拉一个
    // 注意：inflight 是对整个端点计数的（不按 tier 细分），tier cap 用来约束**新放行**请求，
    // 因此可能出现"不同 tier 混跑时 inflight 超过某 tier 的 cap"的情况——release 会自然
    // 把它压下去，不会让端点无限爆；同时 tier 小的（parent=1）会先停下来等待。
    while (ep.inflight < MAX_PER_ENDPOINT && ep.waiters.length > 0) {
      // half-open 只放行 1 个
      if (ep.state === 'half-open' && ep.inflight > 0) break;
      var w = ep.waiters[0];
      var wcap = (w && w._cap) ? w._cap : MAX_PER_ENDPOINT;
      if (ep.inflight >= wcap) break; // 队首请求的 tier cap 已满，不能放行
      ep.inflight++;
      ep.waiters.shift();
      w(makeRelease(key, ep));
    }
  }

  // 制造 release 闭包（对称释放 + 失败熔断 + 唤醒下一个）
  function makeRelease(key, ep) {
    var released = false;
    return function release(isOk) {
      if (released) return;
      released = true;
      ep.inflight = Math.max(0, ep.inflight - 1);
      if (isOk) {
        ep.fails = 0;
        if (ep.state === 'half-open') ep.state = 'closed';
      } else {
        ep.fails++;
        if (ep.state === 'half-open') {
          ep.state = 'open';
          ep.openUntil = Date.now() + BREAK_OPEN_MS;
        } else if (ep.fails >= CONSECUTIVE_FAIL_THRESHOLD) {
          ep.state = 'open';
          ep.openUntil = Date.now() + BREAK_OPEN_MS;
        }
      }
      schedulePump(key);
    };
  }

  function launchJitter() {
    var base = Math.max(0, LAUNCH_STAGGER_MS);
    var jit = Math.floor(Math.random() * Math.max(0, STAGGER_JITTER_MS));
    var now = Date.now();
    var target = Math.max(now + base + jit, lastLaunchAt + base + jit);
    var delta = target - now;
    lastLaunchAt = target;
    if (delta <= 0) return Promise.resolve();
    // 错峰必须用真实 setTimeout（时间维度错峰，不能走 0ms 宏任务）
    return waitMs(delta);
  }

  function resetCircuit() {
    for (var k in endpoints) {
      var ep = endpoints[k];
      ep.fails = 0;
      ep.state = 'closed';
      ep.openUntil = 0;
      if (ep.probeTimer) { clearTimeout(ep.probeTimer); ep.probeTimer = null; }
      // 重置时也重新唤醒，避免半开/熔断状态下残留的等待者永久卡主
      if (ep.waiters.length > 0) schedulePump(k);
    }
  }

  function config(p) {
    if (!p) return;
    if (p.MAX_PER_ENDPOINT) MAX_PER_ENDPOINT = Number(p.MAX_PER_ENDPOINT);
    if (typeof p.LAUNCH_STAGGER_MS === 'number') LAUNCH_STAGGER_MS = p.LAUNCH_STAGGER_MS;
    if (typeof p.STAGGER_JITTER_MS === 'number') STAGGER_JITTER_MS = p.STAGGER_JITTER_MS;
    if (p.CONSECUTIVE_FAIL_THRESHOLD) CONSECUTIVE_FAIL_THRESHOLD = Number(p.CONSECUTIVE_FAIL_THRESHOLD);
    if (p.BREAK_OPEN_MS) BREAK_OPEN_MS = Number(p.BREAK_OPEN_MS);
    if (p.ASSEMBLY_DL_MAX_CONCURRENCY && window.__CALB_MES_ASSEMBLY_RUNTIME__) {
      window.__CALB_MES_ASSEMBLY_RUNTIME__.ASSEMBLY_DL_MAX_CONCURRENCY = Number(p.ASSEMBLY_DL_MAX_CONCURRENCY);
    }
  }

  function acquire(url, opts) {
    var key = pathKey(url);
    // v5.6.24：客供条码追溯三档并发（按 fieldType 分）——双层对齐，业务层 runner 和这里 cap 保持一致：
    //   · parent（产品条码最慢、批量查询）= 1 严格串行
    //   · material（原材料条码查询慢、可能批量）= 2 保守
    //   · kMaterial（客供件条码精确查询、返回快）= 4 放宽
    // 不传 opts.traceTier 时沿用默认 MAX_PER_ENDPOINT（默认 2），不影响产品加工/装配等其他插件。
    // 注意：trace tier cap **优先于**默认 MAX_PER_ENDPOINT（因为用户/场景明确要求对该端点放宽），
    // 但仍受 FORCE_SINGLE_SERIAL 和用户配置的 TRACE_*_CONCURRENCY 约束。
    var cap;
    if (CFG.FORCE_SINGLE_SERIAL) {
      cap = 1;
    } else if (opts && opts.traceTier) {
      if (opts.traceTier === 'parent') {
        cap = 1;
      } else if (opts.traceTier === 'material') {
        cap = (CFG.TRACE_MATERIAL_CONCURRENCY | 0) || 2;
      } else if (opts.traceTier === 'kMaterial') {
        cap = (CFG.TRACE_KMATERIAL_CONCURRENCY | 0) || 4;
      } else {
        cap = (CFG.MAX_PER_ENDPOINT | 0) || MAX_PER_ENDPOINT;
      }
      cap = Math.max(1, cap | 0);
    } else {
      cap = (CFG.MAX_PER_ENDPOINT | 0) || MAX_PER_ENDPOINT;
    }
    return new Promise(function (resolve) {
      var ep = getEP(key);
      var now = Date.now();
      if (ep.state === 'closed' && ep.inflight < cap) {
        ep.inflight++;
        resolve(makeRelease(key, ep));
        return;
      }
      if (ep.state === 'open' && now < ep.openUntil) {
        var delay = Math.max(50, ep.openUntil - now + BREAK_PROBE_MS);
        setTimeout(function () {
          ep.state = 'half-open';
          schedulePump(key);
        }, delay);
      } else if (ep.state === 'open') {
        ep.state = 'half-open';
      }
      // 慢路径：排队等待，把 tier cap 挂在 waiter 上供 pumpOne 判定
      resolve._cap = cap;
      ep.waiters.push(resolve);
      schedulePump(key);
    });
  }

  // 对外 release(key, ok)：当 api.js 未使用 acquire 返回的闭包而是手动调用时使用。
  // 正常路径下 api.js 直接用 acquire resolve 的闭包，这个作为对称/兜底。
  function releaseByKey(key, isOk) {
    var ep = endpoints[key];
    if (!ep) return;
    // 与 acquire 返回的闭包逻辑一致：只做一次对称释放
    makeRelease(key, ep)(!!isOk);
  }

  window.__CALB_MES_ENDPOINT_GATE__ = {
    acquire: acquire,
    launchJitter: launchJitter,
    resetCircuit: resetCircuit,
    release: releaseByKey,
    keyOf: pathKey,
    _config: config,
    _endpoints: endpoints,
    // 供 runner 显式触发 pump（例如初始拉起并发时）
    _pump: function (key) { schedulePump(key || ''); },
  };

  // 监听 isolated world 的命令（不使用 inline script）
  document.addEventListener('__calb_mes_gate_cmd__', function (e) {
    var d = (e && e.detail) || {};
    if (d.cmd === 'reset') resetCircuit();
    else if (d.cmd === 'config') config(d.cfg || {});
  });
})();
