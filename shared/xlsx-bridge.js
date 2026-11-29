/**
 * shared/xlsx-bridge.js  v5.4.4
 * -----------------------------------------------------------
 * 主世界侧：XLSX 异步导出 API（通过 Web Worker 后台写盘）
 *
 * 对外暴露 window.CALB_MES_XLSX：
 *   await exportToFile({ rows, columns, filename, sheetName })
 *
 * 原理：主世界无法直接 new Worker(扩展路径)，因为没有 chrome.runtime API，
 *       所以通过 CustomEvent 把导出任务发给 content script 代理，
 *       content script 在 isolated world 创建真正的 Worker，
 *       Worker 完成后再通过 CustomEvent 把 ArrayBuffer 发回主世界，
 *       主世界只做触发 a 标签下载这一个轻量操作。
 *
 * 降级策略：如果 Worker 不可用或超时（30s），回退到主线程同步 XLSX.write，
 *           保证功能不丢，只是会短暂阻塞。
 * -----------------------------------------------------------
 */
(function () {
  if (window.CALB_MES_XLSX) return;

  const REQ_EVENT = '__calb_mes_xlsx_req__';
  const RES_EVENT = '__calb_mes_xlsx_res__';

  // 准备好 XLSX 同步降级（如果主线程已经加载过 XLSX）
  function syncFallback({ rows, columns, filename, sheetName }) {
    if (typeof XLSX === 'undefined') {
      console.error('[xlsx-bridge] XLSX 未加载，无法同步降级');
      return;
    }
    const header = columns.map(c => (c && c.headerName) || (c && c.title) || (c && c.field) || '');
    const fields = columns.map(c => (c && c.field) || '');
    const aoa = [header];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i] || {};
      const line = new Array(fields.length);
      for (let j = 0; j < fields.length; j++) {
        const v = row[fields[j]];
        line[j] = (v === null || v === undefined) ? '' : v;
      }
      aoa.push(line);
    }
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    if (columns.some(c => c.width)) {
      ws['!cols'] = columns.map(c => ({ wch: c.width ? Math.min(60, Math.max(8, c.width / 7)) : 15 }));
    }
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, sheetName || 'Sheet1');
    XLSX.writeFile(wb, filename || 'export.xlsx');
  }

  // 触发下载
  function triggerDownload(filename, buffer) {
    try {
      const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      setTimeout(() => {
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }, 100);
    } catch (err) {
      console.error('[xlsx-bridge] 触发下载失败:', err);
    }
  }

  let _reqId = 0;
  const pending = new Map();  // id -> { resolve, reject, timer }

  // 监听 Worker 代理的响应（content script 会转发）
  window.addEventListener(RES_EVENT, function (ev) {
    const detail = ev.detail || {};
    const { id, error, filename, buffer } = detail;
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    clearTimeout(p.timer);
    if (error) {
      console.warn('[xlsx-bridge] Worker 导出失败，降级同步导出:', error);
      p.reject(new Error(error));
    } else {
      triggerDownload(filename, buffer);
      p.resolve({ filename, ok: true });
    }
  });

  /**
   * 异步导出 XLSX 到文件
   * @param {object} opts { rows, columns, filename, sheetName }
   * @returns {Promise<{filename, ok}>}
   */
  function exportToFile(opts) {
    const { rows, columns, filename, sheetName } = opts || {};
    if (!rows || !columns || rows.length === 0) {
      return Promise.resolve({ ok: false, reason: 'no data' });
    }
    const id = ++_reqId;

    return new Promise((resolve, reject) => {
      // 超时 30s 自动降级同步
      const timer = setTimeout(() => {
        const p = pending.get(id);
        if (p) {
          pending.delete(id);
          console.warn('[xlsx-bridge] Worker 导出超时（30s），降级同步导出');
          try {
            syncFallback({ rows, columns, filename, sheetName });
            resolve({ filename, ok: true, fallback: 'sync-timeout' });
          } catch (e) {
            reject(e);
          }
        }
      }, 30000);

      pending.set(id, { resolve, reject, timer });

      // 把任务通过 CustomEvent 发给 content script 的 Worker 代理
      // 注意：rows 数组可能很大，用 CustomEvent detail 会结构化克隆，性能可接受
      try {
        window.dispatchEvent(new CustomEvent(REQ_EVENT, {
          detail: { id, rows, columns, filename, sheetName: sheetName || 'Sheet1' }
        }));
      } catch (err) {
        // 结构化克隆失败（比如有函数/Symbol），降级同步
        clearTimeout(timer);
        pending.delete(id);
        console.warn('[xlsx-bridge] 结构化克隆失败，降级同步导出:', err);
        try {
          syncFallback({ rows, columns, filename, sheetName });
          resolve({ filename, ok: true, fallback: 'sync-clonefail' });
        } catch (e) {
          reject(e);
        }
      }
    });
  }

  window.CALB_MES_XLSX = Object.freeze({
    exportToFile,
    syncFallback,
    triggerDownload
  });
})();
