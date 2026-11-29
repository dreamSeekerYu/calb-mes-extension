/* ================================================================
 * kernel/plugin-host.js — 插件宿主（最小侵入版）
 * 设计原则：
 *   1. 现有 product-measure 插件的所有 UI/逻辑代码保持原样不动；
 *   2. 新增插件只需调用 CALB_PLUGINS.register({...}) 即可自动出现在项目切换 Tab 中；
 *   3. 每个插件可独立声明：
 *      - id/name/icon/description
 *      - renderBody(rootEl): 在 #plugin-body 容器内渲染自己的 UI（可选，不提供则保留旧 UI）
 *      - onActivate(): 切换到该项目时的回调
 *      - mainWorldModules: 主世界需要加载的模块 URL 列表（相对于扩展根路径）
 *      - canRun(state): 返回是否允许启动查询
 *      - buildPayload(state): 构造注入主世界时的 payload（codes/runtimeConfig/cpkEnabled 等）
 *   4. 内核只负责"切换"和"注册"，不侵入任何插件内部细节。
 * ================================================================ */
(function () {
    'use strict';
    if (window.CALB_PLUGINS) return; // 幂等

    const plugins = new Map();
    let activeId = null;
    let _bootstrapped = false; // 首次启动后，再注册的插件不再触发"首插件即激活"的默认逻辑
    const listeners = { change: [] };

    const CALB_PLUGINS = {
        /**
         * 注册一个查询项目插件
         * @param {Object} p 插件描述对象
         *   - id {string} 唯一 ID
         *   - name {string} 显示名称（Tab 上展示）
         *   - icon {string} Tab 上的 emoji 图标（可选）
         *   - description {string} 描述（可选）
         *   - mainWorldModules {string[]} 主世界模块 URL（相对扩展根），可选；不传则使用默认
         *   - renderBody {function(rootEl)} 渲染 UI，可选
         *   - onActivate {function()} 切换激活回调，可选
         *   - onDeactivate {function()} 切走回调，可选
         *   - collectRunPayload {function(state)} 收集启动参数，返回 payload 对象，可选
         *   - isReadyToRun {function(state)} 返回 {ok:boolean, reason?:string}，可选
         */
        register(p) {
            if (!p || !p.id) { console.warn('[CALB_PLUGINS] 注册失败：缺少 id'); return; }
            if (plugins.has(p.id)) { console.warn('[CALB_PLUGINS] 重复注册：', p.id); return; }
            plugins.set(p.id, Object.assign({
                icon: '📊',
                mainWorldModules: null,
                renderBody: null,
                onActivate: null,
                onDeactivate: null,
                collectRunPayload: null,
                isReadyToRun: null,
            }, p));
            // 首个注册的插件仅在"尚未启动、且还没有激活项"时被暂定为默认激活项；
            // 真正的最终激活项由宿主（content.js）在读取用户配置后通过 setActive 指定，
            // 避免面板刚挂载时先闪一下"产品加工"再切到用户保存的默认 Tab。
            if (!_bootstrapped && !activeId) {
                activeId = p.id;
            }
        },
        /** 完成启动引导：调用方（content.js）在首次根据用户配置 setActive 完之后调用，
         *  标记之后再动态注册的插件不再触发"首插件即激活"的默认行为。 */
        markBootstrapped() { _bootstrapped = true; },
        /** 查询是否已完成启动引导（content.js 用来做幂等） */
        isBootstrapped() { return _bootstrapped; },
        get(id) { return plugins.get(id) || null; },
        list() { return Array.from(plugins.values()); },
        getActiveId() { return activeId; },
        getActive() { return activeId ? plugins.get(activeId) : null; },
        setActive(id) {
            if (!plugins.has(id)) return false;
            const oldId = activeId;
            if (oldId && oldId !== id) {
                const old = plugins.get(oldId);
                if (old && old.onDeactivate) { try { old.onDeactivate(); } catch (e) { console.warn(e); } }
            }
            activeId = id;
            const cur = plugins.get(id);
            if (cur && cur.onActivate) { try { cur.onActivate(); } catch (e) { console.warn(e); } }
            // 通知 content.js 切换渲染
            listeners.change.forEach(fn => { try { fn(id, cur); } catch (e) { console.warn(e); } });
            try {
                window.dispatchEvent(new CustomEvent('calb-plugin-change', { detail: { id, plugin: cur } }));
            } catch (_) {}
            return true;
        },
        onChange(fn) { if (typeof fn === 'function') listeners.change.push(fn); },
    };

    window.CALB_PLUGINS = CALB_PLUGINS;
})();
