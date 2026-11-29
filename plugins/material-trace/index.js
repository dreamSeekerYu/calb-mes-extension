/* ================================================================
 * plugins/material-trace/index.js — 「客供条码追溯」查询项目插件
 *
 * 功能：按原材料条码 / 客供件条码 / 产品条码 反向追溯父件信息
 *   - 接口：POST /calb/material/lot/rel/rawMaterialQuery
 *     表单字段（三选一互斥）：
 *       · materialLotCode   — 原材料条码（分片=1，默认 2 路保守并发）
 *       · kMaterialLotCode  — 客供件条码（分片=1，默认 4 路放宽并发，精确查询返回快）
 *       · parentMaterialLotCode + parentTraceLevel=PACK
 *                           — 产品条码（分片=20，逗号拼接，严格串行=1 路，pagesize=10000）
 *   - UI：三个多行文本框互斥（输入一个自动清空另外两个），实时显示总条数/去重后条数/请求次数
 *   - 分片：固定 1（每行一个条码，一个条码一个请求 → 点阵一格）
 *   - 并发：默认 6 路；读取配置页「强制单路串行」开关（FORCE_SINGLE_SERIAL）
 *   - 结果：11 列 Excel（按 Excel 表头与返回字段精确匹配），合并导出一份 xlsx
 *   - 进度：复用内核点阵弹窗 Canvas + 自动长截图 + 保存截图 + 运行日志
 * ================================================================ */
