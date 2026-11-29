/* ================================================================
 * plugins/assembly-actual/index.js — 「装配实际」查询项目插件
 *
 * 功能：原材料反向查询包码
 *   - 接口：POST /report/product/assembly/performance/query/ui
 *     表单字段：materialsBarCode(逗号分隔), isExport=false, page=1, pagesize=1000000
 *   - 分片：默认每 300 个原材料条码一组，一组对应一个格子（一次 HTTP 请求）
 *   - 并发：复用内核并发池；备用配置页「强制单路串行」开关对本插件同样生效
 *   - 结果：只导出「原始数据」单份 Excel（列自动按返回字段推断），不做 CPK、不做预处理
 *   - 进度：复用内核点阵弹窗 Canvas + 自动长截图
 *
 * UI 完全自包含（不依赖 product-measure 的 body-root）：
 *   - 多行文本框：原材料反向查询包码（粘贴多行/逗号/分号分隔的条码）
 *   - 下方信息行：条码数量统计 + 分片预估 + 一键清空
 *   - 查询按钮：🚀 开始查询
 *   - 进度条 + 状态提示
 * ================================================================ */
(function () {
    'use strict';
    if (window.__CALB_PLUGIN_ASSEMBLY_ACTUAL_LOADED__) return;
    window.__CALB_PLUGIN_ASSEMBLY_ACTUAL_LOADED__ = true;

    const PLUGIN_ID = 'assembly-actual';

    // chrome.runtime.getURL 的相对路径解析
    function absUrl(p) {
        try { return chrome.runtime.getURL(p); } catch (_) { return p; }
    }

    // 主世界模块清单：复用内核基础模块（config/utils/taskOp + 本插件专属 api/runner），
    // **不**加载 cpk/exporter/planner/pm-runner，保持轻量、无耦合。
    const MAIN_WORLD_MODULES = [
        'console-hook.js',
        'shared/scheduler.js',
        'shared/endpoint-gate.js',
        'shared/queue.js',
        'shared/xlsx-bridge.js',
        'config/base.js',
        'config/runtime.js', // 拉备用配置（forceSerial 开关生效）
        'core/utils.js',
        'core/taskOp.js',
        'plugins/assembly-actual/core/api.js',
        'plugins/assembly-actual/core/columns.js',
        'plugins/assembly-actual/core/runner.js',
    ].map(absUrl);

    // ===== Shadow DOM 内样式（class 前缀 aa-，避免与面板其它样式冲突）=====
    const STYLE = `
    .aa-wrap {
      flex: 1 1 auto;
      min-height: 0;
      display: flex;
      flex-direction: column;
      font-family: inherit;
      animation: aa-fade .3s ease both;
      overflow: hidden;
    }
    .aa-body {
      flex: 1 1 auto;
      min-height: 0;
      padding: 12px 16px 4px;
      overflow-y: auto;
      overflow-x: hidden;
    }
    .aa-ft {
      flex: 0 0 auto;
      padding: 10px 16px 12px;
      background: #fff;
      border-top: 1px solid #f1edff;
      box-shadow: 0 -2px 6px rgba(109,94,252,.05);
    }
    .aa-ft .aa-progress-wrap { margin-top: 8px; }
    @keyframes aa-fade {
      from { opacity: 0; transform: translateY(6px); }
      to   { opacity: 1; transform: none; }
    }

    .aa-section {
      background: #fff;
      border: 1px solid #eef2f7;
      border-radius: 10px;
      padding: 12px 14px;
      margin-bottom: 12px;
      box-shadow: 0 1px 2px rgba(15,23,42,.03);
    }
    .aa-body > .aa-section:last-child { margin-bottom: 0; }
    .aa-sec-title {
      font-size: 12px;
      font-weight: 600;
      color: #64748b;
      letter-spacing: .3px;
      margin-bottom: 8px;
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .aa-sec-title .aa-dot {
      width: 6px; height: 6px; border-radius: 50%;
      background: linear-gradient(135deg,#6d5efc,#a78bfa);
    }

    /* label */
    .aa-label {
      font-size: 13px;
      font-weight: 600;
      color: #1e293b;
      margin-bottom: 6px;
      display: flex;
      align-items: center;
      justify-content: space-between;
    }
    .aa-label .aa-tip {
      font-size: 11.5px;
      font-weight: 400;
      color: #94a3b8;
    }

    /* textarea */
    .aa-textarea {
      width: 100%;
      min-height: 150px;
      max-height: 220px;
      padding: 10px 12px;
      font-size: 12.5px;
      line-height: 1.55;
      color: #1e293b;
      background: #f8fafc;
      border: 1px solid #e2e8f0;
      border-radius: 8px;
      resize: vertical;
      outline: none;
      box-sizing: border-box;
      font-family: inherit;
      transition: border-color .15s, background .15s, box-shadow .15s;
    }
    .aa-textarea::placeholder { color: #cbd5e1; }
    .aa-textarea:focus {
      border-color: #6d5efc;
      background: #fff;
      box-shadow: 0 0 0 3px rgba(109,94,252,.12);
    }

    /* 信息行 */
    .aa-info-row {
      margin-top: 8px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 12px;
      color: #64748b;
    }
    .aa-count {
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    .aa-count b {
      color: #6d5efc;
      font-weight: 700;
      font-size: 13px;
    }
    .aa-count .aa-chip {
      padding: 2px 8px;
      border-radius: 999px;
      background: #eef2ff;
      color: #4f46e5;
      font-size: 11.5px;
      font-weight: 500;
    }
    .aa-clear {
      background: transparent;
      border: none;
      color: #94a3b8;
      font-size: 12px;
      cursor: pointer;
      padding: 2px 6px;
      border-radius: 4px;
      transition: color .15s, background .15s;
    }
    .aa-clear:hover { color: #ef4444; background: #fef2f2; }

    /* 查询按钮 */
    .aa-btn-run {
      width: 100%;
      padding: 10px 12px;
      font-size: 13px;
      font-weight: 600;
      color: #fff;
      background: linear-gradient(135deg,#6d5efc 0%,#8b5cf6 100%);
      border: none;
      border-radius: 8px;
      cursor: pointer;
      letter-spacing: .3px;
      transition: transform .1s ease, box-shadow .15s ease, opacity .15s;
      box-shadow: 0 4px 12px rgba(109,94,252,.28);
      margin-top: 0;
    }
    .aa-btn-run:hover:not(:disabled) { transform: translateY(-1px); box-shadow: 0 6px 16px rgba(109,94,252,.35); }
    .aa-btn-run:active:not(:disabled) { transform: translateY(0); }
    .aa-btn-run:disabled {
      opacity: .55;
      cursor: not-allowed;
      background: linear-gradient(135deg,#a5b4fc 0%,#c4b5fd 100%);
      box-shadow: none;
    }

    /* 禁用原因 */
    .aa-disabled-reason {
      margin-top: 8px;
      font-size: 11.5px;
      color: #ef4444;
      display: none;
      line-height: 1.5;
    }
    .aa-disabled-reason.show { display: block; }

    /* 进度条 */
    .aa-progress-wrap {
      margin-top: 12px;
      display: none;
    }
    .aa-progress-wrap.show { display: block; }
    .aa-progress-bar {
      width: 100%;
      height: 6px;
      background: #ede9fe;
      border-radius: 999px;
      overflow: hidden;
    }
    .aa-progress-inner {
      height: 100%;
      width: 0%;
      border-radius: 999px;
      background: linear-gradient(90deg,#a78bfa,#6d5efc);
      transition: width .2s ease;
    }
    .aa-progress-text {
      margin-top: 6px;
      font-size: 11.5px;
      color: #6d5efc;
    }

    /* 状态提示 */
    .aa-status {
      margin-top: 8px;
      font-size: 11.5px;
      color: #94a3b8;
      line-height: 1.6;
      min-height: 16px;
    }
    .aa-status.ok { color: #10b981; }
    .aa-status.err { color: #ef4444; }
    .aa-status.warn { color: #f59e0b; }

    /* 顶部说明横幅 */
    .aa-banner {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 8px 10px;
      background: #f5f3ff;
      border: 1px solid #ede9fe;
      border-radius: 8px;
      font-size: 13px;
      font-weight: 600;
      color: #4f46e5;
      line-height: 1.4;
      margin-bottom: 12px;
    }
    .aa-banner .aa-ico { font-size: 15px; line-height: 1; flex-shrink: 0; }
    .aa-banner b { font-weight: 600; }

    /* 功能参数小卡（展示用） */
    .aa-meta {
      display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px;
    }
    .aa-meta .aa-tag {
      font-size: 11px;
      padding: 2px 8px;
      border-radius: 4px;
      background: #f1f5f9;
      color: #64748b;
    }
    .aa-meta .aa-tag b { color: #334155; font-weight: 600; }

    /* 单选框组 */
    .aa-radio-group {
      display: flex;
      flex-direction: column;
      gap: 8px;
      margin-top: 8px;
    }
    .aa-radio-item {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 8px 10px;
      border: 1px solid #e2e8f0;
      border-radius: 8px;
      background: #f8fafc;
      cursor: pointer;
      transition: all .15s;
      font-size: 12.5px;
      color: #475569;
    }
    .aa-radio-item:hover {
      border-color: #c4b5fd;
      background: #f5f3ff;
    }
    .aa-radio-item input[type="radio"] {
      appearance: none;
      -webkit-appearance: none;
      width: 16px;
      height: 16px;
      border: 2px solid #cbd5e1;
      border-radius: 50%;
      outline: none;
      cursor: pointer;
      position: relative;
      flex-shrink: 0;
      transition: all .15s;
    }
    .aa-radio-item input[type="radio"]:checked {
      border-color: #6d5efc;
      background: #fff;
    }
    .aa-radio-item input[type="radio"]:checked::after {
      content: '';
      position: absolute;
      top: 2px; left: 2px;
      width: 8px; height: 8px;
      border-radius: 50%;
      background: #6d5efc;
    }
    .aa-radio-item.checked {
      border-color: #6d5efc;
      background: #f5f3ff;
      color: #1e293b;
      font-weight: 500;
    }
    .aa-radio-label {
      flex: 1;
    }
    .aa-radio-hint {
      font-size: 11px;
      color: #94a3b8;
      margin-top: 2px;
      font-weight: 400;
    }

    /* 开关行（与 CPK 开关视觉一致） */
    .aa-switch-row {
      display: flex;
      align-items: center;
      gap: 10px;
      margin-top: 10px;
      padding: 8px 10px;
      border: 1px solid #e2e8f0;
      border-radius: 8px;
      background: #f8fafc;
    }
    .aa-switch-row .lbl {
      font-size: 12px;
      color: #6b7280;
      flex-shrink: 0;
    }
    .aa-switch {
      position: relative;
      display: inline-block;
      width: 54px;
      height: 28px;
      cursor: pointer;
      flex-shrink: 0;
    }
    .aa-switch input { display: none; }
    .aa-switch .track {
      position: absolute; inset: 0;
      border-radius: 999px;
      background: #cbd5e1;
      transition: background .2s ease;
    }
    .aa-switch input:checked + .track {
      background: linear-gradient(135deg,#3b82f6,#2563eb);
    }
    .aa-switch .track::before {
      content: '';
      position: absolute;
      top: 3px; left: 3px;
      width: 22px; height: 22px;
      border-radius: 50%;
      background: #fff;
      box-shadow: 0 1px 3px rgba(0,0,0,.2);
      transition: transform .2s cubic-bezier(.4,0,.2,1);
    }
    .aa-switch input:checked + .track::before {
      transform: translateX(26px);
    }
    .aa-switch .txt {
      position: absolute;
      top: 50%; transform: translateY(-50%);
      font-size: 11px;
      font-weight: 700;
      color: #fff;
      pointer-events: none;
      user-select: none;
    }
    .aa-switch .txt.on { left: 8px; opacity: 1; }
    .aa-switch .txt.off { right: 8px; opacity: 0; color: #475569; }
    .aa-switch input:not(:checked) + .track .txt.on { opacity: 0; }
    .aa-switch input:not(:checked) + .track .txt.off { opacity: 1; }
    .aa-switch-txt {
      font-size: 12px;
      color: #374151;
      font-weight: 500;
    }
    .aa-help {
      position: relative;
      width: 20px; height: 20px;
      border-radius: 50%;
      background: #ede9fe;
      color: #6d5efc;
      font-size: 12px;
      font-weight: 700;
      display: inline-flex; align-items: center; justify-content: center;
      cursor: help;
      flex-shrink: 0;
    }
    .aa-help .tip {
      position: absolute;
      bottom: calc(100% + 8px); left: 50%;
      transform: translateX(-50%);
      width: 240px;
      padding: 8px 10px;
      background: #1e293b;
      color: #f1f5f9;
      font-size: 11.5px;
      line-height: 1.55;
      border-radius: 6px;
      white-space: normal;
      opacity: 0;
      pointer-events: none;
      transition: opacity .15s;
      z-index: 20;
      box-shadow: 0 4px 12px rgba(0,0,0,.2);
    }
    .aa-help .tip::after {
      content: '';
      position: absolute; top: 100%; left: 50%; transform: translateX(-50%);
      border: 5px solid transparent;
      border-top-color: #1e293b;
    }
    .aa-help:hover .tip, .aa-help:focus .tip { opacity: 1; }

    /* 「导出列配置」跳转链接：置于「表头精简」行右端，点击跳转备用配置页 → 页面级设置 → 装配实际 → 采集项导出列配置 */
    .aa-switch-row .aa-cfg-link {
      margin-left: auto;
      flex-shrink: 0;
      display: inline-flex; align-items: center; gap: 4px;
      font-size: 12px; font-weight: 500;
      color: #6d5efc;
      background: #eef2ff;
      border: 1px solid #ddd6fe;
      border-radius: 999px;
      padding: 4px 10px;
      cursor: pointer;
      user-select: none;
      white-space: nowrap;
      line-height: 1.4;
      transition: background .15s, border-color .15s, color .15s, transform .1s;
    }
    .aa-switch-row .aa-cfg-link .ico { font-size: 12px; line-height: 1; }
    .aa-switch-row .aa-cfg-link:hover { background: #e0e7ff; border-color: #a5b4fc; color: #4f46e5; }
    .aa-switch-row .aa-cfg-link:active { transform: translateY(1px); }
    .aa-switch-row .aa-cfg-link:focus-visible { outline: 2px solid #a5b4fc; outline-offset: 2px; }
    `;

    // ===== 工具：查询 DOM（在插件 root 的 shadow DOM 内）=====
    function $(root, id) { return root.querySelector('#' + id); }

    // 条码解析：支持换行/逗号/分号/中文逗号/中文分号分隔，去重、去空
    function parseCodes(text) {
        // v5.6.26 FIX：工具函数自身去重，避免UI展示、请求队列、点阵数量出现"显示N条但只请求M条"的错位
        const raw = (text || '')
            .split(/[\s,;，；\r\n]+/)
            .map(s => s.trim())
            .filter(Boolean);
        const seen = new Set();
        const out = [];
        raw.forEach(c => { if (!seen.has(c)) { seen.add(c); out.push(c); } });
        return out;
    }

    function renderBody(root) {
        root.innerHTML = '';

        const style = document.createElement('style');
        style.textContent = STYLE;
        root.appendChild(style);

        const wrap = document.createElement('div');
        wrap.className = 'aa-wrap';
        wrap.innerHTML = `
          <div class="aa-body">
          <div class="aa-banner">
            <span class="aa-ico">🔧</span>
            <div>
              <b>装配实际 · 原材料反向查询包码</b>
            </div>
          </div>

          <div class="aa-section">
            <div class="aa-label">
              <span>原材料反向查询包码</span>
              <span class="aa-tip">支持换行/逗号/分号分隔，自动去重</span>
            </div>
            <textarea id="aa-codes" class="aa-textarea"
              placeholder="请粘贴原材料条码，每行一条，或用逗号/分号分隔&#10;示例：&#10;000020020889-0100101426090650043&#10;000020020889-0100101426090250046"></textarea>
            <div class="aa-info-row">
              <div class="aa-count">
                <span>已输入 <b id="aa-count-num">0</b> 条</span>
                <span class="aa-chip" id="aa-chunk-info">0 片（每片 300）</span>
              </div>
              <button type="button" class="aa-clear" id="aa-clear">清空</button>
            </div>

            <div class="aa-label" style="margin-top:12px;">
              <span>导出设置</span>
            </div>
            <div class="aa-radio-group" id="aa-radio-group">
              <label class="aa-radio-item checked">
                <input type="radio" name="aa-export-mode" value="1" checked>
                <div class="aa-radio-label">
                  只导物料名称(电池包号)
                  <div class="aa-radio-hint">仅查询一层结果，速度最快</div>
                </div>
              </label>
              <label class="aa-radio-item">
                <input type="radio" name="aa-export-mode" value="2">
                <div class="aa-radio-label">
                  导出全量数据
                  <div class="aa-radio-hint">自动二次联查eoId全量明细，拼接导出</div>
                </div>
              </label>
              <label class="aa-radio-item">
                <input type="radio" name="aa-export-mode" value="3">
                <div class="aa-radio-label">
                  导出对应关系
                  <div class="aa-radio-hint">二次联查后仅保留匹配输入条码的记录</div>
                </div>
              </label>
            </div>

            <!-- 表头精简开关（仅二次联查模式显示） -->
            <div class="aa-switch-row" id="aa-compact-row" style="display:none;">
              <span class="lbl">表头精简：</span>
              <label class="aa-switch" title="开启：仅导出默认8列；关闭：追加已勾选的拓展列">
                <input type="checkbox" id="aa-compact-switch" checked>
                <span class="track"><span class="txt on">On</span><span class="txt off">Off</span></span>
              </label>
              <span id="aa-compact-txt" class="aa-switch-txt">✅ 仅导出默认8列</span>
              <span class="aa-help" tabindex="0">?<span class="tip">开启时：二次联查仅导出默认 8 列（条码/装配时间/原材料条码/物料编码/物料名称/装配数量/强制装配/替代装配），文件体积最小。<br><br>关闭时：在默认 8 列基础上，追加在备用配置页「装配实际」选项卡中勾选的拓展列。备用配置页默认全不勾选拓展列（即使关闭本开关也仍只导 8 列，需手动勾选拓展列才会追加）。<br><br>默认开启（精简表头）。</span></span>
              <span class="aa-cfg-link" id="aa-cols-link" role="button" tabindex="0" title="前往备用配置页 → 页面级设置 → 装配实际 → 采集项导出列配置"><span class="ico">⚙</span>导出列配置</span>
            </div>
          </div>
          </div><!-- /aa-body -->

          <div class="aa-ft">
            <button id="aa-btn-run" class="aa-btn-run" disabled>🚀 开始查询</button>
            <div id="aa-disabled-reason" class="aa-disabled-reason"></div>

            <div id="aa-progress-wrap" class="aa-progress-wrap">
              <div class="aa-progress-bar"><div id="aa-progress-inner" class="aa-progress-inner"></div></div>
              <div id="aa-progress-text" class="aa-progress-text">准备中…</div>
            </div>

            <div id="aa-status" class="aa-status">请粘贴原材料条码后点击开始查询。</div>
          </div>
        `;
        root.appendChild(wrap);

        // ===== 状态容器（闭包内，供事件回调使用）=====
        const state = {
            running: false,
        };

        // ===== 事件绑定 =====
        const codesEl = $(root, 'aa-codes');
        const countEl = $(root, 'aa-count-num');
        const chunkEl = $(root, 'aa-chunk-info');
        const clearBtn = $(root, 'aa-clear');
        const runBtn = $(root, 'aa-btn-run');
        const reasonEl = $(root, 'aa-disabled-reason');
        const progressWrap = $(root, 'aa-progress-wrap');
        const progressInner = $(root, 'aa-progress-inner');
        const progressText = $(root, 'aa-progress-text');
        const statusEl = $(root, 'aa-status');
        const radioGroup = $(root, 'aa-radio-group');
        const compactRow = $(root, 'aa-compact-row');
        const compactSwitch = $(root, 'aa-compact-switch');
        const compactTxt = $(root, 'aa-compact-txt');

        // === 表头精简开关状态读写（chrome.storage.local 持久化，默认 true）===
        const ASM_STORAGE_KEYS = {
            COMPACT: 'calb_asm_compact',        // 面板开关状态（用户每次切换实时保存）
            EXTRA: 'calb_asm_export_columns',   // 拓展列勾选（由 options 页写入/同步）
        };
        function setCompactText(on) {
            compactTxt.textContent = on ? '✅ 仅导出默认8列' : '❌ 追加已勾选拓展列';
        }
        function readCompactFromStorage() {
            try {
                chrome.storage.local.get([ASM_STORAGE_KEYS.COMPACT], (s) => {
                    const v = s && s[ASM_STORAGE_KEYS.COMPACT];
                    const on = v === false ? false : true; // 默认开启
                    compactSwitch.checked = on;
                    setCompactText(on);
                });
            } catch (_) {
                compactSwitch.checked = true;
                setCompactText(true);
            }
        }
        function writeCompactToStorage(on) {
            try {
                chrome.storage.local.set({ [ASM_STORAGE_KEYS.COMPACT]: on });
            } catch (_) {}
        }
        readCompactFromStorage();
        compactSwitch.addEventListener('change', () => {
            setCompactText(compactSwitch.checked);
            writeCompactToStorage(compactSwitch.checked);
        });
        // storage 跨页面同步（配置页/其它标签页切换时实时反映）
        try {
            chrome.storage.onChanged.addListener((changes, area) => {
                if (area !== 'local') return;
                if (changes[ASM_STORAGE_KEYS.COMPACT]) {
                    const v = changes[ASM_STORAGE_KEYS.COMPACT].newValue;
                    const on = v === false ? false : true;
                    if (compactSwitch.checked !== on) {
                        compactSwitch.checked = on;
                        setCompactText(on);
                    }
                }
            });
        } catch (_) {}

        // === 「导出列配置」跳转链接：备用配置页 → 页面级设置 → 装配实际 → 采集项导出列配置 ===
        const colsLink = $(root, 'aa-cols-link');
        function openAsmColsConfig() {
            try {
                if (chrome && chrome.runtime && chrome.runtime.sendMessage) {
                    chrome.runtime.sendMessage({ type: 'open_options', focus: 'asm-cols' }, () => {
                        // 吞掉"接收端不存在"等无关错误，避免控制台噪音
                        void (chrome.runtime && chrome.runtime.lastError);
                    });
                }
            } catch (_) {}
        }
        if (colsLink) {
            colsLink.addEventListener('click', openAsmColsConfig);
            colsLink.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
                    e.preventDefault();
                    openAsmColsConfig();
                }
            });
        }

        // 单选框选中态处理
        function refreshRadioChecked() {
            const items = radioGroup.querySelectorAll('.aa-radio-item');
            const checkedInput = radioGroup.querySelector('input[name="aa-export-mode"]:checked');
            items.forEach(item => {
                const input = item.querySelector('input');
                if (input === checkedInput) {
                    item.classList.add('checked');
                } else {
                    item.classList.remove('checked');
                }
            });
            // 表头精简开关仅在「全量数据(2)」与「对应关系(3)」二次联查模式下显示
            const mode = getSelectedMode();
            compactRow.style.display = (mode === 2 || mode === 3) ? '' : 'none';
        }
        radioGroup.addEventListener('change', refreshRadioChecked);
        refreshRadioChecked();

        function getSelectedMode() {
            const checked = radioGroup.querySelector('input[name="aa-export-mode"]:checked');
            return checked ? Number(checked.value) : 1;
        }

        function setStatus(kind, msg) {
            statusEl.className = 'aa-status ' + (kind || '');
            statusEl.textContent = msg || '';
        }
        function setProgress(pct, text) {
            progressWrap.classList.add('show');
            progressInner.style.width = Math.max(0, Math.min(100, pct)) + '%';
            progressText.textContent = text || '';
        }
        function refreshCount() {
            const codes = parseCodes(codesEl.value);
            const uniq = Array.from(new Set(codes));
            countEl.textContent = uniq.length;
            const chunks = uniq.length ? Math.ceil(uniq.length / 50) : 0;
            chunkEl.textContent = chunks + ' 片（每片 300）';
            return uniq;
        }
        function refreshBtn() {
            const uniq = refreshCount();
            const reasons = [];
            if (state.running) {
                reasons.push('正在查询中…');
            } else if (uniq.length === 0) {
                reasons.push('请先粘贴原材料条码');
            }
            runBtn.disabled = reasons.length > 0;
            if (reasons.length) {
                reasonEl.textContent = reasons.join('；');
                reasonEl.classList.add('show');
            } else {
                reasonEl.textContent = '';
                reasonEl.classList.remove('show');
            }
        }

        codesEl.addEventListener('input', refreshBtn);
        clearBtn.addEventListener('click', () => {
            codesEl.value = '';
            codesEl.focus();
            refreshBtn();
            setStatus('', '已清空，请重新粘贴原材料条码。');
        });

        // ===== 跨 world 注入：由插件自身负责触发注入（不依赖 product-measure 的底部 btn-run）=====
        // 注入流程与 product-measure 一致：
        //   1. 构造 bootstrap payload（codes = 换行拼接的原材料条码、modules = MAIN_WORLD_MODULES）
        //   2. 写入 __calb_mes_bootstrap_data__ 节点
        //   3. 注入 bootstrap.js → bootstrap 顺序加载 main-world 脚本 → 调 CALB_MES_RUNNER.main()
        function injectMainWorld(payload) {
            return new Promise((resolve, reject) => {
                const RESOURCE_BASE = (function () {
                    try { return chrome.runtime.getURL(''); } catch (_) { return ''; }
                })();
                // 清理历史残留
                const oldData = document.getElementById('__calb_mes_bootstrap_data__');
                if (oldData) oldData.remove();
                document.querySelectorAll('script[src*="bootstrap.js"]').forEach(s => {
                    try { s.remove(); } catch (_) {}
                });
                const modules = MAIN_WORLD_MODULES.slice().concat([RESOURCE_BASE + 'bootstrap.js']);
                const runId = 'asm_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
                const data = Object.assign({
                    runId,
                    cpkEnabled: false,
                    pluginId: PLUGIN_ID,
                    modules,
                }, payload);

                const dataScript = document.createElement('script');
                dataScript.id = '__calb_mes_bootstrap_data__';
                dataScript.type = 'application/json';
                dataScript.textContent = JSON.stringify(data);
                (document.head || document.documentElement).appendChild(dataScript);

                let resolved = false;
                const cleanup = () => {};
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

        // 监听主世界的进度/完成/错误事件（复用 product-measure 已在主世界派发的 CustomEvent 名称）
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
                setStatus('ok', `查询完成：成功 ${s.succeedTasks || 0} 格，失败 ${s.failedTasks || 0} 格，共导出 ${s.normalCount || 0} 份文件。`);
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
            const uniq = Array.from(new Set(parseCodes(codesEl.value)));
            const mode = getSelectedMode();
            if (!uniq.length) { refreshBtn(); return; }

            // 读取拓展列勾选（面板/配置页实时生效）
            let asmExtraState = {};
            let asmCompact = compactSwitch.checked;
            try {
                const s = await new Promise((res) => {
                    chrome.storage.local.get([ASM_STORAGE_KEYS.EXTRA, ASM_STORAGE_KEYS.COMPACT], res);
                });
                asmExtraState = (s && s[ASM_STORAGE_KEYS.EXTRA]) || {};
                if (s && typeof s[ASM_STORAGE_KEYS.COMPACT] === 'boolean') {
                    asmCompact = s[ASM_STORAGE_KEYS.COMPACT];
                }
            } catch (_) {}

            // ★ 每次开跑前重置端点熔断（通过 CustomEvent 发命令给已加载的 endpoint-gate，避免 inline script 被 CSP 拦截）
            try {
                const ev = new CustomEvent('__calb_mes_gate_cmd__', { detail: { cmd: 'reset' } });
                document.dispatchEvent(ev);
            } catch (_) {}

            state.running = true;
            runBtn.disabled = true;
            reasonEl.classList.remove('show');
            setProgress(2, '准备注入主世界…');
            setStatus('warn', `正在启动查询（模式${mode}），请稍候…`);

            try {
                // 写入运行时的"原材料条码"和导出模式：runner.js 从 window 全局变量读
                await injectMainWorld({
                    codes: uniq.join('\n'),
                    exportMode: mode,
                    asmCompact: !!asmCompact,
                    asmExtraState: asmExtraState,
                    runtimeConfig: { plugin: PLUGIN_ID },
                });
            } catch (err) {
                state.running = false;
                runBtn.disabled = false;
                refreshBtn();
                setStatus('err', '注入失败：' + (err && err.message ? err.message : String(err)));
            }
        });

        // 初始渲染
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
            name: '装配实际',
            icon: '🔧',
            description: '原材料反向查询包码 — 按 50/片分片查询，导出原始数据',
            mainWorldModules: MAIN_WORLD_MODULES,
            renderBody: renderBody,
            onActivate: function () {},
            onDeactivate: function () {},
            // 因为我们在自己的 renderBody 里就提供了"开始查询"按钮并自己发起注入，
            // isReadyToRun / collectRunPayload / run 走插件自身路径即可；
            // 返回 ok:true 是为了让宿主状态保持一致（底部按钮实际上已被 hidden，不会触发）。
            isReadyToRun: function () {
                return { ok: true };
            },
            collectRunPayload: function () { return null; },
            run: function () { return Promise.resolve(); },
        });
    }

    registerWhenReady();
})();
