/* ================================================================
 * content.js — 页面内悬浮按钮 + Shadow DOM 配置面板（v3）
 * v3 新增：
 *   1. 已使用历史配置下拉切换（替代"隐形导入"静态文字），可随时切换历史记录
 *   2. 文案"隐形导入"→"已使用"，更友好
 *   3. 型号解析规则可在面板内修改：起始位置（0 基）/ 长度
 *   4. 文件选项卡增加"导出列配置"可折叠功能区，支持勾选/取消勾选采集项导出列
 * ================================================================ */
(function () {
    'use strict';

    if (window.__CALB_MES_CONTENT_LOADED__) return;
    window.__CALB_MES_CONTENT_LOADED__ = true;

    // v5.6.6：存储读写统一兜底。扩展被重载/更新后，旧页面里的 chrome.storage 调用会同步抛
    // "Extension context invalidated"，Promise 执行器抛错 → 该 Promise 变成「未捕获的拒绝」，
    // 在控制台表现为 Uncaught (in promise)；若调用方没写 catch，后续逻辑也会整条断掉。
    // 这里改为：读取失败回落到空对象 / 写入失败静默返回，调用方仍按"成功"继续，不再产生未捕获拒绝。
    function getStorage(keys) {
        return new Promise((resolve) => {
            try {
                chrome.storage.local.get(keys, (res) => resolve(res || {}));
            } catch (e) {
                console.warn('[CALB MES] storage 读取失败（扩展可能已重载/更新）：', e && e.message);
                resolve({});
            }
        });
    }
    function setStorage(obj) {
        return new Promise((resolve) => {
            try {
                chrome.storage.local.set(obj, () => resolve());
            } catch (e) {
                console.warn('[CALB MES] storage 写入失败（扩展可能已重载/更新）：', e && e.message);
                resolve();
            }
        });
    }

    // 扩展列定义（代码声明的"名称 + 默认勾选"口径，唯一真值）——
    // 提升到 IIFE 顶层：既供面板内联逻辑使用，也供文件末尾"面板初始化前预写 storage"使用。
    // 此前它们定义在面板函数内部作用域，顶层启动代码调用会抛 ReferenceError 被静默吞掉。
    function extraColumnsDefs() {
        const defs = {};
        (state.extraColumns || []).forEach(c => { defs[c.key] = c.selected !== false; });
        return defs;
    }
    function extraColumnsMeta() {
        const meta = {};
        (state.extraColumns || []).forEach(c => { meta[c.key] = c.name || c.key; });
        return meta;
    }

    const SHORTCUT_KEYS = { ctrl: true, shift: true, key: 'K' };
    const RESOURCE_BASE = (window.chrome && chrome.runtime && chrome.runtime.getURL)
        ? chrome.runtime.getURL('') : '';

    // ========== 悬浮按钮 ==========
    const fab = document.createElement('div');
    fab.id = 'calb-mes-fab';
    fab.innerHTML = `
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="#fff" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
            <polyline points="16 18 22 12 16 6"></polyline>
            <polyline points="8 6 2 12 8 18"></polyline>
            <line x1="14" y1="4" x2="10" y2="20"></line>
        </svg>`;
    document.documentElement.appendChild(fab);

    // ========== 面板 ==========
    const host = document.createElement('div');
    host.id = 'calb-mes-panel-host';
    document.documentElement.appendChild(host);
    const shadow = host.attachShadow({ mode: 'closed' });
    // 暴露给 taskModal.js（通过 manifest 的 content_scripts 同步加载，在 content.js 之前执行，
    // 其 init() 会轮询 __CALB_PANEL_SHADOW__，一旦 shadow 创建好就自动挂载按钮与浮层）
    window.__CALB_PANEL_SHADOW__ = shadow;


    const styleEl = document.createElement('style');
    styleEl.textContent = `
        :host, * { box-sizing: border-box; }
        #calb-mes-panel-host { position: fixed !important; top: 0; right: 0; width: 0; height: 0; overflow: visible; z-index: 2147483647; }
        #panel {
            position: fixed; top: 80px; right: 24px; z-index: 2147483647;
            width: 480px; max-height: calc(100vh - 120px);
            background: #fff; border-radius: 12px; overflow: hidden;
            box-shadow: 0 8px 32px rgba(0,0,0,.18), 0 2px 8px rgba(0,0,0,.08);
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
            color: #1f2937; font-size: 13px;
            display: none; flex-direction: column;
            /* UI 统一基准：面板内所有 Tab 栏（项目切换 / 查询模式 / 配置方式）共用同一高度，
               切换任意项目界面时观感一致；以后要调整高度只改这一处。 */
            --calb-tab-h: 36px;
        }
        #panel.show { display: flex; }
        .hd {
            padding: 14px 18px; background: linear-gradient(135deg,#7c6afc,#5b4cf0);
            color: #fff; display: flex; justify-content: space-between; align-items: center;
            flex: 0 0 auto;
        }
        .hd .title { font-size: 15px; font-weight: 600; flex: 1 1 auto; min-width: 0; margin-left: 2px; }
        .hd .hd-right { display: flex; gap: 8px; }
        .hd button {
            background: rgba(255,255,255,.2); border: none; color: #fff; width: 26px; height: 26px;
            border-radius: 6px; cursor: pointer; font-size: 14px; line-height: 1;
        }
        .hd button:hover { background: rgba(255,255,255,.35); }
        .body { padding: 12px 16px 4px; overflow-y: auto; overflow-x: hidden; flex: 1 1 auto; min-height: 0; min-width: 0; }
        .body * { max-width: 100%; }
        .sec { margin-bottom: 10px; min-width: 0; }
        /* 分组标题：加粗 + 左侧紫色竖条 + 浅底色块，突出主次 */
        .sec-title {
            display: flex; justify-content: space-between; align-items: center; gap: 8px;
            margin-bottom: 7px; padding: 6px 10px;
            background: linear-gradient(90deg,#f5f3ff 0%,#faf8ff 100%);
            border-left: 3px solid #6d5efc;
            border-radius: 4px;
        }
        .sec-title .title-text {
            flex: 0 0 auto; font-size: 13px; font-weight: 700; color: #3b2fd6;
            letter-spacing: .2px;
        }
        .sec-title > span:not(.title-text):not(.title-right) {
            font-size: 13px; font-weight: 700; color: #3b2fd6; letter-spacing: .2px;
        }
        .sec-title .title-right { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; justify-content: flex-end; }
        .sec-title .title-right .hint { margin-top: 0; color: #6b7280; font-weight: 500; }
        /* 右上角小图标按钮：型号解析/导出文件列表 */
        .sec-title .btn-manage {
            background: rgba(109,94,252,.08); color: #6d5efc; border: none; cursor: pointer;
            font-size: 11px; padding: 2px 8px; border-radius: 4px; white-space: nowrap; font-weight: 500;
        }
        .sec-title .btn-manage:hover { background: rgba(109,94,252,.18); }
        textarea {
            width: 100%; min-height: 60px; padding: 7px 10px; font-size: 12.5px;
            border: 1px solid #e5e7eb; border-radius: 6px; resize: vertical; outline: none;
            font-family: ui-monospace, Menlo, Consolas, monospace;
        }
        textarea:focus { border-color: #6d5efc; box-shadow: 0 0 0 3px rgba(109,94,252,.12); }
        .row { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; min-width: 0; }
        .btn {
            padding: 6px 12px; border-radius: 6px; border: none; font-size: 12px;
            cursor: pointer; transition: all .15s; white-space: nowrap;
        }
        .btn-primary { background: #6d5efc; color: #fff; }
        .btn-primary:hover:not(:disabled) { background: #5b4cf0; }
        .btn-primary:disabled { background: #c7c2f7; cursor: not-allowed; }
        .btn-ghost { background: #f3f4f6; color: #374151; }
        .btn-ghost:hover { background: #e5e7eb; }
        .btn-link { background: none; border: none; color: #6d5efc; cursor: pointer; font-size: 12px; padding: 2px 4px; }
        .btn-link:hover { text-decoration: underline; }
        .btn-sm { padding: 2px 6px; font-size: 11px; }
        .hint { font-size: 11px; color: #9ca3af; margin-top: 3px; line-height: 1.5; }
        .body.drag-hover { outline: 2px dashed #7c6afc; outline-offset: -6px; background: #f5f3ff; }
        .status {
            padding: 7px 10px; border-radius: 6px; font-size: 12px; margin-bottom: 8px;
            background: #f3f4f6; color: #6b7280;
        }
        .status.ok { background: #ecfdf5; color: #047857; }
        .status.warn { background: #fef3c7; color: #92400e; }
        .status.err { background: #fef2f2; color: #dc2626; }

        /* 模式Tab切换样式（高度统一到 --calb-tab-h，与项目切换 Tab 一致） */
        .mode-tab-group {
            display:flex;
            gap:0;
            /* +2px 为容器上下边框，保证内部 tab 项可视高度精确等于 --calb-tab-h */
            height: calc(var(--calb-tab-h) + 2px);
            margin-bottom:10px;
            border-radius:8px;
            border:1px solid #ddd6fe;
            overflow:hidden;
        }
        .mode-tab-item {
            flex:1;
            display:flex; align-items:center; justify-content:center;
            height:100%; padding:0 16px; line-height:1;
            background:#fff;
            cursor:pointer;
            transition:all .2s;
            text-align:center;
            font-size:13px;
            color:#6b7280;
            font-weight:500;
            border-right:1px solid #ddd6fe;
        }
        .mode-tab-item:last-child {
            border-right:none;
        }
        .mode-tab-item.active {
            background:linear-gradient(135deg,#7c6afc,#5b4cf0);
            color:#fff;
            font-weight:600;
            box-shadow:0 2px 8px rgba(109,94,252,0.25);
        }
        .mode-tab-item:hover:not(.active) {
            background:#f5f3ff;
            color:#4338ca;
        }
        .mode-section {
            transition: all .2s;
        }
        .hidden {
            display:none !important;
        }

        /* 内嵌在①电池包编码区的型号子面板 */
        .models-sub {
            margin-top: 6px; padding: 8px 10px;
            border: 1px solid #ede9fe; border-radius: 6px;
            background: #faf8ff;
        }
        /* 全选复选框（三态联动） */
        .check-cb-label { display:inline-flex; align-items:center; gap:5px; font-size:12px; color:#6d5efc; cursor:pointer; user-select:none; padding:1px 0; }
        .check-cb-label input[type="checkbox"] { width:13px; height:13px; accent-color:#6d5efc; cursor:pointer; margin:0; flex-shrink:0; }
        .check-cb-label input[type="checkbox"]:indeterminate { accent-color:#6d5efc; }
        .check-cb-label .cnt { color:#6b7280; font-variant-numeric:tabular-nums; }
        .check-cb-label .cnt b { color:#4338ca; font-weight:600; }
        .check-cb-label.all { color:#4338ca; font-weight:600; }

        /* 选中计数器行：☑x/y 分组 chip */
        .sel-stats { display:flex; gap:10px; flex-wrap:wrap; align-items:center; font-size:12px; color:#6b7280; margin-top:6px; }
        .sel-stats .stat { display:inline-flex; align-items:center; gap:4px; cursor:pointer; user-select:none; padding:2px 8px; border-radius:10px; background:#f5f3ff; color:#6d5efc; font-variant-numeric:tabular-nums; transition:background .15s; }
        .sel-stats .stat:hover { background:#ede9fe; }
        .sel-stats .stat.none { color:#9ca3af; background:#f3f4f6; cursor:default; }
        .sel-stats .stat input[type="checkbox"] { width:13px; height:13px; accent-color:#6d5efc; cursor:pointer; margin:0; flex-shrink:0; }
        .sel-stats .stat input[type="checkbox"]:indeterminate { accent-color:#6d5efc; }
        .sel-stats .stat b { color:#4338ca; font-weight:600; }
        .sel-stats .stat .lbl { color:#6b7280; font-weight:500; }
        /* 纯展示 chip（无复选框、不可点击、无 hover 反馈） */
        .sel-stats .stat.plain { cursor:default; }
        .sel-stats .stat.plain:not(.none):hover { background:#f5f3ff; }
        .sel-stats .stat.plain.none:hover { background:#f3f4f6; }
        .sel-stats .stat.plain.readonly { background:#f3f4f6; }
        .sel-stats .stat.plain.readonly:hover { background:#f3f4f6; }

        /* 「已使用」行来源徽标：默认项 / 手选 */
        .src-badge {
            display:inline-flex; align-items:center; padding:1px 6px; margin-left:2px;
            border-radius:9px; font-size:11px; line-height:16px; font-weight:600;
            background:#eef2ff; color:#4f46e5; border:1px solid #c7d2fe; white-space:nowrap;
        }
        .src-badge.def { background:#ede9fe; color:#6d5efc; border-color:#c4b5fd; }

        /* 型号清单：纵向滚动；显式关掉横向 */
        .models-list { max-height: 110px; overflow-y: auto; overflow-x: hidden; padding-right: 2px; }

        /* 文件选项卡：仅一个，沿用浅紫块 */
        .files-pane {
            margin-top: 4px;
            border: 1px solid #ede9fe;
            border-radius: 6px; padding: 8px 10px; background: #faf8ff;
            max-height: 180px; overflow-y: auto;
        }
        .item-row { display: flex; align-items: center; padding: 3px 0; gap: 8px; min-width: 0; }
        .item-row label { display: flex; align-items: flex-start; gap: 6px; cursor: pointer; flex: 1; font-size: 12px; min-width: 0; word-break: break-word; }
        .item-row .sub { color: #9ca3af; font-size: 11px; margin-left: 4px; }
        .item-row .badge { font-size: 10px; padding: 1px 5px; border-radius: 3px; background: #ede9fe; color: #6d5efc; margin-left: 4px; }
        .item-row .badge.builtin { background: #f3e8ff; color: #7e22ce; }

        /* 互斥选项 */
        .radio-row { display: flex; gap: 22px; padding: 6px 4px 0; }
        .radio-row label { display: flex; align-items: center; gap: 6px; font-size: 13px; cursor: pointer; color: #374151; font-weight: 500; }

        /* ===== 开关（Switch）组件：蓝色胶囊 + 白圆点，含 On/Off 文字 ===== */
        .calb-switch {
            position: relative; display: inline-flex; align-items: center; cursor: pointer;
            user-select: none; flex: none; vertical-align: middle; padding: 2px;
        }
        .calb-switch input {
            position: absolute; opacity: 0; width: 0; height: 0; margin: 0; pointer-events: none;
        }
        .calb-switch .track {
            position: relative; width: 46px; height: 24px; border-radius: 12px;
            background: #cbd5e1; transition: background .2s ease; flex: none;
        }
        .calb-switch .track .txt {
            position: absolute; top: 0; height: 100%; display: flex; align-items: center;
            font-size: 10px; font-weight: 700; letter-spacing: .4px; transition: opacity .18s ease;
        }
        .calb-switch .track .txt.on { left: 7px; color: #fff; opacity: 0; }
        .calb-switch .track .txt.off { right: 7px; color: #64748b; opacity: 1; }
        .calb-switch .track::after {
            content: ''; position: absolute; top: 2px; left: 2px; width: 20px; height: 20px;
            border-radius: 50%; background: #fff; box-shadow: 0 1px 3px rgba(15,23,42,.3);
            transition: transform .2s cubic-bezier(.4,0,.2,1);
        }
        .calb-switch input:checked + .track { background: #3b82f6; }
        .calb-switch input:checked + .track::after { transform: translateX(22px); }
        .calb-switch input:checked + .track .txt.on { opacity: 1; }
        .calb-switch input:checked + .track .txt.off { opacity: 0; }
        .calb-switch input:focus-visible + .track { box-shadow: 0 0 0 3px rgba(59,130,246,.35); }
        .calb-switch input:disabled + .track { opacity: .5; cursor: not-allowed; }

        /* 进度 */
        .progress-wrap { margin-top: 8px; display: none; }
        .progress-wrap.show { display: block; }
        .progress-bar { height: 6px; background: #f3f4f6; border-radius: 3px; overflow: hidden; }
        .progress-inner { height: 100%; background: linear-gradient(90deg,#7c6afc,#5b4cf0); width: 0; transition: width .3s; }
        .progress-text { font-size: 11px; color: #6b7280; margin-top: 4px; }

        /* ===== 三段式布局：product-measure 底栏（固定，不随主体滚动）===== */
        .pm-ft {
            flex: 0 0 auto;
            padding: 10px 16px 12px;
            background: #fff;
            border-top: 1px solid #f1edff;
            box-shadow: 0 -2px 6px rgba(109,94,252,.05);
            z-index: 2;
        }
        .pm-ft .progress-wrap { margin-top: 8px; }

        /* log-box 已移除（v3.9.25+）：运行日志改为任务完成后按文件分组导出 txt，不在面板内展示 */

        /* 下拉 */
        select.sel {
            padding: 4px 6px; font-size: 12px; border: 1px solid #e5e7eb; border-radius: 4px;
            background: #fff; max-width: 100%; min-width: 0;
        }
        select.sel:focus { border-color: #6d5efc; outline: none; }
        /* 行容器：防止子元素撑破 */
        .row { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; min-width: 0; }

        input[type=file] { display: none; }

        /* 帮助图标 ? + tooltip —— tooltip 位置由 JS 动态设置（.tip-top/.tip-bottom + left 偏移），
           不再写死 left:50%，避免超出面板边界 */
        .help-icon {
            display: inline-flex; align-items: center; justify-content: center;
            width: 14px; height: 14px; border-radius: 50%; border: 1px solid #c4b5fd;
            color: #6d5efc; font-size: 10px; font-weight: 700; cursor: help;
            background: #f5f3ff; line-height: 1; margin-left: 4px; position: relative;
            user-select: none; flex-shrink: 0;
        }
        .help-icon:hover { background: #ede9fe; border-color: #6d5efc; }
        .help-icon .tip {
            visibility: hidden; opacity: 0; position: fixed; z-index: 2147483647;
            background: #fff; color: #4b5563; padding: 8px 10px; border-radius: 6px;
            border: 1px solid #e5e7eb; box-shadow: 0 6px 18px rgba(0,0,0,.15);
            width: max-content; max-width: calc(100vw - 40px);
            font-size: 11.5px; line-height: 1.55;
            font-weight: 400; text-align: left; white-space: normal;
            pointer-events: none; transition: opacity .12s;
            overflow-wrap: break-word; word-break: break-word;
        }
        .help-icon .tip.show { visibility: visible; opacity: 1; }
        .help-icon .tip::after {
            content: ''; position: absolute; left: 50%; transform: translateX(-50%);
            border: 5px solid transparent;
        }
        .help-icon .tip.tip-top::after { bottom: -10px; border-top-color: #fff; filter: drop-shadow(0 1px 0 #e5e7eb); }
        .help-icon .tip.tip-bottom::after { top: -10px; border-bottom-color: #fff; filter: drop-shadow(0 -1px 0 #e5e7eb); }
        .help-icon .tip.tip-top { margin-top: -6px; }
        .help-icon .tip.tip-bottom { margin-top: 6px; }
        /* 小拖放提示图标 */
        .drop-hint {
            display: inline-flex; align-items: center; gap: 4px;
            font-size: 11px; color: #9ca3af; cursor: default; margin-left: 4px;
        }
        .drop-hint .ic {
            width: 16px; height: 16px; border-radius: 4px; background: #ede9fe;
            color: #6d5efc; display: inline-flex; align-items: center; justify-content: center;
            font-size: 10px;
        }
        /* 滚动条美化：用通配选择器覆盖本 Shadow DOM 内所有可滚动容器，
           以后新增的滚动容器会自动套用同一套样式，不会再漏。
           旧写法逐个列举类名，既漏掉了真正会滚动的 .models-list（型号清单，
           即本次反馈"滚动条不对"的那个），又列了 3 个根本不存在的类名
           （.pane / .sec .chk-list / .tip-body），一并修正。

           注意：Chromium 一旦在元素上设了标准属性 scrollbar-width / scrollbar-color，
           就会忽略 ::-webkit-scrollbar 伪元素（这正是之前"细条没生效"的原因）。
           所以标准属性用 @supports 隔离，只给不支持该伪元素的浏览器兜底；
           Chromium 走伪元素拿到精确 6px + 紫色渐变滑块。 */
        @supports not selector(::-webkit-scrollbar) {
            * { scrollbar-width: thin; scrollbar-color: #c4b5fd #f5f3ff; }
        }
        *::-webkit-scrollbar { width: 6px; height: 6px; }
        *::-webkit-scrollbar-track { background: #f5f3ff; border-radius: 3px; }
        *::-webkit-scrollbar-thumb {
            background: linear-gradient(180deg, #c4b5fd, #a78bfa);
            border-radius: 3px;
        }
        *::-webkit-scrollbar-thumb:hover { background: #7c3aed; }
        *::-webkit-scrollbar-corner { background: transparent; }
        /* 纵向滚动容器固定预留滚动条槽位，避免滚动条出现/消失时内容横向抖动 */
        .body, .models-list, .files-pane { scrollbar-gutter: stable; }

        /* 分片与抽样设置卡片 */
        .chunk-settings-card {
            border:1px solid #ede9fe;
            border-radius:8px;
            padding:10px 12px;
            background:linear-gradient(135deg,#faf8ff 0%,#f5f3ff 100%);
            margin-top:8px;
        }
        .chunk-settings-card .chunk-title-row {
            display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;
        }
        .chunk-settings-card .chunk-title {
            font-size:12px;color:#4338ca;font-weight:600;
        }
        .chunk-settings-card .btn-chunk-reset {
            font-size:11px;padding:3px 10px;border-radius:12px;border:1px solid #c4b5fd;
            background:#fff;color:#6d5efc;cursor:pointer;font-weight:500;transition:all .15s;
        }
        .chunk-settings-card .btn-chunk-reset:hover { background:#ede9fe;border-color:#a78bfa; }
        .chunk-row {
            display:flex;align-items:center;gap:8px;margin-top:6px;flex-wrap:wrap;
        }
        .chunk-row label.chunk-label {
            font-size:12px;color:#374151;min-width:168px;font-weight:500;
        }
        .chunk-row input.chunk-num {
            width:72px;padding:4px 8px;border:1px solid #d1d5db;border-radius:5px;font-size:12px;
            font-family:inherit;outline:none;text-align:right;background:#fff;
        }
        .chunk-row input.chunk-num:focus { border-color:#6d5efc;box-shadow:0 0 0 2px rgba(109,94,252,.15); }
        .chunk-row .chunk-unit { font-size:11px;color:#6b7280; }
        .chunk-row .chunk-hint { font-size:11px;color:#9ca3af;margin-left:4px; }
        .chunk-row.virtual-row { display:none; }
        .chunk-row.virtual-row.show { display:flex; }

        /* 时间区间卡片样式 */
        .time-range-card {
            border:1px solid #ede9fe;
            border-radius:8px;
            padding:10px 12px;
            background:linear-gradient(135deg,#faf8ff 0%,#f5f3ff 100%);
            transition:border-color .2s;
        }
        .time-range-card.has-error {
            border-color:#fca5a5;
            background:linear-gradient(135deg,#fff5f5 0%,#fef2f2 100%);
        }
        .time-quick-btn {
            background:#fff;
            border:1px solid #ddd6fe;
            color:#6d5efc;
            font-size:11px;
            padding:3px 8px;
            border-radius:12px;
            cursor:pointer;
            transition:all .15s;
            font-weight:500;
        }
        .time-quick-btn:hover {
            background:#ede9fe;
            border-color:#a78bfa;
        }
        .time-quick-btn.active {
            background:#6d5efc;
            border-color:#6d5efc;
            color:#fff;
        }
        .time-input {
            width:100%;
            padding:6px 8px;
            font-size:12px;
            border:1px solid #e5e7eb;
            border-radius:6px;
            background:#fff;
            transition:all .15s;
            outline:none;
            font-family:inherit;
        }
        .time-input:focus {
            border-color:#6d5efc;
            box-shadow:0 0 0 3px rgba(109,94,252,.12);
        }
        .time-input.error {
            border-color:#ef4444;
            background:#fef2f2;
        }
        .time-input.error:focus {
            box-shadow:0 0 0 3px rgba(239,68,68,.12);
        }
        /* 时间组合控件：日期 + 时 + 分（分钟仅 00/15/30/45 四档，无秒） */
        .time-fields {
            display:flex;
            flex-direction:column;
            gap:8px;
        }
        .time-field-label {
            font-size:11px;color:#6b7280;display:block;margin-bottom:2px;font-weight:500;
        }
        .time-combo {
            display:flex;
            align-items:center;
            gap:4px;
        }
        .time-combo .time-date {
            flex:1 1 auto;min-width:0;width:auto;
        }
        .time-combo .time-unit {
            flex:0 0 auto;width:58px;padding:6px 2px;text-align:center;
        }
        .time-combo .time-sep {
            color:#9ca3af;font-size:13px;font-weight:600;flex:0 0 auto;
        }
        .time-combo.error .time-date,
        .time-combo.error .time-unit {
            border-color:#ef4444;
            background:#fef2f2;
        }

        /* ============ 项目切换 Tab（v5.0.0 新增，插件化多项目入口） ============ */
        /* UI 统一：原 height:65px 为硬编码且未锁定 flex 收缩，而 tab 只有 36px 高，
           底部空出约 20px 白边；各界面/窗口高度下观感不一致。
           改为「统一变量 + 固定不收缩」：8px 上边距 + 36px tab + 1px 下边框 = 45px，
           tab 底对齐（active 的 -1px 下边距正好盖住分隔线），
           切换三个项目界面时 tab 栏高度恒定一致。 */
        .proj-tabs {
            display: flex; gap: 0; padding: 8px 12px 0;
            background: #fff; border-bottom: 1px solid #ede9fe;
            overflow-x: auto; overflow-y: hidden;
            scrollbar-width: none;
            flex: 0 0 auto;
            height: calc(var(--calb-tab-h) + 9px);
            align-items: flex-end;
        }
        .proj-tabs::-webkit-scrollbar { display: none; }
        .proj-tab {
            flex: 0 0 auto; display: inline-flex; align-items: center; justify-content: center;
            gap: 6px; height: var(--calb-tab-h); box-sizing: border-box;
            padding: 0 16px; margin-right: 4px; margin-bottom: -1px;
            font-size: 13px; font-weight: 500; color: #6b7280; line-height: 1;
            background: #faf8ff; border: 1px solid transparent; border-bottom: none;
            border-radius: 8px 8px 0 0; cursor: pointer;
            white-space: nowrap; transition: all .18s;
        }
        .proj-tab:hover:not(.active) { background: #f5f3ff; color: #4338ca; }
        .proj-tab.active {
            color: #4f46e5; background: #fff;
            border-color: #ddd6fe; border-bottom-color: #fff;
            font-weight: 600;
            box-shadow: 0 -2px 6px rgba(109,94,252,.08);
        }
        .proj-tab .ic { font-size: 15px; line-height: 1; display: inline-flex; align-items: center; justify-content: center; width: 16px; height: 16px; }
        .proj-tab > span:last-child { line-height: 1; }
        .plugin-body { display: none; flex-direction: column; flex: 1; min-height: 0; }
        .plugin-body.active { display: flex; }
        /* 当插件提供自己的 body 时，默认的 #body-root 需要隐藏 */
        #body-root.hidden-by-plugin { display: none !important; }
    `;
    shadow.appendChild(styleEl);

    const panel = document.createElement('div');
    panel.id = 'panel';
    panel.innerHTML = `
        <div class="hd">
            <button id="btn-open-opt" title="打开备用配置页">⚙</button>
            <div class="title">CALB MES 数据导出</div>
            <div class="hd-right">
                <button id="btn-close" title="关闭">✕</button>
            </div>
        </div>
        <!-- 项目切换 Tab（v5.0.0 插件化入口，不侵入各项目内部 UI） -->
        <div class="proj-tabs" id="proj-tabs"></div>
        <!-- product-measure 项目的 body 容器：复用 v4.2.0 完整 UI，零改动 -->
        <div class="plugin-body active" id="plugin-body-product-measure" data-plugin-id="product-measure">
        <div class="body" id="body-root">
            <div class="status" id="status">准备就绪。粘贴电池包码并导入配置表后可发起查询。</div>

            <!-- ① 查询条件：两种模式二选一 -->
            <div class="sec">
                <div class="sec-title">
                    <span class="title-text">① 查询条件</span>
                    <span class="title-right" id="code-mode-header-actions">
                        <span id="code-count" class="hint">0 条</span>
                        <button class="btn btn-manage" id="btn-rule-manage" title="在备用配置页管理型号解析规则">⚙ 型号解析</button>
                    </span>
                </div>

                <!-- 模式Tab切换组 -->
                <div class="mode-tab-group">
                    <div class="mode-tab-item active" data-mode="1">
                        <span>📦 电池包条码 + 采集项</span>
                    </div>
                    <div class="mode-tab-item" data-mode="2">
                        <span>⏰ 时间区间 + 采集项</span>
                    </div>
                </div>

                <!-- 电池包编码子卡 -->
                <div id="code-section" class="mode-section" style="margin-bottom:8px;padding:10px;border:1px solid #ede9fe;border-radius:8px;background:#faf8ff;">
                    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;">
                        <div style="font-size:12px;color:#4338ca;font-weight:600;">📦 电池包条码</div>
                        <span id="codes-input-count" class="input-count-badge" style="font-size:11px;color:#6b7280;font-weight:500;">共计 0 条</span>
                    </div>
                    <textarea id="codes-input" placeholder="粘贴电池包码，支持多码"></textarea>
                    <div class="row" id="code-rule-row" style="margin-top:6px;">
                        <span style="font-size:12px;color:#6b7280;">型号规则：</span>
                        <select id="rule-sel" class="sel" title="切换使用的型号解析规则">
                            <option value="">（未选择）</option>
                        </select>
                        <span id="rule-brief" class="hint"></span>
                        <span class="help-icon" tabindex="0">?<span class="tip">0 基索引，起始 5/长度 4 表示从第 6 位开始取 4 位；支持字母/数字/符号，不限字符类型。</span></span>
                    </div>
                </div>

                <!-- 时间区间子卡 -->
                <div id="time-section" class="time-range-card mode-section hidden">
                    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;flex-wrap:wrap;gap:6px;">
                        <div style="font-size:12px;color:#4338ca;font-weight:600;">⏰ 时间区间</div>
                        <div class="row" style="gap:4px;align-items:center;">
                            <span style="font-size:11px;color:#6b7280;">分片步长：</span>
                            <select id="slice-unit-sel" class="sel" style="font-size:11px;padding:2px 4px;border-radius:4px;">
                                <option value="MIN15">15分钟</option>
                                <option value="HOUR1">1小时</option>
                                <option value="HOUR12">12小时</option>
                                <option value="DAY1">1天</option>
                                <option value="WEEK1" selected>1周</option>
                            </select>
                        </div>
                    </div>

                    <!-- 快捷时间按钮 -->
                    <div class="row" style="gap:4px;margin-bottom:8px;flex-wrap:wrap;">
                        <button type="button" class="time-quick-btn" data-offset="1" data-unit="hours">近1小时</button>
                        <button type="button" class="time-quick-btn" data-offset="8" data-unit="hours">近8小时</button>
                        <button type="button" class="time-quick-btn" data-offset="24" data-unit="hours">近24小时</button>
                        <button type="button" class="time-quick-btn" data-offset="7" data-unit="days">近7天</button>
                        <button type="button" class="time-quick-btn" data-offset="30" data-unit="days">近30天</button>
                        <button type="button" class="time-quick-btn" id="btn-time-clear" style="color:#dc2626;">清空</button>
                    </div>

                    <div class="time-fields">
                        <div>
                            <label class="time-field-label">开始时间</label>
                            <div class="time-combo" id="time-from">
                                <input type="date" id="time-from-date" class="time-input time-date">
                                <select id="time-from-hour" class="time-input time-unit" title="开始时间 · 小时"></select>
                                <span class="time-sep">:</span>
                                <select id="time-from-min" class="time-input time-unit" title="开始时间 · 分钟（每 15 分钟一档）"></select>
                            </div>
                        </div>
                        <div>
                            <label class="time-field-label">结束时间</label>
                            <div class="time-combo" id="time-to">
                                <input type="date" id="time-to-date" class="time-input time-date">
                                <select id="time-to-hour" class="time-input time-unit" title="结束时间 · 小时"></select>
                                <span class="time-sep">:</span>
                                <select id="time-to-min" class="time-input time-unit" title="结束时间 · 分钟（每 15 分钟一档）"></select>
                            </div>
                        </div>
                    </div>
                    <div class="hint" id="time-range-hint" style="margin-top:6px;font-size:11px;line-height:1.5;">分钟按 15 分钟一档（00/15/30/45）；不填结束时间将自动取「点击查询」时的当前时刻；时间区间跨度超过分片步长时自动分片查询。</div>
                    <div id="time-duration-display" style="margin-top:4px;font-size:11px;color:#059669;display:none;font-weight:500;"></div>
                </div>

                <!-- 解析到的型号直接显示在这里（下方内嵌），纯时间区间模式下灰置 -->
                <div class="models-sub" id="models-sub">
                    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;">
                        <div class="hint" id="rule-echo" style="color:#4338ca;margin:0;">当前规则：起始 5 / 长度 4（共取 4 位，不限字符类型）</div>
                        <label class="check-cb-label all" title="全部型号全选/取消">
                            <input type="checkbox" id="check-all-models">
                            <span>全选</span>
                        </label>
                    </div>
                    <div class="models-list" id="models-list"><div class="hint" style="padding:4px 0;">粘贴电池包码后按规则自动解析型号；纯时间区间查询无需包码，请手动勾选需要查询的型号和文件分组</div></div>
                    <div class="hint" id="model-missing-warn" style="color:#d97706;display:none;margin-top:4px;"></div>
                </div>
            </div>

            <!-- ② 采集项配置表 + 文件清单（文件清单直接在下方展开） -->
            <div class="sec">
                <div class="sec-title">
                    <span class="title-text">② 采集项配置表</span>
                    <span class="title-right">
                        <button class="btn btn-manage" id="btn-manage-configs" title="在备用配置页查看或管理「历史导入配置」" style="display:none;">📂 导入配置表</button>
                    </span>
                </div>

                <!-- 配置方式Tab切换：互斥（高度统一到 --calb-tab-h，与其它 Tab 栏一致） -->
                <div class="config-mode-tabs" style="display:flex;height:calc(var(--calb-tab-h) + 2px);border-radius:8px;overflow:hidden;margin-bottom:8px;border:1px solid #e5e7eb;">
                    <div class="config-mode-tab active" data-config-mode="import" style="flex:1;display:flex;align-items:center;justify-content:center;height:100%;padding:0;font-size:12px;font-weight:500;cursor:pointer;background:linear-gradient(135deg,#7c6afc,#5b4cf0);color:white;">📂 导入配置表</div>
                    <div class="config-mode-tab" data-config-mode="manual" style="flex:1;display:flex;align-items:center;justify-content:center;height:100%;padding:0;font-size:12px;font-weight:500;cursor:pointer;background:white;color:#6b7280;">⌨️ 手动输入编码</div>
                </div>

                <!-- 配置导入模式区域 -->
                <div id="config-import-area">
                    <div class="row">
                        <button class="btn btn-ghost" id="btn-import">📂 导入配置表 (.xlsx)</button>
                        <input type="file" id="file-input" accept=".xlsx,.xlsm">
                        <span class="drop-hint" title="也可直接拖拽 .xlsx 文件到面板区域导入"><span class="ic">⇪</span> 拖拽导入</span>
                        <span class="help-icon" tabindex="0">?<span class="tip">支持 .xlsx/.xlsm。已设默认项时，面板重新打开或页面刷新会自动选中默认项，并在下拉与"已使用"行标注；面板内手动切换优先于更早设置的默认项。可在备用配置页增删历史、设默认、指定别名。</span></span>
                    </div>
                    <div class="row" style="margin-top:6px;">
                        <span style="font-size:12px;color:#6b7280;">已使用：</span>
                        <select id="history-sel" class="sel" title="切换使用的历史配置">
                            <option value="">（未选择）</option>
                        </select>
                        <span class="src-badge" id="cfg-source-badge" style="display:none;" title="当前配置来源：默认项 / 面板手选"></span>
                        <button class="btn btn-link btn-sm" id="btn-clear-history-use" title="清除当前使用的配置" style="display:none;">清除</button>
                    </div>
                </div>

                <!-- 手动输入采集编码区域（默认隐藏） -->
                <div id="config-manual-area" style="display:none;">
                    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;">
                        <span style="font-size:12px;color:#4338ca;font-weight:600;">⌨️ 手动输入采集编码</span>
                        <span id="manual-codes-count" class="input-count-badge" style="font-size:11px;color:#6b7280;font-weight:500;">共计 0 条</span>
                    </div>
                    <div class="row">
                        <textarea id="manual-codes-input" class="codes-input" placeholder="请输入一个或多个采集编码，支持换行、逗号、分号、空格分隔&#10;例如：&#10;A01_01_001&#10;A01_01_002, A01_01_003; A01_01_004" rows="4" style="width:100%;box-sizing:border-box;border:1px solid #d1d5db;border-radius:6px;padding:8px;font-size:12px;resize:vertical;font-family:monospace;"></textarea>
                    </div>
                    <div class="hint" style="margin-top:4px;font-size:11px;color:#6b7280;">💡 手动输入的采集编码全部按【非虚拟码】处理，无需配置型号，自动按输入顺序编号，导出文件名格式为「序号-采集编码_日期.xlsx」</div>
                </div>

                <!-- 选中计数器：型号☑x/y、文件组☑x/y、采集项总数 -->
                <div class="sel-stats" id="sel-stats" style="margin-top:6px;"></div>

                <!-- 文件清单：直接展开在②下方，不再用 tab 切换 -->
                <div style="margin-top:8px;">
                    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;">
                        <span style="font-size:12px;color:#4338ca;font-weight:600;">📑 文件分组（同编号合并一行）</span>
                        <label class="check-cb-label all" title="全部文件组全选/取消">
                            <span class="cnt files-sel-cnt" style="color:#4338ca;font-weight:600;">0/0</span>
                            <input type="checkbox" id="check-all-files">
                            <span>全选</span>
                        </label>
                    </div>
                    <div class="files-pane" id="files-list-wrap">
                        <div id="files-list"><div class="hint" style="padding:4px 0;">导入配置表或手动输入采集编码后展示可选采集项列表</div></div>
                    </div>
                </div>
            </div>

            <!-- ③ 导出设置：导出列配置 + 导出规则（导出相关功能统一收拢在本模块） -->
            <div class="sec">
                <div class="sec-title">
                    <span class="title-text">③ 导出设置</span>
                    <span class="title-right">
                        <button class="btn btn-manage" id="btn-cols-manage" title="在备用配置页管理导出文件列表配置">⚙ 导出文件列表</button>
                    </span>
                </div>
                <div class="row">
                    <span style="font-size:12px;color:#6b7280;">导出列配置：</span>
                    <select id="cols-sel" class="sel" title="切换使用的导出列配置">
                        <option value="">（未选择）</option>
                    </select>
                    <span id="cols-brief" class="hint"></span>
                    <span class="help-icon" tabindex="0">?<span class="tip">固定 8 列（产品条码/采集项名称/采集项/采集值/判定结果/采集日期/最小值/最大值）始终导出，虚拟码清单列也固定导出；可扩展列（如"采集人"）需在备用配置页勾选。</span></span>
                </div>
                <div class="radio-row" id="export-mode-row" style="align-items:center;margin-top:6px;">
                    <span style="font-size:12px;color:#6b7280;">导出规则：</span>
                    <label><input type="radio" name="exportMode" value="merge" checked> 同文件 ID 合并导出</label>
                    <label><input type="radio" name="exportMode" value="split"> 按型号分开导出</label>
                    <span class="help-icon" tabindex="0">?<span class="tip">文件名以"文件编号"开头（不加任何前缀标志），编号按导入表格原样使用（仅去两头空格，不做数字校验/截取），支持 "A3"、"KK"、"CJ-9" 等自定义编号。<br><br>• 合并导出：编号-名称<br>• 分开导出：编号-型号-名称<br>• 原数据文件以 "_原数据" 结尾区分，两种规则均保留原数据/正式数据双份导出。<br><br><b>名称处理</b>：非法字符（\ / : * ? " &lt; &gt; |）替换为 "-"；程序自动生成的"未命名/以编号占位"分组显示为"未命名"；<b>配置表中指定的"导出文件名称"原样保留，不压缩、不截断</b>（长度与配置表完全一致）。<br><br>导出为 Excel (.xlsx)，列宽自适应、首行冻结并带自动筛选。</span></span>
                </div>
                <div class="radio-row" id="cpk-row" style="align-items:center;gap:10px;margin-top:6px;">
                    <span style="font-size:12px;color:#6b7280;">CPK计算：</span>
                    <label class="calb-switch" title="开启：计算 CPK 并生成汇总表；关闭：跳过 CPK 计算">
                        <input type="checkbox" id="cpk-switch" checked>
                        <span class="track"><span class="txt on">On</span><span class="txt off">Off</span></span>
                    </label>
                    <span id="cpk-switch-txt" style="font-size:12px;color:#374151;font-weight:500;">✅ 计算CPK并生成汇总表</span>
                    <span class="help-icon" tabindex="0">?<span class="tip">关闭时：<br>1. 跳过所有CPK过程能力计算，提升导出速度<br>2. 汇总表仅保留基础信息列（测点名称/数据量统计等），不展示Cp/Cpu/Cpl/Cpk/Ca/能力评价等CPK相关列<br>默认开启（计算CPK）。</span></span>
                </div>
                <div class="radio-row" id="merge-all-row" style="align-items:center;gap:10px;margin-top:6px;">
                    <span style="font-size:12px;color:#6b7280;">文件合并：</span>
                    <label class="calb-switch" title="开启：所有查询返回的数据合并为一个 Excel 文件导出；关闭：每个采集项/型号独立导出文件">
                        <input type="checkbox" id="merge-all-switch">
                        <span class="track"><span class="txt on">On</span><span class="txt off">Off</span></span>
                    </label>
                    <span id="merge-all-switch-txt" style="font-size:12px;color:#374151;font-weight:500;">📦 各文件独立导出</span>
                    <span class="help-icon" tabindex="0">?<span class="tip">开启时：<br>1. 不按测点/型号拆分文件，全部查询结果合并为一份 Excel 导出<br>2. CPK预处理数据单独另存一份文件（CPK开关开启时）<br>3. 每行数据会自动追加「来源文件」「采集项编码」两列，便于溯源<br>关闭时：每个文件分组（分型号时含型号）独立导出一份Excel，符合原有行为。<br>默认关闭（各文件独立导出）。</span></span>
                </div>
            </div>

            <!-- ④ 分片与抽样配置（仅「电池包条码 + 采集项」模式生效） -->
            <div class="sec" id="chunk-settings-sec">
                <div class="sec-title">
                    <span class="title-text">④ 分片与抽样</span>
                    <span class="title-right">
                        <button class="btn btn-chunk-reset" id="btn-chunk-reset" title="一键重置三项为代码默认值">使用默认</button>
                    </span>
                </div>
                <div class="chunk-settings-card" style="margin-top:0;">
                    <div class="chunk-row">
                        <label class="chunk-label" for="chunk-size-query" title="电池包条码查询采集项时，每批打包的查询条数（步长 50，默认 200，范围 100~600）">采集项分片大小：</label>
                        <input type="number" id="chunk-size-query" class="chunk-num" min="100" max="600" step="50" value="200">
                        <span class="chunk-unit">条/批</span>
                        <span class="chunk-hint">（步长 50，默认 200，范围 100~600）</span>
                    </div>
                    <div class="chunk-row virtual-row" id="chunk-virtual-row">
                        <label class="chunk-label" for="chunk-size-virtual" title="查询虚拟码绑定关系时，每批打包的电池包码数量（步长 10，默认 20，范围 10~50）">虚拟码查询分片大小：</label>
                        <input type="number" id="chunk-size-virtual" class="chunk-num" min="10" max="50" step="10" value="20">
                        <span class="chunk-unit">条/批</span>
                        <span class="chunk-hint">（步长 10，默认 20，范围 10~50；仅虚拟码查询时生效）</span>
                    </div>
                    <div class="chunk-row virtual-row" id="chunk-sample-row">
                        <label class="chunk-label" for="chunk-sample-ratio" title="虚拟码绑定时，按比例随机抽取部分包码做绑定查询，分母越小抽取越多">电池包随机抽样比例：</label>
                        <span class="chunk-unit">1 /</span>
                        <input type="number" id="chunk-sample-ratio" class="chunk-num" min="1" step="1" value="8">
                        <span class="chunk-hint">（分母为整数，最小 1=全量，默认 8）</span>
                    </div>
                </div>
            </div>
        </div>
        <!-- product-measure 底栏（固定，不随内容滚动） -->
        <div class="pm-ft" id="pm-ft">
            <button class="btn btn-primary" id="btn-run" disabled style="width:100%;padding:9px;font-size:13px;">🚀 开始查询导出</button>
            <div class="hint" id="btn-disabled-reason" style="color:#dc2626;display:none;"></div>
            <div class="progress-wrap" id="progress-wrap">
                <div class="progress-bar"><div class="progress-inner" id="progress-inner"></div></div>
                <div class="progress-text" id="progress-text">初始化…</div>
            </div>
        </div>
        </div><!-- /plugin-body-product-measure -->
    `;
    shadow.appendChild(panel);

    // 面板外样式
    const extStyle = document.createElement('style');
    extStyle.textContent = `
        #calb-mes-fab{position:fixed;top:80px;right:24px;z-index:2147483646;width:44px;height:44px;border-radius:50%;background:linear-gradient(135deg,#7c6afc,#5b4cf0);box-shadow:0 4px 14px rgba(109,94,252,.45);cursor:pointer;display:flex;align-items:center;justify-content:center;transition:transform .18s,box-shadow .18s;user-select:none;}
        #calb-mes-fab:hover{transform:scale(1.08);box-shadow:0 6px 20px rgba(109,94,252,.55);}
        #calb-mes-fab.dragging{transition:none;cursor:grabbing;}
        #calb-mes-panel-host{all:initial;}
    `;
    (document.head || document.documentElement).appendChild(extStyle);

    // ========== 状态 ==========
    const state = {
        codes: [],
        parsedModels: {},
        selectedModels: new Set(),
        config: null,
        selectedFilesByFileId: new Map(), // fileId -> Set(model)
        exportMode: 'merge',
        running: false,
        activeHistoryId: null, // 当前下拉选择的历史配置 id
        configDefId: null, // 备用配置页指定的"默认历史导入配置"id（用于展示同步）
        parseRule: { start: 5, len: 4 }, // 型号解析规则（0 基）
        parseRuleId: null, // 当前生效的规则记录 id（代码默认时为 null）
        parseRuleDefId: null, // 备用配置页指定的默认规则 id
        colsId: null, // 当前生效的列配置记录 id（代码默认时为 null）
        colsDefId: null, // 备用配置页指定的默认列配置 id
        _parsedOnce: false, // 是否已做过首次解析（用于保持勾选状态）
        deselectedModels: new Set(), // 用户手动取消的型号（不因规则变更自动恢复）
        exportColumns: {}, // { key: true/false }，未设置视为 true（默认导出）
        configMode: 'import', // 配置模式：import=导入配置表，manual=手动输入采集编码
        manualCodes: [], // 手动输入的采集编码列表
        // ===== 时间区间查询状态 =====
        timeRange: {
            from: null, // Date 对象
            to: null,   // Date 对象
            fromInput: '', // 输入框原始值
            toInput: '',   // 输入框原始值
        },
        sliceUnit: 'WEEK1', // 默认分片步长：1周
        queryMode: 1, // 1=仅包码，2=仅时间区间，3=包码+时间区间
        // ===== 分片与抽样配置（代码默认值）=====
        CHUNK_DEFAULTS: Object.freeze({ queryChunk: 200, virtualChunk: 20, sampleRatio: 8 }),
        queryChunk: 200,        // 采集项查询分片大小（条/批），步长50，范围100~600
        virtualChunk: 20,       // 虚拟码查询分片大小（条/批），步长10，范围10~50
        sampleRatio: 8,         // 虚拟码抽样分母：1/N，N=1 取全量，默认 8
        // 8 个基础列：固定导出，不可取消/调整
        fixedColumns: [
            { key: 'materialLotCode', name: '产品条码' },
            { key: 'tagDescription',  name: '采集项名称' },
            { key: 'tagCode',         name: '采集项' },
            { key: 'tagValue',        name: '采集值' },
            { key: 'tagCalculateResult', name: '判定结果' },
            { key: 'recordDate',      name: '采集日期' },
            { key: 'minimumValue',    name: '最小值' },
            { key: 'maximalValue',    name: '最大值' },
        ],
        // 可扩展列：后续手动在此数组追加项，才会出现在勾选区
        // 每项格式：{ key: 'xxx', name: '列名', selected: true/false }
        //   · key      —— 对应 MES 接口返回字段名（导出取值用）
        //   · name     —— Excel 表头显示名
        //   · selected —— 默认是否导出（false 表示默认不勾选，需在配置页手动勾选）
        extraColumns: [
            { key: 'equipNum',            name: '设备编码',   selected: false },
            { key: 'equipName',           name: '设备名称',   selected: false },
            { key: 'userName',            name: '采集人',     selected: false },
            { key: 'tagGroupCode',        name: '采集组',     selected: false },
            { key: 'tagGroupDescription', name: '采集组名称', selected: false },
            { key: 'operationName',       name: '工艺',       selected: false },
            { key: 'operationDesc',       name: '工艺名称',   selected: false },
            { key: 'workCellCode',        name: 'WKC',        selected: false },
            { key: 'workCellName',        name: 'WKC名称',    selected: false },
            { key: 'eoNum',               name: '工单号',     selected: false },
        ],
    };

    // 属性/文本转义：文件编号支持自定义（可能含引号、尖括号等），写入 HTML 前统一转义
    function escAttr(s) {
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    // ===== 文件列表展示用的名称 =====
    // 程序自动生成的占位名（形如 "#2（5510/5800未命名，以编号占位，建议补全）"）→ "未命名"；
    // **配置表里指定的"导出文件名称"不压缩、不截断**，原样展示（超长由容器换行，完整名另附 title）。
    function shortFileLabel(name, fromConfig) {
        let s = String(name == null ? '' : name).trim().replace(/\s+/g, ' ');
        if (!s) return '未命名';
        // 非配置表来源（程序生成的占位名，一律以 "#" 开头）→ 未命名
        if (!fromConfig && s.charAt(0) === '#') return '未命名';
        // 去掉程序附加的"（…以编号占位…）"提示段（不属于配置表名称）
        const cleaned = s.replace(/（[^）]*以编号占位[^）]*）/g, '').trim();
        return cleaned || '未命名';
    }

    const _sel = (s) => {
        if (typeof s !== 'string') return s;
        if (s.startsWith('#') || s.startsWith('.') || s.startsWith('[') || s.startsWith(':') || s.startsWith('*')) return s;
        return '#' + CSS.escape(s);
    };
    const $ = (sel, root) => (root || shadow).querySelector(_sel(sel));
    const $$ = (sel, root) => (root || shadow).querySelectorAll(_sel(sel));
    function $on(selOrEl, event, handler, opts) {
        const el = (typeof selOrEl === 'string') ? $(selOrEl) : selOrEl;
        if (!el) { console.warn('[CALB MES] 元素未就绪，跳过绑定：', selOrEl); return null; }
        el.addEventListener(event, handler, opts);
        return el;
    }

    // CPK 开关读取：以面板内开关的真实状态为准（默认开启）。
    // 统一出口，避免"实际下发的 cpkEnabled"与"日志记录的 cpkEnabled"不一致。
    function readCpkEnabled() {
        try {
            const el = shadow.getElementById('cpk-switch');
            return el ? !!el.checked : true;
        } catch (e) { return true; }
    }

    // 同步开关右侧文案
    function syncCpkSwitchText() {
        const el = shadow.getElementById('cpk-switch-txt');
        if (!el) return;
        const on = readCpkEnabled();
        el.textContent = on ? '✅ 计算CPK并生成汇总表' : '❌ 不计算CPK';
        el.style.color = on ? '#374151' : '#6b7280';
    }

    // 所有文件合并导出 开关读取（默认关闭）
    function readMergeAllEnabled() {
        try {
            const el = shadow.getElementById('merge-all-switch');
            return el ? !!el.checked : false;
        } catch (e) { return false; }
    }
    function syncMergeAllSwitchText() {
        const el = shadow.getElementById('merge-all-switch-txt');
        if (!el) return;
        const on = readMergeAllEnabled();
        el.textContent = on ? '✅ 所有文件合并为一份' : '📦 各文件独立导出';
        el.style.color = on ? '#374151' : '#6b7280';
    }

    let _initTries = 0;
    function initPanel() {
        _initTries++;
        // 先渲染项目切换 Tab（v5.0.0 插件化入口）
        renderProjectTabs();

        const MUST_HAVE = ['codes-input','btn-open-opt','btn-close','btn-import','file-input',
            'sel-stats','history-sel','btn-clear-history-use',
            'check-all-models','models-list','check-all-files','files-list',
            'rule-sel','rule-brief','btn-rule-manage','cols-sel','cols-brief','btn-cols-manage','btn-manage-configs','rule-echo',
            'btn-run','btn-disabled-reason','status','progress-wrap','progress-inner','progress-text','code-count',
            'time-from','time-to','slice-unit-sel','time-range-hint','time-duration-display','btn-time-clear',
            'time-from-date','time-from-hour','time-from-min','time-to-date','time-to-hour','time-to-min',
            'manual-codes-input'];
        const missing = MUST_HAVE.filter(id => !$(id));
        if (missing.length) {
            if (_initTries < 30) { requestAnimationFrame(initPanel); return; }
            console.warn('[CALB MES] 面板元素等待超时，缺失：', missing);
        }
        bindAll();
    }

    // ========== 项目切换 Tab 渲染（v5.0.0 新增） ==========
    // 遍历 CALB_PLUGINS.list() 为每个已注册插件生成 Tab；
    // product-measure 不提供 renderBody，复用现有 #body-root 容器（保证旧逻辑零破坏）；
    // 其他插件若提供 renderBody，则按需新建 plugin-body-xxx 容器挂载其 UI。
    function renderProjectTabs() {
        const tabsEl = shadow.getElementById('proj-tabs');
        if (!tabsEl || !window.CALB_PLUGINS) return;
        const list = window.CALB_PLUGINS.list();
        // 渲染前按默认 Tab 配置先把激活项调整到用户指定项（首次打开时 preloadDefaultTab 可能还没回调到，
        // 此时若 _defaultTabCached 已就绪则优先使用；否则首帧以现有 activeId 渲染，回调后再补切）。
        const wantId = (_defaultTabCached && window.CALB_PLUGINS.get(_defaultTabCached))
            ? _defaultTabCached : window.CALB_PLUGINS.getActiveId();
        if (wantId && wantId !== window.CALB_PLUGINS.getActiveId()) {
            window.CALB_PLUGINS.setActive(wantId);
        }
        const activeId = window.CALB_PLUGINS.getActiveId();

        // 渲染 Tab 按钮
        tabsEl.innerHTML = list.map(p => {
            const isActive = p.id === activeId;
            return `<div class="proj-tab ${isActive?'active':''}" data-plugin-id="${p.id}" title="${p.description || p.name}">
                <span class="ic">${p.icon || '📊'}</span>
                <span>${p.name || p.id}</span>
            </div>`;
        }).join('');

        // 为每个提供了 renderBody 的插件创建 body 容器（product-measure 已有 DOM，跳过）
        list.forEach(p => {
            if (!p.renderBody) return;
            let bodyEl = shadow.getElementById('plugin-body-' + p.id);
            if (!bodyEl) {
                bodyEl = document.createElement('div');
                bodyEl.id = 'plugin-body-' + p.id;
                bodyEl.className = 'plugin-body';
                bodyEl.setAttribute('data-plugin-id', p.id);
                // 插到 product-measure body 之后（tabs 之后是第一个 body，之后 append）
                panel.appendChild(bodyEl);
                try { p.renderBody(bodyEl); } catch (e) { console.warn('[CALB_PLUGINS]', p.id, 'renderBody 异常：', e); }
            }
        });

        // 初始激活态
        switchProjectTab(activeId, true);
        // 首帧渲染完成后，标记插件宿主已启动，后续新注册的插件不再抢占激活项
        if (window.CALB_PLUGINS && window.CALB_PLUGINS.markBootstrapped) {
            window.CALB_PLUGINS.markBootstrapped();
        }
    }

    function switchProjectTab(targetId, initial) {
        if (!targetId) return;
        const list = window.CALB_PLUGINS.list();
        const p = window.CALB_PLUGINS.get(targetId);
        if (!p) return;

        // Tab 高亮切换
        shadow.querySelectorAll('.proj-tab').forEach(t => {
            t.classList.toggle('active', t.dataset.pluginId === targetId);
        });
        // body 显示切换
        shadow.querySelectorAll('.plugin-body').forEach(b => {
            b.classList.toggle('active', b.getAttribute('data-plugin-id') === targetId);
        });
        // 同步宿主激活状态（会触发 onActivate/onDeactivate 回调）
        if (!initial) {
            window.CALB_PLUGINS.setActive(targetId);
        }
        // 隐藏默认 body-root 当切换到自定义 body 的插件时；product-measure 仍用 body-root
        const bodyRoot = shadow.getElementById('body-root');
        if (bodyRoot) {
            const isBuiltinPM = targetId === 'product-measure';
            bodyRoot.classList.toggle('hidden-by-plugin', !isBuiltinPM);
        }
    }

    function bindAll() {
        // ========== 项目切换 Tab 点击事件（v5.0.0 插件化入口） ==========
        const projTabs = shadow.getElementById('proj-tabs');
        if (projTabs) {
            projTabs.addEventListener('click', (e) => {
                const tab = e.target.closest('.proj-tab');
                if (!tab) return;
                const id = tab.dataset.pluginId;
                if (id && id !== window.CALB_PLUGINS.getActiveId()) {
                    switchProjectTab(id, false);
                }
            });
        }

        // ========== CPK 开关（switch）：状态变化时同步右侧文案 ==========
        const cpkSw = shadow.getElementById('cpk-switch');
        if (cpkSw) {
            cpkSw.addEventListener('change', syncCpkSwitchText);
            syncCpkSwitchText();
        }

        // ========== 所有文件合并导出 开关 ==========
        const mergeAllSw = shadow.getElementById('merge-all-switch');
        if (mergeAllSw) {
            mergeAllSw.addEventListener('change', syncMergeAllSwitchText);
            syncMergeAllSwitchText();
        }

        // ========== 分片与抽样配置 ==========
        const CHUNK_STORAGE_KEY = 'calb_chunk_settings';
        function clampChunkQuery(v) {
            const n = parseInt(v, 10);
            if (!n || isNaN(n)) return state.CHUNK_DEFAULTS.queryChunk;
            const snapped = Math.round(n / 50) * 50; // 吸附到 50 的档位（100/150/…/600）
            return Math.min(600, Math.max(100, snapped)); // 下限 100、上限 600
        }
        function clampChunkVirtual(v) {
            const n = parseInt(v, 10);
            if (!n || isNaN(n)) return state.CHUNK_DEFAULTS.virtualChunk;
            const snapped = Math.round(n / 10) * 10; // 吸附到 10 的档位（10/20/…/50）
            return Math.min(50, Math.max(10, snapped)); // 下限 10、上限 50
        }
        function clampSampleRatio(v) {
            const n = parseInt(v, 10);
            if (!n || isNaN(n)) return state.CHUNK_DEFAULTS.sampleRatio;
            return Math.max(1, Math.floor(n));
        }
        function applyChunkStateToUI() {
            const q = shadow.getElementById('chunk-size-query');
            const v = shadow.getElementById('chunk-size-virtual');
            const s = shadow.getElementById('chunk-sample-ratio');
            if (q) q.value = String(state.queryChunk);
            if (v) v.value = String(state.virtualChunk);
            if (s) s.value = String(state.sampleRatio);
            updateVirtualChunkVisibility();
        }
        function saveChunkSettings() {
            try { setStorage({ [CHUNK_STORAGE_KEY]: { queryChunk: state.queryChunk, virtualChunk: state.virtualChunk, sampleRatio: state.sampleRatio } }); } catch (e) {}
        }
        // 「④ 分片与抽样」整张卡片的显隐：仅在「电池包条码 + 采集项」模式（queryMode !== 2）生效。
        // 时间区间模式没有电池包码，既不会做虚拟码绑定查询、也不会做虚拟码二次联查，
        // 因此整张卡片（含第一项采集项分片）在该模式下不展示。
        function updateChunkCardVisibility() {
            const sec = shadow.getElementById('chunk-settings-sec');
            if (!sec) return;
            const isPackMode = state.queryMode !== 2;
            sec.classList.toggle('hidden', !isPackMode);
        }
        function updateVirtualChunkVisibility() {
            // 后两项（虚拟码查询分片大小 / 电池包随机抽样比例）仅在「电池包条码 + 采集项」模式下，
            // 且确实需要走虚拟码绑定查询逻辑时才展示。
            const vrow = shadow.getElementById('chunk-virtual-row');
            const srow = shadow.getElementById('chunk-sample-row');
            const show = state.queryMode !== 2 && !!(state._hasVirtualActive);
            if (vrow) vrow.classList.toggle('show', show);
            if (srow) srow.classList.toggle('show', show);
        }
        // 实时重算「虚拟码查询分片大小 / 电池包随机抽样比例」两行的显隐，
        // 口径与点击"开始查询导出"时的最终判定保持一致：
        //   ① 当前为配置表模式（手动输入编码模式全部按非虚拟码处理 → 恒不显示）
        //   ② 配置表中存在"虚拟码"文件分组，且该分组被勾选、且其所属型号已被选中
        // 此前该判定只在点击导出按钮时才执行，用户在配置阶段（导入配置表、勾选型号/文件分组）
        // 看不到这两项；现改为在勾选/导入/解析等状态变化时即时重算并展示。
        function refreshVirtualChunkVisibility() {
            // 整卡显隐：仅「电池包条码 + 采集项」模式展示「④ 分片与抽样」卡片
            updateChunkCardVisibility();
            // 判定「是否需要走电池包码查询虚拟码（含虚拟码二次联查）」：
            //  ① 当前为「电池包条码 + 采集项」模式（时间区间模式无包码，不存在虚拟码查询）；
            //  ② 非手动输入编码模式（手动模式无配置表、全部按非虚拟码处理）；
            //  ③ 配置表已导入，且至少有一个"虚拟码"文件分组被勾选；
            //  ④ 该虚拟分组所属型号被本次包码解析命中并选中。
            // fileId 可能是数字或字符串，两种键都尝试一次，避免类型差异导致漏判。
            let show = false;
            try {
                if (state.queryMode !== 2
                    && state.configMode !== 'manual'
                    && state.config && Array.isArray(state.config.models)
                    && state.selectedFilesByFileId) {
                    const models = state.config.models;
                    for (let i = 0; i < models.length && !show; i++) {
                        const mm = models[i];
                        // 型号需已被本次包码解析命中并处于选中态
                        if (!state.selectedModels || !state.selectedModels.has(mm.model)) continue;
                        const parsed = state.parsedModels || {};
                        if (!Object.prototype.hasOwnProperty.call(parsed, mm.model)) continue;
                        const groups = mm.groups || [];
                        for (let j = 0; j < groups.length; j++) {
                            const g = groups[j];
                            if (!g.virtual) continue;
                            const sel = state.selectedFilesByFileId.get(g.fileId)
                                || state.selectedFilesByFileId.get(String(g.fileId));
                            // 该虚拟分组被勾选，且该型号在选中集合内
                            if (sel && sel.has(mm.model)) { show = true; break; }
                        }
                    }
                }
            } catch (e) { show = false; }
            state._hasVirtualActive = show;
            updateVirtualChunkVisibility();
        }
        // 从 storage 恢复配置
        getStorage(CHUNK_STORAGE_KEY).then(s => {
            const saved = s && s[CHUNK_STORAGE_KEY];
            if (saved && typeof saved === 'object') {
                // 旧版默认值迁移：旧代码默认 330（旧步长 110 的档位）不属于新档位（50 的倍数），
                // 视为"用户未自定义"，直接采用新默认 200；其余值按新规则（步长 50 / 范围 100~600）吸附。
                const rawQuery = parseInt(saved.queryChunk, 10);
                state.queryChunk = (rawQuery === 330) ? 200 : clampChunkQuery(saved.queryChunk);
                state.virtualChunk = clampChunkVirtual(saved.virtualChunk);
                state.sampleRatio = clampSampleRatio(saved.sampleRatio);
            }
            applyChunkStateToUI();
        }).catch(() => { applyChunkStateToUI(); });
        // 事件绑定
        const qInp = shadow.getElementById('chunk-size-query');
        const vInp = shadow.getElementById('chunk-size-virtual');
        const sInp = shadow.getElementById('chunk-sample-ratio');
        if (qInp) {
            qInp.addEventListener('change', () => {
                state.queryChunk = clampChunkQuery(qInp.value);
                qInp.value = String(state.queryChunk);
                saveChunkSettings();
            });
        }
        if (vInp) {
            vInp.addEventListener('change', () => {
                state.virtualChunk = clampChunkVirtual(vInp.value);
                vInp.value = String(state.virtualChunk);
                saveChunkSettings();
            });
        }
        if (sInp) {
            sInp.addEventListener('change', () => {
                state.sampleRatio = clampSampleRatio(sInp.value);
                sInp.value = String(state.sampleRatio);
                saveChunkSettings();
            });
        }
        const resetBtn = shadow.getElementById('btn-chunk-reset');
        if (resetBtn) {
            resetBtn.addEventListener('click', () => {
                state.queryChunk = state.CHUNK_DEFAULTS.queryChunk;
                state.virtualChunk = state.CHUNK_DEFAULTS.virtualChunk;
                state.sampleRatio = state.CHUNK_DEFAULTS.sampleRatio;
                applyChunkStateToUI();
                saveChunkSettings();
                // 按钮文字临时反馈（2 秒后恢复）
                const orig = resetBtn.textContent;
                resetBtn.textContent = '✓ 已重置';
                resetBtn.style.color = '#059669';
                resetBtn.style.borderColor = '#6ee7b7';
                setTimeout(() => {
                    resetBtn.textContent = orig;
                    resetBtn.style.color = '';
                    resetBtn.style.borderColor = '';
                }, 1600);
            });
        }

        // ========== 悬浮按钮拖拽 ==========
        let dragging = false, sx=0, sy=0, ox=0, oy=0;
        fab.addEventListener('mousedown', (e) => {
            dragging = false; sx = e.clientX; sy = e.clientY;
            const rect = fab.getBoundingClientRect(); ox = rect.left; oy = rect.top;
            fab.classList.add('dragging');
            const onMove = (ev) => {
                if (!dragging && (Math.abs(ev.clientX-sx)>3 || Math.abs(ev.clientY-sy)>3)) dragging = true;
                if (!dragging) return;
                const x = Math.max(4, Math.min(window.innerWidth-48, ox + ev.clientX - sx));
                const y = Math.max(4, Math.min(window.innerHeight-48, oy + ev.clientY - sy));
                fab.style.left = x+'px'; fab.style.top = y+'px'; fab.style.right = 'auto';
                panel.style.top = Math.min(y, window.innerHeight - 80) + 'px';
                panel.style.right = (window.innerWidth - x - 44) + 'px';
                panel.style.left = 'auto';
            };
            const onUp = () => {
                document.removeEventListener('mousemove', onMove);
                document.removeEventListener('mouseup', onUp);
                fab.classList.remove('dragging');
                setTimeout(() => { dragging = false; }, 50);
            };
            document.addEventListener('mousemove', onMove);
            document.addEventListener('mouseup', onUp);
        });
        fab.addEventListener('click', (e) => {
            if (dragging) { e.stopPropagation(); return; }
            togglePanel();
        });

        function togglePanel() {
            panel.classList.toggle('show');
            if (panel.classList.contains('show')) {
                // 每次打开面板都按存储重新解析"默认项"（默认项优先），
                // 保证在备用配置页"设为默认"之后，重新打开面板 / 刷新页面即选中默认项并同步展示。
                trySilentImport().then(() => {
                    const ci = $('codes-input');
                    // 仅当代码框已有内容时才重解析，避免空值触发 parseCodes 造成状态抖动
                    if (ci && ci.value) parseCodes(ci.value);
                }).catch(() => {});
                // 每次打开面板都应用一次"默认启动 Tab"——用户在备用配置页修改后无需刷新页面，
                // 下次打开面板即直接落到配置指定的 Tab。若用户临时手动切过其他 Tab，
                // 关闭再打开仍会回到默认（符合"默认启动"语义）。
                preloadDefaultTab();
            }
        }

        $on('btn-close', 'click', () => panel.classList.remove('show'));
        $on('btn-open-opt', 'click', () => {
            if (chrome.runtime && chrome.runtime.sendMessage) {
                chrome.runtime.sendMessage({ type: 'open_options' });
            }
        });
        document.addEventListener('keydown', (e) => {
            if (e.ctrlKey && e.shiftKey && (e.key === 'K' || e.key === 'k')) { e.preventDefault(); togglePanel(); }
            if (e.key === 'Escape' && panel.classList.contains('show')) panel.classList.remove('show');
        });

        // （原 tab 切换已移除：型号清单内嵌到①电池包编码区，文件清单直接展开在②配置表区，无需再切换）

        // 跳转到备用配置页（型号规则管理 / 列配置管理 / 历史导入配置）
        $on('btn-rule-manage', 'click', () => openOptions('parse-rule'));
        $on('btn-cols-manage', 'click', () => openOptions('cols'));
        $on('btn-manage-configs', 'click', () => openOptions('config-history'));
        function openOptions(_area) {
            try {
                if (chrome.runtime && chrome.runtime.sendMessage) {
                    chrome.runtime.sendMessage({ type: 'open_options', focus: _area });
                }
            } catch(_) {}
        }

        // 型号片段提取：从 start（0 基）起截取 len 个字符，**不限制字符类型**
        // （字母 / 数字 / 下划线 / 连字符 / 其他符号均可），仅"长度不足"或"片段为空白"时返回 null。
        function extractModelFromCode(code, start, len) {
            const s = Number(start) >= 0 ? Math.floor(Number(start)) : 5;
            const l = Number(len) > 0 ? Math.floor(Number(len)) : 4;
            if (typeof code !== 'string' || code.length < s + l) return null;
            const t = code.substring(s, s + l);
            return t.trim() ? t : null;
        }

        // ========== 包码输入 ==========
        $on('codes-input', 'input', (e) => {
            if (state.configMode === 'manual') {
                // 手动输入编码模式：包码仅作为查询维度（runner 侧对手动模式全部下发），
                // 不做型号解析，避免污染手动编码的文件列表与选中状态。
                // v5.6.26 FIX：去重，和主流程统一
                const raw = (e.target.value || '').split(/[\r\n,;；,\s\t]+/).map(s => s.trim()).filter(Boolean);
                const seen = new Set();
                state.codes = [];
                raw.forEach(c => { if (!seen.has(c)) { seen.add(c); state.codes.push(c); } });
            } else {
                parseCodes(e.target.value);
            }
            refreshBtnState();
            refreshInputCounts();
        });
        // 时间区间控件事件监听（日期 / 时 / 分 三件套，任一变化走同一处理）
        ['time-from', 'time-to'].forEach(prefix => {
            $on(prefix + '-date', 'input', onTimeCtrlChanged);
            $on(prefix + '-hour', 'change', onTimeCtrlChanged);
            $on(prefix + '-min', 'change', onTimeCtrlChanged);
        });
        $on('slice-unit-sel', 'change', (e) => {
            state.sliceUnit = e.target.value;
            refreshBtnState();
        });
        // 模式Tab按钮事件监听（在shadow DOM内查询）
        shadow.querySelectorAll('.mode-tab-item').forEach(tab => {
            tab.addEventListener('click', (e) => {
                e.stopPropagation();
                const modeVal = parseInt(tab.dataset.mode);
                updateQueryModeDisplay(modeVal);
                refreshBtnState();
            });
        });

        // ===== 时间组合控件：日期 + 时 + 分（分钟固定 15 分钟一档）=====
        // 需求：时/分均为下拉，分钟只提供 00/15/30/45 四档，不再逐分钟选择、也不展示秒。
        const TIME_MIN_STEP = 15;
        const pad2 = n => String(n).padStart(2, '0');
        // 生成「时(00-23) / 分(00,15,30,45)」选项；幂等，重复调用不会重复追加。
        function fillTimeOptions() {
            ['time-from', 'time-to'].forEach(prefix => {
                const hSel = $(prefix + '-hour');
                const mSel = $(prefix + '-min');
                if (hSel && hSel.options.length === 0) {
                    for (let h = 0; h < 24; h++) {
                        const opt = document.createElement('option');
                        opt.value = pad2(h); opt.textContent = pad2(h);
                        hSel.appendChild(opt);
                    }
                }
                if (mSel && mSel.options.length === 0) {
                    for (let m = 0; m < 60; m += TIME_MIN_STEP) {
                        const opt = document.createElement('option');
                        opt.value = pad2(m); opt.textContent = pad2(m);
                        mSel.appendChild(opt);
                    }
                }
            });
        }
        // 组合控件 → "YYYY-MM-DDTHH:mm"（日期为空视为整侧未填，返回空串）
        function readTimeValue(prefix) {
            const dateEl = $(prefix + '-date');
            if (!dateEl || !dateEl.value) return '';
            const hEl = $(prefix + '-hour');
            const mEl = $(prefix + '-min');
            const h = (hEl && hEl.value) ? hEl.value : '00';
            const m = (mEl && mEl.value) ? mEl.value : '00';
            return `${dateEl.value}T${h}:${m}`;
        }
        // Date → 组合控件；秒归零、分钟「向下」吸附到 15 分钟档。
        // 向下取整可保证「只填开始时间、自动补当前时刻」时结束时间不会晚于当前时间而误触发校验。
        function writeTimeValue(prefix, date) {
            if (!date) { clearTimeValue(prefix); return; }
            const snap = new Date(date.getTime());
            snap.setSeconds(0, 0);
            snap.setMinutes(Math.floor(snap.getMinutes() / TIME_MIN_STEP) * TIME_MIN_STEP);
            const dateEl = $(prefix + '-date');
            const hEl = $(prefix + '-hour');
            const mEl = $(prefix + '-min');
            if (dateEl) dateEl.value = `${snap.getFullYear()}-${pad2(snap.getMonth() + 1)}-${pad2(snap.getDate())}`;
            if (hEl) hEl.value = pad2(snap.getHours());
            if (mEl) mEl.value = pad2(snap.getMinutes());
        }
        // 清空一侧（日期清空 + 时/分回到首档）
        function clearTimeValue(prefix) {
            const dateEl = $(prefix + '-date');
            if (dateEl) dateEl.value = '';
            const hSel = $(prefix + '-hour');
            if (hSel) hSel.selectedIndex = 0;
            const mSel = $(prefix + '-min');
            if (mSel) mSel.selectedIndex = 0;
        }
        // 时间控件任一变化 → 取消快捷按钮高亮 + 刷新按钮状态
        function onTimeCtrlChanged() {
            clearQuickBtnActive();
            refreshBtnState();
        }
        // 首次绑定即填充时/分下拉（幂等，面板重绑不会重复追加）
        fillTimeOptions();

        // 清除快捷按钮激活状态
        function clearQuickBtnActive() {
            $$('.time-quick-btn[data-offset]').forEach(btn => btn.classList.remove('active'));
        }

        // 快捷时间按钮事件
        $$('.time-quick-btn[data-offset]').forEach(btn => {
            btn.addEventListener('click', () => {
                const offset = parseInt(btn.dataset.offset, 10);
                const unit = btn.dataset.unit;
                const now = new Date();
                const to = new Date(now);
                const from = new Date(now);

                if (unit === 'hours') {
                    from.setTime(now.getTime() - offset * 60 * 60 * 1000);
                } else if (unit === 'days') {
                    from.setTime(now.getTime() - offset * 24 * 60 * 60 * 1000);
                }

                writeTimeValue('time-from', from);
                writeTimeValue('time-to', to);

                // 高亮当前选中的快捷按钮
                $$('.time-quick-btn[data-offset]').forEach(b => b.classList.remove('active'));
                btn.classList.add('active');

                refreshBtnState();
            });
        });

        // 清空时间按钮
        $on('btn-time-clear', 'click', () => {
            clearTimeValue('time-from');
            clearTimeValue('time-to');
            clearQuickBtnActive();
            refreshBtnState();
        });

        // ========== 切换场景时的选中状态重置（关键：保证 UI 与 state 一致，避免残留） ==========
        // 完全重置「包码解析相关」的状态——仅在切换配置模式（导入↔手动）时调用；
        // 不用于包码/时间Tab切换——时间模式下仍需保留配置表型号勾选以驱动文件组可见性。
        function resetCodeSelectionState() {
            state.codes = [];
            state.parsedModels = {};
            state.selectedModels = new Set();
            state.deselectedModels = new Set();
            state._parsedOnce = false;
            // ★ 关键：清 state 必须同步清空输入框 DOM，否则会出现「输入框里还显示着旧包码文本、
            //   但 state.codes 已空、型号列表/统计已归零」的错位视图（截图里的残留 bug）。
            const ci = $('codes-input');
            if (ci) ci.value = '';
            if ($('code-count')) $('code-count').textContent = '0 条 / 0 命中 / 0 个型号';
            // ★ 关键：清 state 必须同步重渲染型号列表。
            //   否则会残留上一次解析出的型号项，出现"输入框/统计已归零、型号列表还在"的假视图。
            renderModels();
            refreshInputCounts();
        }
        // 仅清空包码输入与解析结果（保留型号/文件组勾选）——在切到时间模式时调用，
        // 避免把用户在配置表里选好的文件组/型号连带清空，否则时间模式下文件组区会全部消失。
        function resetCodeInputOnly() {
            state.codes = [];
            state.parsedModels = {};
            state._parsedOnce = false;
            // ★ 同步清空输入框 DOM，避免「输入框残留旧包码文本、state 已空」的错位。
            const ci = $('codes-input');
            if (ci) ci.value = '';
            if ($('code-count')) $('code-count').textContent = '0 条 / 0 命中 / 0 个型号';
            // ★ 关键：切到时间模式时清空了解析结果，型号列表必须一起重渲染，
            //   否则切回包码模式会看到上一次的型号项残留（包码框空、型号列表却还在）。
            renderModels();
            refreshInputCounts();
        }
        // 完全重置「配置文件分组勾选」状态：在切换配置模式（导入↔手动）时调用，
        // 避免切换场景后上一模式的文件组/型号勾选残留到新模式，造成视觉全选但校验空/或反之。
        function resetFileSelectionState() {
            state.selectedFilesByFileId = new Map();
            // ★ 关键：文件组勾选清空后同步刷新文件列表与三态全选，避免"勾选已清、列表仍全选"的残留。
            renderFiles();
            syncCheckboxes();
        }

        // ========== 导出规则可见性（手动输入编码模式无"合并/分型号"概念） ==========
        // 手动输入编码时，每个采集编码天然独立成一个文件，既不存在"多编码合并成一个文件"，
        // 也无型号可区分（全部按非虚拟码处理），因此隐藏"导出规则"单选项，
        // 并固定按"分开导出"语义（文件名：序号-采集编码_日期.xlsx，不带型号段）。
        function syncExportModeVisibility() {
            const emRow = $('export-mode-row');
            if (!emRow) return;
            if (state.configMode === 'manual') {
                // 记住用户在导入模式下的选择，便于切回导入时恢复
                if (state._userExportMode == null) state._userExportMode = state.exportMode;
                emRow.style.display = 'none';
                state.exportMode = 'split';
            } else {
                emRow.style.display = 'flex';
                // 恢复用户选择：优先用上次记忆值，否则以单选按钮当前状态为准
                if (state._userExportMode != null) {
                    state.exportMode = state._userExportMode;
                    state._userExportMode = null;
                    const el = shadow.querySelector(`input[name="exportMode"][value="${state.exportMode}"]`);
                    if (el) el.checked = true;
                } else {
                    const checked = shadow.querySelector('input[name="exportMode"]:checked');
                    if (checked) state.exportMode = checked.value;
                }
            }
        }

        // ========== 配置模式Tab切换（导入配置/手动输入编码 互斥） ==========
        shadow.querySelectorAll('.config-mode-tab').forEach(tab => {
            tab.addEventListener('click', (e) => {
                e.stopPropagation();
                const mode = tab.dataset.configMode;
                    if (state.configMode === mode) return;
                state.configMode = mode;
                // 切换Tab样式
                shadow.querySelectorAll('.config-mode-tab').forEach(t => {
                    t.classList.remove('active');
                    t.style.background = 'white';
                    t.style.color = '#6b7280';
                });
                tab.classList.add('active');
                tab.style.background = 'linear-gradient(135deg,#7c6afc,#5b4cf0)';
                tab.style.color = 'white';
                // 切换区域显示隐藏
                if (mode === 'manual') {
                    $('config-import-area').style.display = 'none';
                    $('config-manual-area').style.display = 'block';
                    // 切换到手动模式：清空导入的配置与文件组勾选，解析手动输入的编码
                    // 注意：先重置所有选择状态，再 parseManualCodes 会重建 MANUAL 型号与文件组，
                    // 避免导入模式下的 selectedFilesByFileId/selectedModels 残留污染手动视图。
                    state.config = null;
                    resetCodeSelectionState();
                    resetFileSelectionState();
                    parseManualCodes($('manual-codes-input').value);
                    // 不强制切换查询模式，尊重用户当前选择的Tab（包码/时间均可）
                    updateQueryModeDisplay(state.queryMode || 1);
                } else {
                    $('config-import-area').style.display = 'block';
                    $('config-manual-area').style.display = 'none';
                    // 切换回导入模式：清空手动编码与选中状态，异步加载默认配置
                    // 关键：必须同步重置所有选择状态，避免 MANUAL 型号与手动文件组在 trySilentImport
                    //       异步返回前被 renderModels/renderFiles 先渲染成"残留假视图"。
                    state.manualCodes = [];
                    state.config = null;
                    // ★ 同步清空手动编码输入框 DOM，避免「textarea 残留旧编码文本、state 已空」的错位视图
                    const mci = $('manual-codes-input');
                    if (mci) mci.value = '';
                    resetCodeSelectionState();
                    resetFileSelectionState();
                    // 立即刷新一次 UI，展示"等待导入配置"的空态，避免残留 MANUAL 相关项
                    updateImportBrief();
                    renderModels();
                    renderFiles();
                    updateQueryModeDisplay(state.queryMode || 1);
                    trySilentImport().catch(()=>{});
                }
                syncExportModeVisibility();
                refreshBtnState();
                renderModels();
                renderFiles();
                renderSelStats();
                refreshInputCounts();
            });
        });

        // ========== 手动采集编码输入解析 ==========
        $on('manual-codes-input', 'input', (e) => {
            parseManualCodes(e.target.value);
            refreshBtnState();
            renderFiles();
            renderSelStats();
            refreshInputCounts();
        });

        // 解析手动输入的采集编码，构造与导入配置兼容的config结构
        function parseManualCodes(text) {
            // 支持换行、逗号、分号、空格分隔，去重去空
            const raw = (text || '').split(/[\r\n,;；,\s\t]+/).map(s => s.trim()).filter(Boolean);
            const seen = new Set();
            state.manualCodes = [];
            raw.forEach(c => {
                if (!seen.has(c)) {
                    seen.add(c);
                    state.manualCodes.push(c);
                }
            });

            // ★ 关键防护：仅在「手动输入编码」模式下才允许 parseManualCodes 改写 state.config/selectedFiles/selectedModels。
            //   切回导入模式时我们会清空 manual-codes-input.value（避免文本残留），这会触发 input 事件，
            //   若此处不守卫 configMode，就会把 trySilentImport 刚加载好的配置表 state.config 清空，
            //   导致文件列表瞬间变空态（"导入配置表后按编号-名称展示"），出现"配置已选中但文件列表空"的错位。
            if (state.configMode !== 'manual') {
                refreshBtnState();
                return;
            }

            // 兜底：只要进入「手动输入编码」的解析流程，就立即同步隐藏「导出规则」行。
            // 该模式下每个采集编码天然独立成一个文件，不存在"合并/分型号"概念，
            // 因此固定按"分开导出"语义（文件名：序号-采集编码_日期.xlsx，不带型号段）。
            syncExportModeVisibility();

            if (!state.manualCodes.length) {
                state.config = null;
                state.selectedFilesByFileId.clear();
                state.selectedModels.clear();
                renderFiles();
                renderSelStats();
                refreshBtnState();
                return;
            }

            // 构造虚拟config结构，兼容现有所有查询导出流程：
            // - 使用"MANUAL"作为统一型号，所有编码按输入顺序自动编号（001开始），按非虚拟码处理
            // - 每个采集编码单独作为一个文件分组，名称就是采集编码本身
            // - 导出文件名格式：序号-采集编码_日期.xlsx
            const manualModel = 'MANUAL';
            state.selectedModels = new Set([manualModel]);
            state.parsedModels = { [manualModel]: state.manualCodes }; // 手动模式不需要包码解析型号

            const groups = state.manualCodes.map((code, idx) => {
                const fileId = String(idx + 1).padStart(3, '0'); // 三位序号：001,002,003...
                return {
                    fileId: fileId,
                    name: code, // 导出名称直接使用采集编码
                    virtual: false, // 手动输入全部按非虚拟码处理
                    dmin: '',
                    dmax: '',
                    codes: [{ code: code, id: '' }], // ID后续自动查询回填
                };
            });

            // 手动模式下默认全选所有编码
            state.selectedFilesByFileId.clear();
            groups.forEach(g => {
                state.selectedFilesByFileId.set(g.fileId, new Set([manualModel]));
            });

            // 构造兼容的config结构
            state.config = {
                fileName: '手动采集编码导出',
                alias: '手动采集编码导出',
                originalFileName: '手动采集编码导出',
                importedAt: Date.now(),
                manualCodes: state.manualCodes.slice(), // ★ 修复1：补充 manualCodes 字段，供启动时读取
                models: [{
                    model: manualModel,
                    groups: groups,
                }],
                isManual: true, // 标记为手动模式
            };
            // 手动重建 config 后立即刷新文件组 x/y 徽章
            refreshInputCounts();
        }

        function parseCodes(text) {
            const raw = (text || '').split(/[\r\n,;，；\s\t]+/).map(s => s.trim()).filter(Boolean);
            // v5.6.26 FIX：去重。多行输入框粘贴重复包码时，UI展示/型号解析/文件分组/点阵/请求队列/结果比对
            // 必须全部基于去重后的数据，避免"输入10条含3个重复、UI显示10条但实际只查7条"的错位。
            const seen = new Set();
            const codes = [];
            raw.forEach(c => { if (!seen.has(c)) { seen.add(c); codes.push(c); } });
            state.codes = codes;
            state.parsedModels = {};
            codes.forEach(c => {
                const m = extractModelFromCode(c, state.parseRule.start, state.parseRule.len);
                if (m) {
                    if (!state.parsedModels[m]) state.parsedModels[m] = [];
                    state.parsedModels[m].push(c);
                }
            });
            // 保留用户之前的手动勾选，不强制重置为全选；
            // - 首次解析：全选；
            // - 规则变化/再次输入：
            //   · 已消失的型号 → 从 selected 中移除；
            //   · 用户手动取消过的型号（deselectedModels）→ 不自动恢复；
            //   · 真正新出现的型号（上一轮没解析到、且用户没手动取消）→ 默认勾选。
            const newModels = Object.keys(state.parsedModels);
            if (!codes.length) {
                // 空输入（打开面板时代码框为空 / 用户手动清空包码）：只清空"包码解析结果"，
                // 不重置型号勾选状态。配置表场景下 selectedModels 由配置表默认全选
                // （selectAllFilesForConfig）维护，若在此清空，会造成"文件组已勾选、
                // 型号集合为空"的不一致，并被后续校验误判为"未选中任何型号"而阻断查询。
            } else if (!state._parsedOnce) {
                state.selectedModels = new Set(newModels);
                state.deselectedModels = new Set();
                state._parsedOnce = true;
            } else {
                // ① 当前规则下不再存在的型号 → 从 selected 移除
                //    （deselected 刻意「不」清理：规则改回、型号再次出现时，用户的手动取消仍然保留）
                state.selectedModels = new Set([...state.selectedModels].filter(m => newModels.includes(m)));
                // ② 当前规则下新出现、且用户从未手动取消过的型号 → 默认勾选
                newModels.forEach(m => {
                    if (!state.selectedModels.has(m) && !state.deselectedModels.has(m)) {
                        state.selectedModels.add(m);
                    }
                });
            }
            const okCount = Object.values(state.parsedModels).reduce((n,arr)=>n+arr.length,0);
            const dupCount = raw.length - codes.length;
            const dupHint = dupCount > 0 ? `（已去重 ${dupCount} 条）` : '';
            $('code-count').textContent = `${codes.length} 条${dupHint} / ${okCount} 命中 / ${Object.keys(state.parsedModels).length} 个型号`;
            renderModels();
            if (state.config) renderFiles();
            warnMissingConfigModels();
            refreshBtnState();
            syncCheckboxes();
            return codes;
        }

        function warnMissingConfigModels() {
            const warn = $('model-missing-warn');
            if (!warn) return;
            if (!state.config || !state.config.models) { warn.style.display = 'none'; return; }
            const cfgModels = new Set(state.config.models.map(m => m.model));
            const missing = Object.keys(state.parsedModels).filter(m => !cfgModels.has(m));
            if (missing.length) {
                warn.textContent = `提示：型号 ${missing.join('、')} 在当前配置表中无对应工作表，对应包码将被跳过`;
                warn.style.display = 'block';
            } else { warn.style.display = 'none'; }
        }

        // 型号列表
        function renderModels() {
            const list = $('models-list');
            const models = Object.keys(state.parsedModels);
            renderRuleEcho();
            if (!models.length) {
                const hint = state.codes.length
                    ? `当前规则（起始 ${state.parseRule.start} / 长度 ${state.parseRule.len}）未从任何包码中解析出型号，请调整规则`
                    : '粘贴电池包码后按规则自动解析型号';
                list.innerHTML = `<div class="hint" style="padding:4px 0;">${hint}</div>`;
                return;
            }
            const cfgModels = new Set(state.config ? state.config.models.map(m => m.model) : []);
            list.innerHTML = models.map(m => {
                const noCfg = (state.config && !cfgModels.has(m))
                    ? ` <span class="sub" style="color:#d97706;">（配置表无此型号）</span>` : '';
                return `
                <div class="item-row">
                    <label><input type="checkbox" data-model="${m}" ${state.selectedModels.has(m)?'checked':''}>
                        <span>型号 <b>${m}</b> <span class="sub">(${state.parsedModels[m].length} 条包码)</span>${noCfg}</span>
                    </label>
                </div>
            `;
            }).join('');
            list.querySelectorAll('input[type=checkbox]').forEach(cb => {
                cb.addEventListener('change', () => {
                    const m = cb.dataset.model;
                    if (cb.checked) {
                        state.selectedModels.add(m);
                        state.deselectedModels.delete(m);
                    } else {
                        state.selectedModels.delete(m);
                        state.deselectedModels.add(m);
                    }
                    if (state.config) renderFiles();
                    refreshBtnState();
                    syncCheckboxes();
                });
            });
            syncCheckboxes();
        }
        function renderRuleEcho() {
            const el = $('rule-echo');
            if (el) el.textContent = `当前规则：起始 ${state.parseRule.start} / 长度 ${state.parseRule.len}（0 基索引，共取 ${state.parseRule.len} 位字符，不限字符类型）`;
        }
        $on('check-all-models', 'change', (e) => {
            const models = Object.keys(state.parsedModels);
            const wantCheck = e.target.checked;
            if (wantCheck) {
                state.selectedModels = new Set(models);
                state.deselectedModels = new Set();
            } else {
                state.selectedModels = new Set();
                state.deselectedModels = new Set(models);
            }
            renderModels();
            if (state.config) renderFiles();
            refreshBtnState();
            syncCheckboxes();
        });

        // ========== 文件列表 ==========
        // 选项卡2 可见型号 = 配置表工作表名 ∩ 当前解析规则下选中的型号
        // （尚未粘贴包码时视为初始态，展示配置表全部型号）
        function visibleConfigModels() {
            if (!state.config) return [];
            if (!state.codes.length) return state.config.models;
            // 包码模式：只展示"本次包码真实解析出、且已被选中"的型号。
            // 与 computeEligibleModels 保持同一口径，避免出现"面板列了 N 个文件分组 /
            // 弹窗只跑其中一部分"的视图与执行不一致。
            // 时间区间模式（queryMode===2）在切模式时已清空包码，走上面的初始态分支展示全部型号。
            if (state.queryMode === 2) return state.config.models.filter(mm => state.selectedModels.has(mm.model));
            const parsed = state.parsedModels || {};
            return state.config.models.filter(mm =>
                state.selectedModels.has(mm.model) &&
                Object.prototype.hasOwnProperty.call(parsed, mm.model));
        }
        function renderFiles() {
            const list = $('files-list');
            if (!state.config || !state.config.models.length) {
                list.innerHTML = `<div class="hint" style="padding:4px 0;">导入配置表后按"编号-名称"展示，相同编号只展示一行</div>`;
                return;
            }
            const vis = visibleConfigModels();
            if (!vis.length) {
                const parsed = Object.keys(state.parsedModels);
                const msg = parsed.length
                    ? `当前解析出的型号（${parsed.join('、')}）在配置表中没有对应工作表，请调整型号解析规则`
                    : `当前型号解析规则（起始 ${state.parseRule.start} / 长度 ${state.parseRule.len}）未解析出型号，配置表文件暂不展示`;
                list.innerHTML = `<div class="hint" style="padding:4px 0;color:#d97706;">${msg}</div>`;
                return;
            }
            const perGroup = [];
            vis.forEach(mm => {
                mm.groups.forEach(g => {
                    perGroup.push({
                        fileId: g.fileId, name: g.name || '', model: mm.model,
                        virtual: !!g.virtual, codesCount: g.codes.length,
                    });
                });
            });
            if (!perGroup.length) {
                list.innerHTML = `<div class="hint" style="padding:4px 0;">所选型号下没有文件项</div>`;
                return;
            }
            const merged = new Map();
            perGroup.forEach(g => {
                const key = String(g.fileId);
                if (!merged.has(key)) {
                    merged.set(key, {
                        fileId: g.fileId,
                        displayName: g.name || '',
                        models: new Set(),
                        virtual: false,
                        codesCount: 0,
                        missingName: !g.name,
                    });
                }
                const row = merged.get(key);
                row.models.add(g.model);
                if (g.virtual) row.virtual = true;
                row.codesCount += g.codesCount;
                if (!row.displayName && g.name) {
                    row.displayName = g.name;
                    row.missingName = false;
                }
            });
            const rows = Array.from(merged.values()).sort((a,b) => {
                const na = parseInt(a.fileId,10), nb = parseInt(b.fileId,10);
                if (!isNaN(na) && !isNaN(nb)) return na - nb;
                return String(a.fileId).localeCompare(String(b.fileId));
            });
            list.innerHTML = rows.map(r => {
                const isAllSelected = areAllModelsSelected(r.fileId, r.models);
                const rawName = r.displayName || `#${r.fileId}（未命名，以编号占位，建议补全）`;
                const name = shortFileLabel(rawName, !!r.displayName);
                const fullName = `${r.fileId}-${rawName}`;
                const vtag = r.virtual ? '<span class="sub" style="color:#6d5efc;">·虚拟</span>' : '';
                const modelList = Array.from(r.models).join('/');
                return `
                    <div class="item-row">
                        <label title="${escAttr(fullName)}"><input type="checkbox" data-fid="${escAttr(r.fileId)}" ${isAllSelected?'checked':''}>
                            <span>${escAttr(r.fileId)}-${escAttr(name)} <span class="sub">[${escAttr(modelList)}]</span> ${vtag} <span class="sub">(${r.codesCount} 项)</span></span>
                        </label>
                    </div>
                `;
            }).join('');
            list.querySelectorAll('input[type=checkbox]').forEach(cb => {
                cb.addEventListener('change', () => {
                    toggleFileIdSelection(cb.dataset.fid, cb.checked);
                    refreshBtnState();
                    syncCheckboxes();
                });
            });
            syncCheckboxes();
            refreshVirtualChunkVisibility();
        }
        function areAllModelsSelected(fileId, modelsSet) {
            const sel = state.selectedFilesByFileId.get(fileId);
            if (!sel) return false;
            for (const m of modelsSet) if (!sel.has(m)) return false;
            return true;
        }
        function toggleFileIdSelection(fileId, checked) {
            if (!state.config) return;
            // 收集该文件分组关联的所有型号
            const relatedModels = new Set();
            visibleConfigModels().forEach(mm => {
                if (mm.groups.some(g => String(g.fileId) === String(fileId))) {
                    relatedModels.add(mm.model);
                }
            });
            if (checked) {
                if (!state.selectedFilesByFileId.has(fileId)) state.selectedFilesByFileId.set(fileId, new Set());
                const s = state.selectedFilesByFileId.get(fileId);
                relatedModels.forEach(m => {
                    s.add(m);
                    // 级联选中对应型号，避免校验阻断（时间区间模式无需用户手动勾型号）
                    state.selectedModels.add(m);
                    state.deselectedModels.delete(m);
                });
            } else {
                const s = state.selectedFilesByFileId.get(fileId);
                if (!s) return;
                relatedModels.forEach(m => s.delete(m));
                if (!s.size) state.selectedFilesByFileId.delete(fileId);
            }
            // 同步刷新UI checkbox状态
            syncCheckboxes();
            renderSelStats();
        }
        function selectAllFilesForConfig() {
            state.selectedFilesByFileId = new Map();
            if (!state.config) return;
            state.config.models.forEach(mm => {
                // 与"默认全选"UI 保持一致：状态层面同步选中该配置的全部型号，
                // 否则"文件组视觉全选但型号集合为空"会造成时间模式/切回导入后视图与校验不一致。
                state.selectedModels.add(mm.model);
                state.deselectedModels.delete(mm.model);
                mm.groups.forEach(g => {
                    if (!state.selectedFilesByFileId.has(g.fileId)) state.selectedFilesByFileId.set(g.fileId, new Set());
                    state.selectedFilesByFileId.get(g.fileId).add(mm.model);
                });
            });
        }
        // ===== 可拉取型号判定（四重条件）=====
        // 只有同时满足下面各条的型号，才允许发起查询与导出，否则一律不拉取：
        //   ① 电池包解析出的该型号被用户选中（state.selectedModels）
        //   ② 当前导入 / 当前生效的配置表中存在该型号（state.config.models）
        //   ③ 该型号下至少有一个"文件分组"勾选项（state.selectedFilesByFileId）
        //   ④【仅包码模式】该型号必须出现在"本次包码实际解析出的型号集合"里（state.parsedModels）
        //      —— 包码模式的数据来源就是粘贴的包码本身。配置表通常覆盖多个型号（每个型号一张
        //         工作表），而用户本次只粘了某几个型号的包码；那些"配置表里有、本次包码里没有"
        //         的型号，其采集项必然一条都查不到，若仍纳入规划就会生成一堆永远"无数据"的
        //         文件卡片，白白占用弹窗与网关请求。故在规划前直接排除。
        //      时间区间模式（queryMode===2）没有包码，不做这条判定。
        function computeEligibleModels() {
            const out = new Set();
            if (!state.config) return out;
            const requireParsed = state.queryMode !== 2; // ①/③（含包码+时间区间）模式需按包码型号过滤
            const parsed = state.parsedModels || {};
            const hasParsed = (m) => Object.prototype.hasOwnProperty.call(parsed, m);
            state.config.models.forEach(mm => {
                // 条件①：型号已被选中
                if (!state.selectedModels.has(mm.model)) return;
                // 条件④：包码模式下，本次包码必须真的解析出了该型号
                if (requireParsed && !hasParsed(mm.model)) return;
                // 条件③：该型号下至少有一个文件分组被勾选
                const hasCheckedGroup = (mm.groups || []).some(g => {
                    const s = state.selectedFilesByFileId.get(g.fileId);
                    return !!s && s.has(mm.model);
                });
                if (!hasCheckedGroup) return;
                // 条件②：models 本身即来自"当前生效的配置表"，能走到这里说明配置表存在该型号
                out.add(mm.model);
            });
            return out;
        }

        // 依据解析规则，把包码按型号归类；只保留"可拉取型号"的包码。
        // 返回 { eligible:Set, codesByModel:{model:[code…]}, codes:[code…] }
        function bucketCodesByEligibleModel(eligible) {
            const { start, len } = state.parseRule;
            const codesByModel = {};
            const codes = [];
            (state.codes || []).forEach(c => {
                const m = extractModelFromCode(c, start, len);
                if (!m || !eligible.has(m)) return; // 型号未选中 / 配置表无 / 分组未勾选 → 不拉取
                if (!codesByModel[m]) codesByModel[m] = [];
                codesByModel[m].push(c);
                codes.push(c);
            });
            return { eligible, codesByModel, codes };
        }

        // 按 fileId 去重统计可见文件组（合并后按"编号"为 key，每个编号计 1 个）
        function countSelectedVisibleFileKeys() {
            if (!state.config) return { total:0, selected:0, partial:false };
            const vis = visibleConfigModels();
            // 收集每个 fileId 对应的可见型号集合
            const keyToModels = new Map();
            vis.forEach(mm => {
                mm.groups.forEach(g => {
                    const k = String(g.fileId);
                    if (!keyToModels.has(k)) keyToModels.set(k, new Set());
                    keyToModels.get(k).add(mm.model);
                });
            });
            let total = keyToModels.size, selected = 0, partial = false;
            keyToModels.forEach((models, k) => {
                const sel = state.selectedFilesByFileId.get(k);
                if (!sel) return;
                let any=false, all=true;
                models.forEach(m => { if (sel.has(m)) any=true; else all=false; });
                if (all) selected++;
                else if (any) partial = true;
            });
            return { total, selected, partial };
        }
        // 按「可见型号 × 文件组」统计采集项：总项数 / 已被勾选的项数
        // 口径与文件分组列表展示的 "(N 项)" 一致：同一编号在多型号下的项数累加
        function countSelectedVisibleCodes() {
            if (!state.config) return { total:0, selected:0 };
            let total = 0, selected = 0;
            visibleConfigModels().forEach(mm => {
                (mm.groups || []).forEach(g => {
                    const n = (g.codes || []).length;
                    total += n;
                    // fileId 在 Map 里的键可能是字符串或原始类型，两种都兼容查一次
                    const s = state.selectedFilesByFileId.get(String(g.fileId))
                        || state.selectedFilesByFileId.get(g.fileId);
                    if (s && s.has(mm.model)) selected += n;
                });
            });
            return { total, selected };
        }
        // 型号统计
        function countSelectedModels() {
            const total = Object.keys(state.parsedModels).length;
            const selected = [...state.selectedModels].filter(m => Object.prototype.hasOwnProperty.call(state.parsedModels, m)).length;
            return { total, selected, partial: selected>0 && selected<total };
        }
        // 同步两处三态全选复选框
        function syncCheckboxes() {
            const mc = $('check-all-models');
            if (mc) {
                const { total, selected, partial } = countSelectedModels();
                mc.checked = total>0 && selected===total;
                mc.indeterminate = partial;
                mc.disabled = total===0;
            }
            const fc = $('check-all-files');
            if (fc) {
                const { total, selected, partial } = countSelectedVisibleFileKeys();
                fc.checked = total>0 && selected===total;
                fc.indeterminate = partial;
                fc.disabled = total===0;
            }
            renderSelStats();
            refreshInputCounts();
        }
        // 刷新「输入框右上角共计 N 条」与「文件分组 x/y」三处数量徽章：
        //  - codes-input-count  : 电池包条码框右上角 = 粘贴后切分去重后的有效条数（与 code-count 头部一致的 raw 口径）
        //  - manual-codes-count : 手动输入编码框右上角 = 去重后有效采集编码数
        //  - files-sel-cnt      : 文件分组全选前的「已选/总数」（导入模式按可见 fileId 去重；手动模式按 MANUAL 全部分组数）
        function refreshInputCounts() {
            // ① 电池包条码
            const cc = $('codes-input-count');
            if (cc) {
                const ci = $('codes-input');
                const raw = ci
                    ? (ci.value || '').split(/[\r\n,;；,\s\t]+/).map(s => s.trim()).filter(Boolean)
                    : [];
                const n = new Set(raw).size;
                cc.textContent = `共计 ${n} 条`;
            }
            // ② 手动输入采集编码
            const mc = $('manual-codes-count');
            if (mc) {
                const mi = $('manual-codes-input');
                const raw = mi
                    ? (mi.value || '').split(/[\r\n,;；,\s\t]+/).map(s => s.trim()).filter(Boolean)
                    : [];
                const n = new Set(raw).size;
                mc.textContent = `共计 ${n} 条`;
            }
            // ③ 文件分组 x/y（注意：面板在 shadow DOM 中，必须通过 shadowRoot 查询，document.querySelector 永远取不到）
            const fcnt = (typeof shadow !== 'undefined' && shadow)
                ? shadow.querySelector('.files-sel-cnt')
                : (document.querySelector('.files-sel-cnt') || null);
            if (fcnt) {
                if (state.configMode === 'manual') {
                    // 手动模式：总数 = 手动编码去重后条数；选中 = 选中的文件组数量（默认全选）
                    const total = state.manualCodes ? state.manualCodes.length : 0;
                    let selected = 0;
                    if (state.config && state.config.models && state.selectedFilesByFileId) {
                        state.config.models.forEach(mm => {
                            (mm.groups || []).forEach(g => {
                                const sel = state.selectedFilesByFileId.get(String(g.fileId))
                                    || state.selectedFilesByFileId.get(g.fileId);
                                if (sel && sel.has(mm.model)) selected++;
                            });
                        });
                    }
                    fcnt.textContent = `${selected}/${total}`;
                } else {
                    const { total, selected } = countSelectedVisibleFileKeys();
                    fcnt.textContent = `${selected}/${total}`;
                }
            }
        }
        // 渲染 sel-stats 统计行：
        //   型号 ☑3/6（可点、可勾，三态联动全选）
        //   文件组 27/28（纯展示：已勾选/当前匹配到的文件组总数）
        //   采集项 25/100（纯展示：已勾选文件组覆盖的采集项/当前匹配到的采集项总数）
        function renderSelStats() {
            const el = $('sel-stats');
            if (!el) return;
            if (!state.config) { el.innerHTML = ''; return; }
            const mTot = Object.keys(state.parsedModels).length;
            const mSel = [...state.selectedModels].filter(m => Object.prototype.hasOwnProperty.call(state.parsedModels, m)).length;
            const fCnt = countSelectedVisibleFileKeys();
            const cCnt = countSelectedVisibleCodes();
            // 型号 chip（点击/勾选 = 全选或取消所有解析到的型号）
            const modelAll = mTot>0 && mSel===mTot;
            const modelIndet = mSel>0 && mSel<mTot;
            el.innerHTML = `
                <span class="stat ${mTot===0?'none':''}" data-toggle="models" title="点击全选/取消所有解析到的型号">
                    <input type="checkbox" id="stat-cb-models" ${modelAll?'checked':''} ${modelIndet?'data-indet="1"':''} ${mTot===0?'disabled':''}>
                    <span class="lbl">型号</span>
                    <span class="cnt"><b>${mSel}</b>/<span>${mTot}</span></span>
                </span>
                <span class="stat plain ${fCnt.total===0?'none':''}" title="已勾选文件组 / 当前匹配到的文件组总数（按编号去重）">
                    <span class="lbl">文件组</span>
                    <span class="cnt"><b>${fCnt.selected}</b>/<span>${fCnt.total}</span></span>
                </span>
                <span class="stat plain readonly" title="已勾选文件组覆盖的采集项 / 当前匹配到的采集项总数">
                    <span class="lbl">采集项</span>
                    <span class="cnt"><b>${cCnt.selected}</b>/<span>${cCnt.total}</span></span>
                </span>
            `;
            // 设置 indeterminate（HTML 属性不支持，必须通过 DOM prop）
            const sm = el.querySelector('#stat-cb-models');
            if (sm) sm.indeterminate = !!modelIndet;
            // chip 点击：点标签触发全选/取消（仅型号 chip 可操作）
            el.querySelectorAll('.stat[data-toggle]').forEach(chip => {
                const cb = chip.querySelector('input[type=checkbox]');
                if (cb) cb.addEventListener('click', ev => ev.stopPropagation());
                const handler = () => {
                    const models = Object.keys(state.parsedModels);
                    if (!models.length) return;
                    const all = models.every(m => state.selectedModels.has(m));
                    if (all) {
                        state.selectedModels = new Set();
                        state.deselectedModels = new Set(models);
                    } else {
                        state.selectedModels = new Set(models);
                        state.deselectedModels = new Set();
                    }
                    renderModels();
                    if (state.config) renderFiles();
                    refreshBtnState();
                    syncCheckboxes();
                };
                chip.addEventListener('click', (ev) => {
                    if (ev.target.tagName === 'INPUT') return; // checkbox 自己的 change 由主逻辑响应
                    handler();
                });
                if (cb) cb.addEventListener('change', handler);
            });
        }
        $on('check-all-files', 'change', (e) => {
            const wantCheck = e.target.checked;
            if (wantCheck) {
                visibleConfigModels().forEach(mm => {
                    // 全选文件分组时，级联选中所有关联型号
                    state.selectedModels.add(mm.model);
                    state.deselectedModels.delete(mm.model);
                    mm.groups.forEach(g => {
                        if (!state.selectedFilesByFileId.has(g.fileId)) state.selectedFilesByFileId.set(g.fileId, new Set());
                        state.selectedFilesByFileId.get(g.fileId).add(mm.model);
                    });
                });
            } else {
                visibleConfigModels().forEach(mm => {
                    mm.groups.forEach(g => {
                        const s = state.selectedFilesByFileId.get(g.fileId);
                        if (s) { s.delete(mm.model); if (!s.size) state.selectedFilesByFileId.delete(g.fileId); }
                    });
                });
            }
            renderModels();
            renderFiles();
            refreshBtnState();
            syncCheckboxes();
            renderSelStats();
        });

        // ========== 型号解析规则下拉 ==========
        // ========== 默认项解析（默认优先；面板内手动选择其次） ==========
        // 存储口径：
        //   *_default_id  + *_default_at  —— 备用配置页"设为默认"写入（含设置时刻）
        //   *_selected_id + *_selected_at —— 面板内手动切换下拉写入（含切换时刻），可为哨兵值
        // 解析口径：
        //   1) 已设默认项，且用户没有在其之后手动选择 → 用默认项（保证"设默认 → 重开面板/刷新页面"必定选中默认）
        //   2) 用户在默认项之后手动选择过 → 用手动选择（面板里的临时切换不会被重开面板吃掉）
        //   3) 都没有 → 最近一条用户自定义记录
        //   4) 都没有 → null（调用方按"代码默认/未选择"处理）
        const CODE_DEFAULT_SENTINEL = '__code_default__';
        const CONFIG_NONE_SENTINEL = '__none__';
        const isSentinelId = (id) => typeof id === 'string' && id.slice(0, 2) === '__';
        function resolveActiveId(o) {
            const list = o.list || [];
            const isUserRec = id => !!id && !isSentinelId(id) && list.some(x => x.id === id && !x.builtin);
            const selValid = !!o.selId && (isSentinelId(o.selId) || isUserRec(o.selId));
            const defValid = isUserRec(o.defId);
            const selAt = Number(o.selAt) || 0;
            const defAt = Number(o.defAt) || 0;
            if (defValid && (!selValid || selAt <= defAt)) return o.defId;
            if (selValid) return o.selId;
            if (defValid) return o.defId;
            const latest = list.filter(x => !x.builtin).slice().sort((a,b)=>b.savedAt-a.savedAt)[0];
            return latest ? latest.id : null;
        }

        // 规则历史：从 chrome.storage.local 读取 calb_parse_rule_history，配合 calb_parse_rule_default_id 选择默认项；
        // 没有任何记录时使用代码默认 (5,4)（不写死为某条历史记录）。
        async function loadRuleAndPopulate(opts) {
            opts = opts || {};
            const s = await getStorage(['calb_parse_rule_history','calb_parse_rule_default_id','calb_parse_rule_default_at','calb_parse_rule','calb_parse_rule_selected_id','calb_parse_rule_selected_at']);
            const list = s.calb_parse_rule_history || [];
            const defId = s.calb_parse_rule_default_id || null;
            // 确定当前生效规则（默认项优先）
            const resolvedId = resolveActiveId({
                list: list,
                defId: defId,
                selId: s.calb_parse_rule_selected_id || null,
                selAt: s.calb_parse_rule_selected_at,
                defAt: s.calb_parse_rule_default_at,
            });
            let active = null;
            let activeId = null;
            if (resolvedId && resolvedId !== CODE_DEFAULT_SENTINEL) {
                const item = list.find(x => x.id === resolvedId);
                if (item) { active = { start: item.start, len: item.len }; activeId = item.id; }
            }
            state.parseRuleDefId = (defId && list.some(x => x.id === defId && !x.builtin)) ? defId : null;
            if (!active) active = { start: 5, len: 4 };
            // 注意：start 允许为 0（0 基索引，从首字符解析），不能用 `||` 兜底，否则 0 会被误判为缺省
            const _rst = Number(active.start), _rln = Number(active.len);
            state.parseRule = {
                start: (Number.isFinite(_rst) && _rst >= 0) ? Math.floor(_rst) : 5,
                len: (_rln > 0) ? Math.floor(_rln) : 4,
            };
            state.parseRuleId = activeId;
            // 渲染下拉（内置默认记录不重复展示）
            const sel = $('rule-sel');
            const codeDefaultOpt = `<option value="__code_default__">代码默认（起始 5 / 长度 4）</option>`;
            const historyOpts = list.filter(r => !r.builtin).slice().sort((a,b)=>b.savedAt-a.savedAt).map(r => {
                const name = r.alias || `规则 ${r.start},${r.len}`;
                const tag = (r.id === defId) ? ' ★默认' : '';
                return `<option value="${r.id}">${name}（${r.start},${r.len}）${tag}</option>`;
            }).join('');
            sel.innerHTML = codeDefaultOpt + historyOpts;
            // 若调用方指定保留当前值且该值仍然存在，就不改 sel.value（避免自身 onChanged 引起的重渲跳闪）
            const desiredVal = opts.preserveCurrent && sel.value &&
                (sel.value === '__code_default__' || list.find(x => x.id === sel.value))
                ? sel.value
                : ((!activeId) ? '__code_default__' : activeId);
            sel.value = desiredVal;
            updateRuleBrief();
            renderRuleEcho();
        }
        function updateRuleBrief() {
            const brief = $('rule-brief');
            if (!brief) return;
            const isDef = !!(state.parseRuleId && state.parseRuleDefId && state.parseRuleId === state.parseRuleDefId);
            brief.textContent = `起始 ${state.parseRule.start} / 长度 ${state.parseRule.len}（0 基）${isDef ? ' · 默认项' : ''}`;
        }
        // 防抖标记：用户在面板内主动选定时，忽略自身 setStorage 触发的 onChanged 重渲
        let _ruleSelfChangeGuard = 0;
        let _colsSelfChangeGuard = 0;
        let _colsLoading = false;
        let _colsPendingOpts = null;
        $on('rule-sel', 'change', async (e) => {
            const v = e.target.value;
            _ruleSelfChangeGuard = Date.now();
            if (v === '__code_default__') {
                state.parseRule = { start: 5, len: 4 };
                state.parseRuleId = null;
                // 哨兵值：表示"用户显式选择了代码默认"，其时间戳晚于默认项时不会被默认项覆盖
                await setStorage({ calb_parse_rule: { start: 5, len: 4 }, calb_parse_rule_selected_id: CODE_DEFAULT_SENTINEL, calb_parse_rule_selected_at: Date.now() });
            } else {
                const s = await getStorage('calb_parse_rule_history');
                const list = s.calb_parse_rule_history || [];
                const item = list.find(x => x.id === v);
                if (!item) return;
                const _ist = Number(item.start), _iln = Number(item.len);
                state.parseRule = {
                    start: (Number.isFinite(_ist) && _ist >= 0) ? Math.floor(_ist) : 5,
                    len: (_iln > 0) ? Math.floor(_iln) : 4,
                };
                state.parseRuleId = v;
                await setStorage({ calb_parse_rule: { start: state.parseRule.start, len: state.parseRule.len }, calb_parse_rule_selected_id: v, calb_parse_rule_selected_at: Date.now() });
            }
            updateRuleBrief();
            renderRuleEcho();
            // 立即重解析包码，联动双选项卡
            parseCodes($('codes-input').value);
        });

        // ========== 导出列配置下拉 ==========
        // 固定 8 列永远导出；扩展列勾选由 calb_export_columns 驱动；
        // 没有任何历史时使用"代码默认"（固定列全导出，扩展列按 extraColumns 的 selected 默认值）。
        //
        // 生效口径（唯一真值，展示与导出共用）：
        //   cols[key] === true  → 导出
        //   cols[key] === false → 不导出
        //   cols[key] 未设置    → 取代码里该列的 selected 默认值（false 表示默认不勾选）
        // 这样"未设置"不再被误判为已勾选，保证「配置页看到的」与「实际导出的」完全一致。
        function effectiveExportColumns(cols) {
            const out = {};
            (state.extraColumns || []).forEach(c => {
                const v = (cols && typeof cols === 'object') ? cols[c.key] : undefined;
                out[c.key] = (v === true) ? true : (v === false ? false : (c.selected !== false));
            });
            return out;
        }
        // 说明：extraColumnsDefs / extraColumnsMeta 已提升到 IIFE 顶层（见文件上部状态定义前），
        // 便于顶层启动代码（面板初始化前预写 meta）也能调用，此处不再重复定义。
        async function loadColsAndPopulate(opts) {
            opts = opts || {};
            // 重入保护：并发调用合并为一次补跑，避免自身写入 meta 触发的二次加载用旧值覆盖新默认项
            if (_colsLoading) { _colsPendingOpts = opts; return; }
            _colsLoading = true;
            try {
                await _loadColsAndPopulateInner(opts);
            } finally {
                _colsLoading = false;
                const pend = _colsPendingOpts;
                _colsPendingOpts = null;
                if (pend) void loadColsAndPopulate(pend);
            }
        }
        async function _loadColsAndPopulateInner(opts) {
            opts = opts || {};
            // 把代码里声明的 extraColumns 元信息（名称 + 默认勾选）写入 storage（供备用配置页显示列名与判定勾选态）
            const meta = extraColumnsMeta();
            const colDefs = extraColumnsDefs();
            // 标记为"面板自身写入"，避免被自己的 onChanged 再次触发重载
            _colsSelfChangeGuard = Date.now();
            await setStorage({ calb_extra_columns_meta: meta, calb_extra_columns_default: colDefs });
            const s = await getStorage(['calb_cols_history','calb_cols_default_id','calb_cols_default_at','calb_export_columns','calb_cols_selected_id','calb_cols_selected_at']);
            const list = s.calb_cols_history || [];
            const defId = s.calb_cols_default_id || null;
            // 确定当前生效列配置（默认项优先）
            const resolvedId = resolveActiveId({
                list: list,
                defId: defId,
                selId: s.calb_cols_selected_id || null,
                selAt: s.calb_cols_selected_at,
                defAt: s.calb_cols_default_at,
            });
            let cur = null;
            let activeId = null;
            if (resolvedId && resolvedId !== CODE_DEFAULT_SENTINEL) {
                const item = list.find(x => x.id === resolvedId);
                if (item) { cur = item.columns || {}; activeId = item.id; }
            }
            state.colsDefId = (defId && list.some(x => x.id === defId && !x.builtin)) ? defId : null;
            state.colsId = activeId;
            // 统一物化为"生效列"映射（全部扩展列都有显式 true/false），
            // 展示与导出共用同一份数据，避免"未设置"被当成已勾选
            state.exportColumns = effectiveExportColumns(cur);
            const sel = $('cols-sel');
            const defaultOpt = `<option value="__code_default__">代码默认（固定列全导出+扩展列默认）</option>`;
            const opts_arr = list.filter(r => !r.builtin).slice().sort((a,b)=>b.savedAt-a.savedAt).map(r => {
                const name = r.alias || `列配置 ${fmtTime(r.savedAt)}`;
                const tag = (r.id === defId) ? ' ★默认' : '';
                const cols = effectiveExportColumns(r.columns || {});
                const extraCount = Object.keys(meta).length;
                const enabled = extraCount ? Object.keys(meta).filter(k => cols[k] === true).length : 0;
                const sum = extraCount ? `扩展列 ${enabled}/${extraCount}` : '8固定列';
                return `<option value="${r.id}">${name}（${sum}）${tag}</option>`;
            }).join('');
            sel.innerHTML = defaultOpt + opts_arr;
            const desiredVal = opts.preserveCurrent && sel.value &&
                (sel.value === '__code_default__' || list.find(x => x.id === sel.value))
                ? sel.value
                : (!activeId ? '__code_default__' : activeId);
            sel.value = desiredVal;
            updateColsBrief();
        }
        function updateColsBrief() {
            const brief = $('cols-brief');
            if (!brief) return;
            const meta = {}; (state.extraColumns||[]).forEach(c => { meta[c.key] = 1; });
            const extraCount = Object.keys(meta).length;
            const enabled = extraCount ? Object.keys(meta).filter(k => state.exportColumns[k] !== false).length : 0;
            const base = extraCount ? `固定 8 列 + 扩展列 ${enabled}/${extraCount}` : '固定 8 列（无扩展列）';
            const isDef = !!(state.colsId && state.colsDefId && state.colsId === state.colsDefId);
            brief.textContent = base + (isDef ? ' · 默认项' : '');
        }
        $on('cols-sel', 'change', async (e) => {
            const v = e.target.value;
            _colsSelfChangeGuard = Date.now();
            if (v === '__code_default__') {
                state.exportColumns = effectiveExportColumns({});
                state.colsId = null;
                await setStorage({ calb_export_columns: state.exportColumns, calb_cols_selected_id: CODE_DEFAULT_SENTINEL, calb_cols_selected_at: Date.now() });
            } else {
                const s = await getStorage('calb_cols_history');
                const list = s.calb_cols_history || [];
                const item = list.find(x => x.id === v);
                if (!item) return;
                state.exportColumns = effectiveExportColumns(item.columns || {});
                state.colsId = v;
                await setStorage({ calb_export_columns: state.exportColumns, calb_cols_selected_id: v, calb_cols_selected_at: Date.now() });
            }
            updateColsBrief();
        });

        // ========== 文件导入 ==========
        $on('btn-import', 'click', () => { const fi = $('file-input'); if (fi) fi.click(); });
        $on('file-input', 'change', async (e) => {
            const f = e.target.files && e.target.files[0];
            if (!f) return;
            await handleImportFile(f);
            try { if (e && e.target) e.target.value = ''; } catch (_) {}
        });
        function setupDragDrop() {
            const body = $('body-root') || shadow.querySelector('.body');
            if (!body) return;
            const HOVER = 'drag-hover';
            ['dragenter','dragover'].forEach(ev => {
                body.addEventListener(ev, (e) => { e.preventDefault(); e.stopPropagation(); body.classList.add(HOVER); });
            });
            ['dragleave','drop'].forEach(ev => {
                body.addEventListener(ev, (e) => {
                    e.preventDefault(); e.stopPropagation();
                    if (ev === 'dragleave' && e.target !== body) return;
                    body.classList.remove(HOVER);
                });
            });
            body.addEventListener('drop', async (e) => {
                const files = e.dataTransfer && e.dataTransfer.files;
                if (!files || !files.length) return;
                await handleImportFile(files[0]);
            });
            document.addEventListener('dragover', e => { if (panel.classList.contains('show')) e.preventDefault(); });
            document.addEventListener('drop', e => { if (panel.classList.contains('show')) e.preventDefault(); });
        }

        function parseConfigFile(file) {
            return new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = (ev) => {
                    try {
                        const XLSX = loadXlsx();
                        if (!XLSX) { reject(new Error('XLSX 库未就绪')); return; }
                        const data = new Uint8Array(ev.target.result);
                        const wb = XLSX.read(data, { type: 'array' });
                        const cfg = { models: [], fileName: file.name, importedAt: Date.now(), originalFileName: file.name };
                        wb.SheetNames.forEach(sn => {
                            // 工作表名 = 型号，**不做字符类型限制**（数字/字母/符号均可）；
                            // 仅跳过空白表名；无有效采集项行的工作表也跳过。
                            if (!String(sn || '').trim()) return;
                            const ws = wb.Sheets[sn];
                            const arr = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
                            if (arr.length < 2) return;
                            // —— 文件编号读取：**原样使用导入表格里的编号** ——
                            // 规则：只去掉两头空格，不做任何其它过滤/格式化
                            //   （不做纯数字校验、不截取、不替换字符、不改大小写），
                            // 以兼容 "A3" / "KK" / "CJ-9" 等自定义编号，原样用于导出文件名最前面的编号。
                            // 取值优先用单元格的"显示文本"(.w)：编号列在 Excel 中若是数字格式（如显示 "03"），
                            // 直接取数值会得到 3 / 3.1，与导入时看到的编号不一致；取显示文本可保证一致。
                            const _range = ws['!ref'] ? XLSX.utils.decode_range(ws['!ref']) : { s: { r: 0, c: 0 } };
                            const readFileId = (rowIdx, fallback) => {
                                try {
                                    const cell = ws[XLSX.utils.encode_cell({ r: _range.s.r + rowIdx, c: _range.s.c })];
                                    if (cell) {
                                        if (typeof cell.w === 'string' && cell.w.trim() !== '') return cell.w.trim();
                                        if (cell.v != null && cell.v !== '') return String(cell.v).trim();
                                    }
                                } catch (e) {}
                                return String(fallback == null ? '' : fallback).trim();
                            };
                            const rows = [];
                            for (let i = 1; i < arr.length; i++) {
                                const r = arr[i]; if (!r || !r.length) continue;
                                const fileId = readFileId(i, r[0]);
                                const code = String(r[1]||'').trim();
                                const id = r[2] != null && r[2] !== '' ? String(r[2]).trim() : '';
                                const virt = String(r[3]||'').trim();
                                const dmin = r[4] != null && r[4] !== '' ? String(r[4]).trim() : '';
                                const dmax = r[5] != null && r[5] !== '' ? String(r[5]).trim() : '';
                                const name = String(r[6]||'').trim();
                                if (!fileId || !code) continue;
                                rows.push({ fileId, code, id, virtual: (virt === '是' || virt === 'OK'), dmin, dmax, name });
                            }
                            const groups = {};
                            if (!rows.length) return;   // 无有效采集项行的工作表跳过（不视为型号）
                            rows.forEach(r => {
                                if (!groups[r.fileId]) {
                                    groups[r.fileId] = { fileId: r.fileId, name: r.name || '', virtual: r.virtual, dmin: r.dmin, dmax: r.dmax, codes: [] };
                                }
                                const g = groups[r.fileId];
                                if (!g.name && r.name) g.name = r.name;
                                if (r.virtual) g.virtual = true;
                                if (!g.dmin && r.dmin) g.dmin = r.dmin;
                                if (!g.dmax && r.dmax) g.dmax = r.dmax;
                                g.codes.push({ code: r.code, id: r.id });
                            });
                            cfg.models.push({ model: sn, rows, groups: Object.values(groups) });
                        });
                        if (!cfg.models.length) reject(new Error('未识别到任何型号工作表（每个工作表名视为一个型号；工作表需包含表头与有效采集项行）'));
                        else resolve(cfg);
                    } catch (err) { reject(err); }
                };
                reader.onerror = () => reject(new Error('文件读取失败'));
                reader.readAsArrayBuffer(file);
            });
        }
        function loadXlsx() { return window.XLSX || null; }

        async function handleImportFile(file) {
            if (!file) return;
            const ext = (file.name || '').split('.').pop().toLowerCase();
            if (ext !== 'xlsx' && ext !== 'xlsm') { setStatus('err', '仅支持 .xlsx / .xlsm 格式'); return; }
            setStatus('', '正在解析配置表…');
            try {
                const cfg = await parseConfigFile(file);
                cfg.alias = '';
                state.config = cfg;
                selectAllFilesForConfig();
                const res = await saveConfigToHistory(cfg, file.name);
                const totalGroups = cfg.models.reduce((n,m)=>n+m.groups.length,0);
                const totalCodes = cfg.models.reduce((n,m)=>n+m.rows.length,0);
                if (res && res.duplicated) {
                    setStatus('ok', `已导入：${cfg.models.length} 个型号 / ${totalGroups} 个文件分组（共 ${totalCodes} 项采集项）。与历史配置内容完全一致，沿用首次导入记录（不新增、不更新导入时间）`);
                } else if (res && res.sameNameDifferentContent) {
                    setStatus('ok', `已导入：${cfg.models.length} 个型号 / ${totalGroups} 个文件分组（共 ${totalCodes} 项采集项）。注意：历史中已有同名文件但内容不同，已按“另一份配置”单独记录`);
                } else {
                    setStatus('ok', `已导入：${cfg.models.length} 个型号 / ${totalGroups} 个文件分组（共 ${totalCodes} 项采集项），已记录到历史配置`);
                }
                // 切换下拉选中到本条记录（若重复则为已有那条）
                state.activeHistoryId = res.id;
                await refreshHistoryDropdown(res.id);
                // 导入即视为面板手选：持久化选择 + 时间戳，重开面板保持该配置
                await setStorage({ calb_config_selected_id: res.id, calb_config_selected_at: Date.now() });
                updateCfgSourceBadge();
                updateImportBrief();
                renderFiles();
                refreshBtnState();
                refreshInputCounts();
                warnMissingConfigModels();
            } catch (err) {
                console.error('[CALB MES 导入错误]', err && (err.stack || err.message || err));
                setStatus('err', '配置表解析失败：' + err.message);
            }
        }

        // ========== 历史配置 / 下拉切换 ==========
        async function refreshHistoryDropdown(preferId) {
            const sel = $('history-sel');
            if (!sel) return;
            const s = await getStorage(['calb_config_history', 'calb_default_config_id']);
            const list = (s.calb_config_history || []).slice();
            // 按导入时间降序
            list.sort((a,b) => b.importedAt - a.importedAt);
            const defId = s.calb_default_config_id || null;
            // 当前选中的记录若已被删除，则视为未选择
            if (state.activeHistoryId && !list.some(x => x.id === state.activeHistoryId)) state.activeHistoryId = null;
            sel.innerHTML = '<option value="">（未选择）</option>' + list.map(item => {
                const label = (item.alias || item.originalFileName || '未命名') + ' · ' + fmtTime(item.importedAt);
                const markDef = (defId && item.id === defId) ? ' ★默认' : '';
                return `<option value="${item.id}"${item.id === state.activeHistoryId ? ' selected' : ''}>${label}${markDef}</option>`;
            }).join('');
            // 解析出的优先项（默认项 / 面板手选）：强制选中并同步展示
            if (preferId) {
                state.activeHistoryId = preferId;
                sel.value = preferId;
            }
            state.configDefId = (defId && list.some(x => x.id === defId)) ? defId : null;
            updateCfgSourceBadge();
            // 「📂 导入配置表」跳转按钮：仅在有历史导入记录（非内置）时展示
            const cfgBtn = $('btn-manage-configs');
            if (cfgBtn) {
                const hasUserRecords = list.some(it => !it.builtin);
                cfgBtn.style.display = hasUserRecords ? '' : 'none';
            }
        }
        // 「已使用」行右侧徽标：标明当前配置来自"默认项"还是面板手选，保证展示与默认设置同步
        function updateCfgSourceBadge() {
            const b = $('cfg-source-badge');
            if (!b) return;
            if (!state.activeHistoryId) { b.style.display = 'none'; b.textContent = ''; return; }
            const isDef = !!(state.configDefId && state.activeHistoryId === state.configDefId);
            b.style.display = '';
            b.textContent = isDef ? '默认' : '手选';
            b.className = 'src-badge' + (isDef ? ' def' : '');
        }
        function fmtTime(ts) {
            const d = new Date(ts);
            const pad = n => String(n).padStart(2,'0');
            return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
        }
        function applyHistoryConfig(item) {
            if (!item) {
                state.config = null;
                state.activeHistoryId = null;
                state.selectedFilesByFileId = new Map();
                updateImportBrief();
                renderFiles();
                refreshBtnState();
                return;
            }
            state.config = {
                models: (item.models || []).map(m => ({
                    model: m.model,
                    rows: (m.rows || []).map(r => ({ ...r })),
                    groups: (m.groups || []).map(g => ({
                        fileId: g.fileId, name: g.name, virtual: !!g.virtual,
                        dmin: g.dmin, dmax: g.dmax,
                        codes: (g.codes || []).map(c => ({ ...c })),
                    })),
                })),
                fileName: item.alias || item.originalFileName || '配置表',
                originalFileName: item.originalFileName || (item.alias ? item.alias + '.xlsx' : '配置表.xlsx'),
                importedAt: item.importedAt,
                alias: item.alias || '',
                silent: true,
                historyId: item.id,
            };
            state.activeHistoryId = item.id;
            selectAllFilesForConfig();
            updateImportBrief();
            renderFiles();
            refreshBtnState();
            warnMissingConfigModels();
        }
        function updateImportBrief() {
            // import-brief 已替换为 sel-stats 动态统计行，统一由 syncCheckboxes 渲染
            const clearBtn = $('btn-clear-history-use');
            if (clearBtn) clearBtn.style.display = state.config ? '' : 'none';
            syncCheckboxes();
        }
        $on('history-sel', 'change', async (e) => {
            const id = e.target.value;
            if (!id) {
                applyHistoryConfig(null);
                // 记录"用户显式取消了使用"，时间戳晚于默认项时不会被默认项覆盖
                await setStorage({ calb_config_selected_id: CONFIG_NONE_SENTINEL, calb_config_selected_at: Date.now() });
                updateCfgSourceBadge();
                return;
            }
            const s = await getStorage('calb_config_history');
            const list = s.calb_config_history || [];
            const item = list.find(x => x.id === id);
            if (item) {
                applyHistoryConfig(item);
                // 面板手选：持久化选择 + 时间戳，重开面板仍以手选为准（直到默认项被重新指定）
                await setStorage({ calb_config_selected_id: id, calb_config_selected_at: Date.now() });
                updateCfgSourceBadge();
            }
        });
        $on('btn-clear-history-use', 'click', async () => {
            applyHistoryConfig(null);
            $('history-sel').value = '';
            state.activeHistoryId = null;
            await setStorage({ calb_config_selected_id: CONFIG_NONE_SENTINEL, calb_config_selected_at: Date.now() });
            updateCfgSourceBadge();
        });
        async function trySilentImport() {
            const s = await getStorage(['calb_config_history', 'calb_default_config_id', 'calb_default_config_at', 'calb_config_selected_id', 'calb_config_selected_at']);
            // 规则 / 列配置由 loadRuleAndPopulate / loadColsAndPopulate 在启动时统一加载
            await loadRuleAndPopulate();
            await loadColsAndPopulate();

            const list = s.calb_config_history || [];
            const defId = s.calb_default_config_id || null;
            // 默认项优先（备用配置页"设为默认"后，重开面板 / 刷新页面必定选中默认项）
            const resolvedId = resolveActiveId({
                list: list,
                defId: defId,
                selId: s.calb_config_selected_id || null,
                selAt: s.calb_config_selected_at,
                defAt: s.calb_default_config_at,
            });
            const preferId = (resolvedId && resolvedId !== CONFIG_NONE_SENTINEL) ? resolvedId : null;
            await refreshHistoryDropdown(resolvedId === CONFIG_NONE_SENTINEL ? null : preferId);
            if (!list.length) {
                updateImportBrief();
                refreshBtnState();
                return;
            }
            if (resolvedId === CONFIG_NONE_SENTINEL) {
                // 用户显式清除了使用的配置
                applyHistoryConfig(null);
                updateCfgSourceBadge();
                return;
            }
            let target = preferId ? list.find(x => x.id === preferId) : null;
            if (target) {
                if (state.config && state.activeHistoryId === target.id) {
                    // 已在使用的同一份配置：不重复应用，避免重开面板时重置用户已勾选的文件分组
                    state.config.historyId = target.id;
                    updateImportBrief();
                    renderFiles();
                    refreshBtnState();
                    warnMissingConfigModels();
                } else {
                    applyHistoryConfig(target);
                }
                const isDef = !!(state.configDefId && target.id === state.configDefId);
                setStatus('', `已使用历史配置：${target.alias || target.originalFileName || '最近一次'}${isDef ? '（默认项）' : ''}`);
            } else {
                updateImportBrief();
            }
            updateCfgSourceBadge();
        }
        async function saveConfigToHistory(cfg, fileName) {
            const s = await getStorage(['calb_config_history', 'calb_default_config_id']);
            const list = s.calb_config_history || [];
            const finger = computeConfigFingerprint(cfg);
            const rawName = String(fileName || '');
            const baseName = rawName.replace(/\.(xlsx|xlsm)$/i, '').toLowerCase();

            // 1) 内容完全一致 → 不新增记录，不更新导入时间（只保留第一份导入时间）
            const exist = list.find(x => x.fingerprintVersion === CONFIG_FINGERPRINT_VERSION && x.fingerprint === finger);
            if (exist) {
                const newList = list.filter(x => x.id !== exist.id);
                newList.push(exist);
                await setStorage({ 'calb_config_history': newList.slice(-20) });
                return { duplicated: true, id: exist.id, reason: 'same-content' };
            }

            // 2) 同名但内容不同 → 属于不同配置，照常新增（仅用于提示用户）
            const sameNameDiffContent = list.some(x => {
                if (x.fingerprintVersion !== CONFIG_FINGERPRINT_VERSION) return false;
                const n = String(x.originalFileName || '').replace(/\.(xlsx|xlsm)$/i, '').toLowerCase();
                return !!n && n === baseName && x.fingerprint !== finger;
            });

            const item = {
                id: 'cfg_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
                alias: rawName.replace(/\.(xlsx|xlsm)$/i, ''),
                originalFileName: rawName,
                importedAt: Date.now(),
                fingerprint: finger,
                fingerprintVersion: CONFIG_FINGERPRINT_VERSION,
                models: cfg.models.map(m => ({
                    model: m.model,
                    rows: (m.rows || []).map(r => ({ fileId: r.fileId, code: r.code, id: r.id, virtual: r.virtual, dmin: r.dmin, dmax: r.dmax, name: r.name })),
                    groups: m.groups.map(g => ({
                        fileId: g.fileId, name: g.name, virtual: g.virtual, dmin: g.dmin, dmax: g.dmax,
                        codes: g.codes.map(c => ({ code: c.code, id: c.id })),
                    })),
                })),
            };
            list.push(item);
            const toSave = { 'calb_config_history': list.slice(-20) };
            if (!s.calb_default_config_id) toSave['calb_default_config_id'] = item.id;
            await setStorage(toSave);
            return { duplicated: false, id: item.id, sameNameDifferentContent: sameNameDiffContent };
        }
        // ========== 配置内容指纹（版本 2） ==========
        // 判定“是否同一份配置表”只看【文件内容】，与文件名、别名、导入时间无关。
        // 覆盖字段：型号名(工作表名) + 每一行的 文件编号 / 采集编码 / 虚拟码标记 / 规格下限 / 规格上限 / 导出文件名称。
        // 不包含：采集编码 ID（属于缓存/回填值，不是配置内容）、文件名、别名、导入时间。
        // 只有“全部内容逐行一致”才算同一份；文件名相同但内容不同 → 视为不同配置，各自记录。
        const CONFIG_FINGERPRINT_VERSION = 2;
        function computeConfigFingerprint(cfg) {
            const norm = v => (v == null ? '' : String(v).trim());
            const models = ((cfg && cfg.models) || [])
                .slice()
                .sort((a, b) => String(a.model).localeCompare(String(b.model)));
            const lines = [];
            models.forEach(m => {
                lines.push('MODEL\t' + norm(m.model));
                const rows = (m.rows || []).slice();
                if (rows.length) {
                    // 保留文件内的原始行序：导出文件名称“取组内第一个有定义的名字”依赖行序
                    rows.forEach(r => {
                        lines.push([
                            'ROW', norm(r.fileId), norm(r.code),
                            r.virtual ? '1' : '0',
                            norm(r.dmin), norm(r.dmax), norm(r.name),
                        ].join('\t'));
                    });
                } else {
                    // 兜底：老结构无 rows，用 groups 重建（同样保留组内 code 原序）
                    (m.groups || []).slice().forEach(g => {
                        (g.codes || []).slice().forEach(c => {
                            lines.push([
                                'ROW', norm(g.fileId), norm(c.code),
                                g.virtual ? '1' : '0',
                                norm(g.dmin), norm(g.dmax), norm(g.name),
                            ].join('\t'));
                        });
                    });
                }
            });
            return 'v' + CONFIG_FINGERPRINT_VERSION + '::' + lines.join('\n');
        }

        // 导出规则
        shadow.querySelectorAll('input[name="exportMode"]').forEach(r => {
            r.addEventListener('change', () => { state.exportMode = r.value; });
        });
        (async () => {
            const s = await getStorage('calb_export_default');
            const mode = (s.calb_export_default && s.calb_export_default.mode) || 'merge';
            state.exportMode = mode;
            const el = shadow.querySelector(`input[name="exportMode"][value="${mode}"]`);
            if (el) el.checked = true;
        })();

        // 按钮状态
        // 解析时间控件组合值（"YYYY-MM-DDTHH:mm"）为 Date 对象
        function parseDateTimeLocal(val) {
            if (!val) return null;
            // 组合值格式：YYYY-MM-DDTHH:mm（分钟固定 15 分钟一档）
            const d = new Date(val);
            return isNaN(d.getTime()) ? null : d;
        }
        // 格式化Date为YYYY-MM-DD HH:mm:ss
        function fmtDT(d) {
            if (!d) return '';
            const y = d.getFullYear();
            const m = String(d.getMonth()+1).padStart(2,'0');
            const day = String(d.getDate()).padStart(2,'0');
            const h = String(d.getHours()).padStart(2,'0');
            const mi = String(d.getMinutes()).padStart(2,'0');
            const s = String(d.getSeconds()).padStart(2,'0');
            return `${y}-${m}-${day} ${h}:${mi}:${s}`;
        }
        // 更新当前查询模式回显
        function updateQueryModeDisplay(forceMode) {
            const prevMode = state.queryMode;
            // 优先使用传入的强制模式，否则根据Tab选择确定模式
            if (forceMode !== undefined) {
                state.queryMode = forceMode;
            } else {
                const selectedTab = shadow.querySelector('.mode-tab-item.active');
                state.queryMode = selectedTab ? parseInt(selectedTab.dataset.mode) : 1;
            }
            // 是否发生了模式切换：只在真正切换时执行"清空 + 重渲染"，
            // 避免每次 refreshBtnState（输入/勾选）都重复重建列表造成无谓开销。
            const switched = prevMode !== state.queryMode;

            // Tab切换显隐逻辑：根据当前查询模式显示对应区域（手动模式下尊重用户选择的Tab，不强制时间模式）
            // 抽一个统一的"手动包码模式下需要隐藏的区域"函数，避免各处 toggle 分散、遗漏
            function applyManualCodeVisibility(isManual) {
                const codeHeaderActions = shadow.getElementById('code-mode-header-actions');
                const modelsSub = shadow.getElementById('models-sub');
                const selStats = shadow.getElementById('sel-stats');
                const ruleRow = shadow.getElementById('code-rule-row');
                if (codeHeaderActions) codeHeaderActions.classList.toggle('hidden', isManual);
                if (modelsSub) modelsSub.classList.toggle('hidden', isManual);
                if (selStats) selStats.classList.toggle('hidden', isManual);
                if (ruleRow) ruleRow.classList.toggle('hidden', isManual);
            }

            if (state.queryMode === 1) {
                // 显示所有包码专属区域，隐藏时间区
                const codeSec = shadow.getElementById('code-section');
                const timeSec = shadow.getElementById('time-section');
                // 手动模式下不显示型号解析、包码统计、型号规则等无关区域
                const isManual = state.configMode === 'manual';
                if (codeSec) codeSec.classList.remove('hidden');
                if (timeSec) timeSec.classList.add('hidden');
                applyManualCodeVisibility(isManual);
                // 清空时间输入，避免误提交
                clearTimeValue('time-from');
                clearTimeValue('time-to');
                state.timeRange.from = null;
                state.timeRange.to = null;
                state.timeRange.fromInput = '';
                state.timeRange.toInput = '';
                // 清空快捷按钮激活状态
                $$('.time-quick-btn[data-offset]').forEach(btn => btn.classList.remove('active'));
                const durationEl = shadow.getElementById('time-duration-display');
                if (durationEl) durationEl.style.display = 'none';
                // 注意：切回包码模式不清空 codes/parsedModels/selectedModels——
                // 因为用户可能只是临时看一眼时间模式又切回来，不想丢失已粘贴的包码与勾选。
                // （若时间模式下包码框被清空，是 updateQueryModeDisplay=2 分支做的；回到1时给用户空白框，
                //  但 selectedModels 等保留，待 parseCodes 再根据新输入重建）
                // ★ 从时间模式切回时刷新一次包码区视图，保证 UI 与 state 严格一致：
                //   时间模式下若已清掉解析结果，这里会把型号列表落回"未解析"空态，不再残留旧型号项。
                if (switched) {
                    renderModels();
                    if (state.config) {
                        renderFiles();
                        syncCheckboxes();
                        renderSelStats();
                    }
                }
                // ★ 切回包码模式强制刷新一次包码区视图，保证 UI 与 state 严格一致：
                //   时间模式下若已清掉解析结果，这里会把型号列表落回"未解析"空态，不再残留旧型号项。
                renderModels();
                if (state.config) {
                    renderFiles();
                    syncCheckboxes();
                    renderSelStats();
                }
            } else if (state.queryMode === 2) {
                // 显示时间区，隐藏所有包码专属区域
                const codeSec = shadow.getElementById('code-section');
                const timeSec = shadow.getElementById('time-section');
                const codeHeaderActions = shadow.getElementById('code-mode-header-actions');
                const modelsSub = shadow.getElementById('models-sub');
                const selStats = shadow.getElementById('sel-stats');
                const ruleRow = shadow.getElementById('code-rule-row');
                if (codeSec) codeSec.classList.add('hidden');
                if (timeSec) timeSec.classList.remove('hidden');
                if (codeHeaderActions) codeHeaderActions.classList.add('hidden');
                if (modelsSub) modelsSub.classList.add('hidden');
                if (selStats) selStats.classList.add('hidden');
                // 时间模式下 code-section 整个被隐藏，型号规则行自然不可见；
                // 但为了切回包码模式时不会因 toggle 状态遗漏，这里同步隐藏确保状态一致。
                if (ruleRow) ruleRow.classList.add('hidden');
                // 切到时间模式时：
                // ① 清空包码输入内容与 parsedModels；
                // ② 保留型号/文件组勾选——时间模式下文件组区依然可见，用户仍需勾选要导出的采集项；
                // ③ _parsedOnce 置 false，回到包码模式后重新粘贴包码会自动默认全选新解析出的型号。
                if (switched) {
                    const codesInput = shadow.getElementById('codes-input');
                    if (codesInput) codesInput.value = '';
                    // resetCodeInputOnly 内部会重渲染型号列表，清掉上一次解析出的型号项残留
                    resetCodeInputOnly();
                    // 时间模式下文件组区是可见的，立即渲染一次以保证选中态与当前 state 一致
                    if (state.config) {
                        renderFiles();
                        syncCheckboxes();
                        renderSelStats();
                    }
                }
            }

            // 模式切换 / 配置变化后立即刷新「④ 分片与抽样」整卡与「虚拟码分片/抽样」两行的显隐：
            // 切到时间区间模式时整卡隐藏，切回电池包条码模式时重新按条件判定后两项。
            refreshVirtualChunkVisibility();

            // 更新Tab选中样式（shadow DOM内查询）
            shadow.querySelectorAll('.mode-tab-item').forEach(item => {
                const val = parseInt(item.dataset.mode);
                if (val === state.queryMode) {
                    item.classList.add('active');
                } else {
                    item.classList.remove('active');
                }
            });
        }

        function refreshBtnState() {
            const btn = $('btn-run');
            const reason = $('btn-disabled-reason');
            const reasons = [];

            // ===== 时间区间校验（按规划第五节顺序）=====
            const now = new Date();
            const fromVal = readTimeValue('time-from');
            const toVal = readTimeValue('time-to');
            state.timeRange.fromInput = fromVal;
            state.timeRange.toInput = toVal;
            state.timeRange.from = parseDateTimeLocal(fromVal);
            state.timeRange.to = parseDateTimeLocal(toVal);
            state.sliceUnit = $('slice-unit-sel') ? $('slice-unit-sel').value : 'WEEK1';

            // 更新模式显示
            updateQueryModeDisplay();

            // 校验1：只填结束时间、未填开始时间 → 禁止
            if (toVal && !fromVal) {
                reasons.push('已填结束时间但未填开始时间，结束时间不能单独使用');
            }
            // 校验3：两者都填时，结束必须严格大于开始
            if (fromVal && toVal && state.timeRange.to <= state.timeRange.from) {
                reasons.push('结束时间必须晚于开始时间');
            }
            // 校验7、8：未来时间拦截（不截断）
            if (state.timeRange.from && state.timeRange.from > now) {
                reasons.push('开始时间不能晚于当前时间');
            }
            if (state.timeRange.to && state.timeRange.to > now) {
                reasons.push('结束时间不能晚于当前时间');
            }

            // ===== 时间输入框视觉反馈 & 时长显示 =====
            const timeCard = shadow.querySelector('.time-range-card');
            // 时间控件的错误态挂在组合容器上（.time-combo.error 会同时标红日期框与时/分下拉）
            const fromInput = $('time-from');
            const toInput = $('time-to');
            const durationDisplay = $('time-duration-display');
            const hintEl = $('time-range-hint');

            // 清除之前的错误状态
            fromInput.classList.remove('error');
            toInput.classList.remove('error');
            timeCard.classList.remove('has-error');

            const hasTimeError = reasons.some(r => r.includes('时间'));
            if (hasTimeError) {
                timeCard.classList.add('has-error');
                if (fromVal && state.timeRange.from > now) fromInput.classList.add('error');
                if (toVal && (state.timeRange.to > now || (state.timeRange.to <= state.timeRange.from && fromVal))) {
                    toInput.classList.add('error');
                }
                durationDisplay.style.display = 'none';
            } else if (state.timeRange.from) {
                // 计算时间区间时长
                const endTime = state.timeRange.to || now;
                const diffMs = endTime - state.timeRange.from;
                const diffHours = diffMs / (1000 * 60 * 60);
                const diffDays = diffHours / 24;

                let durationText = '';
                if (diffDays >= 1) {
                    const days = Math.floor(diffDays);
                    const hours = Math.round((diffDays - days) * 24);
                    durationText = `已选择区间：约 ${days} 天${hours > 0 ? ` ${hours} 小时` : ''}`;
                } else if (diffHours >= 1) {
                    const hours = Math.floor(diffHours);
                    const mins = Math.round((diffHours - hours) * 60);
                    durationText = `已选择区间：约 ${hours} 小时${mins > 0 ? ` ${mins} 分钟` : ''}`;
                } else {
                    const mins = Math.round(diffMs / (1000 * 60));
                    durationText = `已选择区间：约 ${mins} 分钟`;
                }

                // 预估分片数量
                const sliceMsMap = {
                    'MIN15': 15*60*1000,
                    'HOUR1': 60*60*1000,
                    'HOUR12': 12*60*60*1000,
                    'DAY1': 24*60*60*1000,
                    'WEEK1': 7*24*60*60*1000,
                };
                const sliceMs = sliceMsMap[state.sliceUnit] || sliceMsMap['WEEK1'];
                const estSlices = Math.ceil(diffMs / sliceMs);
                if (estSlices > 1) {
                    durationText += `，预计分 ${estSlices} 片查询`;
                }

                durationDisplay.textContent = durationText;
                durationDisplay.style.display = 'block';
            } else {
                durationDisplay.style.display = 'none';
            }

            // 校验4：按当前选中模式校验必填项（二选一，不再支持混合）
            const hasValidCode = state.codes.length > 0;
            const hasValidTime = !!state.timeRange.from; // 只要有开始时间就算有效时间区间
            const hasValidManualCodes = state.configMode === 'manual' && state.manualCodes && state.manualCodes.length > 0;

            // 手动输入编码模式：同样按当前Tab（包码/时间）校验必填项，不强制时间
            if (state.configMode === 'manual') {
                if (!hasValidManualCodes) {
                    reasons.push('请输入至少一个采集编码');
                }
                if (state.queryMode === 1 && !hasValidCode) {
                    reasons.push('当前选中【电池包条码+采集项】模式，请粘贴电池包条码');
                }
                if (state.queryMode === 2 && !hasValidTime) {
                    reasons.push('当前选中【时间区间+采集项】模式，请选择查询时间区间');
                }
            } else {
                if (state.queryMode === 1 && !hasValidCode) {
                    reasons.push('当前选中【电池包条码+采集项】模式，请粘贴电池包条码');
                }
                if (state.queryMode === 2 && !hasValidTime) {
                    reasons.push('当前选中【时间区间+采集项】模式，请选择查询时间区间');
                }
            }

            // L2采集项必需校验（手动模式下跳过配置表/文件分组校验，因为无配置表）
            if (state.configMode !== 'manual') {
                if (!state.config) {
                    reasons.push('未导入配置（也无历史默认项可用）');
                } else {
                    const { total, selected } = countSelectedVisibleFileKeys();
                    if (!total) reasons.push('所选型号下无文件项');
                    else if (!selected) reasons.push('未选中任何导出文件');
                }
            }

            // 模式①有包码时：校验包码型号（手动模式跳过）
            if (state.configMode !== 'manual' && state.queryMode === 1 && hasValidCode) {
                if (!state.selectedModels.size) reasons.push('未选中任何型号');
                if (!reasons.some(r => r.includes('配置') || r.includes('文件') || r.includes('型号'))) {
                    const eligible = computeEligibleModels();
                    const { start, len } = state.parseRule;
                    const matched = state.codes.some(c => {
                        const m = extractModelFromCode(c, start, len);
                        return m && eligible.has(m);
                    });
                    if (!matched) reasons.push('包码中无可拉取型号（需同时：型号已选中 + 配置表存在 + 文件分组已勾选）');
                }
            }

            btn.disabled = reasons.length > 0 || state.running;
            if (reasons.length) { reason.textContent = reasons.join('；'); reason.style.display = 'block'; }
            else { reason.textContent = ''; reason.style.display = 'none'; }
            syncCheckboxes();
            // 型号/文件分组勾选、配置表导入与切换、包码解析等状态变化都会汇聚到这里，
            // 顺带实时同步「④ 分片与抽样」整卡与「虚拟码分片/抽样」两项显隐（幂等，仅切换 class，无副作用）
            refreshVirtualChunkVisibility();
        }

        function setStatus(kind, msg) {
            const el = $('status'); if (!el) return;
            el.className = 'status ' + (kind || '');
            el.textContent = msg || '';
        }
        // addLog：面板不再展示日志，改为收集到 runLogger，任务完成后按文件分组导出 txt
        function addLog(msg, kind) {
            const opts = (typeof kind === 'object' && kind !== null) ? kind : { kind: kind || '', html: false };
            const LOG = window.CALB_MES_LOG;
            if (!LOG || typeof LOG.add !== 'function') return;
            // level 映射：与 runLogger 约定一致
            const levelMap = { err: 'error', warn: 'warn', ok: 'success' };
            const text = opts.html ? String(msg).replace(/<[^>]+>/g, '') : String(msg);
            const addOpts = { level: levelMap[opts.kind] || 'log' };
            if (opts.ts) addOpts.ts = opts.ts;
            if (opts.fileKey) addOpts.fileKey = opts.fileKey;
            LOG.add(text, addOpts);
        }
        function setProgress(pct, text) {
            const wrap = $('progress-wrap'); wrap.classList.add('show');
            const inner = $('progress-inner'); if (inner) inner.style.width = Math.max(0, Math.min(100, pct)) + '%';
            const pt = $('progress-text'); if (pt) pt.textContent = text || '';
        }

        // ========== 注入主世界 ==========
        $on('btn-run', 'click', async () => {
            if (state.running) return;

            // ★ 每次开跑前，重置端点熔断状态（避免上一次运行的熔断残留影响本次）。
            //   改为派发 CustomEvent，由已在主世界注册的 shared/endpoint-gate.js 监听执行，
            //   规避页面 CSP 对 inline script 的限制。
            try {
                document.dispatchEvent(new CustomEvent('__calb_mes_gate_cmd__', {
                    detail: { cmd: 'reset' }
                }));
            } catch (_) { /* gate 尚未注册时忽略（首次注入） */ }

            // ===== 时间预处理：只填开始时间时，自动取当前时间为结束时间 =====
            const now = new Date();
            let fromVal = readTimeValue('time-from');
            let toVal = readTimeValue('time-to');
            if (fromVal && !toVal) {
                // 自动取当前时刻作为结束时间，回显到界面
                // （分钟向下吸附到 15 分钟档，保证结束时间不会晚于当前时刻而误触发校验）
                writeTimeValue('time-to', now);
                toVal = readTimeValue('time-to');
                addLog(`[自动补全] 未填结束时间，已自动取当前时刻 ${fmtDT(now)} 作为结束时间`, 'warn');
            }
            state.timeRange.from = parseDateTimeLocal(fromVal);
            state.timeRange.to = parseDateTimeLocal(toVal);
            state.timeRange.fromInput = fromVal;
            state.timeRange.toInput = toVal;
            updateQueryModeDisplay();

            state.running = true;
            refreshBtnState();
            setStatus('', '正在准备注入…');
            setProgress(2, '准备上下文…');

            // ★ 初始化日志收集器（新一轮运行）
            const LOG = window.CALB_MES_LOG;
            const timeRangeLabel = (state.queryMode === 2 && state.timeRange.from && state.timeRange.to)
                ? `${fmtDT(state.timeRange.from)} ~ ${fmtDT(state.timeRange.to)}`
                : '-';
            if (LOG && typeof LOG.start === 'function') {
                LOG.start({
                    startedAt: Date.now(),
                    queryMode: state.queryMode,
                    cpkEnabled: readCpkEnabled(),
                    mergeAllEnabled: readMergeAllEnabled(),
                    codeCount: 0, // 后面有效编码计算完再补
                    timeRangeLabel
                });
            }

            // ★ 点击"开始查询"立即打开任务进度弹窗（冗余触发路径，
            //   即使 calb-mes-task-plan 事件因任何原因延迟/丢失，弹窗也能立即出现；
            //   等 plan 事件到后 buildGrid 会自动铺点阵、更新子标题/统计）
            try {
              const mapi = window.CALB_MES_TASK_MODAL;
              if (mapi && typeof mapi.show === 'function') mapi.show();
            } catch (_) {}

            addLog(`📌 查询模式：${state.queryMode === 1 ? '① 包码+采集项' : '② 时间区间+采集项'}`, 'ok');
            if (state.queryMode === 2) {
                addLog(`⏰ 时间区间：${fmtDT(state.timeRange.from)} ~ ${fmtDT(state.timeRange.to)}，分片步长：${state.sliceUnit}`, 'ok');
            }

            // ===== 条件过滤 =====
            const { start, len } = state.parseRule;

            // 手动输入采集编码模式：直接使用构造的config，走纯时间查询，不需要包码
            let eligible;
            let codesByModel = {};
            let effectiveCodes = [];
            let selectedModelsForRt;
            const isManualMode = state.config && state.config.isManual;

            // 手动输入编码模式：无型号/文件分组勾选概念，输入的全部编码默认生效
            if (isManualMode) {
                // ★ 修复2：直接用 state.manualCodes（textarea里已解析好的），不要再走勾选过滤（手动模式没有勾选UI）
                // ★ 修复3：fileId 与 parseManualCodes 里一致用三位序号 001/002/...，runner 才能匹配到 groups 配置
                effectiveCodes = [];
                (state.manualCodes || []).forEach((code, idx) => {
                    effectiveCodes.push({
                        code: code,
                        model: 'MANUAL',
                        fileId: String(idx + 1).padStart(3, '0'),
                        tagId: '',
                        name: code // 默认用编码，后续从接口返回采集项名称更新
                    });
                });
                codesByModel = { 'MANUAL': effectiveCodes.map(c => c.code) };
                eligible = new Set(['MANUAL']);
                selectedModelsForRt = ['MANUAL'];
                addLog(`📋 手动输入模式：共 ${effectiveCodes.length} 个采集编码参与查询`, 'ok');
            } else if (state.queryMode === 2) {
                // 纯时间区间模式：仅处理用户选中的型号和文件组
                eligible = computeEligibleModels();
                selectedModelsForRt = Array.from(state.selectedModels);
                // 生成纯时间区间模式的有效采集编码列表：选中型号下选中文件组的所有采集编码
                effectiveCodes = [];
                codesByModel = {};
                state.config.models.forEach(mm => {
                    if (!eligible.has(mm.model)) return;
                    const selGroups = mm.groups.filter(g => {
                        const s = state.selectedFilesByFileId.get(g.fileId);
                        return s && s.has(mm.model);
                    });
                    selGroups.forEach(g => {
                        (g.codes || []).forEach(c => {
                            if (!codesByModel[mm.model]) codesByModel[mm.model] = [];
                            codesByModel[mm.model].push(c.code);
                            effectiveCodes.push({
                                code: c.code,
                                model: mm.model,
                                fileId: g.fileId,
                                tagId: c.id || ''
                            });
                        });
                    });
                });
                addLog(`📋 时间区间模式：已选中 ${eligible.size} 个型号，共 ${effectiveCodes.length} 个采集编码参与查询`, 'ok');
            } else {
                // 模式①：原有包码型号过滤逻辑
                eligible = computeEligibleModels();
                const bucketed = bucketCodesByEligibleModel(eligible);
                codesByModel = bucketed.codesByModel;
                effectiveCodes = bucketed.codes;
                selectedModelsForRt = Array.from(state.selectedModels);
            }

            // 前置阻断：条件不满足时直接不下发，不产生任何网关请求
            if (!isManualMode && !eligible.size) {
                const msg = '没有满足条件的型号（需同时：型号已选中 + 配置表存在该型号 + 该型号有文件分组被勾选），本次不发起查询。';
                setStatus('err', msg);
                addLog('[阻断] ' + msg, 'err');
                state.running = false;
                refreshBtnState();
                return;
            }
            // 所有模式都需要校验是否有有效采集编码
            if (!effectiveCodes.length) {
                let msg = '';
                if (isManualMode) {
                    msg = '请输入至少一个采集编码，本次不发起查询。';
                } else if (state.queryMode === 2) {
                    msg = '未选中任何可查询的采集编码（需同时：型号已选中 + 配置表存在该型号 + 该型号有文件分组被勾选），本次不发起查询。';
                } else {
                    msg = '电池包码中未解析出可拉取的型号，或未选中对应型号/文件分组，本次不发起查询。';
                }
                setStatus('err', msg);
                addLog('[阻断] ' + msg, 'err');
                state.running = false;
                refreshBtnState();
                return;
            }

            // 时间区间启用判断：时间模式或手动+时间模式都启用时间分片
            const timeEnabled = state.queryMode === 2;
            const runtimeConfig = {
                codes: effectiveCodes,
                codesByModel: codesByModel,
                eligibleModels: Array.from(eligible),
                exportMode: state.exportMode,
                parseRule: { start, len },
                exportColumns: { ...state.exportColumns },
                // selected 取"生效列"的显式值（state.exportColumns 已物化为全量 true/false），
                // 避免未设置的扩展列被下游按"默认选中"处理而与配置页展示不一致
                extraColumns: (state.extraColumns || []).map(c => ({ key: c.key, name: c.name, selected: state.exportColumns[c.key] === true })),
                selectedModels: selectedModelsForRt,
                // ===== 时间区间配置注入 =====
                timeRange: {
                    enabled: timeEnabled,
                    from: state.timeRange.from ? state.timeRange.from.getTime() : null,
                    to: state.timeRange.to ? state.timeRange.to.getTime() : null,
                    fromFormatted: fmtDT(state.timeRange.from),
                    toFormatted: fmtDT(state.timeRange.to),
                },
                sliceUnit: state.sliceUnit,
                queryMode: state.queryMode,
                inputMode: state.configMode || 'config', // 配置模式：config=导入配置，manual=手动输入
                isManual: !!isManualMode,
                // ===== 分片与抽样 =====
                queryChunk: state.queryChunk,
                virtualChunk: state.virtualChunk,
                sampleRatio: state.sampleRatio,
                models: [],
                fullConfigForExport: {
                    fileName: state.config.fileName || '',
                    alias: state.config.alias || '',
                    originalFileName: state.config.originalFileName || state.config.fileName || '',
                    importedAt: state.config.importedAt || 0,
                    models: isManualMode ? [] : state.config.models.map(mm => ({
                        model: mm.model,
                        groups: mm.groups.map(g => ({
                            fileId: g.fileId, name: g.name, virtual: !!g.virtual,
                            dmin: g.dmin, dmax: g.dmax,
                            codes: g.codes.map(c => ({ code: c.code, id: c.id || '' })),
                        })),
                    })),
                },
            };

            // 手动模式下models为所有手动编码虚拟出一个MANUAL型号分组
            if (isManualMode) {
                runtimeConfig.models.push({
                    model: 'MANUAL',
                    groups: effectiveCodes.map(c => ({
                        fileId: c.fileId, // ★ 与 effectiveCodes 里一致，三位序号
                        name: c.name,
                        virtual: false,
                        dmin: null,
                        dmax: null,
                        codes: [{ code: c.code, id: c.tagId || '' }],
                    })),
                });
            } else {
                state.config.models.forEach(mm => {
                    if (!eligible.has(mm.model)) return; // 三重条件统一口径（型号已选中 + 配置表存在 + 有勾选分组）
                    const selGroups = mm.groups.filter(g => {
                        const s = state.selectedFilesByFileId.get(g.fileId);
                        return s && s.has(mm.model);
                    });
                    if (!selGroups.length) return;
                    runtimeConfig.models.push({
                        model: mm.model,
                        groups: selGroups.map(g => ({
                            fileId: g.fileId, name: g.name, virtual: !!g.virtual,
                            dmin: g.dmin, dmax: g.dmax,
                            codes: g.codes.map(c => ({ code: c.code, id: c.id || '' })),
                        })),
                    });
                });
            }

            // 根据最终要查询的 groups 判定是否有虚拟分组激活：存在则展示虚拟码分片/抽样两项。
            // 仅「电池包条码 + 采集项」模式需要（时间区间模式下虚拟测点走 inline 直查，
            // 不做包码绑定与抽样，因此恒不展示）。
            let hasVirtualActive = false;
            if (state.queryMode !== 2) {
                for (let i = 0; i < runtimeConfig.models.length; i++) {
                    const groups = runtimeConfig.models[i].groups || [];
                    for (let j = 0; j < groups.length; j++) {
                        if (groups[j].virtual) { hasVirtualActive = true; break; }
                    }
                    if (hasVirtualActive) break;
                }
            }
            state._hasVirtualActive = hasVirtualActive;
            updateVirtualChunkVisibility();

            try { await injectMainWorld(runtimeConfig); }
            catch (err) {
                setStatus('err', '注入失败：' + err.message);
                addLog('[错误] ' + err.message, 'err');
                state.running = false; refreshBtnState();
            }
        });

        let _injecting = false;
        function injectMainWorld(runtimeConfig) {
            // 幂等保护：正在注入中则不重复触发（避免用户连点按钮或 8s 回退+主路径双重注入导致 bootstrap.js 被重复请求）
            if (_injecting) {
                addLog('[提示] 正在注入中，忽略重复触发', 'warn');
                return Promise.resolve();
            }
            _injecting = true;

            return new Promise((resolve, reject) => {
                // v5.0.0 插件化：从当前激活插件读取主世界模块清单；
                // product-measure 插件 manifest.mainWorldModules 已预置 product-measure 所需 10 个模块，
                // 后续新插件注册时只需在自己的 mainWorldModules 里声明自己需要加载的模块（相对扩展根），
                // 内核代码无需再改。
                const activePlugin = (window.CALB_PLUGINS && window.CALB_PLUGINS.getActive()) || null;
                let modules;
                if (activePlugin && Array.isArray(activePlugin.mainWorldModules) && activePlugin.mainWorldModules.length) {
                    modules = activePlugin.mainWorldModules.slice();
                } else {
                    // 兜底：若当前插件未声明（极少数场景），沿用 product-measure 默认模块
                    const moduleRelPaths = [
                        'console-hook.js',
                        'shared/scheduler.js',
                        'shared/endpoint-gate.js',
                        'shared/queue.js',
                        'shared/xlsx-bridge.js',
                        'config/base.js',
                        'config/runtime.js',
                        'core/utils.js',
                        'core/api.js',
                        'core/cpk.js',
                        'core/exporter.js',
                        'core/taskOp.js',
                        'core/planner.js',
                        'core/runner.js',
                    ];
                    modules = moduleRelPaths.map(m => RESOURCE_BASE + m);
                }
                // bootstrap.js 总是最后加载
                modules = modules.concat([RESOURCE_BASE + 'bootstrap.js']);

                // ★ 先清理掉历史残留的引导节点和 bootstrap 脚本，避免重复加载
                const oldData = document.getElementById('__calb_mes_bootstrap_data__');
                if (oldData) oldData.remove();
                document.querySelectorAll('script[src*="bootstrap.js"]').forEach(s => {
                    try { s.remove(); } catch (_) {}
                });
                // 清理掉旧的 gate 脚本节点（bootstrap 每次运行都会重新串行加载模块，幂等保护由模块自身保证）
                const oldGate = document.getElementById('__calb_mes_endpoint_gate__');
                if (oldGate) { try { oldGate.remove(); } catch (_) {} }

                const runId = 'r' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
                state.runId = runId;
                const payload = {
                    runId,
                    codes: (state.codes || []).join('\n'),
                    runtimeConfig: runtimeConfig,
                    cpkEnabled: readCpkEnabled(),
                    mergeAllEnabled: readMergeAllEnabled(),
                    modules: modules,
                    pluginId: activePlugin ? activePlugin.id : 'product-measure',
                };
                const dataScript = document.createElement('script');
                dataScript.id = '__calb_mes_bootstrap_data__';
                dataScript.type = 'application/json';
                dataScript.textContent = JSON.stringify(payload);
                (document.head || document.documentElement).appendChild(dataScript);

                let resolved = false;
                let fallbackTimer = null;
                const cleanup = () => {
                    _injecting = false;
                    if (fallbackTimer) { clearTimeout(fallbackTimer); fallbackTimer = null; }
                };
                const onOk = () => {
                    if (resolved) return; resolved = true;
                    window.removeEventListener('calb-mes-injector-ok', onOk);
                    window.removeEventListener('calb-mes-error', onErr);
                    setStatus('ok', '注入成功，任务在页面主世界执行，请留意控制台输出与下载文件。');
                    addLog('[启动] 注入脚本已运行，开始按计划查询');
                    listenToMainWorld();
                    cleanup();
                    resolve();
                };
                const onErr = (e) => {
                    if (resolved) return; resolved = true;
                    window.removeEventListener('calb-mes-injector-ok', onOk);
                    window.removeEventListener('calb-mes-error', onErr);
                    const msg = (e && e.detail && e.detail.msg) || '模块加载失败';
                    cleanup();
                    reject(new Error(msg));
                };
                window.addEventListener('calb-mes-injector-ok', onOk);
                window.addEventListener('calb-mes-error', onErr);

                const s = document.createElement('script');
                s.src = RESOURCE_BASE + 'bootstrap.js';
                s.onload = () => s.remove();
                s.onerror = () => {
                    s.remove();
                    // 主路径失败：立即交给 background 回退，不等 8s，避免让用户感知卡顿
                    if (resolved) return;
                    addLog('[回退] 常规注入路径加载 bootstrap.js 失败，交由后台重试', 'warn');
                    tryBgInject();
                };
                (document.head || document.documentElement).appendChild(s);

                function tryBgInject() {
                    if (resolved) return;
                    if (chrome.runtime && chrome.runtime.sendMessage) {
                        chrome.runtime.sendMessage({
                            type: 'inject_main_world',
                            payload,
                            bootstrapUrl: RESOURCE_BASE + 'bootstrap.js',
                        }, (resp) => {
                            if (resolved) return;
                            if (chrome.runtime.lastError) {
                                onErr({ detail: { msg: '后台注入通信失败：' + chrome.runtime.lastError.message } });
                                return;
                            }
                            if (resp && resp.ok) {
                                // 后台注入成功后也等 calb-mes-injector-ok（bootstrap 加载完会派发）
                                // 若 6 秒内仍未收到，判定超时
                                fallbackTimer = setTimeout(() => {
                                    if (resolved) return;
                                    onErr({ detail: { msg: '后台注入后 bootstrap 未响应，可能扩展已被重载，请刷新页面后重试' } });
                                }, 6000);
                            } else {
                                onErr({ detail: { msg: (resp && resp.error) || '后台注入失败' } });
                            }
                        });
                    } else {
                        onErr({ detail: { msg: '扩展通信不可用，无法回退注入，请刷新页面' } });
                    }
                }

                // 主路径 4 秒未响应也走后台回退（避免脚本被 CSP/其他拦截静默失败导致永久等待）
                fallbackTimer = setTimeout(() => {
                    if (resolved) return;
                    addLog('[回退] 常规路径 4s 内未收到 injector-ok，交由后台重试', 'warn');
                    tryBgInject();
                }, 4000);
            });
        }

        let _listenersBound = false;
        function listenToMainWorld() {
            if (_listenersBound) return;
            _listenersBound = true;
            window.addEventListener('calb-mes-progress', (e) => {
                const d = e.detail || {};
                setProgress(d.pct || 0, d.text || '');
                if (d.log) addLog(d.log, d.kind || '');
            });
            // 主世界 console.log/info/warn/error/debug 的桥接日志
            // 与插件自身 addLog 样式完全一致（颜色/格式相同），唯一区别是面板不显示 js 源码行号；
            // 不加任何来源前缀，让控制台日志和插件原生日志视觉上无差别。
            window.addEventListener('calb-mes-console', (e) => {
                const d = e.detail || {};
                if (!d.text) return;
                if (d.runId && d.runId !== state.runId) return;
                // level → addLog kind 映射，保持与插件内部日志色板一致
                // 桥接日志带 %c 样式（如紫色分组名、绿色成功、灰色副行），
                // 未带 %c 样式的整行通过 kind 类走统一色板（err红/warn橙/log灰）。
                const levelMap = {
                    error: 'err',   // 红
                    warn:  'warn',  // 橙
                    info:  '',
                    debug: '',
                    log:   ''
                };
                addLog(d.html || d.text, { kind: levelMap[d.level] || '', html: !!d.html, ts: d.ts });
            });
            window.addEventListener('calb-mes-done', (e) => {
                const d = e.detail || {};
                state.running = false;
                setProgress(100, '完成');
                setStatus('ok', `全部完成。常规 ${d.normal||0} / 虚拟 ${d.virtual||0}，日志已自动导出。`);
                addLog('[完成] 全部任务结束', 'ok');
                refreshBtnState();

                // ① 把固化的耗时/结果传给弹窗，让右上角和截图显示正确的总耗时
                try {
                    const M = window.CALB_MES_TASK_MODAL;
                    if (M && typeof M.setRunResult === 'function') {
                        M.setRunResult({
                            startedAt: d.startedAt,
                            finishedAt: d.finishedAt,
                            durationMs: d.durationMs,
                            durationText: d.durationText,
                            normal: d.normal, virtual: d.virtual,
                            total: d.total, success: d.success, failed: d.failed,
                            cpkTotal: d.cpkTotal, cpkPassed: d.cpkPassed,
                            cpkFailed: d.cpkFailed, cpkNA: d.cpkNA
                        });
                    }
                } catch (_) {}

                // ② 等一帧让弹窗完成最后一次重绘（显示固化耗时），再导出日志 txt
                setTimeout(() => {
                    try {
                        const LOG = window.CALB_MES_LOG;
                        if (LOG && typeof LOG.finish === 'function') {
                            LOG.finish({
                                startedAt: d.startedAt,
                                finishedAt: d.finishedAt,
                                durationMs: d.durationMs,
                                normal: d.normal, virtual: d.virtual,
                                total: d.total, success: d.success,
                                failed: d.failed, skipped: 0,
                                cpkTotal: d.cpkTotal || 0,
                                cpkPassed: d.cpkPassed || 0,
                                cpkFailed: d.cpkFailed || 0,
                                cpkNA: d.cpkNA || 0
                            });
                        }
                    } catch (err) {
                        console.warn('[CALB] 日志导出失败：', err);
                    }
                    // 清掉 runId 标记，后续页面其他 console 调用不再转发
                    try { window.__CALB_MES_CURRENT_RUN_ID__ = null; } catch (_) {}
                }, 800);
            });
            window.addEventListener('calb-mes-error', (e) => {
                state.running = false;
                const msg = (e.detail && e.detail.msg) || '';
                setStatus('err', '执行出错：' + msg);
                addLog('[错误] ' + msg, 'err');
                refreshBtnState();
                // 错误时也固化耗时、让弹窗显示、再导出日志 txt
                const errDuration = Date.now();
                setTimeout(() => {
                    try {
                        const M = window.CALB_MES_TASK_MODAL;
                        if (M && typeof M.setRunResult === 'function') {
                            M.setRunResult({
                                finishedAt: errDuration,
                                durationMs: errDuration - (window.CALB_MES_LOG && 0),
                                durationText: '',
                                aborted: true,
                                failed: 1
                            });
                        }
                    } catch (_) {}
                    try {
                        const LOG = window.CALB_MES_LOG;
                        if (LOG && typeof LOG.finish === 'function' && !LOG.isFinished()) {
                            LOG.finish({
                                total: 0, success: 0, failed: 1
                            });
                        }
                    } catch (_) {}
                    try { window.__CALB_MES_CURRENT_RUN_ID__ = null; } catch (_) {}
                }, 500);
            });
            window.addEventListener('calb-mes-config-update', async (e) => {
                const updates = e.detail && e.detail.updates;
                if (!updates || !updates.length) return;
                if (state.config) {
                    updates.forEach(u => {
                        state.config.models.forEach(mm => {
                            mm.groups.forEach(g => {
                                g.codes.forEach(c => { if (c.code === u.tagCode) c.id = u.newId; });
                            });
                        });
                    });
                }
            });
            // v5.4.8：组装待导出工作表（仅比对首行是否已自带表头，不做全表扫描；
            // 列宽自适应与 XLSX 序列化全部交给后台线程）
            function _sameRow(a, b) {
                if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
                for (let i = 0; i < a.length; i++) {
                    if (String(a[i] == null ? '' : a[i]) !== String(b[i] == null ? '' : b[i])) return false;
                }
                return true;
            }
            function buildXlsxSheets(d) {
                const out = [];
                if (d.sheet && d.sheet.rows) {
                    const titles = (d.sheet.columns || []).map(c => c.title || c.name || String(c.key || ''));
                    const srcRows = d.sheet.rows || [];
                    const body = (srcRows.length && titles.length && _sameRow(srcRows[0], titles))
                        ? srcRows.slice(1)
                        : srcRows;
                    out.push({ name: d.sheet.name, aoa: [titles, ...body], columns: d.sheet.columns || [] });
                }
                (d.sheets || []).forEach(sh => {
                    out.push({ name: sh.name, aoa: sh.aoa || [], columns: sh.columns || [] });
                });
                return out;
            }

            // Worker 优先：整表下发后台线程写盘，主线程不做任何 XLSX 计算
            window.addEventListener('calb-mes-xlsx-export', (e) => {
                const d = e.detail || {};
                // v5.5.1：mergeAll 兜底 token（Worker+主线程均失败时回发事件触发 SVG）
                const fallbackToken = d.__mergeAll ? ('merge-all-' + (d.__mergeAllFileName || '')) : '';
                function fireSvgFallback(err) {
                    if (!fallbackToken) return;
                    console.warn('[CALB MES] Worker 与主线程均导出失败，触发 SVG 兜底：', err && err.message);
                    try {
                        window.dispatchEvent(new CustomEvent('calb-mes-xlsx-fallback-svg', {
                            detail: { __token: fallbackToken, error: (err && err.message) || String(err) }
                        }));
                    } catch (_) {}
                }
                const L = window.__CALB_MES_XLSX_LOCAL__;
                if (L && typeof L.exportSheets === 'function') {
                    let sheets = [];
                    try { sheets = buildXlsxSheets(d); } catch (_) { sheets = []; }
                    if (sheets.length) {
                        L.exportSheets(sheets, d.fileName || 'export.xlsx').then(res => {
                            if (!res || !res.buffer) throw new Error('空导出结果');
                            triggerDownloadInIsolated(
                                new Blob([res.buffer], { type: 'application/octet-stream' }),
                                res.filename || d.fileName || 'export.xlsx'
                            );
                        }).catch(err => {
                            console.warn('[CALB MES] Worker 导出失败，降级主线程导出：', err && err.message);
                            try {
                                exportXlsxOnMainThread(d);
                            } catch (err2) {
                                console.warn('[CALB MES] 主线程同步导出也失败：', err2);
                                fireSvgFallback(err2);
                                return;
                            }
                            // 主线程同步导出没有 Promise 回执，用 setTimeout 探测一下调用是否抛错已被 catch；
                            // 这里保持兼容：exportXlsxOnMainThread 内部已经 try/catch 打印错误，
                            // 我们额外在捕获到异常时通过 fireSvgFallback 兜底。
                            // 如果主线程同步导出在函数体里抛错被 catch 吞掉了，不会走到这里。
                        });
                        return;
                    }
                }
                try {
                    exportXlsxOnMainThread(d);
                } catch (err2) {
                    console.warn('[CALB MES] 主线程同步导出失败：', err2);
                    fireSvgFallback(err2);
                }
            });

            // 主线程同步导出（Worker 不可用时的降级路径，行为与旧版一致）
            function exportXlsxOnMainThread(d) {
                try {
                    const XLSX = loadXlsx();
                    if (!XLSX) { console.warn('[CALB MES] 隔离世界 XLSX 未就绪'); return; }
                    const wb = XLSX.utils.book_new();

                    // 列宽自适应：中文/全角按 2 宽、ASCII 按 1 宽，取最大值 + 2 边距，限制 [8, 50]
                    function autoFitColWidths(aoa, columns) {
                        if (!Array.isArray(aoa) || !aoa.length) return [];
                        const charWidth = ch => {
                            const code = ch.charCodeAt(0);
                            if (code <= 0x7F) return 1;
                            // 中文/全角字符按 2 宽；控制符按 0
                            if (code < 0x20) return 0;
                            return 2;
                        };
                        const strWidth = s => {
                            if (s == null) return 0;
                            const str = String(s);
                            let w = 0;
                            for (let i = 0; i < str.length; i++) w += charWidth(str[i]);
                            // 多行文本（含换行）取最长行
                            const lines = str.split(/\r?\n/);
                            let maxW = w;
                            for (const line of lines) {
                                let lw = 0;
                                for (let i = 0; i < line.length; i++) lw += charWidth(line[i]);
                                if (lw > maxW) maxW = lw;
                            }
                            return maxW;
                        };
                        const colCount = aoa[0].length;
                        const widths = new Array(colCount).fill(0);
                        for (const row of aoa) {
                            for (let i = 0; i < colCount; i++) {
                                const w = strWidth(row[i]);
                                if (w > widths[i]) widths[i] = w;
                            }
                        }
                        // 列宽单位为 Excel 字符宽；+2 留右边距；[8, 50] 限幅
                        return widths.map((w, i) => {
                            // 如果 columns 配置里带了指定宽度则优先（预留扩展）
                            const col = columns && columns[i];
                            if (col && typeof col.width === 'number') return { wch: col.width };
                            const wch = Math.max(8, Math.min(50, w + 2));
                            return { wch };
                        });
                    }

                    // ---------- 表头归一化（防止导出文件出现两行重复表头） ----------
                    function _cellStr(v) { return String(v == null ? '' : v); }
                    function _rowsEqual(a, b) {
                        if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
                        for (let i = 0; i < a.length; i++) if (_cellStr(a[i]) !== _cellStr(b[i])) return false;
                        return true;
                    }
                    // 判定某一行是否"看起来是表头"：
                    //  1) 与传入的列标题完全一致；或
                    //  2) 单元格里命中 2 个以上表头关键词（兼容未传 columns 的多 sheet 场景）
                    function looksLikeHeaderRow(row, titles) {
                        if (!Array.isArray(row) || !row.length) return false;
                        const cells = row.map(_cellStr);
                        if (titles && titles.length && titles.length === cells.length) {
                            let hit = 0;
                            for (let i = 0; i < cells.length; i++) if (cells[i] === titles[i]) hit++;
                            if (hit === cells.length) return true;
                        }
                        const headerKeywords = ['导出文件编号', '采集编码', '采集值', '判定结果', '导出文件名称', '产品条码', '采集日期', '虚拟码'];
                        let kw = 0;
                        for (const c of cells) {
                            const t = c.trim();
                            if (t && headerKeywords.some(k => t.indexOf(k) >= 0)) kw++;
                        }
                        return kw >= 2;
                    }
                    // 若首行与第二行同为表头（重复表头），只保留首行——即带自动筛选、带冻结的那行
                    function normalizeSheetAoa(aoa, columns) {
                        const rows = Array.isArray(aoa) ? aoa.slice() : [];
                        if (rows.length < 2) return rows;
                        const titles = (Array.isArray(columns) ? columns : [])
                            .map(c => _cellStr(c && (c.title || c.name || c.key)));
                        if (_rowsEqual(rows[0], rows[1]) && looksLikeHeaderRow(rows[0], titles)) {
                            rows.splice(1, 1);
                        }
                        return rows;
                    }

                    // Excel sheet 名合法性清洗：非法字符替换为短横线、限长 31、首尾单引号转全角、空则兜底
                    function sanitizeSheetName(name) {
                        let s = String(name == null ? '' : name);
                        // Excel 禁止在 sheet 名中出现的 7 个字符： : \ / ? * [ ]
                        s = s.replace(/[:\\/?*\[\]]/g, '-');
                        // 首尾单引号在部分位置会触发 Excel 警告，替换为全角
                        s = s.replace(/^'+/, '＇').replace(/'+$/, '＇');
                        if (s.length > 31) s = s.substring(0, 31);
                        if (!s) s = '数据';
                        return s;
                    }

                    function addSheet(wsName, rawAoa, columns) {
                        const aoa = normalizeSheetAoa(rawAoa || [], columns);
                        const ws = XLSX.utils.aoa_to_sheet(aoa);
                        ws['!cols'] = autoFitColWidths(aoa, columns);
                        if (aoa.length) {
                            ws['!autofilter'] = {
                                ref: XLSX.utils.encode_range({
                                    s: { c: 0, r: 0 },
                                    e: { c: (aoa[0] ? aoa[0].length : 1) - 1, r: aoa.length - 1 },
                                })
                            };
                        }
                        ws['!views'] = [{ state: 'frozen', ySplit: 1 }];
                        XLSX.utils.book_append_sheet(wb, ws, sanitizeSheetName(wsName));
                    }

                    // 单 sheet 导出（常规导出场景）
                    if (d.sheet && d.sheet.rows) {
                        const titles = (d.sheet.columns || []).map(c => c.title || c.name || String(c.key || ''));
                        const srcRows = d.sheet.rows || [];
                        // 调用方多数已把表头放进 rows 首行；仅当首行不是表头时才补拼，避免出现两行表头
                        const body = (srcRows.length && titles.length && _rowsEqual(srcRows[0], titles))
                            ? srcRows.slice(1)
                            : srcRows;
                        const aoa = [titles, ...body];
                        addSheet(d.sheet.name, aoa, d.sheet.columns);
                    }
                    // 多 sheet 导出（预留通用通道；ID 回填文件导出已于 v5.6.13 取消）
                    (d.sheets || []).forEach(sh => {
                        addSheet(sh.name, sh.aoa || [], sh.columns);
                    });

                    // 兜底：工作簿无任何 sheet 时不触发 XLSX.write，避免 "Workbook is empty" 报错
                    if (!wb.SheetNames || wb.SheetNames.length === 0) {
                        console.warn('[CALB MES] xlsx 导出跳过：工作簿无任何 sheet（可能是手动模式无配置表，或数据为空）');
                        return;
                    }
                    const wbout = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
                    const blob = new Blob([wbout], { type: 'application/octet-stream' });
                    triggerDownloadInIsolated(blob, d.fileName || 'export.xlsx');
                } catch (err) { console.error('[CALB MES] xlsx 导出失败：', err); }
            }
        }

        function triggerDownloadInIsolated(blob, fileName) {
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url; a.download = fileName; a.style.display = 'none';
            (document.body || document.documentElement).appendChild(a);
            a.click();
            setTimeout(() => { a.remove(); URL.revokeObjectURL(url); }, 1500);
        }

        if (chrome.runtime && chrome.runtime.onMessage) {
            chrome.runtime.onMessage.addListener((msg) => {
                if (msg && msg.type === 'options_opened') addLog('[提示] 备用配置页已在新标签页打开');
            });
        }

        // 初始渲染（规则/列下拉由 trySilentImport 内的 loadRule* / loadCols* 负责填充）
        renderModels();
        syncExportModeVisibility();
        refreshBtnState();
        refreshInputCounts();
        setupDragDrop();
        listenToMainWorld();

        // 触发一次内置默认历史记录初始化（型号解析规则 / 采集项导出列配置），幂等
        try {
            if (chrome.runtime && chrome.runtime.sendMessage) {
                chrome.runtime.sendMessage({ type: 'ensure_builtin_defaults' }, () => { void chrome.runtime.lastError; });
            }
        } catch (_) {}

        // 备用配置页改动时实时同步面板下拉（面板内主动 change 触发的自身写入在 300ms 内不再重渲，避免自激跳闪）
        chrome.storage.onChanged.addListener((changes, area) => {
            if (area !== 'local') return;
            const keys = Object.keys(changes);
            const now = Date.now();
            const isRuleSelfTriggered = (now - _ruleSelfChangeGuard) < 300;
            const isColsSelfTriggered = (now - _colsSelfChangeGuard) < 300;
            // 默认项被改动（备用配置页点"设为默认"/"清除默认"）→ 必须重新解析并以默认项为准，忽略"自身触发"防抖
            const ruleDefChanged = keys.includes('calb_parse_rule_default_id') || keys.includes('calb_parse_rule_default_at');
            const colsDefChanged = keys.includes('calb_cols_default_id') || keys.includes('calb_cols_default_at');
            if (keys.some(k => ['calb_parse_rule_history','calb_parse_rule_default_id','calb_parse_rule_default_at','calb_parse_rule','calb_parse_rule_selected_id','calb_parse_rule_selected_at'].includes(k))) {
                if (!isRuleSelfTriggered || ruleDefChanged) {
                    loadRuleAndPopulate({ preserveCurrent: !ruleDefChanged })
                        .then(() => parseCodes($('codes-input')?.value || ''))
                        .catch((err) => console.warn('[CALB MES] 规则重载失败：', err && err.message));
                }
            }
            if (keys.some(k => ['calb_cols_history','calb_cols_default_id','calb_cols_default_at','calb_export_columns','calb_cols_selected_id','calb_cols_selected_at'].includes(k))) {
                if (!isColsSelfTriggered || colsDefChanged) {
                    loadColsAndPopulate({ preserveCurrent: !colsDefChanged });
                }
            }
            if (keys.some(k => ['calb_config_history','calb_default_config_id','calb_default_config_at','calb_config_selected_id','calb_config_selected_at'].includes(k))) {
                const cfgDefChanged = keys.includes('calb_default_config_id') || keys.includes('calb_default_config_at');
                if (cfgDefChanged) {
                    // 默认配置被改动 → 立即切到新的默认项并同步展示
                    trySilentImport().catch(()=>{});
                } else {
                    refreshHistoryDropdown().catch(()=>{});
                }
            }
        });

        // ========== Tooltip 边界自适应定位 ==========
        // 所有 .help-icon 的 .tip 元素，在 mouseenter/focusin 时根据面板 + 视口边界动态计算位置：
        // - 默认放在图标上方居中；上方空间不够则翻转到下方
        // - 水平方向根据剩余空间自动贴左/贴右/居中，确保不超出视口和面板
        // - 如果文字过宽会自动压缩到可用宽度内换行
        function positionTip(icon) {
            const tip = icon.querySelector('.tip');
            if (!tip) return;
            // 先 show 出来以便测量尺寸，但此时通过 visibility:hidden 不可见
            tip.classList.add('show');
            tip.classList.remove('tip-top','tip-bottom');
            tip.style.left = '';
            tip.style.top = '';
            tip.style.right = '';
            tip.style.bottom = '';
            tip.style.maxWidth = '';
            tip.style.transform = '';

            const vw = window.innerWidth, vh = window.innerHeight;
            const ir = icon.getBoundingClientRect();
            // 先估算 tooltip 自然尺寸（没有 left/top 约束时会自然渲染）
            // 给一个最大宽度，避免文字过宽
            const availMax = Math.min(280, vw - 20);
            tip.style.maxWidth = availMax + 'px';
            const tr = tip.getBoundingClientRect();
            const tw = tr.width, th = tr.height;

            // 决定上下方向：上方空间 ≥ 高度+8 则放上方，否则放下方
            const spaceAbove = ir.top - 8;
            const spaceBelow = vh - ir.bottom - 8;
            let placeAbove = (spaceAbove >= th + 4) || (spaceAbove >= spaceBelow);
            if (!placeAbove && spaceBelow < th + 4 && spaceAbove >= 20) placeAbove = true; // 都不够时选上方
            tip.classList.add(placeAbove ? 'tip-top' : 'tip-bottom');

            // 计算期望水平中心：以图标中心对齐
            const iconCenterX = ir.left + ir.width / 2;
            let left = iconCenterX - tw / 2;
            // 不超出视口左右（留 8px 边距）
            const margin = 8;
            if (left < margin) left = margin;
            if (left + tw > vw - margin) left = vw - margin - tw;

            // 设置位置
            if (placeAbove) {
                tip.style.top = (ir.top - th - 8) + 'px';
            } else {
                tip.style.top = (ir.bottom + 8) + 'px';
            }
            tip.style.left = left + 'px';

            // 三角箭头指向图标中心
            const arrowOffset = Math.max(8, Math.min(tw - 8, iconCenterX - left));
            tip.style.setProperty('--arrow-left', arrowOffset + 'px');
        }
        function hideTip(icon) {
            const tip = icon.querySelector('.tip');
            if (!tip) return;
            tip.classList.remove('show','tip-top','tip-bottom');
        }
        // 替换 CSS 默认的 ::after left:50%，改为使用内联箭头偏移
        const tipStyle = document.createElement('style');
        tipStyle.textContent = `
            .help-icon .tip::after { left: var(--arrow-left,50%) !important; }
        `;
        shadow.appendChild(tipStyle);
        $$('.help-icon').forEach(icon => {
            icon.addEventListener('mouseenter', () => positionTip(icon));
            icon.addEventListener('focus', () => positionTip(icon));
            icon.addEventListener('mouseleave', () => hideTip(icon));
            icon.addEventListener('blur', () => hideTip(icon));
        });
        // 面板滚动/窗口 resize 时，若有可见 tip 则重新定位
        const body = $('body-root');
        if (body) body.addEventListener('scroll', () => {
            $$('.help-icon .tip.show').forEach(t => hideTip(t.parentElement));
        }, { passive: true });
        window.addEventListener('scroll', () => {
            $$('.help-icon .tip.show').forEach(t => hideTip(t.parentElement));
        }, { passive: true, capture: true });
        window.addEventListener('resize', () => {
            $$('.help-icon .tip.show').forEach(t => positionTip(t.parentElement));
        }, { passive: true });
    }

    // ========== 响应主世界的 API 配置拉取 ==========
    window.addEventListener('__calb_mes_api_req__', (e) => {
        const respType = (e.detail && e.detail.respType) || '__calb_mes_api_resp__';
        getStorage('calb_api_config').then(s => {
            const api = s.calb_api_config || {};
            window.dispatchEvent(new CustomEvent(respType, { detail: api }));
        }).catch((err) => {
            // 读取失败也必须回包（回空配置），否则主世界一直等不到响应会挂住
            console.warn('[CALB MES] 读取 API 配置失败，回空配置：', err && err.message);
            try { window.dispatchEvent(new CustomEvent(respType, { detail: {} })); } catch (_) {}
        });
    });
    window.addEventListener('__calb_mes_storage_req__', async (e) => {
        const d = e.detail || {};
        const respType = d.respType;
        if (!respType) return;
        let result = null;
        try {
            if (d.action === 'get') result = await getStorage(d.keys || []);
            else if (d.action === 'set') { await setStorage(d.data || {}); result = { ok: true }; }
        } catch (err) { result = { error: err.message }; }
        window.dispatchEvent(new CustomEvent(respType, { detail: result }));
    });

    // 尽早把代码里声明的扩展列（名称 + 默认勾选）写入 storage，
    // 供备用配置页在面板首次打开前就能正确展示列名与默认勾选态，
    // 避免配置页因缺少默认值而把"未设置"误判为已勾选。
    try {
        setStorage({ calb_extra_columns_meta: extraColumnsMeta(), calb_extra_columns_default: extraColumnsDefs() });
    } catch (e) { /* 忽略存储异常，不阻塞面板初始化 */ }

    // 装配实际：同步把二次联查拓展列元信息/默认勾选写入 storage
    // （与 plugins/assembly-actual/core/columns.js 中 STAGE2_COLUMNS 的 group='extra' 字段保持一致）
    try {
        const ASM_EXTRA = [
            { key: 'parentEoNum',       name: '执行作业',     defaultSelected: false },
            { key: 'operationName',     name: '工艺',         defaultSelected: false },
            { key: 'operationDes',      name: '工艺描述',     defaultSelected: false },
            { key: 'workcellName',      name: '工作单元',     defaultSelected: false },
            { key: 'equipNum',          name: '设备编码',     defaultSelected: false },
            { key: 'slurryStatus',      name: '浆料当前状态', defaultSelected: false },
            { key: 'slurrySelected',    name: '浆料选中状态', defaultSelected: false },
            { key: 'eventId',           name: '事件ID',       defaultSelected: false },
            { key: 'description',       name: '事件类型',     defaultSelected: false },
            { key: 'requestDesc',       name: '请求类型',     defaultSelected: false },
            { key: 'userName',          name: '操作人',       defaultSelected: false },
        ];
        const asmMeta = {}; const asmDefs = {};
        ASM_EXTRA.forEach(function (c) {
            asmMeta[c.key] = c.name;
            asmDefs[c.key] = c.defaultSelected === true;
        });
        setStorage({
            calb_asm_extra_columns_meta: asmMeta,
            calb_asm_extra_columns_default: asmDefs,
        });
    } catch (e) { /* 忽略存储异常 */ }

    // ========== XLSX Worker 代理（v5.4.5 修复跨域）==========
    // 主世界无 chrome.runtime API 无法直接创建 Worker，
    // content script 代理创建：把 XLSX 库源码和 Worker 源码拼成 Blob URL，
    // 绕开 chrome-extension:// 被判定为跨域的问题。
    // 初始化是异步的，先排队等待 Blob 构建完成再发消息。
    (function initXlsxWorkerProxy() {
        let worker = null;
        let workerPromise = null;   // 初始化 Promise：resolve(worker) / reject(err)
        let workerUrl = null;       // Blob URL，卸载时可回收
        const pendingX = new Map();     // id -> { timer }（主世界桥接请求）
        const pendingLocal = new Map(); // v5.4.8：隔离世界本地导出请求 id -> { resolve, reject, timer }
        let _localSeq = 0;

        // v5.6.21 加固：读取扩展内脚本源码。
        // content script 直接 fetch(chrome-extension://...) 受 web_accessible_resources 约束——
        // 该声明缺失/未生效（扩展实例陈旧、解压不完整、manifest 未重新加载等）时页面侧读取会被拒绝
        // （报 ERR_FILE_NOT_FOUND / ERR_FAILED），导致 Worker 创建失败、每次导出都退回主线程（界面卡顿 + 满屏报错）。
        // 这里加一层兜底：页面侧读取失败时改由 background service worker 读取并回传文本，
        // service worker 属扩展自身 origin，不受 WAR 限制。
        function readExtAsset(path) {
            return fetch(chrome.runtime.getURL(path))
                .then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.text(); })
                .catch(err => new Promise((resolve, reject) => {
                    try {
                        chrome.runtime.sendMessage({ type: 'read_ext_asset', path: path }, (resp) => {
                            void chrome.runtime.lastError;
                            if (resp && resp.ok && typeof resp.text === 'string') resolve(resp.text);
                            else reject(new Error((err && err.message ? err.message + ' / ' : '') + ((resp && resp.error) || 'fallback failed')));
                        });
                    } catch (e2) { reject(new Error((err && err.message) || String(e2))); }
                }));
        }

        function buildWorker() {
            if (workerPromise) return workerPromise;
            workerPromise = (async () => {
                try {
                    // 先并行取两个脚本源码（页面侧 fetch 优先，失败自动回退 background 读取）
                    const [xlsxText, workerText] = await Promise.all([
                        readExtAsset('lib/xlsx.mini.min.js'),
                        readExtAsset('shared/xlsx-worker.js')
                    ]);
                    // 拼接：先 XLSX 库（定义 self.XLSX），再 Worker 脚本
                    const combined = '/* XLSX lib inline */\n' + xlsxText + '\n/* xlsx-worker */\n' + workerText;
                    const blob = new Blob([combined], { type: 'application/javascript' });
                    workerUrl = URL.createObjectURL(blob);
                    worker = new Worker(workerUrl);
                    console.log('[content] XLSX Worker (Blob URL) 创建成功');

                    worker.onmessage = function (ev) {
                        const d = ev.data || {};
                        if (d.__initAck) return;
                        // v5.4.8：隔离世界本地导出（产品加工/配置表）优先命中
                        const pl = pendingLocal.get(d.id);
                        if (pl) {
                            pendingLocal.delete(d.id);
                            clearTimeout(pl.timer);
                            if (d.error) pl.reject(new Error(d.error));
                            else pl.resolve({ buffer: d.buffer, filename: d.filename });
                            return;
                        }
                        const p = pendingX.get(d.id);
                        if (!p) return;
                        pendingX.delete(d.id);
                        clearTimeout(p.timer);
                        window.dispatchEvent(new CustomEvent('__calb_mes_xlsx_res__', {
                            detail: { id: d.id, error: d.error, filename: d.filename, buffer: d.buffer }
                        }));
                    };
                    worker.onerror = function (err) {
                        console.error('[content] XLSX Worker 错误:', err.message);
                        for (const [id, p] of pendingX) {
                            clearTimeout(p.timer);
                            window.dispatchEvent(new CustomEvent('__calb_mes_xlsx_res__', {
                                detail: { id, error: 'Worker error: ' + err.message }
                            }));
                        }
                        pendingX.clear();
                        // v5.4.8：本地导出请求同样需要释放，交由调用方降级主线程写盘
                        for (const [id, p] of pendingLocal) {
                            clearTimeout(p.timer);
                            try { p.reject(new Error('Worker error: ' + err.message)); } catch (_) {}
                        }
                        pendingLocal.clear();
                        worker = null;
                        workerPromise = null;  // 允许下次重试
                        if (workerUrl) { try { URL.revokeObjectURL(workerUrl); } catch (_) {} workerUrl = null; }
                    };
                    return worker;
                } catch (err) {
                    console.error('[content] 创建 XLSX Worker (Blob) 失败:', err);
                    worker = null;
                    workerPromise = null;
                    throw err;
                }
            })();
            return workerPromise;
        }

        window.addEventListener('__calb_mes_xlsx_req__', function (ev) {
            const d = ev.detail || {};
            if (!d.id) return;
            // 排队等待 Worker 就绪
            buildWorker().then(w => {
                if (!w) throw new Error('Worker null');
                const timer = setTimeout(() => {
                    if (pendingX.has(d.id)) {
                        pendingX.delete(d.id);
                        window.dispatchEvent(new CustomEvent('__calb_mes_xlsx_res__', {
                            detail: { id: d.id, error: 'Worker timeout' }
                        }));
                    }
                }, 60000); // 大文件放宽到 60s
                pendingX.set(d.id, { timer });
                try {
                    w.postMessage({
                        id: d.id, rows: d.rows, columns: d.columns,
                        filename: d.filename, sheetName: d.sheetName
                    });
                } catch (err) {
                    clearTimeout(timer);
                    pendingX.delete(d.id);
                    window.dispatchEvent(new CustomEvent('__calb_mes_xlsx_res__', {
                        detail: { id: d.id, error: 'postMessage failed: ' + err.message }
                    }));
                }
            }).catch(err => {
                // Worker 创建失败，直接返回错误让主世界降级同步导出
                window.dispatchEvent(new CustomEvent('__calb_mes_xlsx_res__', {
                    detail: { id: d.id, error: 'Worker unavailable: ' + (err && err.message) }
                }));
            });
        });

        // ========== v5.4.8：隔离世界本地导出 API ==========
        // 产品加工 / 配置表回填等原本在隔离世界「同步 XLSX.write + 全表列宽遍历」的导出，
        // 改为整表下发到后台线程写盘：主线程只做一次结构化克隆，写盘与列宽计算全部离线完成，
        // 大批量导出期间主任务队列（网络请求 / 结果处理）保持流畅。
        // 返回 Promise<{ buffer, filename }>；调用方需自行兜底降级到主线程导出。
        window.__CALB_MES_XLSX_LOCAL__ = {
            exportSheets: function (sheets, filename) {
                const id = 'L' + (++_localSeq);
                return buildWorker().then(function (w) {
                    if (!w) throw new Error('Worker null');
                    return new Promise(function (resolve, reject) {
                        const timer = setTimeout(function () {
                            if (pendingLocal.has(id)) {
                                pendingLocal.delete(id);
                                reject(new Error('Worker timeout'));
                            }
                        }, 120000); // 整表导出放宽到 120s，避免超大文件被误判超时
                        pendingLocal.set(id, { resolve: resolve, reject: reject, timer: timer });
                        try {
                            w.postMessage({ id: id, mode: 'aoa', sheets: sheets, filename: filename });
                        } catch (err) {
                            clearTimeout(timer);
                            pendingLocal.delete(id);
                            reject(err);
                        }
                    });
                });
            },
            isReady: function () { return !!worker; }
        };
    })();

    // ========== 默认启动 Tab ==========
    // 从 chrome.storage.local 读取 calb_default_tab，在项目 Tab 渲染前把激活项切到用户保存的默认项，
    // 避免首帧先闪 product-measure 再跳。每次打开面板也会再应用一次（覆盖用户临时切换过的状态）。
    const DEFAULT_TAB_KEY = 'calb_default_tab';
    const DEFAULT_TAB_FALLBACK = 'product-measure';
    let _defaultTabCached = null;
    function applyDefaultTab() {
        if (!window.CALB_PLUGINS) return;
        const targetId = _defaultTabCached || DEFAULT_TAB_FALLBACK;
        if (!window.CALB_PLUGINS.get(targetId)) return; // 配置的插件未注册（如未来扩展），保持当前
        if (window.CALB_PLUGINS.getActiveId() === targetId) return;
        // ★ 先同步宿主内部的激活态：switchProjectTab 的 initial 分支刻意不调用 setActive
        //   （renderProjectTabs 首帧已 setActive）。但本回调可能晚于首帧（storage 跨进程较慢，
        //   首帧拿到 _defaultTabCached=null 时就以首个注册插件激活），此时只切 DOM 会导致
        //   内部 activeId 与实际显示不一致——表现为 Tab 高亮了，但点原默认项无法切回。
        window.CALB_PLUGINS.setActive(targetId);
        if (typeof switchProjectTab === 'function') {
            switchProjectTab(targetId, true);
        }
        window.CALB_PLUGINS.markBootstrapped();
    }
    function preloadDefaultTab() {
        try {
            chrome.storage.local.get([DEFAULT_TAB_KEY], (res) => {
                _defaultTabCached = (res && res[DEFAULT_TAB_KEY]) || DEFAULT_TAB_FALLBACK;
                // 如果 initPanel 已经在跑（或已跑完），此时立刻补一次切换
                applyDefaultTab();
            });
        } catch (e) { _defaultTabCached = DEFAULT_TAB_FALLBACK; }
    }
    preloadDefaultTab();

    requestAnimationFrame(initPanel);
})();
