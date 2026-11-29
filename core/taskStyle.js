/**
 * core/taskStyle.js —— 任务进度弹窗样式（工厂：注入到指定 shadow root）
 * v3.9.24 Canvas 版：点阵区域改用 canvas 绘制，去除 DOM 点阵相关样式
 */
(function () {
  const CSS = `
/* ================ 入口按钮（标题栏右侧） ================ */
.hd .hd-right .taskmgr-btn{
  display:inline-flex !important;align-items:center !important;gap:6px !important;
  padding:6px 12px !important;width:auto !important;height:auto !important;
  min-height:30px !important;line-height:1.3 !important;
  border-radius:8px;cursor:pointer;white-space:nowrap;
  font-size:13px !important;font-weight:600;color:#fff !important;
  background:linear-gradient(135deg,#6366f1,#8b5cf6) !important;
  border:none;outline:none;box-shadow:0 2px 6px rgba(99,102,241,.28);
  transition:transform .15s ease,box-shadow .2s ease,background .2s ease;
  margin-left:6px;flex-shrink:0;
}
.hd .hd-right .taskmgr-btn:hover{transform:translateY(-1px);box-shadow:0 4px 10px rgba(99,102,241,.4);background:linear-gradient(135deg,#7c7ff5,#9d6cf7) !important;}
.hd .hd-right .taskmgr-btn:active{transform:translateY(0);}
.hd .hd-right .taskmgr-btn[disabled]{opacity:.55 !important;cursor:not-allowed;transform:none;pointer-events:none;}
.hd .hd-right .taskmgr-btn .taskmgr-ico{font-size:14px;line-height:1;}
.hd .hd-right .taskmgr-btn .taskmgr-txt{font-size:13px;line-height:1;}
.hd .hd-right .taskmgr-badge{
  display:inline-block;min-width:22px;padding:0 6px;height:18px;line-height:18px;
  text-align:center;font-size:11px;font-weight:700;border-radius:9px;
  background:rgba(255,255,255,.22);color:#fff;
}
.hd .hd-right .taskmgr-badge.ok{background:#10b981;}
.hd .hd-right .taskmgr-badge.err{background:#ef4444;}

/* ================ 遮罩 + 浮层（全屏覆盖，弹窗居中） ================ */
.taskmgr-mask{
  position:fixed;inset:0;background:rgba(17,24,39,.35);
  backdrop-filter:blur(2px);-webkit-backdrop-filter:blur(2px);
  z-index:2147483000;display:flex;align-items:center;justify-content:center;
  padding:16px;animation:taskmgr-fade .18s ease both;
  box-sizing:border-box;
}
@keyframes taskmgr-fade{from{opacity:0}to{opacity:1}}
.taskmgr-modal{
  width:100%;max-width:620px;max-height:calc(100vh - 32px);
  background:#fff;border-radius:14px;
  box-shadow:0 16px 40px rgba(79,70,229,.22),0 4px 12px rgba(0,0,0,.08);
  display:flex;flex-direction:column;overflow:hidden;
  animation:taskmgr-pop .22s cubic-bezier(.2,.8,.3,1.2) both;
  border:1px solid rgba(99,102,241,.18);
}
@keyframes taskmgr-pop{from{transform:translateY(10px) scale(.96);opacity:0}to{transform:translateY(0) scale(1);opacity:1}}

/* ================ 弹窗头部 ================ */
.taskmgr-head{
  display:flex;align-items:center;justify-content:space-between;
  padding:14px 16px;
  background:linear-gradient(135deg,#6366f1,#8b5cf6);color:#fff;
  flex-shrink:0;
}
.taskmgr-head h3{margin:0;font-size:15px;font-weight:700;letter-spacing:.3px;display:flex;align-items:center;gap:8px;}
.taskmgr-head .taskmgr-sub{font-size:12px;opacity:.88;margin-top:4px;line-height:1.5;white-space:pre-line;}
.taskmgr-head-left{min-width:0;flex:1;}
.taskmgr-head-right{display:flex;align-items:center;gap:8px;flex-shrink:0;}
.taskmgr-elapsed{
  font-size:12px;line-height:1;padding:5px 10px;border-radius:6px;
  background:rgba(255,255,255,.18);color:#fff;
  font-variant-numeric:tabular-nums;white-space:nowrap;
  border:1px solid rgba(255,255,255,.25);
}
.taskmgr-elapsed.running{background:rgba(255,255,255,.15);}
.taskmgr-elapsed.done{background:rgba(255,255,255,.3);font-weight:600;}
.taskmgr-close{
  width:30px;height:30px;border-radius:8px;border:none;cursor:pointer;
  background:rgba(255,255,255,.15);color:#fff;font-size:16px;line-height:1;
  transition:background .15s;flex-shrink:0;
}
.taskmgr-close:hover{background:rgba(255,255,255,.3);}

/* ================ 总览条 ================ */
.taskmgr-overview{
  padding:12px 16px;display:grid;grid-template-columns:1fr 1fr 1fr 1fr;gap:8px;
  background:linear-gradient(180deg,#f8fafc,#fff);border-bottom:1px solid #f1f5f9;
  flex-shrink:0;
}
.taskmgr-stat{
  text-align:center;padding:8px 6px;border-radius:10px;background:#fff;
  border:1px solid #f1f5f9;
}
.taskmgr-stat .v{font-size:18px;font-weight:800;line-height:1;}
.taskmgr-stat .l{font-size:11px;color:#64748b;margin-top:4px;}
.taskmgr-stat.ok .v{color:#10b981;}
.taskmgr-stat.run .v{color:#f59e0b;}
.taskmgr-stat.err .v{color:#ef4444;}
.taskmgr-stat.skip .v{color:#94a3b8;}

/* ================ 总进度条 ================ */
.taskmgr-bar{
  margin:10px 16px 10px;height:8px;border-radius:999px;background:#eef2ff;overflow:hidden;position:relative;
  flex-shrink:0;
}
.taskmgr-bar > i{
  display:block;height:100%;width:0%;font-style:normal;
  background:linear-gradient(90deg,#6366f1,#8b5cf6,#ec4899);
  border-radius:999px;transition:width .3s ease;
  box-shadow:0 0 8px rgba(139,92,246,.4);
}

/* ================ Canvas 主体容器 ================ */
/* scrollbar-gutter: stable 提前预留滚动条沟槽（Win 经典 ~17px、macOS overlay 0px），
   滚动条出现/隐藏时 content 区宽度恒定，canvas.width 不会因 clientWidth 跳动而重设，
   从源头消灭「滚动条出现→重设 canvas→像素清空→透明露底」bug（v5.6.13 根治）。 */
.taskmgr-body-canvas{
  padding:0 6px;overflow-y:auto;flex:1 1 auto;min-height:520px;max-height:62vh;
  position:relative;box-sizing:border-box;
  scrollbar-gutter:stable;
}
.taskmgr-canvas{display:block;width:100%;box-sizing:border-box;}
.taskmgr-empty-msg{
  position:absolute;inset:0;display:flex;flex-direction:column;
  align-items:center;justify-content:center;
  color:#94a3b8;font-size:12px;line-height:1.7;text-align:center;pointer-events:none;
}
.taskmgr-empty-msg .big{font-size:32px;margin-bottom:6px;}

/* ================ 图例 ================ */
.taskmgr-legend{
  display:flex;flex-wrap:wrap;align-items:center;gap:10px;padding:10px 16px;
  font-size:11px;color:#64748b;background:#f8fafc;border-top:1px solid #f1f5f9;
  flex-shrink:0;
}
.taskmgr-legend span{display:inline-flex;align-items:center;gap:4px;}
.taskmgr-legend i.lg{display:inline-block;width:12px;height:12px;border-radius:3px;flex-shrink:0;}
.taskmgr-legend i.lg.pending{background:#e2e8f0;border:1px solid #cbd5e1;}
.taskmgr-legend i.lg.running{background:linear-gradient(135deg,#fde68a,#f59e0b);}
.taskmgr-legend i.lg.retry{background:linear-gradient(135deg,#fb923c,#ef4444);}
.taskmgr-legend i.lg.success{background:linear-gradient(135deg,#34d399,#10b981);}
.taskmgr-legend i.lg.failed{background:linear-gradient(135deg,#f87171,#ef4444);}
.taskmgr-legend i.lg.skipped{
  background:repeating-linear-gradient(45deg,#e2e8f0 0,#e2e8f0 2px,#f8fafc 2px,#f8fafc 4px);
  border:1px solid #cbd5e1;
}
.taskmgr-legend .legend-save{
  margin-left:auto;padding:3px 10px;border-radius:6px;cursor:pointer;
  color:#6366f1;background:#eef2ff;font-weight:600;
  transition:background .15s;
}
.taskmgr-legend .legend-save:hover{background:#e0e7ff;}

/* ================ 悬停卡片 ================ */
.taskmgr-tip{
  position:absolute;z-index:1000;pointer-events:none;
  background:rgba(15,23,42,.95);color:#fff;
  font-size:11px;line-height:1.55;padding:8px 10px;border-radius:8px;
  max-width:280px;box-shadow:0 6px 16px rgba(0,0,0,.28);
  animation:taskmgr-tip-in .12s ease;
}
@keyframes taskmgr-tip-in{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:translateY(0)}}
.taskmgr-tip .row{display:flex;gap:6px;}
.taskmgr-tip .k{color:#94a3b8;min-width:56px;flex-shrink:0;}
.taskmgr-tip .v{color:#fff;word-break:break-all;}
.taskmgr-tip .st{display:inline-block;padding:1px 6px;border-radius:4px;font-size:10px;font-weight:700;}
.taskmgr-tip .st.ok{background:#10b981;}
.taskmgr-tip .st.run{background:#f59e0b;color:#1f2937;}
.taskmgr-tip .st.retry{background:#f97316;}
.taskmgr-tip .st.err{background:#ef4444;}
.taskmgr-tip .st.skip{background:#94a3b8;}
.taskmgr-tip .tip-badge{display:inline-block;padding:0 6px;border-radius:3px;font-size:10px;font-weight:700;margin-right:4px;vertical-align:middle;}
.taskmgr-tip .tip-badge-virtual{background:#ede9fe;color:#7c3aed;}
.taskmgr-tip .tip-badge-model{background:#dbeafe;color:#2563eb;}
.taskmgr-tip .tip-badge-more{background:#f1f5f9;color:#64748b;}
.taskmgr-tip .tip-badge-fexport{background:#fef3c7;color:#d97706;}
.taskmgr-tip .tip-badge-fdone{background:#d1fae5;color:#059669;}
.taskmgr-tip .tip-badge-ffail{background:#fee2e2;color:#dc2626;}
.taskmgr-tip .tip-badge-fskip{background:#f1f5f9;color:#94a3b8;}
/* logtoggle 已移除（v3.9.25+）：日志改为任务完成后按文件分组导出 txt */
`;

  window.CALB_MES_TASK_STYLE__CSS = CSS;
  window.CALB_MES_TASK_INSTALL_STYLE = function (shadow) {
    if (!shadow) return;
    if (shadow.querySelector('style[data-taskmgr]')) return;
    const st = document.createElement('style');
    st.setAttribute('data-taskmgr', '1');
    st.textContent = CSS;
    shadow.appendChild(st);
  };
})();
