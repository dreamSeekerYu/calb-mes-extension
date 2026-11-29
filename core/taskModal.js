/**
 * core/taskModal.js —— 任务进度详情弹窗（面板内浮层）
 *
 * 【v5.6.1 点阵布局】
 *  - body 区域（分组标题 + 点阵 + 分批导出分隔条）完全由 Canvas 绘制
 *  - 每行 25 格自然折行，约 20 行/屏（25×20 见方），导出截图同步该比例
 *  - head/overview/progress-bar/legend 保持 DOM 结构
 *  - 超 10w 行分批导出时，每批文件导出完成后通过 onBatchDone 在点阵末尾插入一条
 *    「✓ 第 N 批已导出 xxx.xlsx」分隔条，后续批次从新行开始
 *  - onDone 时冻结视图快照（避免外部清空任务引用后点阵被清空）并自动合成长截图
 */
(function () {
  'use strict';
  const T = window.CALB_MES_TASK;
  if (!T) { console.warn('[taskModal] taskManager not ready'); return; }

  const api = {};
  window.CALB_MES_TASK_MODAL = api;

  let shadow = null;
  let root = null;        // mask+modal
  let mounted = false;
  let autoShow = true;
  let screenshotDownloaded = false;
  let lastDownloadedRunId = null;

  // 固定耗时（由主世界在 calb-mes-done 时通过 setRunResult 传入，保证弹窗/截图/日志三处一致）
  let fixedResult = null; // { startedAt, finishedAt, durationMs, durationText, normal, virtual, total, success, failed, ... }

  // ===== Canvas 渲染状态（三层分层渲染，v5.4.6 性能优化）=====
  let canvasBg = null, canvasAnim = null, canvasHover = null;
  let ctxBg = null, ctxAnim = null, ctxHover = null;
  let canvas = null; // 兼容旧引用（hitTest 用 _cssW / getBoundingClientRect）
  let ctx = null;    // 兼容旧引用
  let viewFiles = [];    // 渲染用分组（每个分组含 .tasks + .batches 分批导出分隔条）
  let frozenView = null; // onDone 后冻结的视图快照（避免外部释放 tasks 后点阵被清空）
  let dpr = 1;
  let hoverTaskId = null;
  let animFrame = null;
  let pendingFullBg = false;     // v5.6.5：待执行的全量重绘（当帧被占用时留给下一帧，不再丢失）
  let showRedrawTimer = null;    // v5.6.5：弹窗重新显示后的兜底补绘定时器
  let followBottomOnce = false;  // v5.6.5：本次绘制后是否把滚动位置贴到底部
  let animRunning = false;       // 是否有 running/retry 格需要持续动画
  let dirty = true;              // bg 全量重绘标记
  let dirtyGroups = new Set();   // 脏分组索引（增量重绘）
  let lastLayoutSig = '';        // v5.6.14：上一帧布局签名（分组数/各组 y,h/行数/条数）
  let viewport = { top: 0, height: 0 }; // 滚动视口
  let skipPattern = null;        // 预生成 skip 斜纹 pattern（避免每格 for 循环）
  let lastAnimTick = 0;
  const ANIM_INTERVAL_MS = 40;   // 动画 25fps（40ms/帧），人眼无感知、CPU 减半
  let tickTimer = null;          // 已运行计时器（严格模式必须显式声明，否则 ReferenceError）
  let ro = null;                 // v5.6.18 H1：ResizeObserver 实例（模块级，可在 hide/resetView 时 disconnect 防泄漏）
  let scrollHandler = null;      // v5.6.18 H1：scroll 监听器（保存引用以便 removeEventListener）
  let winResizeFallback = null;  // v5.6.18 H1：window resize 兜底监听器
  let isScreenshotting = false;  // v5.6.18 U3：截图中标志，防止用户连点/自动截图期间重复触发
  const BATCH_BAR_H = 22;        // 分批导出分隔条高度（文件级常量，computeLayout/drawBatchBar/截图共用）

  // ================================================================
  // v5.6.27 修复：分批分隔条「真·折断换行」
  //   每批导出完成时携带 afterTaskId（该批数据最后落到的任务格），
  //   分隔条应插在该任务格的**正下方**——不管该格在一行的第几列。
  //   折断点之后的同一行剩余格子，整体下移到条下方另起新行；
  //   条本身占满整行宽度，保证「对应处折断」而不是一律挤到行尾。
  //   兼容：无 afterTaskId / 找不到该任务格时，退化为排在点阵末尾。
  //   同一行可能有多条（理论罕见，保留支持）。
  function computeBatchSlots(ftasks, batches, cols) {
    // 返回：{ breaks: [{r, afterCol, batch}...]（按r升序、afterCol升序）， tail: [...] }
    // afterCol 表示条插在该行第 afterCol 列的格子**之后**（0-based，范围 [-1,cols-1]）；
    // afterCol = -1 表示条占满整行（行首折断，罕见）。
    const breaks = [];
    const tail = [];
    const indexOf = new Map();
    for (let i = 0; i < (ftasks ? ftasks.length : 0); i++) {
      const id = ftasks[i] && ftasks[i].id;
      if (id != null) indexOf.set(String(id), i);
    }
    (batches || []).forEach(b => {
      if (!b) return;
      let idx = -1;
      if (b.afterTaskId != null && indexOf.has(String(b.afterTaskId))) idx = indexOf.get(String(b.afterTaskId));
      if (idx < 0) { tail.push(b); return; }
      const r = Math.floor(idx / cols);
      const afterCol = idx % cols;           // 折断点在该列格之后（0..cols-1）
      breaks.push({ r: r, afterCol: afterCol, afterIdx: idx, batch: b });
    });
    // v5.6.33 FIX：之前排序依赖 afterIdx 字段但 computeBatchSlots 没返回，
    // 导致所有折断点 nextBreakIdx=undefined，分批条全部 fallback 到 tail 堆末尾，
    // 任务未完成时条在视口外完全看不到（与用户截图"徽标显示已导出第N批但点阵无条"一致）。
    breaks.sort(function (a, b) { return a.afterIdx - b.afterIdx; });
    return { breaks: breaks, tail: tail };
  }

  // 逐行排布（v5.6.32：分批后强制新行从左开始）：
  // 遍历所有任务，按 COLS 切成整行；遇到分批折断点时，当前段截止到该折断点，
  // 下方插一条满宽分批条；后续任务**直接从下一个物理行 c=0 重新开始排**，
  // 不再保留折断点右侧的空白（不再"从折断点下一列继续排"），与长截图输出完全一致。
  function computeGroupSlots(ftasks, batches, cols, gridTopRel, rowH, barH) {
    const tlen = (ftasks ? ftasks.length : 0) | 0;
    const slots = computeBatchSlots(ftasks, batches, cols);
    // v5.6.33：computeBatchSlots 已按 afterIdx 升序返回 breaks，无需再排序/补字段
    const breakList = slots.breaks;
    const rowTops = [];        // 每个"物理行"（格子行+分批条占用行）的顶部 y
    const logicRows = [];      // 每个物理行对应的「逻辑起止 col / 任务 idx」映射
    const barRects = [];
    let cur = gridTopRel;
    let i = 0;                 // 当前要排布的任务下标
    let brCursor = 0;          // 当前处理到的折断点下标

    while (i < tlen) {
      // 找当前批次范围内下一个折断点
      let nextBreakIdx = -1;
      let nextBreakBatch = null;
      if (brCursor < breakList.length) {
        nextBreakIdx = breakList[brCursor].afterIdx;
        nextBreakBatch = breakList[brCursor].batch;
      }

      // 本段从 i 开始，到本批最后一格（或全部任务末尾）结束
      const segEnd = (nextBreakIdx >= i) ? nextBreakIdx : (tlen - 1);

      // 在 [i, segEnd] 区间内，按 cols=25 逐物理行铺开
      let segCursor = i;
      while (segCursor <= segEnd) {
        const cellsLeftInSeg = segEnd - segCursor + 1;
        const takeCells = Math.min(cols, cellsLeftInSeg);
        const cStart = 0;   // v5.6.32：每段（包括折断后第一段）始终从 c=0 开始
        const cEnd = takeCells - 1;
        const iEnd = segCursor + takeCells - 1;

        rowTops.push(cur);
        logicRows.push({ lr: -1, cStart: cStart, cEnd: cEnd, iStart: segCursor, iEnd: iEnd });
        cur += rowH;
        segCursor = iEnd + 1;
      }

      // 如果本段是因折断点结束（不是到了任务末尾），在这一行下方插满宽分批条
      if (nextBreakIdx === segEnd && nextBreakBatch) {
        barRects.push({ batch: nextBreakBatch, y: cur });
        cur += barH;
        brCursor++;
      }
      i = segEnd + 1;
    }

    // 末尾 tail 条（找不到 afterTaskId 的分批条堆在最后）
    slots.tail.forEach(b => { barRects.push({ batch: b, y: cur }); cur += barH; });

    // 给每个 logicRow 重新赋值 lr 为"纯物理行号"（不再对应原始逻辑行，
    // 因为折断后会跳过剩余列直接换行，lr 只是编号标识）
    for (let k = 0; k < logicRows.length; k++) logicRows[k].lr = k;

    return {
      rows: rowTops.length,
      rowTops: rowTops,
      logicRows: logicRows,            // v5.6.32：分段后下一行从 c=0 开始
      barRects: barRects,
      bodyH: cur - gridTopRel
    };
  }

  // 分批分隔条上的文件名精简：去掉目录、扩展名、插件前缀、日期时间戳与「第N批」
  // 后缀（这些信息在条上已有专属位置），超长再截断，避免撑爆一行。
  function shortBatchName(fileName) {
    let s = String(fileName == null ? '' : fileName).replace(/^.*[\\/]/, '').replace(/\.(xlsx|xls|csv|zip)$/i, '');
    s = s.replace(/^装配实际[_\-]/, '');
    s = s.replace(/[_\-]?\d{4}[-_]\d{1,2}[-_]\d{1,2}([ _-]\d{2,6})?/g, '');   // 日期/时间戳
    s = s.replace(/[_\-]?第\s*\d+\s*批$/g, '');                                  // 第N批（seq 已单独展示）
    s = s.replace(/[ _-]{2,}/g, '_').replace(/^[ _-]+|[ _-]+$/g, '');
    if (!s) s = '明细';
    if (s.length > 20) s = s.slice(0, 19) + '…';
    return s;
  }

  // ===== 预挂载缓冲 =====
  const buf = { plan: null, status: [], append: [], batch: [], done: null, error: null };
  function buffer(name, data) {
    if (mounted) return false;
    if (name === 'plan') buf.plan = data;
    else if (name === 'status') { buf.status.push(data); if (buf.status.length > 1000) buf.status.shift(); }
    else if (name === 'append') { buf.append.push(data); if (buf.append.length > 200) buf.append.shift(); }
    else if (name === 'batch')  { buf.batch.push(data);  if (buf.batch.length > 200)  buf.batch.shift(); }
    else if (name === 'done') buf.done = data;
    else if (name === 'error') buf.error = data;
    return true;
  }
  function replayBuf() {
    if (buf.plan) onPlan(buf.plan);
    buf.status.forEach(d => onStatus(d));
    buf.append.forEach(d => onAppend(d));
    buf.batch.forEach(d => onBatchDone(d));
    if (buf.done) onDone(buf.done);
    else if (buf.error) onError(buf.error);
    buf.plan = null; buf.done = null; buf.error = null;
    buf.status.length = 0; buf.append.length = 0; buf.batch.length = 0;
  }
  function onAppend(data) {
    // 兼容老 buffer('append') 调用：自动识别是 tasks 还是 file
    if (data && data.tasks && Array.isArray(data.tasks)) onAppendTasks(data);
    else onAppendFile(data);
  }

  function $(sel, el) { return (el || shadow).querySelector(sel); }

  function stateLabel(s, retries) {
    switch (s) {
      case 'pending': return { text: '未开始', cls: 'skip' };
      case 'running': return { text: '进行中', cls: 'run' };
      case 'retry':   return { text: `重试中(#${retries})`, cls: 'retry' };
      case 'success': return { text: '成功', cls: 'ok' };
      case 'failed':  return { text: '失败', cls: 'err' };
      case 'skipped': return { text: '跳过', cls: 'skip' };
    }
    return { text: s, cls: 'skip' };
  }

  function waitShadow(cb) {
    const s = window.__CALB_PANEL_SHADOW__;
    if (s && s.querySelector('.hd')) return cb(s);
    setTimeout(() => waitShadow(cb), 80);
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  }


  // v5.6.30 FIX：弹窗遮罩使用独立宿主（直接挂在 document.documentElement 下，独立 shadow root），
  // 彻底避开页面上任何祖先容器的 transform/filter/will-change/overflow 等创建新包含块的属性，
  // 保证 position:fixed 真正相对视口生效，弹窗居中、不跑偏、不被裁切。
  let modalShadowRoot = null;
  function getModalShadow() {
    if (modalShadowRoot) return modalShadowRoot;
    const mh = document.createElement('div');
    mh.id = 'calb-mes-modal-host';
    mh.setAttribute('data-calb-mes','modal-host');
    mh.style.cssText = 'all:initial;position:fixed;top:0;left:0;width:0;height:0;overflow:visible;z-index:2147483647;pointer-events:none;';
    (document.documentElement || document.body).appendChild(mh);
    modalShadowRoot = mh.attachShadow({mode:'closed'});
    const styleEl = document.createElement('style');
    if (window.CALB_MES_TASK_STYLE__CSS) {
      styleEl.textContent = window.CALB_MES_TASK_STYLE__CSS || '';
    } else {
      // 兜底：从主 shadow 里把注入过的样式复制一份（打包版 TASKMGR_STYLE_CSS 会被注入）
      try {
        const src = (window.__CALB_PANEL_SHADOW__ && window.__CALB_PANEL_SHADOW__.querySelector('style'));
        styleEl.textContent = src ? src.textContent : '';
      } catch(e){ styleEl.textContent = ''; }
    }
    modalShadowRoot.appendChild(styleEl);
    const enEvt = document.createElement('style');
    enEvt.textContent = '.taskmgr-mask{pointer-events:auto;}.taskmgr-modal{pointer-events:auto;}';
    modalShadowRoot.appendChild(enEvt);
    return modalShadowRoot;
  }
  function getModalMask() { return getModalShadow().querySelector('.taskmgr-mask'); }
  function getModalEl() { return getModalShadow().querySelector('.taskmgr-modal'); }

  // ================================================================
  // 入口按钮
  // ================================================================
  function mountBtn() {
    const hdRight = shadow.querySelector('.hd-right') || shadow.querySelector('.hd .right');
    if (!hdRight) return false;
    if (shadow.querySelector('.taskmgr-btn')) return true;
    const btn = document.createElement('button');
    btn.className = 'taskmgr-btn';
    btn.title = '查看查询任务进度详情';
    btn.innerHTML = `<span class="taskmgr-ico">📊</span><span class="taskmgr-txt">任务进度</span><span class="taskmgr-badge">—</span>`;
    btn.addEventListener('click', (e) => { e.stopPropagation(); toggle(true); });
    const closeBtn = hdRight.querySelector('.close-btn, [data-action="close"], button:last-child');
    if (closeBtn) hdRight.insertBefore(btn, closeBtn);
    else hdRight.appendChild(btn);
    btn.setAttribute('disabled', 'true');
    return true;
  }

  // ================================================================
  // 弹窗 DOM（不含点阵，点阵用 canvas 渲染）
  // ================================================================
  function buildModal() {
    if (!shadow) return null;
    const mshadow = getModalShadow();
    const exist = getModalMask();
    if (exist) { root = exist; initCanvas(); return exist; }

    const mask = document.createElement('div');
    mask.className = 'taskmgr-mask';
    mask.style.display = 'none';
    mask.innerHTML = `
      <div class="taskmgr-modal" role="dialog" aria-label="任务进度详情">
        <div class="taskmgr-head">
          <div class="taskmgr-head-left">
            <h3>📊 任务进度详情</h3>
            <div class="taskmgr-sub">等待任务开始…</div>
          </div>
          <div class="taskmgr-head-right">
            <div class="taskmgr-elapsed" title="本次任务总耗时（弹窗/截图/日志三处一致）">—</div>
            <button class="taskmgr-close" title="关闭">✕</button>
          </div>
        </div>
        <div class="taskmgr-overview">
          <div class="taskmgr-stat total"><div class="v">0</div><div class="l">总请求</div></div>
          <div class="taskmgr-stat ok"><div class="v">0</div><div class="l">成功</div></div>
          <div class="taskmgr-stat err"><div class="v">0</div><div class="l">失败</div></div>
          <div class="taskmgr-stat skip"><div class="v">0</div><div class="l">跳过/未开始</div></div>
        </div>
        <div class="taskmgr-bar"><i></i></div>
        <div class="taskmgr-body-canvas">
          <!-- 三层 Canvas：bg=静态层（标题/徽标/终态格） anim=动画层（running/retry脉动） hover=交互层（悬停高亮） -->
          <canvas class="taskmgr-canvas taskmgr-canvas-bg"></canvas>
          <canvas class="taskmgr-canvas taskmgr-canvas-anim"></canvas>
          <canvas class="taskmgr-canvas taskmgr-canvas-hover"></canvas>
          <div class="taskmgr-empty-msg">
            <div class="big">🗂️</div>暂无进行中的查询任务<br/>点击「开始查询导出」后将自动展示进度
          </div>
        </div>
        <div class="taskmgr-legend">
          <span><i class="lg pending"></i>未开始</span>
          <span><i class="lg running"></i>进行中</span>
          <span><i class="lg retry"></i>重试</span>
          <span><i class="lg success"></i>成功</span>
          <span><i class="lg failed"></i>失败</span>
          <span><i class="lg skipped"></i>跳过</span>
          <span class="legend-save" title="下载进度截图">💾 保存截图</span>
        </div>
      </div>
    `;
    mshadow.appendChild(mask);

    mask.addEventListener('click', (e) => { if (e.target === mask) hide(); });
    $('.taskmgr-close', mask).addEventListener('click', hide);

    const saveBtn = $('.legend-save', mask);
    if (saveBtn) saveBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      exportScreenshot(true);
    });

    // Canvas 事件（悬停 tooltip，挂在最上层 hover canvas 上）
    const wrap = $('.taskmgr-body-canvas', mask);
    wrap.addEventListener('mousemove', onCanvasMove);
    wrap.addEventListener('mouseleave', onCanvasLeave);
    wrap.addEventListener('click', onCanvasClick);

    root = mask;
    initCanvas();
    return mask;
  }

  // ================================================================
  // Canvas 初始化 & 尺寸管理（三层叠加）
  // ================================================================
  function initCanvas() {
    if (!root) return;
    canvasBg = $('.taskmgr-canvas-bg', root);
    canvasAnim = $('.taskmgr-canvas-anim', root);
    canvasHover = $('.taskmgr-canvas-hover', root);
    if (!canvasBg || !canvasAnim || !canvasHover) return;
    canvas = canvasAnim;
    ctxBg = canvasBg.getContext('2d');
    ctxAnim = canvasAnim.getContext('2d');
    ctxHover = canvasHover.getContext('2d');
    try { dpr = window.devicePixelRatio || 1; } catch (_) { dpr = 1; }
    resizeCanvas();
    buildSkipPattern();
    requestDraw({ fullBg: true });
    setTimeout(() => { resizeCanvas(); buildSkipPattern(); updateViewport(); requestDraw({ fullBg: true }); }, 80);
    // v5.6.18 H1：把 RO / scroll / resize 监听器绑定抽成独立函数，show/hide 可复用
    bindViewportListeners();
    updateViewport();
  }
  // v5.6.18 H1：绑定视口相关监听器（幂等：先 cleanupViewportListeners 清理旧实例），
  // 在 initCanvas 初始化时和 redrawAfterShow 弹窗显示时调用，确保监听永远有效且只有一份。
  function bindViewportListeners() {
    if (!canvasBg) return;
    const wrap = canvasBg.parentElement;
    cleanupViewportListeners();
    if (wrap && typeof ResizeObserver !== 'undefined') {
      try {
        ro = new ResizeObserver(() => {
          try { buildSkipPattern(); } catch (_) {}
          updateViewport();
          dirty = true;
          requestDraw({ fullBg: true });
        });
        ro.observe(wrap);
        scrollHandler = () => {
          // v5.6.19：滚动时清空悬停态，避免紫框随格子滚走而 tooltip 固定在鼠标位置的分离错位；
          // 用户鼠标再次移动时会重新命中并展示 tooltip，体验更干净。
          if (hoverTaskId) { hoverTaskId = null; }
          if (tipEl) tipEl.style.display = 'none';
          updateViewport(); requestDraw({});
        };
        wrap.addEventListener('scroll', scrollHandler, { passive: true });
        return;
      } catch (_) {
        // 退化到 window.resize（走下方统一 fallback）
      }
    }
    winResizeFallback = () => { updateViewport(); resizeCanvas(); requestDraw({ fullBg: true }); };
    window.addEventListener('resize', winResizeFallback);
  }

  function resizeCanvas() {
    const ca = canvasBg;
    if (!ca) return;
    const wrap = ca.parentElement;
    if (wrap && getComputedStyle(wrap).position === 'static') wrap.style.position = 'relative';
    // v5.6.2 修复：首帧 canvas.style.height 硬编码 40px + wrap 的 min-height:520px 导致
    // 初次 draw 前大面积空白 + 格子定位在视口外（孤零零飘一格）。改为：
    // 1) canvas 用默认宽度 100%，高度跟 wrap 同步（首帧至少保证等于 wrap 初始可见高度）；
    // 2) 不在此处写死 40px，每次 draw 都会根据 totalH 动态更新 canvas 宽高。
    const initH = (wrap && wrap.clientHeight && wrap.clientHeight > 40) ? wrap.clientHeight : 520;
    [canvasBg, canvasAnim, canvasHover].forEach(c => {
      if (!c) return;
      c.style.position = 'absolute';
      c.style.left = '0'; c.style.top = '0';
      c.style.width = '100%';
      c.style.display = 'block';
      c.style.pointerEvents = 'none';
      c.style.height = initH + 'px';
    });
    if (canvasHover) canvasHover.style.pointerEvents = 'auto';
  }

  // 预生成 skip 斜纹 pattern（离屏 canvas 8×8，fillRect 一次绘制，替代每格 for 循环画斜线）
  function buildSkipPattern() {
    if (!ctxBg) return;
    try {
      const S = 8;
      const pc = document.createElement('canvas');
      pc.width = S * dpr; pc.height = S * dpr;
      const pctx = pc.getContext('2d');
      pctx.scale(dpr, dpr);
      pctx.fillStyle = '#f8fafc'; pctx.fillRect(0, 0, S, S);
      pctx.strokeStyle = '#cbd5e1'; pctx.lineWidth = 1;
      pctx.beginPath();
      pctx.moveTo(-2, 6); pctx.lineTo(2, S + 2);
      pctx.moveTo(2, -2); pctx.lineTo(S + 2, 6);
      pctx.moveTo(6, -2); pctx.lineTo(S + 2, 2);
      pctx.stroke();
      skipPattern = ctxBg.createPattern(pc, 'repeat');
    } catch (e) { skipPattern = null; }
  }

  // v5.6.5：弹窗不可见（display:none）时 wrap.clientHeight 恒为 0，此前会用 400 兜底覆盖
  // 已有效的视口高度，导致重新打开弹窗后按"错误视口"做裁剪——点阵只画出顶部少数几行、
  // 下方大片空白（统计与进度却已全部完成）。现在只有读到有效高度才写入；
  // force=true 表示"弹窗刚重新显示"，此时容器已可见，需立即同步真实高度。
  function updateViewport(force) {
    if (!canvasBg) return;
    const wrap = canvasBg.parentElement;
    if (!wrap) return;
    const h = wrap.clientHeight | 0;
    if (h > 0) {
      viewport.height = h;
      viewport.top = wrap.scrollTop || 0;
    } else if (force) {
      // 容器尚无有效高度：保留上次有效视口，只同步滚动位置，避免被 0 污染
      viewport.top = wrap.scrollTop || viewport.top || 0;
    }
  }

  function markGroupDirty(fileId) {
    if (fileId == null) { dirty = true; dirtyGroups.clear(); return; }
    // v5.6.18 P7：遍历必须用 vf._idx（layoutAll 里 push 进 layout 时分配的分组索引），
    // 不能用 forEach 的循环变量 i——i 是 viewFiles 当前数组下标，而 _idx 才是 drawBgSections
    // 里 sec._idx 的同一份值。此前 i 与 _idx 多数情况下碰巧相等，但当 viewFiles 被重建、
    // 或文件顺序因插件注册顺序微妙变化时，脏分组标记会打在错误索引上，表现为：
    // 状态变了但该分组没被重绘（"状态切换不全量重绘，颜色滞后/部分格子停在 pending"），
    // 而另一分组被白清。现在统一按 _idx 打点。
    for (let i = 0; i < viewFiles.length; i++) {
      const vf = viewFiles[i];
      const origF = vf._origF || {};
      if (vf.fileId === fileId || origF.fileId === fileId || vf._fileId === fileId) {
        const idx = (typeof vf._idx === 'number') ? vf._idx : i;
        dirtyGroups.add(idx);
        return;
      }
    }
    dirty = true; // 兜底全量
  }

  // v5.6.5：此前若已有一帧待执行，新的重绘请求会被直接丢弃——包括"重开弹窗 / 任务完成"
  // 这类明确要求全量重绘的请求；丢失后静态层会停留在隐藏期间按兜底参数绘制的不完整状态。
  // 现在把 fullBg 记为待办，交由下一帧执行，保证"全量重绘"不会被吞掉。
  // v5.6.13 滚动bug修复：pendingFullBg 不能在"入队时"就被清零并固化进 useFull 闭包——
  // 当一帧 rAF 已经在队列里、而同步事件（scroll→ResizeObserver 同步触发）又追加了
  // fullBg=true 请求时，若提前清掉 pendingFullBg，rAF 真正执行时会以 fullBg=false 运行，
  // 而此时 draw() 里因为 clientWidth 变了会重设 canvas.width/height（像素被清空），但
  // bg 层又不重画 → 整张画布透明、露出 body-canvas 浅蓝色底。
  // 修复：入队时不再读取 pendingFullBg；只在 rAF 回调"真正执行的那一刻"读取并清零，
  // 让后续所有同步事件追加的 fullBg=true 都能被这一帧看到。
  function requestDraw(opts) {
    if (opts && opts.fullBg) pendingFullBg = true;
    if (animFrame) return;
    animFrame = requestAnimationFrame(() => {
      animFrame = null;
      const useFull = pendingFullBg || dirty;
      pendingFullBg = false;
      draw({ fullBg: useFull });
    });
  }

  // ================================================================
  // 渲染文件卡片准备：每个最终文件对应一个独立分块，每行 COLS(25) 格自然折行
  // ================================================================
  function buildViewFiles(run) {
    const vfs = [];
    run.files.forEach(f => {
      if (f.internal) return;
      const rawTitle = String(f.title || f.name || f.fileId || f.id || '未命名文件');
      let isVirtual = false;
      let hasVirtualTag = false;
      let baseTitle = rawTitle.replace(/\[虚拟\]\s*/g, () => { hasVirtualTag = true; return ''; });
      baseTitle = baseTitle.replace(/\s+/g, ' ').trim();
      if (hasVirtualTag) isVirtual = true;
      const badges = [];
      const fstate = f.state || 'pending';
      if (fstate === 'exporting') badges.push({ text: '导出中', kind: 'fexport' });
      else if (fstate === 'done') badges.push({ text: '✓ 已导出', kind: 'fdone' });
      else if (fstate === 'failed') badges.push({ text: '✕ 失败', kind: 'ffail' });
      else if (fstate === 'skipped') badges.push({ text: '无数据', kind: 'fskip' });
      if (isVirtual && f.id !== 'f_virtual') badges.push({ text: '虚拟', kind: 'virtual' });
      vfs.push({
        fileId: f.id,
        title: baseTitle,
        badges,
        subLabel: '',
        fileState: fstate,
        tasks: Array.isArray(f.tasks) ? f.tasks.map(t => ({ ...t })) : [],
        // v5.6.1：分批导出分隔条（每批文件导出完成后追加一条；渲染时强制换行并画分隔）
        batches: [],
        _origF: f
      });
    });
    return vfs;
  }

  // v5.6.21：统一构造弹窗副标题（DOM 实时、追加任务、长截图绘制三处共用，避免文案漂移）
  //   - assembly-actual：装配实际专属文案
  //   - material-trace：客供条码追溯专属文案（按 fieldType 区分原材料/客供件/产品条码）
  //   - 其他：产品加工参数（时间区间/电池包条码 + 手动输入 + CPK）
  function buildSubtitle(meta, opts) {
    const append = !!(opts && opts.append);
    const singleLine = !!(opts && opts.singleLine);     // 截图侧要单行，用 " · " 连接
    const nl = singleLine ? ' · ' : '\n';
    const m = meta || {};

    if (m.pluginId === 'assembly-actual') {
      const head = `装配实际 · 原材料反向查询包码`;
      const line = `条码：${m.codeCount || 0} 条`;
      return singleLine ? `${head} · 条码 ${m.codeCount || 0} 条` : (head + nl + line + (append ? nl + '追加新任务' : ''));
    }

    if (m.pluginId === 'material-trace') {
      let head;
      const hasMaterialCode = !!(m.materialCodeCount && m.materialCodeCount > 0);
      switch (m.fieldType) {
        case 'kMaterial': head = '客供条码追溯 · 客供件条码查询'; break;
        case 'parent':    head = '客供条码追溯 · 产品条码追溯' + (hasMaterialCode ? '（含物料编码）' : ''); break;
        case 'material':
        default:          head = '客供条码追溯 · 原材料条码追溯'; break;
      }
      const count = m.codeCount || 0;
      const matCount = m.materialCodeCount || 0;
      let line = `条码：${count} 条`;
      if (hasMaterialCode && m.fieldType === 'parent') line += ` · 物料编码：${matCount} 条`;
      if (singleLine) return `${head} · 条码 ${count} 条` + (hasMaterialCode && m.fieldType === 'parent' ? ` · 物料 ${matCount} 条` : '');
      return head + nl + line + (append ? nl + '追加新任务' : '');
    }

    // 默认：产品加工参数
    const modeLabel = m.mode === 'time' ? '时间区间+采集项' : '电池包条码+采集项';
    const manLabel = m.isManual ? ' · 手动输入编码' : '';
    const cpkLabel = m.cpkEnabled ? ' · CPK 开启' : '';
    const rangeLabel = m.mode === 'time'
      ? (singleLine ? ` · 时间 ${m.timeRangeLabel || '-'}` : nl + `时间：${m.timeRangeLabel || '-'}`)
      : (singleLine ? ` · 包码 ${m.codeCount || 0} 条` : nl + `包码：${m.codeCount || 0} 条`);
    const head = modeLabel + manLabel + cpkLabel;
    if (singleLine) return head + rangeLabel;
    return head + rangeLabel + (append ? nl + '追加新任务' : '');
  }

  function layoutAll(cw) {
    if (!isFinite(cw) || cw < 280) cw = 620;
    const PAD_X = 14;
    const COLS = 25;                                     // v5.6.1：每行 25 格
    // 单元格尺寸按可用宽度等比压缩，保证 25 格刚好铺满一行（无尾行残留）
    const cellSize = Math.max(10, Math.min(18, Math.floor((cw - PAD_X * 2 - (COLS - 1) * 3) / COLS)));
    const ROW_GAP = 3;
    const GROUP_HEAD_H = 22;
    const GROUP_GAP = 8;
    const rowH = cellSize + ROW_GAP;
    const layout = [];
    let y = 12;
    // 已冻结快照时优先使用冻结视图（onDone 后不再被外部清空）
    const renderList = (frozenView && frozenView.length ? frozenView : viewFiles);
    renderList.forEach((vf, idx) => {
      const ftasks = Array.isArray(vf.tasks) ? vf.tasks : [];
      const batches = Array.isArray(vf.batches) ? vf.batches : [];
      // v5.6.5：按 afterTaskId 把分隔条插到对应行之后（行与条交替占位）
      // v5.6.7：slots.rowTops 已累计分批条偏移，是各层唯一权威 Y 来源
      const slots = computeGroupSlots(ftasks, batches, COLS, GROUP_HEAD_H, rowH, BATCH_BAR_H);
      const rows = slots.rows;
      // = 分组头 + 各网格行 + 各分批分隔条 + 分组间距（与旧公式等价，整体高度不变）
      const h = GROUP_HEAD_H + slots.bodyH + GROUP_GAP;
      layout.push({
        vf, y, h, cellSize, rows, padX: PAD_X, ROW_GAP, COLS,
        rowH,                                         // v5.6.7：统一行高
        rowTops: slots.rowTops,                       // 权威行顶表（相对分组原点）
        logicRows: slots.logicRows,                   // v5.6.31 FIX：物理行→逻辑行列段映射（漏挂导致分批条后错位）
        barRects: slots.barRects,                     // 分批条矩形（相对分组原点）
        gridTop: y + GROUP_HEAD_H,                    // 网格区绝对 Y（分组头底部）
        GROUP_HEAD_H, BATCH_BAR_H, GROUP_GAP,
        _idx: idx
      });
      y += h;
    });
    return {
      totalH: y + 8,
      PAD_X, COLS, cellSize, ROW_GAP, rowH, GROUP_HEAD_H, BATCH_BAR_H, GROUP_GAP,
      layout
    };
  }

  // v5.6.27：命中检测（物理行 → 逻辑行列段 → task idx）。
  // 分批条真·折断换行后，一个逻辑行可能被拆成多个物理行，每个物理行只覆盖列段 [cStart,cEnd]，
  // 必须按 sec.logicRows 逐段查找，不能简单 i = r*COLS+c。
  // 返回 {pr, r, c, idx, cellTop}（pr=物理行，r=逻辑行），或 null。
  function locateCell(sec, relX, relY) {
    if (relX < 0) return null;
    const { padX, COLS, cellSize, rowH, rowTops, vf } = sec;
    const ftasks = vf && vf.tasks ? vf.tasks : [];
    const logicRows = Array.isArray(sec.logicRows) ? sec.logicRows : null;
    if (logicRows && logicRows.length) {
      for (let pr = 0; pr < logicRows.length; pr++) {
        const top = rowTops[pr];
        if (top == null) continue;
        if (relY < top) break;
        if (relY < top + cellSize) {
          const seg = logicRows[pr];
          // 列宽固定 = cellSize + (rowH - cellSize)
          const cEst = Math.floor(relX / (cellSize + (rowH - cellSize)));
          // v5.6.33 FIX：直接用 seg.iStart + (c-seg.cStart)，因为 v5.6.32 起 lr=物理行号，
          // 物理行段可能因分批条插入而跳跃（列数不足 25），lr*COLS+c 会算错任务下标。
          if (cEst < seg.cStart || cEst > seg.cEnd) return null;
          const idx = seg.iStart + (cEst - seg.cStart);
          if (idx >= ftasks.length || idx < 0) return null;
          const cellX = cEst * (cellSize + (rowH - cellSize));
          if (relX < cellX - 1 || relX > cellX + cellSize + 1) return null;
          return { pr: pr, r: seg.lr, c: cEst, idx: idx, cellTop: top, cellX: cellX };
        }
        // 否则 relY 在 gap/分批条 区间，继续下一个物理行
      }
      return null;
    }
    // 兜底：旧逻辑
    let r = -1;
    for (let i = 0; i < rowTops.length; i++) {
      const top = rowTops[i];
      if (relY < top) break;
      if (relY < top + cellSize) { r = i; break; }
    }
    if (r < 0) return null;
    const c = Math.floor((relX) / (cellSize + (rowH - cellSize)));
    if (c < 0 || c >= COLS) return null;
    const idx = r * COLS + c;
    if (idx >= ftasks.length) return null;
    const cellX = c * (cellSize + (rowH - cellSize));
    if (relX < cellX - 1 || relX > cellX + cellSize + 1) return null;
    return { pr: r, r: r, c: c, idx: idx, cellTop: rowTops[r], cellX: cellX };
  }

  // v5.6.27：视口裁剪范围同样按物理行遍历（因为 rowTops 现在是物理行顶表）。
  function visibleRowRange(sec, vTop, vBot) {
    const { y, rowTops, cellSize } = sec;
    const physRows = rowTops.length;
    if (!physRows) return { startRow: 0, endRow: 0 };
    let sr = 0, er = physRows - 1;
    for (let i = 0; i < physRows; i++) {
      const absTop = y + rowTops[i];
      if (absTop + cellSize < vTop) sr = i + 1;
      if (absTop > vBot) { er = i - 1; break; }
    }
    sr = Math.max(0, sr - 1);
    er = Math.min(physRows - 1, er + 1);
    if (sr > er) sr = er = Math.max(0, Math.min(physRows - 1, Math.floor(physRows / 2)));
    return { startRow: sr, endRow: er };
  }

  // ================================================================
  // 核心绘制：三层分层 + 脏分组增量 + 视口裁剪
  // ================================================================
  function draw(opts) {
    if (!ctxBg || !canvasBg) return;
    let cw = canvasBg.clientWidth || 0;
    if (!cw || cw < 200) {
      const wrap = canvasBg.parentElement;
      if (wrap && wrap.clientWidth > 200) cw = wrap.clientWidth;
      else {
        const modal = getModalEl();
        if (modal && modal.clientWidth > 200) cw = modal.clientWidth - 32;
        else cw = 620;
      }
    }
    try { dpr = window.devicePixelRatio || 1; } catch (_) { dpr = 1; }
    if (!isFinite(dpr) || dpr <= 0) dpr = 1;

    const L = layoutAll(cw);
    const cssH = L.totalH;
    viewport.cw = cw; viewport.cssH = cssH;

    // 同步三层 canvas 尺寸（统一在下方与 pixelReset 检测一并处理；此处仅计算像素宽高）
    const pxW = Math.max(1, Math.floor(cw * dpr));
    const pxH = Math.max(1, Math.floor(cssH * dpr));

    const fullBg = !!(opts && opts.fullBg) || dirty;
    const now = Date.now();

    // ---------- 1) 静态层（bg）：全量或脏分组增量重绘 ----------
    ctxBg.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctxBg.imageSmoothingEnabled = false;
    // v5.6.13 滚动bug防御：canvas.width/height 一旦被修改，浏览器会把整张画布像素清空。
    // 即便上层 fullBg 因竞态被错误地传成 false，只要检测到本次确实修改了像素尺寸，
    // 就强制走全量重绘路径，避免 bg 层空白导致整张点阵消失。
    let pixelReset = false;
    [canvasBg, canvasAnim, canvasHover].forEach(c => {
      if (!c) return;
      if (c.width !== pxW) { c.width = pxW; pixelReset = true; }
      if (c.height !== pxH) { c.height = pxH; pixelReset = true; }
      c.style.height = cssH + 'px';
    });
    canvasBg._cssW = canvasAnim._cssW = canvasHover._cssW = cw;
    // v5.6.14「运行中丢图」修复之二：布局漂移必须升级为全量重绘。
    // 任务追加 / 分批条增删 / 某分组行数变化时，该分组之后的所有分组 y 会整体下移；
    // 此时若只按 dirtyGroups 做"脏分组增量"，被移动的分组会残留在旧位置，
    // 画面上就是错位 + 空白。这里比对布局签名（分组数 / 各组 y、h / 行数 / 条数），
    // 只要与上一帧不一致，就强制全量重绘（全量本身成本很低：总格数=总任务数，一次画完）。
    let layoutSig = L.layout.length + '|' + L.totalH + '|';
    for (let i = 0; i < L.layout.length; i++) {
      const s = L.layout[i];
      layoutSig += s.y + ',' + s.h + ',' + ((s.vf && s.vf.tasks) ? s.vf.tasks.length : 0) + ',' + ((s.barRects) ? s.barRects.length : 0) + ';';
    }
    const layoutChanged = (layoutSig !== lastLayoutSig);
    lastLayoutSig = layoutSig;
    const needFullBg = fullBg || pixelReset || layoutChanged;
    if (needFullBg) {
      ctxBg.clearRect(0, 0, cw, cssH);
      dirty = false;
      dirtyGroups.clear();
      drawBgSections(L, null, now); // null=全量
    } else if (dirtyGroups.size > 0) {
      // 增量：只清并重绘脏分组区域
      drawBgSections(L, dirtyGroups, now);
      dirtyGroups.clear();
    }

    // ---------- 2) 动画层（anim）：每帧画 running/retry 格，以及刚刚 failed 的格子做 2s 闪烁提示 ----------
    ctxAnim.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctxAnim.imageSmoothingEnabled = false;
    ctxAnim.clearRect(0, 0, cw, cssH);
    animRunning = false;
    const FAIL_FLASH_MS = 2000; // v5.6.18 U5：失败格闪烁 2 秒后自动静止
    let hasFailFlash = false;
    const vTop = viewport.top, vBot = viewport.top + viewport.height;
    for (const sec of L.layout) {
      // 视口裁剪：滚出视口的分组不绘制
      if (sec.y + sec.h < vTop - 20 || sec.y > vBot + 20) continue;
      const vf = sec.vf;
      const cs = sec.cellSize, cols = sec.COLS, padX = sec.padX, gap = sec.ROW_GAP;
      const ftasks = vf.tasks;
      // v5.6.7：使用权威行顶表 rowTops，分批条下方行 Y 会自动下移，避免黄格画到上一行
      // v5.6.27：改为按 logicRows 遍历物理行，每个物理行只画对应列段（折断换行后逻辑行被拆分）
      const cs_a = cs, gap_a = gap, padX_a = padX, cols_a = cols;
      const logicRows_a = Array.isArray(sec.logicRows) ? sec.logicRows : null;
      const rowTops_a = Array.isArray(sec.rowTops) ? sec.rowTops : [];
      if (logicRows_a && logicRows_a.length) {
        for (let pr = 0; pr < logicRows_a.length; pr++) {
          const seg = logicRows_a[pr];
          const cy = sec.y + rowTops_a[pr];
          // 视口裁剪
          if (cy + cs_a < vTop - 20) continue;
          if (cy > vBot + 20) break;
          for (let c = seg.cStart; c <= seg.cEnd; c++) {
            // v5.6.33 FIX：用 seg.iStart + (c-cStart) 算任务下标（lr 现为物理行号，lr*cols+c 错误）
            const i = seg.iStart + (c - seg.cStart);
            if (i >= ftasks.length || i < 0) break;
            const t = ftasks[i];
            const x = padX_a + c * (cs_a + gap_a);
            if (t.state === 'running' || t.state === 'retry') {
              animRunning = true;
              drawAnimCell(ctxAnim, x, cy, cs_a, t, now);
            } else if (t.state === 'failed' && t._failAt && (now - t._failAt) < FAIL_FLASH_MS) {
              animRunning = true;
              hasFailFlash = true;
              drawFailedFlash(ctxAnim, x, cy, cs_a, now - t._failAt);
            }
          }
        }
      } else {
        // 兜底：退化旧逻辑
        const range = visibleRowRange(sec, vTop, vBot);
        for (let r = range.startRow; r <= range.endRow; r++) {
          for (let c = 0; c < cols_a; c++) {
            const i = r * cols_a + c;
            if (i >= ftasks.length) break;
            const t = ftasks[i];
            const x = padX_a + c * (cs_a + gap_a);
            const cy = sec.y + rowTops_a[r];
            if (t.state === 'running' || t.state === 'retry') {
              animRunning = true;
              drawAnimCell(ctxAnim, x, cy, cs_a, t, now);
            } else if (t.state === 'failed' && t._failAt && (now - t._failAt) < FAIL_FLASH_MS) {
              animRunning = true;
              hasFailFlash = true;
              drawFailedFlash(ctxAnim, x, cy, cs_a, now - t._failAt);
            }
          }
        }
      }
    }

    // ---------- 3) 悬停层（hover）：只画当前 hover 的格子 ----------
    ctxHover.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctxHover.imageSmoothingEnabled = false;
    ctxHover.clearRect(0, 0, cw, cssH);
    if (hoverTaskId) {
      for (const sec of L.layout) {
        if (sec.y + sec.h < vTop - 20 || sec.y > vBot + 20) continue;
        const vf = sec.vf;
        const cs = sec.cellSize, gap = sec.ROW_GAP, cols = sec.COLS, padX = sec.padX;
        const ftasks = vf.tasks;
        const logicRows_h = Array.isArray(sec.logicRows) ? sec.logicRows : null;
        // v5.6.27：优先通过 locateCell 从坐标命中（兼容折断换行）；fallback 再按 i 反推
        // 这里的循环只是遍历 tasks 找到目标 i，然后用 locateCell 坐标
        for (let i = 0; i < ftasks.length; i++) {
          if (ftasks[i].id === hoverTaskId) {
            // v5.6.34 FIX：v5.6.32 之后 seg.lr = 物理行号（不再是原始逻辑行号），
            // 不能再用 (lr=floor(i/cols), cc=i%cols) 与 seg.lr 匹配——分批条插入后物理行号 > 原始逻辑行号，
            // 匹配失败会走到兜底 cy=gridTop+lr*rowH（没加分批条偏移），导致紫框画在偏上几格的位置
            // （与用户截图"tooltip 内容对但紫框圈到左上另一格"完全一致）。
            // 直接在 logicRows 里按 seg.iStart..iEnd 找覆盖 i 的物理段，100% 准确。
            let foundPR = -1, foundCC = -1;
            if (logicRows_h && logicRows_h.length) {
              for (let pr = 0; pr < logicRows_h.length; pr++) {
                const seg = logicRows_h[pr];
                if (i >= seg.iStart && i <= seg.iEnd) {
                  foundPR = pr;
                  foundCC = seg.cStart + (i - seg.iStart);
                  break;
                }
              }
            }
            const cc = (foundCC >= 0) ? foundCC : (i % cols);
            const x = padX + cc * (cs + gap);
            let cy;
            if (foundPR >= 0 && sec.rowTops[foundPR] != null) cy = sec.y + sec.rowTops[foundPR];
            else {
              // 兜底：没有 logicRows 时按原始逻辑行算（旧布局/异常防御）
              const lr_ = Math.floor(i / cols);
              cy = sec.y + (sec.gridTop - sec.y) + lr_ * (cs + gap);
            }
            ctxHover.strokeStyle = 'rgba(99,102,241,0.9)';
            ctxHover.lineWidth = 2;
            const rr = Math.max(2, Math.floor(cs / 5));
            roundRect(ctxHover, x - 2, cy - 2, cs + 4, cs + 4, rr + 2); ctxHover.stroke();
            break;
          }
        }
      }
    }

    // ---------- 4) 空状态 ----------
    const empty = root && root.querySelector('.taskmgr-empty-msg');
    if (empty) empty.style.display = viewFiles.length ? 'none' : 'block';

    // ---------- 5) 动画调度：有 running/retry 继续下一帧，否则停止 ----------
    if (animRunning) {
      lastAnimTick = now;
      requestDraw({});
    }

    // ---------- 6) 按需跟随底部（分批导出新增分隔条后，若用户本就在底部则继续跟随） ----------
    if (followBottomOnce) {
      followBottomOnce = false;
      try {
        const wrap = canvasBg && canvasBg.parentElement;
        if (wrap) wrap.scrollTop = wrap.scrollHeight;
      } catch (_) {}
    }
  }

  // 绘制静态层分组（targetIdxs==null 全量；否则只绘制指定索引的分组区域）
  // v5.6.9 关键修复：全量重绘（targetIdxs===null）时必须绘制**所有**分组，不能做视口裁剪。
  // 此前 fullBg 路径先把整张画布 clearRect(0,0,cw,cssH) 清空、再按 vTop/vBot 只画视口内的分组，
  // 结果就是：任务结束后重开弹窗时 scrollTop 停留在运行期间的中间位置，只有该视口内的分组
  // 被重新画出来（截图里就是 008-012），上方 001-007 与下方 013-018 永久留白。
  // 视口裁剪仅对"脏分组增量"分支有意义（减少每次滚动/帧更新的绘制量）。
  function drawBgSections(L, targetIdxs, now) {
    const ctx = ctxBg;
    const cwReal = viewport.cw || canvasBg.clientWidth || 620;
    const targetSet = targetIdxs;
    // v5.6.14「运行中丢图」修复之一（根因）：
    // 本函数每个分组开头都会 clearRect 清掉"整个分组区域"，因此一旦清就必须把整组画完整。
    // 此前脏分组增量模式（targetSet != null）下额外做了分组级 + 逐行 + 逐条视口裁剪，
    // 于是「视口外的行/条被清空后不再重画」→ 运行中任务不断把分组标脏、弹窗又在滚动，
    // 被清掉的那部分永久留白（表现为点阵中随机出现整块空白、且不会自愈）。
    // 现在统一不做任何视口裁剪：全量=所有分组完整重绘，增量=脏分组完整重绘。
    // 成本可接受：总格数即总任务数（千级），一次画完仅数毫秒；脏分组通常只有 1~2 个。
    L.layout.forEach(sec => {
      if (targetSet && !targetSet.has(sec._idx)) return;
      const vf = sec.vf;
      const y = sec.y;
      const cs = sec.cellSize;
      const gap = sec.ROW_GAP;
      const cols = sec.COLS;
      const gHeadH = sec.GROUP_HEAD_H;
      const padX = sec.padX;

      // 清该分组区域（clearRect(x,y,w,h)，4 参数；此前错写为 5 参数导致清除区域错位 → 新旧文字叠加重影）
      ctx.clearRect(padX, Math.max(0, y - 2), cwReal - padX * 2, sec.h + 4);

      // v5.6.3 修复：静态层与动画层共用同一份 tasks 引用（vf.tasks）。
      // 此前用 vf._origF.tasks（buildViewFiles 时 snapshot 返回的深拷贝），而 onStatus
      // 仅同步更新 vf.tasks 内 task 的 state、不回写 _origF，导致 bg 层永远读到 pending——
      // 视觉表现为「大部分格子一直灰色未开始，仅极个别格颜色正确」。
      // 文件级状态徽标（导出中/已导出）由 vf.badges 承载（onFileStatus 维护），不再读 _origF。
      // v5.6.4：移除 v5.6.3 遗留的未使用变量 f（原本读取 vf._origF，但从未被引用）。
      const ftasks = vf.tasks;
      const okCnt = ftasks.filter(t => t.state === 'success').length;
      const errCnt = ftasks.filter(t => t.state === 'failed').length;
      const runningCnt = ftasks.filter(t => t.state === 'running' || t.state === 'retry').length;
      let dotColor = '#cbd5e1';
      if (errCnt) dotColor = '#ef4444';
      else if (runningCnt) dotColor = '#f59e0b';
      else if (ftasks.length && okCnt === ftasks.length) dotColor = '#10b981';

      // 圆点（静态色，脉动交给 anim 层——为了简单圆点脉动也保留在 bg，影响可忽略）
      ctx.fillStyle = dotColor;
      ctx.globalAlpha = runningCnt ? 0.85 : 1;
      roundRect(ctx, padX, y + 6, 8, 8, 2); ctx.fill();
      ctx.globalAlpha = 1;

      // 标题
      ctx.fillStyle = '#334155';
      ctx.font = '600 12px -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif';
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'left';
      const titleY = y + 10;
      ctx.fillText(vf.title, padX + 14, titleY);
      let usedX = padX + 14 + ctx.measureText(vf.title).width + 4;

      // 徽标
      if (Array.isArray(vf.badges) && vf.badges.length) {
        const badgeH = 14;
        ctx.font = '600 10px -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif';
        ctx.textBaseline = 'middle';
        vf.badges.forEach(b => {
          const tw = ctx.measureText(b.text).width;
          const bw = Math.max(18, tw + 8);
          if (usedX + bw > cwReal - padX - 50) return;
          if (b.kind === 'virtual') { ctx.fillStyle = '#ede9fe'; roundRect(ctx, usedX, y + 4, bw, badgeH, 3); ctx.fill(); ctx.fillStyle = '#7c3aed'; }
          else if (b.kind === 'fexport') { ctx.fillStyle = '#fef3c7'; roundRect(ctx, usedX, y + 4, bw, badgeH, 3); ctx.fill(); ctx.fillStyle = '#d97706'; }
          else if (b.kind === 'fdone') { ctx.fillStyle = '#d1fae5'; roundRect(ctx, usedX, y + 4, bw, badgeH, 3); ctx.fill(); ctx.fillStyle = '#059669'; }
          else if (b.kind === 'ffail') { ctx.fillStyle = '#fee2e2'; roundRect(ctx, usedX, y + 4, bw, badgeH, 3); ctx.fill(); ctx.fillStyle = '#dc2626'; }
          else if (b.kind === 'fskip') { ctx.fillStyle = '#f1f5f9'; roundRect(ctx, usedX, y + 4, bw, badgeH, 3); ctx.fill(); ctx.fillStyle = '#94a3b8'; }
          else if (b.kind === 'more') { ctx.fillStyle = '#f1f5f9'; roundRect(ctx, usedX, y + 4, bw, badgeH, 3); ctx.fill(); ctx.fillStyle = '#64748b'; }
          else { ctx.fillStyle = '#dbeafe'; roundRect(ctx, usedX, y + 4, bw, badgeH, 3); ctx.fill(); ctx.fillStyle = '#2563eb'; }
          ctx.fillText(b.text, usedX + 4, y + 11);
          usedX += bw + 4;
        });
      }
      if (vf.subLabel) {
        ctx.fillStyle = '#94a3b8';
        ctx.font = '400 11px -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif';
        ctx.fillText(vf.subLabel, usedX, titleY);
        usedX += ctx.measureText(vf.subLabel).width + 6;
      }
      ctx.fillStyle = '#64748b';
      ctx.font = '11px -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif';
      ctx.textAlign = 'right';
      let statTxt = `${okCnt}/${ftasks.length}`;
      if (errCnt) statTxt += ` · ${errCnt} 失败`;
      ctx.fillText(statTxt, cwReal - padX, titleY);
      ctx.textAlign = 'left';

      // 终态格子（pending/success/failed/skipped）：跳过 running/retry（交给 anim 层）
      // v5.6.27：按 logicRows 分段绘制——分批条在折断点把行拆开后，每个物理行
      // 只画它所覆盖的列段 [cStart, cEnd]，后续列段的格子已被推到条下方新物理行。
      const cs_ = cs, gap_ = gap, padX_ = padX, cols_ = cols;
      const logicRows_ = Array.isArray(sec.logicRows) ? sec.logicRows : null;
      const rowTops_ = Array.isArray(sec.rowTops) ? sec.rowTops : [];
      if (logicRows_ && logicRows_.length) {
        for (let pr = 0; pr < logicRows_.length; pr++) {
          const seg = logicRows_[pr];
          const rowTop = y + rowTops_[pr];
          if (!isFinite(rowTop) || rowTop < 0) continue;
          for (let c = seg.cStart; c <= seg.cEnd; c++) {
            // v5.6.33 FIX：用 seg.iStart + (c-cStart) 算任务下标（lr 现为物理行号，lr*cols+c 错误）
            const i = seg.iStart + (c - seg.cStart);
            if (i >= ftasks.length || i < 0) break;
            const t = ftasks[i];
            if (t.state === 'running' || t.state === 'retry') continue;
            const x = padX_ + c * (cs_ + gap_);
            if (!isFinite(x) || cs_ <= 0) continue;
            drawStaticCell(ctx, x, rowTop, cs_, t);
          }
        }
      } else {
        // 兜底：logicRows 缺失时退化到旧逻辑（r*cols+c），仅防御异常
        const rows = sec.rows;
        for (let r = 0; r < rows; r++) {
          const rowTop = y + rowTops_[r];
          for (let c = 0; c < cols_; c++) {
            const i = r * cols_ + c;
            if (i >= ftasks.length) break;
            const t = ftasks[i];
            if (t.state === 'running' || t.state === 'retry') continue;
            const x = padX_ + c * (cs_ + gap_);
            if (!isFinite(x) || !isFinite(rowTop) || cs_ <= 0) continue;
            drawStaticCell(ctx, x, rowTop, cs_, t);
          }
        }
      }

      // ===== v5.6.5：分批导出分隔条（按批次归位，插在该批最后任务格所在行之后）=====
      const barRects = Array.isArray(sec.barRects) ? sec.barRects : [];
      barRects.forEach(br => {
        const barY = y + br.y;
        // v5.6.14：同样不做视口裁剪，保证「清了整组就画完整组」。
        drawBatchBar(ctx, padX, barY, cwReal, br.batch);
      });
    });
  }

  // v5.6.5：分批导出分隔条（弹窗静态层与离屏截图共用同一文案口径）
  function batchLabel(b) {
    const name = shortBatchName(b && b.fileName);
    return `第 ${b && b.seq} 批已导出 → ${name}` + (b && b.rows ? `（${b.rows.toLocaleString()} 行）` : '');
  }
  function drawBatchBar(ctx, padX, barY, cwReal, b) {
    const barPad = 2;
    roundRect(ctx, padX, barY + barPad, cwReal - padX * 2, BATCH_BAR_H - barPad * 2, 4);
    ctx.fillStyle = 'rgba(16,185,129,0.08)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(16,185,129,0.35)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = '#059669';
    const checkX = padX + 8, checkY = barY + BATCH_BAR_H / 2;
    ctx.font = 'bold 11px -apple-system,"PingFang SC","Microsoft YaHei",sans-serif';
    ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    ctx.fillText('✓', checkX, checkY);
    ctx.fillStyle = '#065f46';
    ctx.font = '600 11px -apple-system,"PingFang SC","Microsoft YaHei",sans-serif';
    ctx.fillText(batchLabel(b), checkX + 14, checkY);
  }

  // 静态格绘制（纯色，无渐变无脉动；skip 用预生成 pattern）
  function drawStaticCell(ctx, x, y, cs, t) {
    const r = Math.max(2, Math.floor(cs / 5));
    const state = t.state || 'pending';
    switch (state) {
      case 'pending':
        ctx.fillStyle = '#e2e8f0';
        ctx.strokeStyle = '#cbd5e1'; ctx.lineWidth = 1;
        roundRect(ctx, x, y, cs, cs, r); ctx.fill(); ctx.stroke();
        break;
      case 'success':
        // 纯色（原先是渐变，纯色视觉差异极小但省去 createLinearGradient 开销）
        ctx.fillStyle = '#10b981';
        roundRect(ctx, x, y, cs, cs, r); ctx.fill();
        if (t.retries && t.retries > 0) {
          ctx.strokeStyle = '#fb923c'; ctx.lineWidth = 1.5;
          roundRect(ctx, x - 1, y - 1, cs + 2, cs + 2, r + 1); ctx.stroke();
        }
        break;
      case 'failed':
        ctx.fillStyle = '#ef4444';
        roundRect(ctx, x, y, cs, cs, r); ctx.fill();
        ctx.strokeStyle = '#b91c1c'; ctx.lineWidth = 1; ctx.stroke();
        break;
      case 'skipped':
        if (skipPattern) {
          // 预生成 pattern：fillRect 一次完成，无 for 循环
          roundRect(ctx, x, y, cs, cs, r);
          ctx.fillStyle = skipPattern; ctx.fill();
        } else {
          ctx.fillStyle = '#f8fafc'; roundRect(ctx, x, y, cs, cs, r); ctx.fill();
        }
        ctx.strokeStyle = '#cbd5e1'; ctx.lineWidth = 0.8; roundRect(ctx, x, y, cs, cs, r); ctx.stroke();
        break;
      default:
        ctx.fillStyle = '#e2e8f0';
        roundRect(ctx, x, y, cs, cs, r); ctx.fill();
    }
  }

  // v5.6.18 U5：失败格 2 秒闪烁（外发光 alpha 脉动 + 内填半透红），动画结束后由 bg 层
  // 绘制终态纯红填充，自然过渡到静止状态。
  function drawFailedFlash(ctx, x, y, cs, elapsed) {
    const r = Math.max(2, Math.floor(cs / 5));
    // 脉冲：4Hz 快慢交替，整体随时间衰减，2 秒后 alpha=0 完全静止
    const phase = (elapsed / 125) % (Math.PI * 2);
    const alpha = Math.max(0, 1 - elapsed / 2000) * (0.45 + 0.35 * Math.sin(phase));
    ctx.save();
    // 外发光
    ctx.shadowColor = 'rgba(239,68,68,' + alpha.toFixed(3) + ')';
    ctx.shadowBlur = Math.max(3, cs * 0.45);
    ctx.fillStyle = 'rgba(239,68,68,' + Math.min(1, 0.6 + alpha * 0.4).toFixed(3) + ')';
    roundRect(ctx, x, y, cs, cs, r); ctx.fill();
    // 内层描边（高亮边框）
    ctx.shadowBlur = 0;
    ctx.strokeStyle = 'rgba(255,255,255,' + alpha.toFixed(3) + ')';
    ctx.lineWidth = 1.5;
    roundRect(ctx, x + 1.5, y + 1.5, cs - 3, cs - 3, Math.max(1, r - 1)); ctx.stroke();
    ctx.restore();
  }

  // 动画格绘制（running/retry：带渐变、脉动、警示环，每帧只绘制少量）
  function drawAnimCell(ctx, x, y, cs, t, now) {
    const r = Math.max(2, Math.floor(cs / 5));
    const state = t.state;
    if (state === 'running') {
      const p = 0.7 + 0.3 * Math.sin(now / 200);
      const g = ctx.createLinearGradient(x, y, x + cs, y + cs);
      g.addColorStop(0, '#fde68a'); g.addColorStop(1, '#f59e0b');
      ctx.fillStyle = g; ctx.globalAlpha = p;
      roundRect(ctx, x, y, cs, cs, r); ctx.fill();
      ctx.globalAlpha = 1;
      ctx.strokeStyle = '#f59e0b'; ctx.lineWidth = 1; roundRect(ctx, x, y, cs, cs, r); ctx.stroke();
    } else if (state === 'retry') {
      const p = 0.85 + 0.15 * Math.sin(now / 180);
      const g = ctx.createLinearGradient(x, y, x + cs, y + cs);
      g.addColorStop(0, '#fb923c'); g.addColorStop(1, '#ef4444');
      ctx.fillStyle = g; ctx.globalAlpha = p;
      roundRect(ctx, x, y, cs, cs, r); ctx.fill();
      ctx.globalAlpha = 1;
      ctx.strokeStyle = '#ef4444'; ctx.lineWidth = 1; roundRect(ctx, x, y, cs, cs, r); ctx.stroke();
      const ringP = (now / 450) % 1;
      ctx.strokeStyle = `rgba(239,68,68,${0.55 * (1 - ringP)})`;
      ctx.lineWidth = 1.5;
      const pad = 2 + ringP * 3;
      roundRect(ctx, x - pad, y - pad, cs + pad * 2, cs + pad * 2, r + pad); ctx.stroke();
    }
  }


  function roundRect(ctx, x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }

  // 毫秒 → "X分Y秒" / "X时Y分Z秒" / "Ys"
  function formatDur(ms) {
    const totalSec = Math.max(1, Math.round((ms || 0) / 1000));
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    if (h > 0) return `${h}时${m}分${s}秒`;
    if (m > 0) return `${m}分${s}秒`;
    return `${s}s`;
  }

  // 刷新右上角耗时 DOM（与 Canvas 截图里的文字格式保持一致）
  function updateElapsedDOM() {
    const el = root && root.querySelector('.taskmgr-elapsed');
    if (!el) return;
    const pad = n => String(n).padStart(2, '0');
    let text;
    if (fixedResult && fixedResult.durationMs != null) {
      // 完成态：显示开始时间 + 固化耗时（三处一致）
      const sa = fixedResult.startedAt;
      const st = sa ? new Date(sa) : null;
      const durText = fixedResult.durationText || formatDur(fixedResult.durationMs);
      if (st) {
        text = `${st.getFullYear()}-${pad(st.getMonth()+1)}-${pad(st.getDate())} ${pad(st.getHours())}:${pad(st.getMinutes())}:${pad(st.getSeconds())} · 耗时 ${durText}`;
      } else {
        text = `耗时 ${durText}`;
      }
      el.classList.remove('running');
      el.classList.add('done');
    } else {
      // 运行中：显示开始时间 + "已运行 Xs"
      const run = T && T.snapshot && T.snapshot();
      const startedAt = run && run.startedAt;
      if (startedAt) {
        const elapsed = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
        const st = new Date(startedAt);
        text = `${st.getFullYear()}-${pad(st.getMonth()+1)}-${pad(st.getDate())} ${pad(st.getHours())}:${pad(st.getMinutes())}:${pad(st.getSeconds())} · 已运行 ${elapsed}s`;
      } else {
        text = '等待开始…';
      }
      el.classList.remove('done');
      el.classList.add('running');
    }
    el.textContent = text;
  }

  function startElapsedTick() {
    stopElapsedTick();
    updateElapsedDOM();
    tickTimer = setInterval(updateElapsedDOM, 1000);
  }
  function stopElapsedTick() {
    if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
  }

  // ================================================================
  // Hover tooltip
  // ================================================================
  let tipEl = null;
  function ensureTip() {
    if (tipEl) return tipEl;
    tipEl = document.createElement('div');
    tipEl.className = 'taskmgr-tip';
    tipEl.style.display = 'none';
    // v5.6.18：tooltip 挂到 .taskmgr-modal（弹窗卡片）内，而不是外层 panel——
    // 下面 onCanvasMove 里用 modal.getBoundingClientRect() 算 left/top，是相对 modal 的偏移；
    // 若挂在 panel 上（包含悬浮球、面板、弹窗 mask 整体），panel 左上角 ≠ modal 左上角，
    // 就会出现 tooltip 随面板位置漂移/偏移到卡片外的错位。
    const modal = getModalEl();
    (modal || getModalShadow()).appendChild(tipEl);
    return tipEl;
  }

  function hitTest(mx, my) {
    if (!canvas || !viewFiles.length) return null;
    const cw = canvas._cssW || canvas.clientWidth || 620;
    const L = layoutAll(cw);
    const padX = L.PAD_X;
    // 三层 Canvas（canvasBg/canvasAnim/canvasHover）absolute 顶在 wrap 左上角、高度等于 totalH，
    // 会随 wrap 内容一起滚动。事件绑在 wrap 上，onCanvasMove 传入的 mx/my 已经是
    // e.clientX/Y - canvasHover.getBoundingClientRect().left/top，即 canvas 自身坐标系
    // （全局内容坐标系）下的坐标——直接使用即可，不要再叠加 wrap.scrollTop。
    // 此前在这重复叠加了 sTop，导致滚动条下滑后命中点整体下移一个 scrollTop，紫框与 tooltip
    // 一起「飘逸」到下方另一格，是 v5.6.19 滚动错位的根因。
    const wrap = canvas.parentElement;
    // 裁剪保护，避免越界
    const canvasW = canvas.clientWidth || cw;
    if (mx < 0) mx = 0; else if (mx > canvasW) mx = canvasW;
    const canvasH = canvas.clientHeight || (L.totalH | 0);
    if (my < 0) my = 0; else if (my > canvasH) my = canvasH;
    const absY = my;
    const absX = mx;
    for (const sec of L.layout) {
      if (absY < sec.y || absY > sec.y + sec.h) continue;
      const gridTop = sec.gridTop;
      if (absY < gridTop) return { vf: sec.vf, task: null, area: 'head' };
      const relY = absY - sec.y;                    // 相对分组原点
      const relX = absX - padX;
      if (relX < 0) return { vf: sec.vf, task: null, area: 'grid' };
      // v5.6.7：必须按 rowTops 逐行比对命中；分批条占了垂直空间，简单 relY/rowH 整除
      // 会在分批条下方把行号算错，tooltip 指到上一行格子上去（错位根因之一）。
      const hit = locateCell(sec, relX, relY);
      if (!hit) return { vf: sec.vf, task: null, area: 'grid' };
      return { vf: sec.vf, task: sec.vf.tasks[hit.idx], area: 'cell' };
    }
    return null;
  }

  function onCanvasMove(e) {
    if (!canvas) return;
    // v5.6.18：事件挂在 wrap（.taskmgr-body-canvas，带 padding:0 6px）上，
    // 直接用 wrap.getBoundingClientRect() 会把 padding 6px 带进来，导致 X 方向固定偏移；
    // 三层 canvas 都是 absolute left:0 top:0 贴在 wrap 内容区左上角，所以用 canvasHover 的 rect
    // 与 draw()/hitTest() 的内容坐标系严格对齐，避免分批条附近 hover 错位。
    const rectTarget = canvasHover && canvasHover.getBoundingClientRect && canvasHover.getBoundingClientRect().width
      ? canvasHover : canvas;
    const rect = rectTarget.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    const hit = hitTest(mx, my);
    if (!hit || !hit.task) {
      if (hoverTaskId) { hoverTaskId = null; requestDraw({}); }
      onCanvasLeave();
      return;
    }
    const prevHoverId = hoverTaskId;
    hoverTaskId = hit.task.id;
    if (prevHoverId !== hoverTaskId) requestDraw({});
    const t = hit.task;
    const vf = hit.vf;
    const tip = ensureTip();
    const L = stateLabel(t.state, t.retries);
    const rows = [];
    // 文件行：拼接虚拟徽标+型号徽标，便于一眼识别
    const badgeHtml = (Array.isArray(vf.badges) && vf.badges.length)
      ? vf.badges.map(b => `<span class="tip-badge tip-badge-${b.kind}">${escapeHtml(b.text)}</span>`).join('')
      : '';

    // ===== 装配实际插件场景：按一阶段/二阶段展示专属信息 =====
    const isAsm = t && t.meta && (t.meta.kind === 'assemblyChunk' || t.meta.kind === 'assemblyDl');
    if (isAsm) {
      const stageLabel = (t.meta.stage === 1) ? '一阶段·原材料查询' : '二阶段·明细联查';
      rows.push(`<div class="row"><div class="k">文件</div><div class="v"><span class="tip-badge tip-badge-virtual" style="background:#6d5efc;color:#fff">装配实际</span>${escapeHtml(stageLabel)}</div></div>`);
      if (t.meta.kind === 'assemblyChunk') {
        rows.push(`<div class="row"><div class="k">分片</div><div class="v">第 ${(t.meta.chunkIndex || 0) + 1} 片（${t.meta.chunkSize || 0} 条原材料码）</div></div>`);
      } else if (t.meta.kind === 'assemblyDl') {
        rows.push(`<div class="row"><div class="k">eoId</div><div class="v" style="font-family:monospace;color:#60a5fa">${escapeHtml(String(t.eoId))}</div></div>`);
      }
    } else {
      rows.push(`<div class="row"><div class="k">文件</div><div class="v">${badgeHtml}${escapeHtml(vf.title)}</div></div>`);
      rows.push(`<div class="row"><div class="k">测点</div><div class="v">${escapeHtml(t.label || t.pointCode || '-')}</div></div>`);
    }
    if (t.code) rows.push(`<div class="row"><div class="k">采集编码</div><div class="v">${escapeHtml(t.code)}</div></div>`);
    const modelsForTip = (Array.isArray(t._models) && t._models.length) ? t._models : (t.model ? String(t.model).split('/') : []);
    if (modelsForTip.length) rows.push(`<div class="row"><div class="k">型号</div><div class="v">${escapeHtml(modelsForTip.join('、'))}</div></div>`);
    if (t.sliceLabel) rows.push(`<div class="row"><div class="k">分片</div><div class="v">${escapeHtml(t.sliceLabel)}</div></div>`);
    if (t.codeSample) rows.push(`<div class="row"><div class="k">样本</div><div class="v" style="color:#94a3b8">${escapeHtml(t.codeSample)}</div></div>`);
    if (vf.subLabel) rows.push(`<div class="row"><div class="k">块</div><div class="v">${escapeHtml(vf.subLabel.replace(/[（）]/g, '').replace('第 ','第'))}</div></div>`);
    let extra = '';
    const last = t.history[t.history.length - 1];
    if (last && last.extra) {
      if (last.extra.rows != null) extra += ` · 返回 ${last.extra.rows} 行`;
      if (last.extra.tookMs) extra += ` · ${last.extra.tookMs}ms`;
      if (last.extra.error) rows.push(`<div class="row"><div class="k">错误</div><div class="v" style="color:#fca5a5">${escapeHtml(last.extra.error)}</div></div>`);
    }
    if (t.retries) rows.push(`<div class="row"><div class="k">重试</div><div class="v">第 ${t.retries} 次</div></div>`);
    rows.push(`<div class="row"><div class="k">状态</div><div class="v"><span class="st ${L.cls}">${L.text}</span>${extra}</div></div>`);
    tip.innerHTML = rows.join('');
    tip.style.display = 'block';
    // v5.6.18 O6：定位到鼠标右下方，但要离鼠标 22px 偏移避免遮挡当前 hover 的格子
    // （此前只偏 12px，tooltip 会压住被悬停的那格/相邻几格，看不清紫框位置）；
    // 同时做右/下两边界自适应，越界翻向另一侧。
    const modal = getModalEl();
    const mrect = modal.getBoundingClientRect();
    const TIP_W = 280, TIP_H = tip.offsetHeight || 120;
    const OFFSET = 22;
    let tx = e.clientX - mrect.left + OFFSET;
    let ty = e.clientY - mrect.top + OFFSET;
    if (tx + TIP_W > mrect.width - 8) tx = e.clientX - mrect.left - TIP_W - OFFSET; // 越右界翻左侧
    if (ty + TIP_H > mrect.height - 8) ty = e.clientY - mrect.top - TIP_H - OFFSET; // 越底界翻上方
    if (tx < 8) tx = 8;
    if (ty < 8) ty = 8;
    tip.style.left = tx + 'px';
    tip.style.top = ty + 'px';
    canvas.style.cursor = 'pointer';
  }
  function onCanvasLeave() {
    if (tipEl) tipEl.style.display = 'none';
    if (canvas) canvas.style.cursor = 'default';
  }
  function onCanvasClick(e) {
    // 点击格子暂不做特殊处理（保留扩展：跳到失败格日志）
  }

  // ================================================================
  // show/hide
  // ================================================================
  function show() {
    if (!root) buildModal();
    if (root) root.style.display = 'flex';
    // v5.6.25 FIX：hide() 会 stopElapsedTick() 停掉定时器，重开弹窗时需要按当前状态恢复计时：
    // - 任务仍在进行中（没有 fixedResult 固化耗时）→ 重启每秒 tick，继续走"已运行 Xs"；
    // - 任务已完成（fixedResult 已到位）→ 只刷一次固化耗时，不再开定时器。
    if (fixedResult && fixedResult.durationMs != null) {
      stopElapsedTick();
      updateElapsedDOM();
    } else {
      const run = T && T.snapshot && T.snapshot();
      const hasLive = run && run.startedAt && viewFiles.some(vf =>
        (vf.tasks || []).some(t => t.state === 'running' || t.state === 'retry' || t.state === 'pending'));
      if (hasLive) {
        startElapsedTick();
      } else {
        stopElapsedTick();
        updateElapsedDOM();
      }
    }
    // v5.6.5：重新显示弹窗必须按"当前真实布局"同步画布尺寸与视口，并强制全量重绘。
    // 此前只发一次重绘请求且不刷新视口，一旦该请求被吞掉、或首次绘制发生在 flex 布局
    // 完全稳定之前，点阵就会停留在隐藏期间按兜底参数绘制的残缺状态（只显示顶部几行）。
    redrawAfterShow();
  }
  function redrawAfterShow() {
    try { resizeCanvas(); } catch (_) {}
    // v5.6.9：重开弹窗时显式校正滚动位置，避免两种反直觉体验：
    // 1) 任务已完成（frozenView 已冻结且无 running/retry）→ 回到顶部，让用户第一眼看到"全部完成"全貌；
    // 2) 任务仍在进行中 → 滚到底部，直接看到最新进度（避免停留在关闭前的中间位置）。
    try {
      const wrap = canvasBg && canvasBg.parentElement;
      if (wrap) {
        const hasRunning = viewFiles.some(vf => (vf.tasks || []).some(t => t.state === 'running' || t.state === 'retry'));
        if (frozenView && !hasRunning) {
          wrap.scrollTop = 0;
        } else {
          wrap.scrollTop = wrap.scrollHeight;
        }
      }
    } catch (_) {}
    updateViewport(true);
    requestDraw({ fullBg: true });
    // v5.6.18 H1：弹窗再次显示时，之前 hide() 已 RO.disconnect() 了，这里需要重新绑定，
    // 保证滚动、尺寸变化能继续驱动重绘；bindViewportListeners 内部幂等清理旧实例。
    bindViewportListeners();
    // 首次绘制可能早于布局稳定，延迟再补一次（幂等，不改变正常路径的结果）
    if (showRedrawTimer) clearTimeout(showRedrawTimer);
    showRedrawTimer = setTimeout(() => {
      showRedrawTimer = null;
      try { resizeCanvas(); } catch (_) {}
      // 同样的滚动位置校正 + 全量重绘，保证 flex 布局稳定后也正确
      try {
        const wrap = canvasBg && canvasBg.parentElement;
        if (wrap) {
          const hasRunning = viewFiles.some(vf => (vf.tasks || []).some(t => t.state === 'running' || t.state === 'retry'));
          if (frozenView && !hasRunning) wrap.scrollTop = 0;
          else wrap.scrollTop = wrap.scrollHeight;
        }
      } catch (_) {}
      updateViewport(true);
      requestDraw({ fullBg: true });
    }, 100);
  }
  function hide() {
    if (root) root.style.display = 'none';
    stopElapsedTick();
    // v5.6.18 H1：弹窗隐藏时立即断开 ResizeObserver 与 scroll 监听——弹窗已不可见，
    // 继续监听毫无意义，反而会在页面滚动/尺寸变化时触发无意义的重绘请求。
    cleanupViewportListeners();
  }
  // v5.6.18 H1：统一清理视口相关监听器（RO / scroll / window.resize），
  // 供 hide 与 resetView 调用，避免重复实例叠加或弹窗销毁后残留。
  function cleanupViewportListeners() {
    if (ro) { try { ro.disconnect(); } catch (_) {} ro = null; }
    if (canvasBg && canvasBg.parentElement && scrollHandler) {
      try { canvasBg.parentElement.removeEventListener('scroll', scrollHandler); } catch (_) {}
      scrollHandler = null;
    }
    if (winResizeFallback) {
      try { window.removeEventListener('resize', winResizeFallback); } catch (_) {}
      winResizeFallback = null;
    }
  }
  function toggle(force) {
    if (force === true) return show();
    if (force === false) return hide();
    if (!root || root.style.display === 'none') show(); else hide();
  }
  api.show = show; api.hide = hide; api.toggle = toggle;

  function resetView() {
    if (!root) return;
    viewFiles = [];
    screenshotDownloaded = false;
    lastDownloadedRunId = null;
    fixedResult = null;
    frozenView = null; // 清除上一轮冻结快照
    updateStats({ pending:0, running:0, retry:0, success:0, failed:0, skipped:0, pct:0 }, 0);
    $('.taskmgr-bar > i', root).style.width = '0%';
    $('.taskmgr-head .taskmgr-sub', root).textContent = '等待任务开始…';
    const elapsedEl = $('.taskmgr-elapsed', root);
    if (elapsedEl) { elapsedEl.textContent = '—'; elapsedEl.classList.remove('running','done'); }
    stopElapsedTick();
    const badge = shadow.querySelector('.taskmgr-badge');
    if (badge) { badge.textContent = '—'; badge.className = 'taskmgr-badge'; }
    requestDraw({ fullBg: true });
  }

  function updateStats(stats, total) {
    if (!root) return;
    $('.taskmgr-stat.total .v', root).textContent = total;
    $('.taskmgr-stat.ok .v', root).textContent = stats.success;
    $('.taskmgr-stat.err .v', root).textContent = stats.failed;
    $('.taskmgr-stat.skip .v', root).textContent = (stats.pending + stats.skipped);
    $('.taskmgr-bar > i', root).style.width = stats.pct + '%';

    const badge = shadow.querySelector('.taskmgr-badge');
    if (badge) {
      const done = stats.success + stats.failed + stats.skipped;
      if (stats.running + stats.retry > 0) {
        badge.textContent = `${done}/${total}`;
        badge.className = 'taskmgr-badge';
      } else if (stats.failed > 0) {
        badge.textContent = `✕ ${stats.failed}`;
        badge.className = 'taskmgr-badge err';
      } else if (done === total && total > 0) {
        badge.textContent = `✓ ${total}`;
        badge.className = 'taskmgr-badge ok';
      } else {
        badge.textContent = `${done}/${total}`;
      }
    }
  }

  // ================================================================
  // 对外方法
  // ================================================================
  function onPlan(data) {
    if (!mounted) { buffer('plan', data); return; }
    const { run } = data || {};
    if (!run) return;
    if (!root) buildModal(); else resetView();
    viewFiles = buildViewFiles(run);
    const m = run.meta || {};
    // v5.6.3：装配实际插件显示专属副标题，不沿用产品加工的「电池包条码+采集项」文案
    // v5.6.21：客供条码追溯也有专属副标题，不再错误落到产品加工分支
    const subText = buildSubtitle(m);
    $('.taskmgr-head .taskmgr-sub', root).textContent = subText;
    updateStats(run.stats, run.total);
    const btn = shadow.querySelector('.taskmgr-btn');
    if (btn) btn.removeAttribute('disabled');
    if (autoShow) show();
    startElapsedTick();
    requestDraw();
  }

  function onStatus(data) {
    if (!mounted) { buffer('status', data); return; }
    const { task, stats } = data || {};
    if (!task || !root) return;
    // task 对象是 snapshot 拷贝；同步到 viewFiles 里的引用。v5.6.18 O2/P8：
    // 此前只手动列了几个"绘制相关"字段，但 task 实际包含 label/code/model/sliceLabel/
    // codeSample/meta/eoId/_models/_failAt/extra/pointCode 等 tooltip/状态徽标字段，
    // 漏同步会导致 hover tooltip 显示空/旧数据，甚至 onDone 时最后一批 success 没同步到
    // vf.tasks 上——进度条100%但点阵还停在 pending 灰色。
    // 现改为先批量复制已知字段 + 兜底 Object.assign，确保 runner 任何新增字段都能进点阵。
    let found = false, dirtyFileId = null;
    const SYNC_KEYS = ['state','retries','history','rows','tookMs','label','code','pointCode',
      'model','sliceLabel','codeSample','_models','meta','eoId','extra','kind','_failAt','fileId'];
    for (const vf of viewFiles) {
      for (const t of vf.tasks) {
        if (t.id === task.id) {
          SYNC_KEYS.forEach(k => { if (task[k] !== undefined) t[k] = task[k]; });
          // 兜底：runner 新加入的字段也一起跟上
          for (const k in task) {
            if (!(k in t)) t[k] = task[k];
          }
          // v5.6.18 U5：失败格首次变 failed 时打上 _failAt 时间戳，供动画层做 2s 闪烁
          if (t.state === 'failed' && !t._failAt) t._failAt = Date.now();
          else if (t.state !== 'failed') t._failAt = null;
          dirtyFileId = vf.fileId || (vf._origF && vf._origF.id) || null;
          found = true;
          break;
        }
      }
      if (found) break;
    }
    const run = T.snapshot();
    updateStats(stats, run ? run.total : 0);
    if (dirtyFileId) markGroupDirty(dirtyFileId);
    // v5.6.18 P7：状态从 running/retry 切到终态 success/failed/skipped 时，
    // 该格会从 anim 层"交回"给 bg 层。此时必须全量清掉 anim 层上残留的脉动、并强制 bg
    // 重绘对应分组——否则可能出现"bg 重绘时机不对、anim 层被下一帧清了、bg 没跟上"，
    // 视觉上就是短暂白洞/颜色滞后。简单做法：终态切换直接 dirty=true（全量重绘一次）。
    const prevState = (task._prevState || '');
    const curState = task.state || '';
    const isTerminal = (s) => s === 'success' || s === 'failed' || s === 'skipped';
    if (isTerminal(curState) && (prevState === 'running' || prevState === 'retry' || prevState === 'pending')) {
      dirty = true; dirtyGroups.clear();
    }
    // 回写 prevState 供下一帧判断
    for (const vf of viewFiles) for (const t of vf.tasks) if (t.id === task.id) { t._prevState = curState; break; }
    requestDraw({});
  }

  function onAppendTasks(data) {
    if (!mounted) { buffer('append', data); return; }
    if (!root) return;
    const run = T.snapshot();
    if (!run) return;
    if (screenshotDownloaded) {
      screenshotDownloaded = false;
      lastDownloadedRunId = null;
      fixedResult = null;
      frozenView = null;
      const sub = $('.taskmgr-head .taskmgr-sub', root);
      if (sub) {
        const meta = run.meta || {};
        // v5.6.3：装配实际插件场景使用专属副标题；产品加工走原有分支
        // v5.6.21：客供条码追溯同样走专属副标题
        sub.textContent = buildSubtitle(meta, { append: true });
      }
      startElapsedTick();
    }
    refreshViewFilesPreservingBatches(run);
    updateStats(run.stats, run.total);
    requestDraw({ fullBg: true });
  }

  function onAppendFile(data) {
    if (!mounted) { buffer('append', data); return; }
    if (!root) return;
    const run = T.snapshot();
    if (!run) return;
    if (screenshotDownloaded) {
      screenshotDownloaded = false;
      lastDownloadedRunId = null;
      fixedResult = null;
      frozenView = null;
      startElapsedTick();
    }
    refreshViewFilesPreservingBatches(run);
    updateStats(run.stats, run.total);
    requestDraw({ fullBg: true });
  }

  // —— 工具：用当前 run 刷新 viewFiles，同时**保留**各文件的 batches 分批分隔条
  //    （否则每次 status 到来都会把已画出来的「✓ 第N批已导出」条重置掉）
  function refreshViewFilesPreservingBatches(run) {
    const next = buildViewFiles(run);
    const map = new Map();
    viewFiles.forEach(vf => { if (vf.fileId) map.set(vf.fileId, vf.batches || []); });
    next.forEach(vf => {
      if (vf.fileId && map.has(vf.fileId)) vf.batches = map.get(vf.fileId).slice();
      // v5.6.19：buildViewFiles 会把徽标按 f.state 重建，从而抹掉「第N批」字样；
      // 这里按已保留的分批记录把批次标记补回，保证文件级「✓ 已导出 第N批」不丢。
      const bs = Array.isArray(vf.batches) ? vf.batches : [];
      if (bs.length) {
        const lastSeq = bs[bs.length - 1] && bs[bs.length - 1].seq;
        const done = vf.badges.find(b => b.kind === 'fdone');
        if (done && lastSeq) done.text = '✓ 已导出 第' + lastSeq + '批';
      }
    });
    viewFiles = next;
  }

  function onFileStatus(data) {
    if (!mounted) return;
    if (!root) return;
    const run = T.snapshot();
    if (!run) return;
    // 文件状态变化（导出中/完成/失败）重绘徽标（增量：只重绘对应文件分组）
    refreshViewFilesPreservingBatches(run);
    updateStats(run.stats, run.total);
    if (data && data.fileId) markGroupDirty(data.fileId);
    else dirty = true;
    requestDraw({});
  }

  // v5.6.1：单批文件导出完成——追加一条分批分隔条
  // v5.6.5：记录 afterTaskId，渲染时把分隔条插到该批最后任务格所在行之后（不再一律堆在末尾）
  function onBatchDone(data) {
    if (!mounted) { buffer('batch', data); return; }
    if (!root || !data || !data.fileId) return;
    const vf = viewFiles.find(v => v.fileId === data.fileId);
    if (!vf) return;
    vf.batches = Array.isArray(vf.batches) ? vf.batches : [];
    // 去重：同 seq 不重复追加
    if (vf.batches.some(b => b.seq === data.seq)) return;
    vf.batches.push({
      seq: data.seq,
      fileName: data.fileName || '',
      rows: data.rows || 0,
      afterTaskId: data.afterTaskId != null ? data.afterTaskId : null,
      ts: Date.now()
    });
    // 更新徽标（导出中 → 已导出第N批）
    // v5.6.19 修复：第 1 批之后徽标已变成 fdone，原先只 find('fexport') 会落空，
    // 导致第 2 批起的「第N批」标记丢失。这里兼容复用，缺失时补建一个。
    let fb = vf.badges.find(b => b.kind === 'fexport' || b.kind === 'fdone');
    if (!fb) { fb = { kind: 'fdone', text: '' }; vf.badges.push(fb); }
    fb.kind = 'fdone';
    fb.text = '✓ 已导出' + (data.seq ? ' 第' + data.seq + '批' : '');
    // v5.6.5：分隔条按批次归位 → 本组及其后所有分组的 y 都会位移，必须整屏重绘
    dirty = true; dirtyGroups.clear();
    // 用户原本停在底部时继续跟随最新进度；用户已上翻查看时保持其位置，不强行拽回底部
    try {
      const wrap = canvasBg && canvasBg.parentElement;
      if (wrap && (wrap.scrollTop + wrap.clientHeight) >= (wrap.scrollHeight - 24)) followBottomOnce = true;
    } catch (_) {}
    requestDraw({ fullBg: true });
  }

  function onDone(data) {
    if (!mounted) { buffer('done', data); return; }
    if (!root) return;
    const { run, aborted, ok } = data || {};
    const sub = $('.taskmgr-head .taskmgr-sub', root);
    if (aborted) sub.textContent = '任务已中止';
    else if (run && run.stats && run.stats.failed === 0) sub.textContent = '✅ 全部完成';
    else sub.textContent = `⚠️ 完成，但有 ${run && run.stats ? run.stats.failed : 0} 个请求失败`;
    // 冻结当前视图快照：任务完成后外部可能释放 tasks 引用（清空/重置下一轮），
    // 冻结后弹窗和离屏截图仍使用最后一份完整快照，点阵不会被清空、滚动仍可查看。
    refreshViewFilesPreservingBatches(run || T.snapshot());
    frozenView = viewFiles.map(vf => ({
      fileId: vf.fileId,
      title: vf.title,
      badges: (vf.badges || []).map(b => ({ ...b })),
      subLabel: vf.subLabel,
      fileState: vf.fileState,
      tasks: (vf.tasks || []).map(t => ({ ...t })),
      batches: (vf.batches || []).map(b => ({ ...b })),
      _origF: vf._origF
    }));
    // 确保点阵区可滚动：任务结束后不要隐藏/折叠 canvas 容器
    const wrap = canvasBg && canvasBg.parentElement;
    if (wrap) { wrap.style.overflowY = 'auto'; wrap.style.display = ''; }
    requestDraw({ fullBg: true });
    // 注意：自动截图不在此处触发——需要等 content.js 收到 calb-mes-done 后调用 setRunResult()
    // 传入固化的 durationMs，再由 setRunResult 触发截图，保证截图里的耗时与日志/控制台一致。
  }
  function onError(data) {
    if (!mounted) { buffer('error', data); return; }
    onDone(data);
  }
  api.onPlan = onPlan; api.onStatus = onStatus;
  api.onAppendTasks = onAppendTasks; api.onAppendFile = onAppendFile;
  api.onFileStatus = onFileStatus; api.onBatchDone = onBatchDone;
  api.onDone = onDone; api.onError = onError;

  // 由 content.js 在收到 calb-mes-done 时调用，传入固化的 startedAt/finishedAt/durationMs/durationText，
  // 确保弹窗右上角和截图里的耗时与控制台汇总、日志 txt 完全一致。
  function setRunResult(result) {
    fixedResult = Object.assign({}, result || {});
    stopElapsedTick();
    updateElapsedDOM();
    if (root && mounted) requestDraw();
    // 此时固定耗时已到位，触发自动长截图（同 runId 只触发一次）
    // v5.6.18 P7：把截图绘制迁到 requestIdleCallback（2000ms 超时兜底），
    // 避免任务完成瞬间离屏 Canvas 绘制占用主线程导致浏览器短暂卡顿。
    // v5.6.18 U3：isScreenshotting 标志位防重复触发（含自动+手动连点）。
    if (!screenshotDownloaded && !result.aborted) {
      const run = T.snapshot();
      const runId = run && run.runId;
      if (run && lastDownloadedRunId !== runId) {
        screenshotDownloaded = true;
        lastDownloadedRunId = runId;
        // v5.6.19 修复：这里不能预先置 isScreenshotting —— 否则紧接着的
        // exportScreenshot(false) 会被自身重入保护拦住，自动长截图永不触发。
        // 标志统一交给 exportScreenshot 管理（进入即置位、finally 复位）。
        const doExport = function () { exportScreenshot(false); };
        // 先给 450ms 让最后一帧（含固化耗时文字）完成渲染
        setTimeout(function () {
          try {
            if (typeof window.requestIdleCallback === 'function') {
              window.requestIdleCallback(doExport, { timeout: 2000 });
            } else {
              doExport();
            }
          } catch (_) {
            doExport();
          }
        }, 450);
      }
    }
  }
  api.setRunResult = setRunResult;

  // ================================================================
  // 长截图导出：离屏 Canvas 合成整张弹窗图片
  // ================================================================
  // v5.6.18 U3：截图防重入——如果已有一次截图在进行，直接 return，避免用户连点"保存截图"
  // 或自动截图+手动点击同时触发导致的重复下载 / 多张图重叠。
  function exportScreenshot(manual) {
    // 重入保护：只要有一次截图正在进行（自动或手动），新的请求一律忽略，
    // 避免连点「保存截图」或「自动截图 + 手动截图」叠加导致重复下载 / 多张图重叠。
    // 注意：标志统一在这里管理，setRunResult 不得预先置位（否则自动截图会被自身拦住）。
    if (isScreenshotting) return Promise.resolve();
    isScreenshotting = true;
    return _doExportScreenshot(manual).finally(function () {
      isScreenshotting = false;
    });
  }
  function _doExportScreenshot(manual) {
    return new Promise(function (resolve, reject) {
    try {
      const run = T.snapshot();
      if (!run || !run.files || !run.files.length) {
        console.warn('[taskModal] 无任务数据，无法导出截图');
        // 必须结算 Promise：否则 finally 不执行、isScreenshotting 永久为 true，
        // 之后所有自动截图都会被重入保护拦掉。
        resolve();
        return;
      }
      // 渲染用的临时 vfs：优先使用冻结快照（onDone 后已冻结，含 batches 分隔条）；
      // 运行中手动点「保存截图」也必须保留分批条——buildViewFiles 会把 batches 清空为 []，
      // 所以用当前 viewFiles 浅拷贝（已由 onBatchDone 实时写入 batches）作为真值来源。
      let vfs;
      if (frozenView && frozenView.length) {
        vfs = frozenView.map(vf => ({
          fileId: vf.fileId,
          title: vf.title,
          badges: (vf.badges || []).map(b => ({ ...b })),
          subLabel: vf.subLabel,
          fileState: vf.fileState,
          tasks: (vf.tasks || []).map(t => ({ ...t })),
          batches: (vf.batches || []).map(b => ({ ...b })),
          _origF: vf._origF
        }));
      } else {
        // 运行中手动截图：不能用 buildViewFiles(run)——它会把 batches 清零丢失分批条。
        // 直接从当前 viewFiles 浅拷贝，保证截图所见即弹窗所见。
        vfs = (viewFiles || []).map(vf => ({
          fileId: vf.fileId,
          title: vf.title,
          badges: (vf.badges || []).map(b => ({ ...b })),
          subLabel: vf.subLabel,
          fileState: vf.fileState,
          tasks: (vf.tasks || []).map(t => ({ ...t })),
          batches: (vf.batches || []).map(b => ({ ...b })),
          _origF: vf._origF
        }));
        // 若当前 viewFiles 为空（极端时序：onPlan 尚未写入），回退到 buildViewFiles
        if (!vfs.length) vfs = buildViewFiles(run);
      }

      const W = 960; // v5.6.1：截图宽度收窄（与弹窗 620px 同比例放大约 1.55x）
      const PAD = 28;
      const HEAD_H = 96;
      const STATS_H = 110;
      const BAR_H = 28;
      const LEGEND_H = 56;
      const FOOT_H = 60;
      const GRP_HEAD_H = 34;
      const GRP_GAP = 10;
      const COLS = 25;                  // v5.6.1：每行 25 格，与弹窗一致
      // v5.6.19：点阵几何按与弹窗同一放大比例推导（弹窗 620px 参考点 cellSize=18 / gap=3），
      // 使截图里「点阵 / 卡片」占比与弹窗一致。此前 CELL 固定 18、未随比例放大，
      // 导致截图点阵只占卡片约 63% 宽（弹窗约 95%），肉眼即与弹窗不一致。
      const SHOT_SCALE = W / 620;
      const CGAP = Math.max(3, Math.round(3 * SHOT_SCALE));
      const CW = W - PAD * 2;
      let CELL = Math.max(9, Math.round(18 * SHOT_SCALE));
      {
        const inner = CW - 40;          // 卡片内点阵可用宽度（左右各留 20，与 card.x + 20 对齐）
        if (COLS * CELL + (COLS - 1) * CGAP > inner) {
          CELL = Math.max(9, Math.floor((inner - (COLS - 1) * CGAP) / COLS));
        }
      }

      // 计算总高（含分批分隔条；v5.6.5 分隔条按批次归位，行/条交替占位，总高不变）
      let bodyH = 20;
      vfs.forEach(vf => {
        const slots = computeGroupSlots(vf.tasks || [], vf.batches || [], COLS, GRP_HEAD_H, CELL + CGAP, BATCH_BAR_H);
        vf._slots = slots;   // 复用同一份落位结果绘制正文，避免两次计算不一致
        bodyH += GRP_HEAD_H + slots.bodyH + GRP_GAP;
      });
      bodyH += 20;

      const totalH = PAD + HEAD_H + STATS_H + BAR_H + bodyH + LEGEND_H + FOOT_H + PAD;

      const off = document.createElement('canvas');
      off.width = W;
      off.height = totalH;
      const oc = off.getContext('2d');

      // 背景（白 + 圆角卡片外的紫色底色）
      oc.fillStyle = 'rgba(99,102,241,0.08)';
      oc.fillRect(0, 0, W, totalH);

      // 卡片
      const card = { x: PAD, y: PAD, w: W - PAD * 2, h: totalH - PAD * 2 };
      // 阴影
      oc.fillStyle = 'rgba(79,70,229,0.18)';
      roundRect(oc, card.x + 2, card.y + 6, card.w, card.h, 22); oc.fill();
      oc.fillStyle = '#ffffff';
      roundRect(oc, card.x, card.y, card.w, card.h, 22); oc.fill();

      // 头部紫色渐变
      const hg = oc.createLinearGradient(card.x, card.y, card.x + card.w, card.y);
      hg.addColorStop(0, '#6366f1'); hg.addColorStop(1, '#8b5cf6');
      oc.fillStyle = hg;
      roundRect(oc, card.x, card.y, card.w, HEAD_H, 22); oc.fill();
      // 遮掉下圆角
      oc.fillRect(card.x, card.y + HEAD_H - 22, card.w, 22);

      oc.fillStyle = '#fff';
      oc.font = 'bold 22px -apple-system,"PingFang SC","Microsoft YaHei",sans-serif';
      oc.textBaseline = 'top';
      oc.textAlign = 'left';
      oc.fillText('📊 任务进度详情', card.x + 24, card.y + 22);

      // sub 信息（v5.6.3：装配实际插件显示专属副标题；v5.6.21：客供条码追溯也走专属）
      const m = run.meta || {};
      const modeLine = buildSubtitle(m, { singleLine: true });
      let subTxt;
      if (run.result === 'aborted') subTxt = '任务已中止';
      else if (run.stats.failed === 0) subTxt = '✅ 全部完成';
      else subTxt = `⚠️ 完成，但有 ${run.stats.failed} 个请求失败`;
      const infoTxt = `${modeLine} · ${subTxt}`;
      oc.font = '13px -apple-system,"PingFang SC","Microsoft YaHei",sans-serif';
      oc.globalAlpha = 0.92;
      oc.fillText(infoTxt, card.x + 24, card.y + 58);
      oc.globalAlpha = 1;

      // 时间戳 + 耗时（三处一致：运行中显示"已运行 Xs"，完成后用 fixedResult 固化值）
      const pad = n => String(n).padStart(2, '0');
      let tsStr;
      if (fixedResult && fixedResult.durationMs != null) {
        const sa = fixedResult.startedAt || run.startedAt || m.plannedAt;
        const st = sa ? new Date(sa) : new Date();
        const durText = fixedResult.durationText || formatDur(fixedResult.durationMs);
        tsStr = `${st.getFullYear()}-${pad(st.getMonth()+1)}-${pad(st.getDate())} ${pad(st.getHours())}:${pad(st.getMinutes())}:${pad(st.getSeconds())} · 耗时 ${durText}`;
      } else {
        const startedAt = run.startedAt || m.plannedAt;
        if (startedAt) {
          const elapsed = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
          const st = new Date(startedAt);
          tsStr = `${st.getFullYear()}-${pad(st.getMonth()+1)}-${pad(st.getDate())} ${pad(st.getHours())}:${pad(st.getMinutes())}:${pad(st.getSeconds())} · 已运行 ${elapsed}s`;
        } else {
          tsStr = '等待开始…';
        }
      }
      oc.textAlign = 'right';
      oc.fillText(tsStr, card.x + card.w - 24, card.y + 58);
      oc.textAlign = 'left';

      // 四统计卡
      const stats = run.stats;
      const statY = card.y + HEAD_H + 18;
      const statW = (card.w - 24 * 2 - 12 * 3) / 4;
      const statH = 72;
      const stats_data = [
        { v: run.total, l: '总请求', color: '#1e293b' },
        { v: stats.success, l: '成功', color: '#10b981' },
        { v: stats.failed, l: '失败', color: '#ef4444' },
        { v: stats.pending + stats.skipped, l: '跳过/未开始', color: '#94a3b8' },
      ];
      stats_data.forEach((d, i) => {
        const sx = card.x + 24 + i * (statW + 12);
        oc.fillStyle = '#ffffff';
        oc.strokeStyle = '#e2e8f0';
        oc.lineWidth = 1;
        roundRect(oc, sx, statY, statW, statH, 12); oc.fill(); oc.stroke();
        oc.fillStyle = d.color;
        oc.font = 'bold 28px -apple-system,"PingFang SC","Microsoft YaHei",sans-serif';
        oc.textAlign = 'center'; oc.textBaseline = 'middle';
        oc.fillText(String(d.v), sx + statW / 2, statY + 30);
        oc.fillStyle = '#64748b';
        oc.font = '12px -apple-system,"PingFang SC","Microsoft YaHei",sans-serif';
        oc.fillText(d.l, sx + statW / 2, statY + 56);
      });
      oc.textAlign = 'left'; oc.textBaseline = 'top';

      // 进度条
      const barY = statY + statH + 14;
      const barH = 12;
      oc.fillStyle = '#eef2ff';
      roundRect(oc, card.x + 24, barY, card.w - 48, barH, 99); oc.fill();
      const pct = Math.min(100, stats.pct || 0);
      const bg = oc.createLinearGradient(card.x + 24, 0, card.x + card.w - 24, 0);
      bg.addColorStop(0, '#6366f1'); bg.addColorStop(0.6, '#8b5cf6'); bg.addColorStop(1, '#ec4899');
      oc.fillStyle = bg;
      roundRect(oc, card.x + 24, barY, (card.w - 48) * pct / 100, barH, 99); oc.fill();
      oc.fillStyle = '#475569';
      oc.font = 'bold 12px -apple-system,"PingFang SC","Microsoft YaHei",sans-serif';
      oc.textAlign = 'right';
      oc.fillText(pct + '%', card.x + card.w - 24, barY + barH + 6);
      oc.textAlign = 'left';

      // 分组点阵（body）
      const bodyStartY = barY + barH + 30;
      let cy = bodyStartY;
      vfs.forEach(vf => {
        // v5.6.4：与弹窗静态层统一口径——分组统计一律以 vf.tasks 为准。
        // 此前优先读 vf._origF.tasks（buildViewFiles 时的原对象引用），而本函数由
        // setRunResult 延迟 450ms 触发，期间 _origF 指向的 run 可能已被重置/复用，
        // 会读到已清空或停留在 pending 的旧状态，导致合成长截图的分组统计(okCnt/total)
        // 与点阵颜色错误。与 v5.6.3 静态层的修复保持一致。
        const ftasks = Array.isArray(vf.tasks) ? vf.tasks : [];
        const okCnt = ftasks.filter(t => t.state === 'success').length;
        const errCnt = ftasks.filter(t => t.state === 'failed').length;
        const runningCnt = ftasks.filter(t => t.state === 'running' || t.state === 'retry').length;
        let dotColor = '#cbd5e1';
        if (errCnt) dotColor = '#ef4444';
        else if (runningCnt) dotColor = '#f59e0b';
        else if (ftasks.length && okCnt === ftasks.length) dotColor = '#10b981';

        // 圆点
        oc.fillStyle = dotColor;
        roundRect(oc, card.x + 20, cy + 10, 10, 10, 3); oc.fill();

        // 标题
        oc.fillStyle = '#334155';
        oc.font = 'bold 14px -apple-system,"PingFang SC","Microsoft YaHei",sans-serif';
        oc.textBaseline = 'middle';
        let titleX = card.x + 38;
        oc.fillText(vf.title, titleX, cy + 15);
        titleX += oc.measureText(vf.title).width + 6;
        // 徽标（文件状态 / 虚拟 / 型号）
        if (Array.isArray(vf.badges) && vf.badges.length) {
          const badgeH = 16;
          oc.font = 'bold 11px -apple-system,"PingFang SC","Microsoft YaHei",sans-serif';
          oc.textBaseline = 'middle';
          vf.badges.forEach(b => {
            const tw = oc.measureText(b.text).width;
            const bw = Math.max(22, tw + 10);
            if (titleX + bw > card.x + card.w - 80) return;
            let bgC = '#f1f5f9', fgC = '#64748b';
            if (b.kind === 'virtual') { bgC = '#ede9fe'; fgC = '#7c3aed'; }
            else if (b.kind === 'model') { bgC = '#dbeafe'; fgC = '#2563eb'; }
            else if (b.kind === 'fexport') { bgC = '#fef3c7'; fgC = '#d97706'; }
            else if (b.kind === 'fdone') { bgC = '#d1fae5'; fgC = '#059669'; }
            else if (b.kind === 'ffail') { bgC = '#fee2e2'; fgC = '#dc2626'; }
            else if (b.kind === 'fskip') { bgC = '#f1f5f9'; fgC = '#94a3b8'; }
            else if (b.kind === 'more') { bgC = '#f1f5f9'; fgC = '#64748b'; }
            oc.fillStyle = bgC;
            roundRect(oc, titleX, cy + 7, bw, badgeH, 4); oc.fill();
            oc.fillStyle = fgC;
            oc.fillText(b.text, titleX + 5, cy + 15);
            titleX += bw + 5;
          });
        }
        if (vf.subLabel) {
          oc.fillStyle = '#94a3b8';
          oc.font = '12px -apple-system,"PingFang SC","Microsoft YaHei",sans-serif';
          oc.fillText(vf.subLabel, titleX, cy + 15);
        }
        // 右侧统计
        oc.fillStyle = '#64748b';
        oc.font = '12px -apple-system,"PingFang SC","Microsoft YaHei",sans-serif';
        oc.textAlign = 'right';
        let statStr = `${okCnt}/${ftasks.length}`;
        if (errCnt) statStr += ` · ${errCnt} 失败`;
        oc.fillText(statStr, card.x + card.w - 24, cy + 15);
        oc.textAlign = 'left'; oc.textBaseline = 'top';

        // 分组正文（v5.6.5：点阵与分批分隔条行/条交替；rowTops/barRects 均相对分组顶部，
        // 其原点已含分组头高度，故这里用 grpTop 作基准，不能再额外加一次 GRP_HEAD_H）
        const grpTop = cy;
        const slots = vf._slots || computeGroupSlots(ftasks, Array.isArray(vf.batches) ? vf.batches : [], COLS, GRP_HEAD_H, CELL + CGAP, BATCH_BAR_H);
        const barRects = slots.barRects || [];
        const drawBar = (b, by) => {
          roundRect(oc, card.x + 20, by + 4, card.w - 44, BATCH_BAR_H - 6, 6);
          oc.fillStyle = 'rgba(16,185,129,0.10)'; oc.fill();
          oc.strokeStyle = 'rgba(16,185,129,0.40)'; oc.lineWidth = 1; oc.stroke();
          oc.fillStyle = '#065f46';
          oc.font = '600 12px -apple-system,"PingFang SC","Microsoft YaHei",sans-serif';
          oc.textBaseline = 'middle';
          oc.fillText(batchLabel(b), card.x + 30, by + BATCH_BAR_H / 2 + 2);
          oc.textBaseline = 'top';
        };
        // v5.6.27：按 logicRows 分段绘制点阵（折断换行后每个物理行只覆盖列段 [cStart,cEnd]）
        let bi = 0;
        const sLogicRows = Array.isArray(slots.logicRows) ? slots.logicRows : null;
        const drawRowsForSlots = (segments, rowCount) => {
          for (let pr = 0; pr < rowCount; pr++) {
            let seg;
            if (segments && segments[pr]) {
              seg = segments[pr];
            } else {
              // 兜底：旧逻辑（整行）——v5.6.33 补上 iStart=iEnd（段首/段尾任务下标）
              seg = { lr: pr, cStart: 0, cEnd: COLS - 1, iStart: pr * COLS, iEnd: (pr + 1) * COLS - 1 };
            }
            const rowTop = grpTop + slots.rowTops[pr];
            for (let c = seg.cStart; c <= seg.cEnd; c++) {
              // v5.6.33 FIX：用 seg.iStart + (c-cStart) 算任务下标
              const i = seg.iStart + (c - seg.cStart);
              if (i >= ftasks.length || i < 0) break;
              drawCellExport(oc, card.x + 20 + c * (CELL + CGAP), rowTop, CELL, ftasks[i]);
            }
            const rowEnd = slots.rowTops[pr] + (CELL + CGAP);
            while (bi < barRects.length && barRects[bi].y <= rowEnd + 1) {
              const br = barRects[bi++];
              drawBar(br.batch, grpTop + br.y);
            }
          }
        };
        drawRowsForSlots(sLogicRows, slots.rowTops.length);
        // 剩余分隔条（无 afterTaskId 的兜底批次）排在点阵末尾
        while (bi < barRects.length) {
          const br = barRects[bi++];
          drawBar(br.batch, grpTop + br.y);
        }
        cy = grpTop + GRP_HEAD_H + slots.bodyH;
        cy += GRP_GAP;
      });

      // 图例
      const lgY = cy + 12;
      const legends = [
        { c: '#e2e8f0', t: '未开始' },
        { c: '#f59e0b', t: '进行中' },
        { c: 'lg-retry', t: '重试' },
        { c: '#10b981', t: '成功' },
        { c: '#ef4444', t: '失败' },
        { c: 'skip', t: '跳过' },
      ];
      let lx = card.x + 24;
      oc.font = '12px -apple-system,"PingFang SC","Microsoft YaHei",sans-serif';
      oc.textBaseline = 'middle';
      legends.forEach(lg => {
        if (lg.c === 'lg-retry') {
          const g = oc.createLinearGradient(lx, lgY, lx + 14, lgY + 14);
          g.addColorStop(0, '#fb923c'); g.addColorStop(1, '#ef4444');
          oc.fillStyle = g;
        } else if (lg.c === 'skip') {
          oc.fillStyle = '#f8fafc';
        } else {
          oc.fillStyle = lg.c;
        }
        roundRect(oc, lx, lgY, 14, 14, 3); oc.fill();
        if (lg.c === 'skip') {
          oc.save();
          oc.beginPath(); roundRect(oc, lx, lgY, 14, 14, 3); oc.clip();
          oc.strokeStyle = '#cbd5e1'; oc.lineWidth = 1;
          for (let i = -14; i < 28; i += 4) {
            oc.beginPath(); oc.moveTo(lx + i, lgY); oc.lineTo(lx + i + 14, lgY + 14); oc.stroke();
          }
          oc.restore();
          oc.strokeStyle = '#cbd5e1'; oc.lineWidth = 0.8; roundRect(oc, lx, lgY, 14, 14, 3); oc.stroke();
        }
        oc.fillStyle = '#475569';
        oc.fillText(lg.t, lx + 20, lgY + 7);
        lx += 20 + oc.measureText(lg.t).width + 18;
      });
      oc.textBaseline = 'top';

      // footer 水印
      const ftY = card.y + card.h - FOOT_H;
      oc.strokeStyle = '#f1f5f9'; oc.lineWidth = 1;
      oc.beginPath(); oc.moveTo(card.x + 24, ftY); oc.lineTo(card.x + card.w - 24, ftY); oc.stroke();
      oc.fillStyle = '#94a3b8';
      oc.font = '11px -apple-system,"PingFang SC","Microsoft YaHei",sans-serif';
      oc.textAlign = 'left';
      oc.fillText('CALB MES 数据导出助手 · 任务进度截图', card.x + 24, ftY + 18);
      oc.textAlign = 'right';
      oc.fillText(manual ? '手动保存' : '任务完成自动导出', card.x + card.w - 24, ftY + 18);

      // 导出
      const now4file = new Date();
      const pad2 = n => String(n).padStart(2, '0');
      const fileStamp = `${now4file.getFullYear()}${pad2(now4file.getMonth()+1)}${pad2(now4file.getDate())}_${pad2(now4file.getHours())}${pad2(now4file.getMinutes())}${pad2(now4file.getSeconds())}`;
      try {
        off.toBlob((blob) => {
          if (!blob) return;
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url; a.download = `任务进度_${fileStamp}.png`;
          document.body.appendChild(a); a.click(); a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 2000);
        }, 'image/png');
      } catch (e) {
        console.warn('[taskModal] toBlob 导出失败，改用 dataURL：', e);
        const url = off.toDataURL('image/png');
        const a = document.createElement('a');
        a.href = url; a.download = `任务进度_${fileStamp}.png`;
        document.body.appendChild(a); a.click(); a.remove();
      }
    } catch (e) {
      console.error('[taskModal] 截图导出失败：', e);
      reject(e);
      return;
    }
    resolve();
    });
  }
  api.exportScreenshot = exportScreenshot;

  function drawCellExport(oc, x, y, cs, t) {
    if (!isFinite(x) || !isFinite(y) || !isFinite(cs) || cs <= 0 || !t) return;
    const state = t.state || 'pending';
    switch (state) {
      case 'pending':
        oc.fillStyle = '#e2e8f0'; oc.strokeStyle = '#cbd5e1'; oc.lineWidth = 1;
        roundRect(oc, x, y, cs, cs, 3); oc.fill(); oc.stroke(); break;
      case 'running': {
        const g = oc.createLinearGradient(x, y, x + cs, y + cs);
        g.addColorStop(0, '#fde68a'); g.addColorStop(1, '#f59e0b');
        oc.fillStyle = g; roundRect(oc, x, y, cs, cs, 3); oc.fill();
        oc.strokeStyle = '#f59e0b'; oc.lineWidth = 1; oc.stroke(); break;
      }
      case 'retry': {
        const g = oc.createLinearGradient(x, y, x + cs, y + cs);
        g.addColorStop(0, '#fb923c'); g.addColorStop(1, '#ef4444');
        oc.fillStyle = g; roundRect(oc, x, y, cs, cs, 3); oc.fill();
        oc.strokeStyle = '#ef4444'; oc.lineWidth = 1; oc.stroke(); break;
      }
      case 'success': {
        const g = oc.createLinearGradient(x, y, x + cs, y + cs);
        g.addColorStop(0, '#34d399'); g.addColorStop(1, '#10b981');
        oc.fillStyle = g; roundRect(oc, x, y, cs, cs, 3); oc.fill();
        if (t.retries && t.retries > 0) {
          oc.strokeStyle = '#fb923c'; oc.lineWidth = 2;
          roundRect(oc, x - 1, y - 1, cs + 2, cs + 2, 4); oc.stroke();
        }
        break;
      }
      case 'failed': {
        const g = oc.createLinearGradient(x, y, x + cs, y + cs);
        g.addColorStop(0, '#f87171'); g.addColorStop(1, '#ef4444');
        oc.fillStyle = g; roundRect(oc, x, y, cs, cs, 3); oc.fill();
        oc.strokeStyle = '#b91c1c'; oc.lineWidth = 1; oc.stroke(); break;
      }
      case 'skipped': {
        oc.fillStyle = '#f8fafc';
        roundRect(oc, x, y, cs, cs, 3); oc.fill();
        oc.save();
        oc.beginPath(); roundRect(oc, x, y, cs, cs, 3); oc.clip();
        oc.strokeStyle = '#cbd5e1'; oc.lineWidth = 1;
        for (let i = -cs; i < cs * 2; i += 4) {
          oc.beginPath(); oc.moveTo(x + i, y); oc.lineTo(x + i + cs, y + cs); oc.stroke();
        }
        oc.restore();
        oc.strokeStyle = '#cbd5e1'; oc.lineWidth = 0.8; roundRect(oc, x, y, cs, cs, 3); oc.stroke(); break;
      }
    }
  }

  // ================================================================
  // 初始化
  // ================================================================
  function init() {
    waitShadow((s) => {
      shadow = s;
      try {
        if (typeof window.CALB_MES_TASK_INSTALL_STYLE === 'function') {
          window.CALB_MES_TASK_INSTALL_STYLE(s);
        }
      } catch (_) {}
      mountBtn();
      buildModal();
      resetView();
      // Esc 关闭
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && root && root.style.display !== 'none') {
          e.stopPropagation();
          hide();
        }
      }, true);
      mounted = true;
      replayBuf();
    });
  }

  init();
})();
