/* ================================================================
 * plugins/product-measure/index.js — 「产品加工参数查询」内置插件注册
 * 本文件只做"声明 + 接入"，**不**重写任何现有 UI/逻辑——原 content.js 中的
 * 面板渲染、状态管理、事件绑定、校验、注入流程全部保持原样（确保 v4.2.0 的
 * 全部功能/交互细节 100% 保留）。
 *
 * 新增插件的标准做法：
 *   1. 在 plugins/<new-id>/ 目录下新建 index.js，调用 CALB_PLUGINS.register({...});
 *   2. 在 manifest.json content_scripts.js 列表末尾追加本文件路径；
 *   3. 在插件的 renderBody(root) 中写自己的表单 UI；
 *   4. 在 collectRunPayload(state) 中组装发给主世界的 payload，
 *      并通过自己的 main-world 脚本（在 mainWorldModules 中声明）承接 main() 启动。
 * ================================================================ */
(function () {
    'use strict';
    function absUrl(p) {
        try { return chrome.runtime.getURL(p); } catch (_) { return p; }
    }

    // 产品加工参数查询的主世界模块清单
    const MAIN_WORLD_MODULES = [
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
    ].map(absUrl);

    window.CALB_PLUGINS.register({
        id: 'product-measure',
        name: '产品加工参数查询',
        icon: '📊',
        description: '电池包条码 / 时间区间查询，导出原始/清洗/CPK 汇总 Excel',
        mainWorldModules: MAIN_WORLD_MODULES,
        // product-measure 复用 content.js 中的现有 body 渲染（#body-root），
        // 所以不提供 renderBody——由 content.js 自己渲染初始 UI。
        renderBody: null,
        // 切换进来/切走时无需做特殊处理（默认 UI 常驻）
        onActivate: null,
        onDeactivate: null,
        // isReadyToRun / collectRunPayload 由 content.js 现有 btn-run 逻辑直接完成，
        // 保持 v4.2.0 路径不变。
        isReadyToRun: null,
        collectRunPayload: null,
    });
})();
