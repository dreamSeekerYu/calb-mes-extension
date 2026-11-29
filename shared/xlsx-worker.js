/**
 * shared/xlsx-worker.js  v5.4.8
 * -----------------------------------------------------------
 * Web Worker：XLSX 写盘完全在后台线程执行，不占主线程。
 *
 * v5.4.5 改造：不再使用 importScripts（跨域），改为在 content script
 * 创建 Blob 时把 lib/xlsx.mini.min.js 源码内联拼接到本脚本前面，
 * 这样 self.XLSX 天然可用，不需要 __init 握手。
 *
 * v5.4.8 新增 aoa 模式：产品加工 / 配置表回填等原本在隔离世界里
 * 同步执行的导出，改为整表下发到后台线程执行。其中「列宽自适应」
 * 需要逐格扫描全部文本，是 O(行×列) 的 CPU 重活，一并搬进 Worker，
 * 主线程只承担一次结构化克隆，不再出现写盘期卡顿。
 *
 * 消息协议：
 *   主→Worker（rows 模式，装配实际等）：
 *     { id, rows, columns, filename, sheetName }
 *   主→Worker（aoa 模式，产品加工/配置表）：
 *     { id, mode: 'aoa', sheets: [{ name, aoa, columns }], filename }
 *   Worker→主：
 *     成功 { id, filename, buffer }
 *     失败 { id, error, stack }
 *     空表 { id, skipped: true, reason }
 * -----------------------------------------------------------
 */
