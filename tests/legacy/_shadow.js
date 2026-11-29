'use strict';
/* ================================================================
 * _shadow.js —— 弹窗影子根捕获辅助（仅测试侧使用）
 *
 * 背景：v5.6.30 起，任务进度弹窗不再挂在面板影子根内，而是挂到独立宿主
 *   <div id="calb-mes-modal-host"> 的 **closed** shadow root 里（避免祖先
 *   容器的 transform/overflow 生成包含块导致 position:fixed 跑偏）。
 * closed shadow 从外部通过 element.shadowRoot 永远取不到，历史脚本里
 *   document.querySelector('.taskmgr-mask') / shadow.querySelector('.taskmgr-mask')
 *   一律返回 null —— 这是大量 DOM 类断言报 "Cannot read properties of null" 的根因。
 *
 * 解决：测试装配阶段对 Element.prototype.attachShadow 打补丁，把创建出来的
 *   影子根（无论 open/closed）记录到宿主元素与全局列表上，测试即可正常访问。
 * 该补丁只作用于测试用的 jsdom 窗口，不触碰扩展运行时代码。
 * ================================================================ */

// 已打补丁的窗口登记表：mq/mqa 未显式传窗口时，默认取最近注册的那个
const _wins = [];

/** 在加载扩展脚本之前调用：让 closed shadow 也能被测试拿到 */
function patchShadow(win) {
  if (!win || !win.Element) return;
  _wins.push(win);
  const P = win.Element.prototype;
  if (P.__calbShadowPatched) return;
  const orig = P.attachShadow;
  P.attachShadow = function (init) {
    const root = orig.call(this, init);
    try { this.__shadowRoot = root; } catch (_) {}
    try { (win.__CALB_SHADOW_ROOTS__ = win.__CALB_SHADOW_ROOTS__ || []).push(root); } catch (_) {}
    return root;
  };
  P.__calbShadowPatched = true;
}

function lastWin() { return _wins[_wins.length - 1]; }

/** 便捷：从弹窗影子根查单个元素（未传窗口时用最近注册的） */
function mq(sel, win) {
  const r = modalShadow(win || lastWin());
  return r ? r.querySelector(sel) : null;
}

/** 便捷：从弹窗影子根查多个元素 */
function mqa(sel, win) {
  const r = modalShadow(win || lastWin());
  return r ? Array.from(r.querySelectorAll(sel)) : [];
}

/** 找到第一个「含指定选择器」的影子根 */
function findShadowWith(win, sel) {
  const roots = win.__CALB_SHADOW_ROOTS__ || [];
  for (const r of roots) {
    try { if (r.querySelector(sel)) return r; } catch (_) {}
  }
  return null;
}

/** 任务进度弹窗所在的影子根（mask / modal 所在） */
function modalShadow(win) {
  return findShadowWith(win, '.taskmgr-mask') || findShadowWith(win, '.taskmgr-modal');
}

/** 便捷：按选择器从弹窗影子根取值（找不到返回 null） */
function inModal(win, sel) {
  const r = modalShadow(win);
  return r ? r.querySelector(sel) : null;
}

try { globalThis.mq = mq; globalThis.mqa = mqa; } catch (_) {}

module.exports = { patchShadow, findShadowWith, modalShadow, inModal, mq, mqa };