(function () {
    'use strict';
    if (window.__CALB_PLUGIN_MATERIAL_TRACE_LOADED__) return;
    window.__CALB_PLUGIN_MATERIAL_TRACE_LOADED__ = true;

    const PLUGIN_ID = 'material-trace';

    function absUrl(p) {
        try { return chrome.runtime.getURL(p); } catch (_) { return p; }
    }

    // 主世界模块清单：复用内核基础模块 + 本插件专属 api/columns/runner
    const MAIN_WORLD_MODULES = [
        'console-hook.js',
        'shared/scheduler.js',
        'shared/endpoint-gate.js',
        'shared/queue.js',
        'shared/xlsx-bridge.js',
        'config/base.js',
        'config/runtime.js',
        'core/utils.js',
        'core/taskOp.js',
        'plugins/material-trace/core/api.js',
        'plugins/material-trace/core/columns.js',
        'plugins/material-trace/core/runner.js',
    ].map(absUrl);

    // ===== Shadow DOM 内样式（class 前缀 mt-）=====
    const STYLE = `
    .mt-wrap { flex:1 1 auto; min-height:0; display:flex; flex-direction:column;
      font-family:inherit; animation:mt-fade .3s ease both; overflow:hidden; }
    .mt-body { flex:1 1 auto; min-height:0; padding:12px 16px 4px; overflow-y:auto; overflow-x:hidden; }
    .mt-ft { flex:0 0 auto; padding:10px 16px 12px; background:#fff;
      border-top:1px solid #f1edff; box-shadow:0 -2px 6px rgba(109,94,252,.05); }
    .mt-ft .mt-progress-wrap { margin-top:8px; }
    @keyframes mt-fade { from{opacity:0;transform:translateY(6px);} to{opacity:1;transform:none;} }

    .mt-banner{display:flex;align-items:center;gap:10px;padding:10px 12px;border-radius:10px;
      background:linear-gradient(135deg,#eef2ff 0%,#faf5ff 100%);margin-bottom:12px;}
    .mt-banner .mt-ico{font-size:22px;line-height:1;}
    .mt-banner b{font-size:14px;color:#4338ca;}

    .mt-section{background:#fff;border:1px solid #eef2f7;border-radius:12px;padding:12px 14px;margin-bottom:12px;}
    .mt-label{display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;font-size:13px;color:#334155;}
    .mt-label span:first-child{font-weight:600;}
    .mt-tip{font-size:12px;color:#94a3b8;font-weight:400;}

    .mt-textarea-wrap{position:relative;}
    .mt-textarea{width:100%;min-height:110px;box-sizing:border-box;padding:10px 12px;
      border:1.5px solid #e2e8f0;border-radius:10px;resize:vertical;font-family:inherit;font-size:13px;
      line-height:1.6;color:#0f172a;background:#f8fafc;outline:none;transition:border-color .2s, background .2s;}
    .mt-textarea:focus{border-color:#6d5efc;background:#fff;}
    .mt-textarea[disabled]{background:#f1f5f9;color:#94a3b8;cursor:not-allowed;}
    .mt-textarea::placeholder{color:#94a3b8;}

    .mt-info-row{display:flex;align-items:center;justify-content:space-between;margin-top:8px;}
    .mt-count{font-size:12px;color:#64748b;display:flex;align-items:center;gap:10px;}
    .mt-count b{color:#6d5efc;font-size:14px;font-weight:700;margin:0 2px;}
    .mt-sep{color:#cbd5e1;margin:0 2px;}
    .mt-chip{display:inline-block;padding:2px 8px;border-radius:999px;background:#eef2ff;color:#6d5efc;font-size:12px;}
    .mt-clear{border:none;background:#f1f5f9;color:#64748b;font-size:12px;border-radius:8px;
      padding:5px 10px;cursor:pointer;transition:background .2s;}
    .mt-clear:hover{background:#e2e8f0;color:#334155;}

    .mt-mutex-tip{margin-top:8px;padding:6px 10px;border-radius:8px;background:#fffbeb;
      color:#92400e;font-size:12px;border:1px solid #fde68a;}
    .mt-mutex-tip.hidden{display:none;}

    .mt-btn-run{width:100%;padding:10px 16px;border:none;border-radius:10px;background:linear-gradient(135deg,#6d5efc,#8b5cf6);
      color:#fff;font-size:14px;font-weight:600;cursor:pointer;transition:transform .1s,box-shadow .2s,opacity .2s;
      box-shadow:0 4px 12px rgba(109,94,252,.25);}
    .mt-btn-run:hover:not(:disabled){transform:translateY(-1px);box-shadow:0 6px 16px rgba(109,94,252,.35);}
    .mt-btn-run:active:not(:disabled){transform:translateY(0);}
    .mt-btn-run:disabled{opacity:.55;cursor:not-allowed;box-shadow:none;}

    .mt-disabled-reason{margin-top:6px;font-size:12px;color:#94a3b8;display:none;}
    .mt-disabled-reason.show{display:block;}

    .mt-progress-wrap{display:none;}
    .mt-progress-wrap.show{display:block;}
    .mt-progress-bar{height:6px;background:#eef2ff;border-radius:999px;overflow:hidden;}
    .mt-progress-inner{height:100%;background:linear-gradient(90deg,#6d5efc,#ec4899);width:0%;
      border-radius:999px;transition:width .25s ease;}
    .mt-progress-text{margin-top:6px;font-size:12px;color:#64748b;}

    .mt-status{margin-top:8px;font-size:12px;line-height:1.6;color:#64748b;min-height:18px;word-break:break-all;}
    .mt-status.ok{color:#10b981;}
    .mt-status.err{color:#ef4444;}
    .mt-status.warn{color:#f59e0b;}
    `;

    function $(root, id) { return root.querySelector('#' + id); }

    function parseCodes(text) {
        // v5.6.26 FIX：工具函数自身去重。多行输入粘贴重复条码时，UI展示/分片估算/点阵/请求队列/结果比对
        // 必须全部基于去重后的数据，避免"显示N条但只请求M条"的错位。
        const raw = (text || '').split(/[\r\n]+/).map(function (s) { return s.trim(); }).filter(Boolean);
        const seen = new Set();
        const out = [];
        raw.forEach(function (c) { if (!seen.has(c)) { seen.add(c); out.push(c); } });
        return out;
    }

    function renderBody(root) {
        root.innerHTML = '';
        const style = document.createElement('style');
        style.textContent = STYLE;
        root.appendChild(style);

        const wrap = document.createElement('div');
        wrap.className = 'mt-wrap';
        wrap.innerHTML = `
          <div class="mt-body">
            <div class="mt-banner">
              <span class="mt-ico">🔗</span>
              <div><b>客供条码追溯</b></div>
            </div>

            <div class="mt-section">
              <div class="mt-label">
                <span>原材料条码</span>
                <span class="mt-tip">每行一条；输入时会自动清空另外两个文本框</span>
              </div>
              <div class="mt-textarea-wrap">
                <textarea id="mt-material" class="mt-textarea"
                  placeholder="请粘贴原材料条码，每行一条&#10;示例：&#10;10070891-01000876260608SB0026005"></textarea>
              </div>
              <div class="mt-info-row">
                <div class="mt-count">
                  <span>总条数 <b id="mt-material-total">0</b></span>
                  <span class="mt-sep">|</span>
                  <span>去重后 <b id="mt-material-num">0</b> 条</span>
                  <span class="mt-chip" id="mt-material-chunk">0 次请求</span>
                </div>
                <button type="button" class="mt-clear" id="mt-material-clear">清空</button>
              </div>
            </div>

            <div class="mt-section">
              <div class="mt-label">
                <span>客供件条码</span>
                <span class="mt-tip">每行一条；输入时会自动清空另外两个文本框</span>
              </div>
              <div class="mt-textarea-wrap">
                <textarea id="mt-kmaterial" class="mt-textarea"
                  placeholder="请粘贴客供件条码，每行一条&#10;示例：&#10;000010070891-0100087626070202109"></textarea>
              </div>
              <div class="mt-info-row">
                <div class="mt-count">
                  <span>总条数 <b id="mt-kmaterial-total">0</b></span>
                  <span class="mt-sep">|</span>
                  <span>去重后 <b id="mt-kmaterial-num">0</b> 条</span>
                  <span class="mt-chip" id="mt-kmaterial-chunk">0 次请求</span>
                </div>
                <button type="button" class="mt-clear" id="mt-kmaterial-clear">清空</button>
              </div>
            </div>

            <div class="mt-section">
              <div class="mt-label">
                <span>产品条码</span>
                <span class="mt-tip">每行一条；不携带物料编码时每20条一个请求串行，携带物料编码时每300条一组串行</span>
              </div>
              <div class="mt-textarea-wrap">
                <textarea id="mt-parent" class="mt-textarea"
                  placeholder="请粘贴产品条码（parentMaterialLotCode），每行一条&#10;不携带物料编码：每20条拼成一个逗号分隔的请求，串行发送&#10;携带物料编码：每300条拼成一个逗号分隔的请求，逐物料编码串行发送"></textarea>
              </div>
              <div class="mt-info-row">
                <div class="mt-count">
                  <span>总条数 <b id="mt-parent-total">0</b></span>
                  <span class="mt-sep">|</span>
                  <span>去重后 <b id="mt-parent-num">0</b> 条</span>
                  <span class="mt-chip" id="mt-parent-chunk">0 次请求</span>
                </div>
                <button type="button" class="mt-clear" id="mt-parent-clear">清空</button>
              </div>
            </div>

            <div class="mt-section">
              <div class="mt-label">
                <span>物料编码</span>
                <span class="mt-tip">每行一条；作为产品条码查询的副条件，可留空（单独按产品条码查询）</span>
              </div>
              <div class="mt-textarea-wrap">
                <textarea id="mt-materialcode" class="mt-textarea"
                  placeholder="请粘贴物料编码（materialCode），每行一条&#10;填写后将作为副条件，每次请求携带一个物料编码 + 300条产品条码"></textarea>
              </div>
              <div class="mt-info-row">
                <div class="mt-count">
                  <span>总条数 <b id="mt-materialcode-total">0</b></span>
                  <span class="mt-sep">|</span>
                  <span>去重后 <b id="mt-materialcode-num">0</b> 条</span>
                  <span class="mt-chip" id="mt-materialcode-chunk">0 次请求</span>
                </div>
                <button type="button" class="mt-clear" id="mt-materialcode-clear">清空</button>
              </div>
              <div id="mt-mutex-tip" class="mt-mutex-tip hidden">
                💡 提示：原材料条码、客供件条码、产品条码三者互斥，同时输入会以最后一次输入所在的文本框为准；物料编码仅作为产品条码的副条件，可与产品条码同时输入。
              </div>
            </div>
          </div><!-- /mt-body -->

          <div class="mt-ft">
            <button id="mt-btn-run" class="mt-btn-run" disabled>🚀 开始查询</button>
            <div id="mt-disabled-reason" class="mt-disabled-reason"></div>
            <div id="mt-progress-wrap" class="mt-progress-wrap">
              <div class="mt-progress-bar"><div id="mt-progress-inner" class="mt-progress-inner"></div></div>
              <div id="mt-progress-text" class="mt-progress-text">准备中…</div>
            </div>
            <div id="mt-status" class="mt-status">请输入原材料条码 / 客供件条码 / 产品条码中的一种后点击开始查询（原材料/客供件：每行一条，默认 6 路并发；产品条码：每20条一组串行）。</div>
          </div>
        `;
        root.appendChild(wrap);

        const state = { running: false };

        const materialEl = $(root, 'mt-material');
        const kmaterialEl = $(root, 'mt-kmaterial');
        const parentEl = $(root, 'mt-parent');
        const materialcodeEl = $(root, 'mt-materialcode');
        const materialTotal = $(root, 'mt-material-total');
        const materialNum = $(root, 'mt-material-num');
        const kmaterialTotal = $(root, 'mt-kmaterial-total');
        const kmaterialNum = $(root, 'mt-kmaterial-num');
        const parentTotal = $(root, 'mt-parent-total');
        const parentNum = $(root, 'mt-parent-num');
        const materialcodeTotal = $(root, 'mt-materialcode-total');
        const materialcodeNum = $(root, 'mt-materialcode-num');
        const materialChunk = $(root, 'mt-material-chunk');
        const kmaterialChunk = $(root, 'mt-kmaterial-chunk');
        const parentChunk = $(root, 'mt-parent-chunk');
        const materialcodeChunk = $(root, 'mt-materialcode-chunk');
        const materialClear = $(root, 'mt-material-clear');
        const kmaterialClear = $(root, 'mt-kmaterial-clear');
        const parentClear = $(root, 'mt-parent-clear');
        const materialcodeClear = $(root, 'mt-materialcode-clear');
        const mutexTip = $(root, 'mt-mutex-tip');
        const runBtn = $(root, 'mt-btn-run');
        const reasonEl = $(root, 'mt-disabled-reason');
        const progressWrap = $(root, 'mt-progress-wrap');
        const progressInner = $(root, 'mt-progress-inner');
        const progressText = $(root, 'mt-progress-text');
        const statusEl = $(root, 'mt-status');

        // 当前激活的输入框：'material' | 'kMaterial' | 'parent'；用于 run 时决定字段类型
        let activeField = null;

        const PARENT_CHUNK_SIZE_DEFAULT = 20; // 不带物料编码时：产品条码每片20条
        const PARENT_CHUNK_SIZE_WITH_MATCODE = 300; // 携带物料编码时：产品条码每片300条

        function setStatus(kind, msg) {
            statusEl.className = 'mt-status ' + (kind || '');
            statusEl.textContent = msg || '';
        }
        function setProgress(pct, text) {
            progressWrap.classList.add('show');
            progressInner.style.width = Math.max(0, Math.min(100, pct)) + '%';
            progressText.textContent = text || '';
        }

        function parseAndCount(textarea) {
            // v5.6.26：切分两步——先 raw（仅去空、保留重复）用于"总条数"展示；再 uniq 去重用于实际请求与点阵
            // 这样 UI 能告诉用户"你输入了 N 条，其中 M 条重复，实际只请求 K 条"，请求队列/结果比对完全走 uniq。
            const raw = (textarea.value || '').split(/[\r\n]+/).map(function (s) { return s.trim(); }).filter(Boolean);
            const seen = new Set();
            const uniq = [];
            for (let i = 0; i < raw.length; i++) {
                if (!seen.has(raw[i])) { seen.add(raw[i]); uniq.push(raw[i]); }
            }
            return { total: raw.length, arr: uniq, uniq: uniq };
        }

        function syncCounts() {
            const m = parseAndCount(materialEl);
            const k = parseAndCount(kmaterialEl);
            const p = parseAndCount(parentEl);
            const mc = parseAndCount(materialcodeEl);
            materialTotal.textContent = m.total;
            materialNum.textContent = m.uniq.length;
            kmaterialTotal.textContent = k.total;
            kmaterialNum.textContent = k.uniq.length;
            parentTotal.textContent = p.total;
            parentNum.textContent = p.uniq.length;
            materialcodeTotal.textContent = mc.total;
            materialcodeNum.textContent = mc.uniq.length;
            // 原材料/客供件：分片固定 1，每条一个请求，按去重后计算（重复条码不重复请求）
            materialChunk.textContent = m.uniq.length + ' 次请求（每片1）';
            kmaterialChunk.textContent = k.uniq.length + ' 次请求（每片1）';
            // 产品条码：根据是否携带物料编码动态选择分片大小
            const parentChunkSize = mc.uniq.length > 0 ? PARENT_CHUNK_SIZE_WITH_MATCODE : PARENT_CHUNK_SIZE_DEFAULT;
            const parentReqCount = p.uniq.length > 0 ? Math.ceil(p.uniq.length / parentChunkSize) : 0;
            // 携带物料编码时：每个物料编码对应一组产品条码分片请求
            const totalParentReqs = mc.uniq.length > 0
                ? parentReqCount * mc.uniq.length
                : parentReqCount;
            parentChunk.textContent = totalParentReqs + ' 次请求（每片' + parentChunkSize +
                (mc.uniq.length > 0 ? '，' + mc.uniq.length + '个物料编码' : '，串行') + ')';
            // 物料编码：每条单独携带，与产品条码分片笛卡尔积
            if (mc.uniq.length > 0 && p.uniq.length > 0) {
                materialcodeChunk.textContent = mc.uniq.length + ' 个物料编码 × ' + parentReqCount + ' 次/码';
            } else {
                materialcodeChunk.textContent = mc.uniq.length + ' 条（副条件）';
            }
            return { m, k, p, mc };
        }

        function refreshMutexUI() {
            // 互斥：原材料、客供件、产品条码三个主查询互斥；物料编码是产品条码副条件，不互斥
            const mL = parseCodes(materialEl.value).length;
            const kL = parseCodes(kmaterialEl.value).length;
            const pL = parseCodes(parentEl.value).length;
            const mcL = parseCodes(materialcodeEl.value).length;
            const filled = (mL > 0 ? 1 : 0) + (kL > 0 ? 1 : 0) + (pL > 0 ? 1 : 0);
            // 物料编码必须搭配产品条码使用：如果有物料编码但没有产品条码，提示
            if (mcL > 0 && pL === 0 && filled === 0) {
                mutexTip.textContent = '⚠️ 提示：物料编码是产品条码的副条件，请同时输入产品条码。';
                mutexTip.classList.remove('hidden');
            } else if (filled >= 2) {
                mutexTip.textContent = '💡 提示：原材料条码、客供件条码、产品条码三者互斥，同时输入会以最后一次输入所在的文本框为准。';
                mutexTip.classList.remove('hidden');
            } else {
                mutexTip.classList.add('hidden');
            }
            if (activeField === 'material' && mL > 0) {
                kmaterialEl.disabled = true;
                parentEl.disabled = true;
                materialcodeEl.disabled = true;
                materialEl.disabled = false;
            } else if (activeField === 'kMaterial' && kL > 0) {
                materialEl.disabled = true;
                parentEl.disabled = true;
                materialcodeEl.disabled = true;
                kmaterialEl.disabled = false;
            } else if (activeField === 'parent' && pL > 0) {
                materialEl.disabled = true;
                kmaterialEl.disabled = true;
                parentEl.disabled = false;
                materialcodeEl.disabled = false;
            } else {
                materialEl.disabled = false;
                kmaterialEl.disabled = false;
                parentEl.disabled = false;
                materialcodeEl.disabled = false;
            }
        }

        function refreshBtn() {
            const { m, k, p, mc } = syncCounts();
            const totalMain = m.uniq.length + k.uniq.length + p.uniq.length;
            const filled = (m.uniq.length > 0 ? 1 : 0) + (k.uniq.length > 0 ? 1 : 0) + (p.uniq.length > 0 ? 1 : 0);
            let reasons = [];
            if (state.running) reasons.push('正在查询中…');
            else if (totalMain === 0) {
                reasons.push('请输入原材料条码、客供件条码或产品条码');
            } else if (filled > 1) {
                reasons.push('原材料/客供件/产品条码三类互斥，请只保留一种');
            } else if (mc.uniq.length > 0 && p.uniq.length === 0) {
                reasons.push('物料编码需搭配产品条码使用，请输入产品条码');
            }
            runBtn.disabled = reasons.length > 0;
            if (reasons.length) {
                reasonEl.textContent = reasons.join('；');
                reasonEl.classList.add('show');
            } else {
                reasonEl.textContent = '';
                reasonEl.classList.remove('show');
            }
            refreshMutexUI();
        }

        // === 互斥输入：在一个文本框输入/聚焦时清空另外两个主文本框，activeField 切换 ===
        // 物料编码是产品条码的副条件，不触发互斥清空
        // v5.6.18 P5：在 focus 事件上也清空另外两框，避免「粘贴完 A→点 B 还没输入内容就点开始查询」
        // 时出现 A 还留着内容的边界竞态；input 处理保留以支持实时按键清空。
        function clearOthers(self) {
            if (self !== 'material') materialEl.value = '';
            if (self !== 'kMaterial') kmaterialEl.value = '';
            if (self !== 'parent') parentEl.value = '';
            // 切换主查询类型为原材料/客供件时，清空物料编码（因为只有产品条码需要它）
            if (self === 'material' || self === 'kMaterial') {
                materialcodeEl.value = '';
            }
        }
        function activateField(self) {
            // focus 激活：清空另外两主框 + 切换 activeField + 重算计数/按钮
            clearOthers(self);
            activeField = self;
            refreshBtn();
        }
        materialEl.addEventListener('focus', () => activateField('material'));
        kmaterialEl.addEventListener('focus', () => activateField('kMaterial'));
        parentEl.addEventListener('focus', () => activateField('parent'));
        // 物料编码聚焦不切换activeField，仅作为副条件
        materialcodeEl.addEventListener('focus', () => {
            // 如果当前没有激活字段且产品条码为空，激活产品条码
            if (!activeField && parseCodes(parentEl.value).length === 0) {
                activateField('parent');
            }
            refreshBtn();
        });
        materialEl.addEventListener('input', () => {
            const has = parseCodes(materialEl.value).length > 0;
            if (has) {
                clearOthers('material');
                activeField = 'material';
            } else {
                const kHas = parseCodes(kmaterialEl.value).length > 0;
                const pHas = parseCodes(parentEl.value).length > 0;
                if (!kHas && !pHas) activeField = null;
            }
            refreshBtn();
        });
        kmaterialEl.addEventListener('input', () => {
            const has = parseCodes(kmaterialEl.value).length > 0;
            if (has) {
                clearOthers('kMaterial');
                activeField = 'kMaterial';
            } else {
                const mHas = parseCodes(materialEl.value).length > 0;
                const pHas = parseCodes(parentEl.value).length > 0;
                if (!mHas && !pHas) activeField = null;
            }
            refreshBtn();
        });
        parentEl.addEventListener('input', () => {
            const has = parseCodes(parentEl.value).length > 0;
            if (has) {
                clearOthers('parent');
                activeField = 'parent';
            } else {
                const mHas = parseCodes(materialEl.value).length > 0;
                const kHas = parseCodes(kmaterialEl.value).length > 0;
                if (!mHas && !kHas) {
                    activeField = null;
                    // 清空产品条码时，物料编码也清空（避免孤立副条件）
                    materialcodeEl.value = '';
                }
            }
            refreshBtn();
        });
        materialcodeEl.addEventListener('input', () => {
            // 输入物料编码时，不切换activeField，只重算计数
            refreshBtn();
        });
        // v5.6.18 P5：点击任一「清空」按钮 → 三框恢复 enabled，mutex 提示隐藏，按钮禁用（全空）
        function clearAll() {
            materialEl.value = ''; kmaterialEl.value = ''; parentEl.value = ''; materialcodeEl.value = '';
            activeField = null;
            materialEl.disabled = false; kmaterialEl.disabled = false; parentEl.disabled = false; materialcodeEl.disabled = false;
            refreshBtn();
        }
        materialClear.addEventListener('click', () => {
            clearAll();
            materialEl.focus();
            setStatus('', '已清空原材料条码。');
        });
        kmaterialClear.addEventListener('click', () => {
            clearAll();
            kmaterialEl.focus();
            setStatus('', '已清空客供件条码。');
        });
        parentClear.addEventListener('click', () => {
            clearAll();
            parentEl.focus();
            setStatus('', '已清空产品条码。');
        });
        materialcodeClear.addEventListener('click', () => {
            materialcodeEl.value = '';
            refreshBtn();
            setStatus('', '已清空物料编码。');
        });

        // === 跨 world 注入 ===
        function injectMainWorld(payload) {
            return new Promise((resolve, reject) => {
                const RESOURCE_BASE = (function () {
                    try { return chrome.runtime.getURL(''); } catch (_) { return ''; }
                })();
                const oldData = document.getElementById('__calb_mes_bootstrap_data__');
                if (oldData) oldData.remove();
                document.querySelectorAll('script[src*="bootstrap.js"]').forEach(function (s) {
                    try { s.remove(); } catch (_) {}
                });
                const oldGate = document.getElementById('__calb_mes_endpoint_gate__');
                if (oldGate) { try { oldGate.remove(); } catch (_) {} }
                const modules = MAIN_WORLD_MODULES.slice().concat([RESOURCE_BASE + 'bootstrap.js']);
                const runId = 'mt_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
                const data = Object.assign({
                    runId: runId,
                    cpkEnabled: false,
                    mergeAllEnabled: false,
                    pluginId: PLUGIN_ID,
                    modules: modules,
                }, payload);

                const dataScript = document.createElement('script');
                dataScript.id = '__calb_mes_bootstrap_data__';
                dataScript.type = 'application/json';
                dataScript.textContent = JSON.stringify(data);
                (document.head || document.documentElement).appendChild(dataScript);

                let resolved = false;
                const onOk = () => {
                    if (resolved) return; resolved = true;
                    window.removeEventListener('calb-mes-injector-ok', onOk);
                    window.removeEventListener('calb-mes-error', onErr);
                    setStatus('ok', '注入成功，任务在页面主世界执行，请留意控制台输出与下载文件。');
                    resolve();
                };
                const onErr = (e) => {
                    if (resolved) return; resolved = true;
                    window.removeEventListener('calb-mes-injector-ok', onOk);
                    window.removeEventListener('calb-mes-error', onErr);
                    const msg = (e && e.detail && e.detail.msg) || '模块加载失败';
                    setStatus('err', '[错误] ' + msg);
                    reject(new Error(msg));
                };
                window.addEventListener('calb-mes-injector-ok', onOk);
                window.addEventListener('calb-mes-error', onErr);

                const s = document.createElement('script');
                s.src = RESOURCE_BASE + 'bootstrap.js';
                s.onload = () => s.remove();
                s.onerror = () => {
                    s.remove();
                    onErr({ detail: { msg: 'bootstrap.js 加载失败，请刷新页面重试' } });
                };
                (document.head || document.documentElement).appendChild(s);
            });
        }

        function listenMainWorld() {
            if (listenMainWorld._bound) return;
            listenMainWorld._bound = true;
            window.addEventListener('calb-mes-progress', (e) => {
                const d = (e && e.detail) || {};
                setProgress(Number(d.pct) || 0, d.text || '');
            });
            window.addEventListener('calb-mes-done', (e) => {
                state.running = false;
                runBtn.disabled = false;
                refreshBtn();
                const d = (e && e.detail) || {};
                const s = (d && d.stats) || {};
                setProgress(100, '全部完成');
                setStatus('ok', '查询完成：成功 ' + (s.succeedTasks || 0) + ' 格，失败 ' +
                    (s.failedTasks || 0) + ' 格，共导出 ' + (s.normalCount || 0) + ' 份文件。');
            });
            window.addEventListener('calb-mes-error', (e) => {
                state.running = false;
                runBtn.disabled = false;
                refreshBtn();
                const msg = (e && e.detail && e.detail.msg) || '未知错误';
                setStatus('err', '[错误] ' + msg);
            });
        }
        listenMainWorld();

        runBtn.addEventListener('click', async () => {
            if (state.running) return;
            const m = parseAndCount(materialEl);
            const k = parseAndCount(kmaterialEl);
            const p = parseAndCount(parentEl);
            const mc = parseAndCount(materialcodeEl);
            let fieldType, codes, chunkSize, materialCodes;
            const filled = (m.uniq.length > 0 ? 1 : 0) + (k.uniq.length > 0 ? 1 : 0) + (p.uniq.length > 0 ? 1 : 0);
            if (filled !== 1) {
                refreshBtn();
                return;
            }
            if (p.uniq.length > 0) {
                fieldType = 'parent';
                codes = p.uniq;
                materialCodes = mc.uniq;
                // 携带物料编码时切片300，否则默认20
                chunkSize = materialCodes.length > 0 ? PARENT_CHUNK_SIZE_WITH_MATCODE : PARENT_CHUNK_SIZE_DEFAULT;
            } else if (m.uniq.length > 0) {
                fieldType = 'material';
                codes = m.uniq;
                chunkSize = 1;
                materialCodes = [];
            } else if (k.uniq.length > 0) {
                fieldType = 'kMaterial';
                codes = k.uniq;
                chunkSize = 1;
                materialCodes = [];
            } else {
                refreshBtn();
                return;
            }
            if (!codes.length) { refreshBtn(); return; }
            // 物料编码只有在产品条码模式下有效，其他模式忽略
            if (fieldType !== 'parent') materialCodes = [];

            try {
                const ev = new CustomEvent('__calb_mes_gate_cmd__', { detail: { cmd: 'reset' } });
                document.dispatchEvent(ev);
            } catch (_) {}

            state.running = true;
            runBtn.disabled = true;
            reasonEl.classList.remove('show');
            setProgress(2, '准备注入主世界…');
            const modeLabel = fieldType === 'parent'
                ? ('产品条码' + (materialCodes.length > 0 ? '（携带' + materialCodes.length + '个物料编码）' : ''))
                : (fieldType === 'kMaterial' ? '客供件条码' : '原材料条码');
            const concurrencyLabel = fieldType === 'parent' ? '串行（不并发）' : '并发 6';
            const reqCount = materialCodes.length > 0
                ? Math.ceil(codes.length / chunkSize) * materialCodes.length
                : Math.ceil(codes.length / chunkSize);
            setStatus('warn', '正在启动查询（' + modeLabel + ' ' + codes.length + ' 条，分片 ' + chunkSize + '，' + concurrencyLabel + '，共' + reqCount + '次请求），请稍候…');

            try {
                await injectMainWorld({
                    codes: codes.join('\n'),
                    materialCodes: materialCodes.join('\n'),
                    runtimeConfig: {
                        plugin: PLUGIN_ID,
                        fieldType: fieldType,
                        chunkSize: chunkSize,
                        materialCodes: materialCodes,
                    },
                });
            } catch (err) {
                state.running = false;
                runBtn.disabled = false;
                refreshBtn();
                setStatus('err', '注入失败：' + (err && err.message ? err.message : String(err)));
            }
        });

        refreshBtn();
    }

    function registerWhenReady() {
        const host = window.CALB_PLUGINS;
        if (!host || typeof host.register !== 'function') {
            setTimeout(registerWhenReady, 30);
            return;
        }
        host.register({
            id: PLUGIN_ID,
            name: '客供条码追溯',
            icon: '🔗',
            description: '原材料/客供件/产品条码反向追溯父件信息；原材料/客供件每行一条并发6，产品条码每20条一组串行；11列汇总导出',
            mainWorldModules: MAIN_WORLD_MODULES,
            renderBody: renderBody,
            onActivate: function () {},
            onDeactivate: function () {},
            isReadyToRun: function () { return { ok: true }; },
            collectRunPayload: function () { return null; },
            run: function () { return Promise.resolve(); },
        });
    }

    registerWhenReady();
})();