(function () {
  'use strict';
  if (!self.XLSX) {
    self.onmessage = function (e) {
      const d = e.data || {};
      if (d.id) self.postMessage({ id: d.id, error: 'XLSX 未内联到 Worker 脚本' });
    };
    return;
  }

  /* ========== 通用工具（与隔离世界导出保持一致的语义） ========== */

  // 单元格文本宽度：ASCII 记 1，中文/全角记 2，控制符记 0（多行取最长一行）
  function charWidth(ch) {
    const code = ch.charCodeAt(0);
    if (code <= 0x7F) return 1;
    if (code < 0x20) return 0;
    return 2;
  }

  function strWidth(s) {
    if (s === null || s === undefined) return 0;
    const str = String(s);
    let w = 0;
    for (let i = 0; i < str.length; i++) w += charWidth(str[i]);
    const lines = str.split(/\r?\n/);
    let maxW = w;
    for (let k = 0; k < lines.length; k++) {
      const line = lines[k];
      let lw = 0;
      for (let i = 0; i < line.length; i++) lw += charWidth(line[i]);
      if (lw > maxW) maxW = lw;
    }
    return maxW;
  }

  // 列宽自适应：[8, 50] 限幅；列配置里显式给了 width 则以显式值为准
  function autoFitColWidths(aoa, columns) {
    if (!Array.isArray(aoa) || !aoa.length) return [];
    const colCount = aoa[0].length;
    const widths = new Array(colCount).fill(0);
    for (let r = 0; r < aoa.length; r++) {
      const row = aoa[r];
      if (!row) continue;
      for (let i = 0; i < colCount; i++) {
        const w = strWidth(row[i]);
        if (w > widths[i]) widths[i] = w;
      }
    }
    const out = new Array(colCount);
    for (let i = 0; i < colCount; i++) {
      const col = columns && columns[i];
      if (col && typeof col.width === 'number') { out[i] = { wch: col.width }; continue; }
      out[i] = { wch: Math.max(8, Math.min(50, widths[i] + 2)) };
    }
    return out;
  }

  // Excel sheet 名合法性清洗
  function sanitizeSheetName(name) {
    let s = String(name === null || name === undefined ? '' : name);
    s = s.replace(/[:\\/?*\[\]]/g, '-');
    s = s.replace(/^'+/, '＇').replace(/'+$/, '＇');
    if (s.length > 31) s = s.substring(0, 31);
    if (!s) s = '数据';
    return s;
  }

  function _cellStr(v) { return String(v === null || v === undefined ? '' : v); }

  function _rowsEqual(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (_cellStr(a[i]) !== _cellStr(b[i])) return false;
    return true;
  }

  // 去掉重复表头行（有的调用方把表头同时放在 rows[0] 和 columns 里）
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
    for (let i = 0; i < cells.length; i++) {
      const t = cells[i].trim();
      if (t && headerKeywords.some(function (k) { return t.indexOf(k) >= 0; })) kw++;
    }
    return kw >= 2;
  }

  function normalizeSheetAoa(aoa, columns) {
    const rows = Array.isArray(aoa) ? aoa.slice() : [];
    if (rows.length < 2) return rows;
    const titles = (Array.isArray(columns) ? columns : [])
      .map(function (c) { return _cellStr(c && (c.title || c.name || c.key)); });
    if (_rowsEqual(rows[0], rows[1]) && looksLikeHeaderRow(rows[0], titles)) rows.splice(1, 1);
    return rows;
  }

  function attachSheet(wb, wsName, rawAoa, columns) {
    const aoa = normalizeSheetAoa(rawAoa || [], columns);
    if (!aoa.length) return false;
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    ws['!cols'] = autoFitColWidths(aoa, columns);
    ws['!autofilter'] = {
      ref: XLSX.utils.encode_range({
        s: { c: 0, r: 0 },
        e: { c: (aoa[0] ? aoa[0].length : 1) - 1, r: aoa.length - 1 },
      })
    };
    XLSX.utils.book_append_sheet(wb, ws, sanitizeSheetName(wsName));
    return true;
  }

  /* ========== rows 模式（装配实际等：对象数组 + 列配置） ========== */
  function doExportRows(data) {
    const { id, rows, columns, filename, sheetName } = data || {};
    try {
      if (!rows || !columns) {
        self.postMessage({ id, error: 'rows/columns 为空' });
        return;
      }

      const header = columns.map(function (c) { return (c && c.headerName) || (c && c.title) || (c && c.field) || ''; });
      const fields = columns.map(function (c) { return (c && c.field) || ''; });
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
      // v5.5.1：统一用 autoFitColWidths 做列宽自适应，显式 width 优先覆盖
      ws['!cols'] = autoFitColWidths(aoa, columns);
      // v5.5.1：补齐表头下拉筛选（与产品加工 aoa 模式一致）
      ws['!autofilter'] = {
        ref: XLSX.utils.encode_range({
          s: { c: 0, r: 0 },
          e: { c: (aoa[0] ? aoa[0].length : 1) - 1, r: aoa.length - 1 },
        })
      };
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, sanitizeSheetName(sheetName || '数据'));
      const wbout = XLSX.write(wb, { bookType: 'xlsx', type: 'array', compression: false });

      self.postMessage({ id, filename, buffer: wbout }, [wbout]);
    } catch (err) {
      self.postMessage({ id, error: (err && err.message) || String(err), stack: err && err.stack });
    }
  }

  /* ========== aoa 模式（产品加工/配置表：整表 + 列宽自适应） ========== */
  function doExportAoa(data) {
    const { id, sheets, filename } = data || {};
    try {
      const list = Array.isArray(sheets) ? sheets : [];
      if (!list.length) {
        self.postMessage({ id, skipped: true, reason: 'no sheets' });
        return;
      }
      const wb = XLSX.utils.book_new();
      let added = 0;
      for (let i = 0; i < list.length; i++) {
        const sh = list[i] || {};
        if (attachSheet(wb, sh.name, sh.aoa || [], sh.columns)) added++;
      }
      // 兜底：工作簿无任何 sheet 时不触发 XLSX.write，避免 "Workbook is empty" 报错
      if (!added) {
        self.postMessage({ id, skipped: true, reason: 'empty workbook' });
        return;
      }
      const wbout = XLSX.write(wb, { bookType: 'xlsx', type: 'array', compression: false });
      self.postMessage({ id, filename, buffer: wbout }, [wbout]);
    } catch (err) {
      self.postMessage({ id, error: (err && err.message) || String(err), stack: err && err.stack });
    }
  }

  self.onmessage = function (e) {
    const d = e.data || {};
    if (d.__init) {
      // 兼容旧版初始化消息，直接回 ack
      self.postMessage({ __initAck: true, ok: true });
      return;
    }
    if (d.mode === 'aoa') { doExportAoa(d); return; }
    doExportRows(d);
  };
})();
