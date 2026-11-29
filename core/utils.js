/* ================================================================
 * core/utils.js — 通用工具函数（v2）
 * 变更：移除 filterByIncludeType / filterByPrioritiesCodeList（v2 配置外置，按型号选项卡选择）
 * 新增：导出文件名构建（按 exportMode 区分合并/分开）、ID 缓存读写、日志追加、进度事件
 * ================================================================ */
(function () {
    'use strict';
    const CONFIG = window.CALB_MES_CONFIG;

    const stats = {
        totalTasks: 0,
        completedTasks: 0,
        failedTasks: 0,
        failedList: [],
        startTime: Date.now(),
        cpkTotal: 0,
        cpkPassed: 0,
        cpkFailed: 0,
        cpkNA: 0,
        normalCount: 0,
        virtualCount: 0,
    };

    function sliceArray(base, len) {
        if (!Array.isArray(base) || !base.length) return [];
        const out = [];
        for (let i = 0; i < base.length; i += len) out.push(base.slice(i, i + len));
        return out;
    }

    function sleep(ms) {
        if (!ms || ms <= 0) return Promise.resolve();
        return new Promise(r => setTimeout(r, ms));
    }

    function randomExtract(arr, ratio = 8) {
        if (!Array.isArray(arr) || !arr.length) return [];
        const sh = arr.slice();
        for (let i = sh.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [sh[i], sh[j]] = [sh[j], sh[i]];
        }
        const n = Math.max(1, Math.ceil(sh.length / ratio));
        return sh.slice(-n);
    }

    function parsePastedCodes(rawText) {
        if (!rawText || typeof rawText !== 'string') return [];
        const norm = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/[\t,;；,]/g, '\n').replace(/\s{2,}/g, '\n');
        const seen = new Set();
        const out = [];
        norm.split('\n').forEach(line => {
            const c = line.trim();
            if (c && !seen.has(c)) { seen.add(c); out.push(c); }
        });
        return out;
    }

    function formatDate() {
        const d = new Date();
        return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
    }

    // ========== 导出文件名规则 ==========
    // 核心原则：**导入的配置表里指定的"导出文件名称"字段一律不压缩**，
    //           导出文件名必须与配置表里写的内容保持一致。规则如下：
    //   1. 非法字符必须先处理（\ / : * ? " < > |、换行、制表、不换行空格），
    //      否则文件无法落盘 / 无法在文件名中表示——这属于系统限制，不是"压缩"；
    //   2. **配置表指定的名称原样保留**：不截断、不加 "~"、不合并连续短横线、
    //      不归一内部空格、不改变大小写；
    //   3. 只有**程序自动生成的占位名**（运行时生成，形如
    //      "#12（5510/5800未命名，以编号占位，建议补全）"）才压缩为 "未命名"；
    //   4. 名称与编号完全重复时去重（去重不属于压缩）；
    //   5. 编号段 / 型号段本身很短，保留各自上限以防异常数据撑爆文件名。
    const FNAME_MAX_ID = 12;      // 编号段上限
    const FNAME_MAX_MODEL = 12;   // 型号段上限
    // 文件名非法字符（Windows 通用）：换行/制表/不换行空格不在其中，
    // 它们会在下一步被归一为普通空格（避免与"编号-型号-名称"的分隔短横线混淆）
    const FILE_ILLEGAL_RE = /[\\/:*?"<>|]/g;
    // 仅含文件系统非法字符（不含空白类），供"不压缩"路径使用
    const FILE_ILLEGAL_ONLY_RE = /[\\/:*?"<>|]/g;

    // 清洗单个文件名片段：非法字符替换、空白归一、连字符合并、首尾去干净
    function sanitizeFilePart(s) {
        return String(s == null ? '' : s)
            .replace(FILE_ILLEGAL_RE, '-')
            .replace(/\s+/g, ' ')
            .replace(/[-\s]*-[-\s]*/g, '-')
            .replace(/-{2,}/g, '-')
            .replace(/^[-\s]+/, '')
            .replace(/[-\s]+$/, '');
    }

    // 按字符数截断（超出时以 "~" 结尾，提示已压缩）
    function truncatePart(s, max) {
        const t = String(s == null ? '' : s);
        const lim = Math.max(1, Math.floor(max) || 1);
        if (t.length <= lim) return t;
        return t.slice(0, Math.max(1, lim - 1)) + '~';
    }

    // 配置表里"导出文件名称"字段的清洗：**只做落盘必需的处理，不做任何压缩**
    //   ① 文件系统非法字符 → "-"（否则文件无法保存）；
    //   ② 换行 / 制表 / 不换行空格 → 普通空格（文件名中无法表示）；
    //   ③ 去掉首尾空白。
    //   其余一律原样保留：连续空格、连续短横线、长横线「——」、括号、点号等都不动，
    //   也不做任何长度截断。
    function sanitizeConfigName(s) {
        return String(s == null ? '' : s)
            .replace(FILE_ILLEGAL_ONLY_RE, '-')
            .replace(/[\r\n\t\u00a0]+/g, ' ')
            .trim();
    }

    // 判断是否"程序自动生成的占位名"（不是配置表里写的名称）
    //   形如：`#12（5510/5800未命名，以编号占位，建议补全）`，或半成品 `#12`
    function isPlaceholderName(s) {
        const t = String(s == null ? '' : s).trim();
        if (!t || t.charAt(0) !== '#') return false;
        // 「#编号 + （…未命名/占位…）」形式
        if (/（[^）]*(未命名|占位)[^）]*）$/.test(t)) {
            const head = t.replace(/（[^）]*）$/, '').trim();
            if (/^#[^（）]*$/.test(head)) return true;
        }
        // 半成品：仅 "#编号"
        return /^#\d+$/.test(t);
    }

    // 名称 → 导出用名：
    //   ① 自动占位名 → "未命名"（程序生成的占位提示不进入文件名）；
    //   ② 名称里夹带"（…以编号占位…）"提示段 → 去掉该提示段（提示段是程序加的，不属于配置表名称）；
    //   ③ **配置表指定的名称原样保留**——不截断、不加 "~"、不合并连字符、不归一内部空格。
    function compressName(name) {
        const s0 = String(name == null ? '' : name).trim();
        if (!s0) return '';
        if (isPlaceholderName(s0)) return '未命名';
        const stripped = s0.replace(/（[^）]*以编号占位[^）]*）/g, '').trim();
        return sanitizeConfigName(stripped);
    }

    // 组装文件名主体：编号[-型号]-名称
    //   名称与编号完全重复时去重；
    //   **不做总长压缩**——配置表指定的名称长度不被裁剪（见文件头规则）。
    function buildFileBase(fid, model, name, mode) {
        const idPart = truncatePart(sanitizeFilePart(fid) || '未编号', FNAME_MAX_ID);
        const segments = [idPart];
        if (mode === 'split') {
            const m = truncatePart(sanitizeFilePart(model), FNAME_MAX_MODEL);
            // 手动输入编码模式（无真实型号，"MANUAL" 为统一占位）不追加型号段，
            // 保证文件名仍为「序号-采集编码_日期」，避免出现 "001-MANUAL-编码" 这种冗余段。
            if (m && m !== 'MANUAL') segments.push(m);
        }
        let n = compressName(name);
        // 名称与编号重复 → 去掉重复部分
        if (n && n === idPart) n = '';
        else if (n && idPart && n.indexOf(idPart + '-') === 0) n = n.slice(idPart.length + 1);
        // 名称缺省统一占位为「未命名」，保证文件名可读
        if (!n) n = '未命名';
        segments.push(n);
        return segments.join('-');
    }

    // 【v5.6.13 已取消】ID 回填文件导出。
    // 原先这里会构建 `…_ID回填_日期.xlsx` 文件名并导出「回填后的配置表」；
    // 现在不再产出该文件。采集编码 ID 的获取/缓存/回填运行时配置与历史全部保留
    // （见 core/runner.js 的 applyTagIdUpdates 与 loadCache/saveCache），
    // 仅取消「回填配置表文件」的生成与下载。

    // ========== XLSX 导出（主世界 → 隔离世界桥，规避页面 CSP） ==========
    // 通过 CustomEvent 把数据发到隔离世界 content script，由隔离世界预加载的 XLSX 库
    // 完成 workbook 构造、列宽自适应、冻结首行、自动筛选，并最终触发下载。
    function triggerXlsxDownload(fileName, columns, rows, sheetName) {
        try {
            window.dispatchEvent(new CustomEvent('calb-mes-xlsx-export', {
                detail: {
                    fileName: String(fileName || 'export.xlsx'),
                    sheet: {
                        name: compressName(sheetName) || '数据',
                        columns: Array.isArray(columns) ? columns : [],
                        rows: Array.isArray(rows) ? rows : [],
                    },
                }
            }));
        } catch (e) {
            console.error('[CALB MES] 派发 xlsx 导出事件失败：', e);
        }
    }

    function triggerDownload(blob, fileName) {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url; a.download = fileName;
        document.body.appendChild(a); a.click();
        setTimeout(() => { document.body.removeChild(a); URL.revokeObjectURL(url); }, 100);
    }

    // ========== SVG 表格导出兜底（v5.5.1） ==========
    // 当全量合并 XLSX 因行数过多 / 浏览器内存不足等原因失败时，用 SVG 兜底：
    // SVG 是纯文本，单文件独立可看，行数限制远高于 XLSX（几十万行没问题），
    // 不支持下拉筛选与列宽自动调整，但能保证数据完整交付。
    // 仅在 mergeAllEnabled 场景触发，常规单文件导出不使用此路径。
    function _svgEscape(s) {
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }
    function _measureCharWidth(ch) {
        const code = ch.charCodeAt(0);
        if (code <= 0x7F) return 1;
        if (code < 0x20) return 0;
        return 2;
    }
    function _measureText(s) {
        if (s == null) return 0;
        const str = String(s);
        let w = 0;
        for (let i = 0; i < str.length; i++) w += _measureCharWidth(str[i]);
        return w;
    }
    function triggerSvgDownload(fileName, columnsConfig, aoaRows) {
        try {
            const cols = Array.isArray(columnsConfig) ? columnsConfig : [];
            const titles = cols.map(c => (c && (c.name || c.title || c.key)) || '');
            const keys = cols.map(c => c && c.key);

            // 如果 aoaRows 第一行已经是表头（与 titles 匹配），去掉避免重复
            let body = Array.isArray(aoaRows) ? aoaRows.slice() : [];
            if (body.length && Array.isArray(body[0])) {
                const firstTitles = body[0].map(x => _svgEscape(x));
                const match = titles.length === firstTitles.length &&
                    titles.every((t, i) => _svgEscape(t) === String(firstTitles[i]));
                if (match) body = body.slice(1);
            }
            // 把对象数组 / 二维数组统一转成字符串二维数组
            const textRows = body.map(r => {
                if (Array.isArray(r)) return r.map(v => String(v == null ? '' : v));
                if (r && typeof r === 'object') return keys.map(k => String(r[k] == null ? '' : r[k]));
                return new Array(keys.length).fill('');
            });

            // 列宽（按字体 12px、全宽 2、ASCII 1 估算，px；表头+数据共同决定最大宽度）
            const ROW_H = 22;
            const HEADER_H = 28;
            const PAD = 10; // 单元格水平内边距（左右各 5px）
            const FONT = '12px -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif';
            const MIN_W = 50, MAX_W = 260;
            const colWidths = titles.map((t, i) => {
                let w = _measureText(t);
                for (let r = 0; r < Math.min(textRows.length, 2000); r++) {
                    const cw = _measureText(textRows[r] && textRows[r][i]);
                    if (cw > w) w = cw;
                }
                // 7px/字符宽（12px 等比例），限制 [MIN_W, MAX_W]
                return Math.max(MIN_W, Math.min(MAX_W, w * 7 + PAD * 2));
            });

            const totalRows = 1 + textRows.length;
            const TOTAL_W = colWidths.reduce((a, b) => a + b, 0);
            const TOTAL_H = HEADER_H + ROW_H * textRows.length + 40; // 底部留空

            // 构造 SVG
            const parts = [];
            parts.push('<?xml version="1.0" encoding="UTF-8"?>');
            parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${TOTAL_W}" height="${TOTAL_H}" viewBox="0 0 ${TOTAL_W} ${TOTAL_H}">`);
            parts.push(`<rect width="100%" height="100%" fill="#ffffff"/>`);
            parts.push(`<style>
  .h { font: bold ${FONT}; fill: #1f2937; }
  .c { font: ${FONT}; fill: #111827; }
  .z { fill: #f3f4f6; }
  .hbd { stroke: #d1d5db; stroke-width: 1; }
</style>`);

            // 表头
            let xCursor = 0;
            parts.push(`<rect x="0" y="0" width="${TOTAL_W}" height="${HEADER_H}" fill="#e5e7eb" class="hbd"/>`);
            titles.forEach((t, i) => {
                const w = colWidths[i];
                parts.push(`<text x="${xCursor + PAD}" y="${HEADER_H - 9}" class="h">${_svgEscape(t)}</text>`);
                parts.push(`<line x1="${xCursor + w}" y1="0" x2="${xCursor + w}" y2="${TOTAL_H - 40}" class="hbd"/>`);
                xCursor += w;
            });

            // 数据行（斑马纹）
            textRows.forEach((row, ri) => {
                const y = HEADER_H + ri * ROW_H;
                if (ri % 2 === 1) parts.push(`<rect x="0" y="${y}" width="${TOTAL_W}" height="${ROW_H}" fill="#fafafa"/>`);
                parts.push(`<line x1="0" y1="${y}" x2="${TOTAL_W}" y2="${y}" class="hbd"/>`);
                let cx = 0;
                for (let ci = 0; ci < colWidths.length; ci++) {
                    const w = colWidths[ci];
                    const v = row[ci] == null ? '' : String(row[ci]);
                    // 文本超长裁剪：估算时已经按 MAX_W 限制宽度，这里再做 display 裁剪安全保障
                    let display = v;
                    let dw = _measureText(display);
                    const maxChars = Math.floor((w - PAD * 2) / 7);
                    if (dw > maxChars && maxChars > 1) {
                        display = display.substring(0, Math.max(1, maxChars - 1)) + '…';
                    }
                    parts.push(`<text x="${cx + PAD}" y="${y + ROW_H - 6}" class="c">${_svgEscape(display)}</text>`);
                    cx += w;
                }
            });
            // 最后一条横线
            parts.push(`<line x1="0" y1="${HEADER_H + textRows.length * ROW_H}" x2="${TOTAL_W}" y2="${HEADER_H + textRows.length * ROW_H}" class="hbd"/>`);
            // 标题/说明
            parts.push(`<text x="10" y="${TOTAL_H - 15}" class="c" fill="#6b7280">共 ${textRows.length} 行 / ${titles.length} 列（XLSX 超限兜底导出为 SVG，浏览器打开可直接预览）</text>`);
            parts.push('</svg>');

            const svg = parts.join('\n');
            const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
            triggerDownload(blob, String(fileName || 'export') + '.svg');
            console.log(`%c📄 XLSX 超限，已切换为 SVG 兜底导出：${fileName}.svg（${textRows.length} 行）`, 'color:#f59e0b');
            return true;
        } catch (e) {
            console.error('[CALB MES] SVG 兜底导出失败：', e);
            return false;
        }
    }

    function extractType(materialLotCode) {
        if (typeof materialLotCode !== 'string') return null;
        return extractModel(materialLotCode, window.CALB_MES_PARSE_RULE);
    }

    /**
     * 按解析规则从电池包码中取型号片段。
     * 规则：从 start（0 基）起截取 len 个字符。
     * 型号内容**不做字符类型限制**：字母、数字、下划线、连字符等任意字符均可，
     * 仅当"取不到（长度不足）"或"取到的片段为空白"时视为无效。
     * 这样 5500/5510 这类数字型号与 AB12、A-01、P1_2 这类含字母/符号的型号都能正常解析。
     */
    function extractModel(code, rule) {
        const r = rule || {};
        const s = Number(r.start) >= 0 ? Math.floor(Number(r.start)) : 5;
        const l = Number(r.len) > 0 ? Math.floor(Number(r.len)) : 4;
        if (typeof code !== 'string') return null;
        if (code.length < s + l) return null;
        const t = code.substring(s, s + l);
        if (!t.trim()) return null;
        return t;
    }

    /**
     * 构建 CSV 字段值（双引号转义）
     */
    function csvCell(v) {
        if (v == null) return '""';
        const s = String(v).replace(/"/g, '""');
        return `"${s}"`;
    }

    function buildCsv(headers, rows) {
        const BOM = '\uFEFF';
        const lines = [];
        lines.push(headers.map(h => csvCell(typeof h === 'string' ? h : h.name)).join(','));
        rows.forEach(r => {
            lines.push(headers.map(h => {
                const key = typeof h === 'string' ? h : h.key;
                return csvCell(r[key]);
            }).join(','));
        });
        return BOM + lines.join('\r\n');
    }

    /**
     * 构建导出文件名（压缩规则见上方 buildFileBase 注释）
     * @param {Object} point 测点对象 {fileNameId, model, name, virtual}
     * @param {string} suffix 后缀（"原数据" / "" 等）
     * @param {string} exportMode 'merge' | 'split'
     *
     * 命名规则：
     *   合并导出：编号-名称_日期[_源数据|_预处理后].xlsx
     *   分开导出：编号-型号-名称_日期[_源数据|_预处理后].xlsx
     *   虚拟码清单：虚拟码清单_日期.xlsx（固定短名）
     *   含时间区间（模式 ②③）：追加 _YYYYMMDDHHmm-YYYYMMDDHHmm 区间标识
     *
     * @param {Object} point 测点
     * @param {string|boolean} tag 文件名区分标识：
     *   - false / undefined / '' → 无后缀（单份正式结果）
     *   - 'raw' / true           → 追加 _源数据（接口原始返回）
     *   - 'cleaned'              → 追加 _预处理后（剔NG+去重+排序）
     *   - 其他字符串              → 原样追加作为后缀
     * @param {string} exportMode merge|split
     */
    function buildFileName(point, tag, exportMode) {
        const date = formatDate();
        const mode = exportMode || window.CALB_MES_EXPORT_MODE || 'merge';
        // 文件编号：**原样使用导入表格里的编号**，只去掉两头空格，
        // 不做任何其它过滤/格式化（不做数字校验、不截取、不替换字符），
        // 兼容 "A3" / "KK" / "CJ-9" 等自定义编号（导入时已 trim，这里再兜一层保险）。
        const fid = String(point.fileNameId == null ? '' : point.fileNameId).trim() || '未命名';
        // 虚拟绑定导出命名：虚拟码清单（固定短名）
        if (fid === '0') {
            return `虚拟码清单_${date}.xlsx`;
        }
        // 名称强兜底：任何测点 name 缺失时统一回退"未命名"，避免文件名出现 "undefined"
        const safeName = (point.name == null || !String(point.name).trim()) ? '未命名' : point.name;
        const safeModel = point.model == null ? '' : String(point.model);
        const base = buildFileBase(fid, safeModel, safeName, mode);

        // 文件名区分后缀：源数据 / 预处理后；统一放在时间后缀之后、扩展名之前。
        let tagSuffix = '';
        if (tag === true || tag === 'raw') {
            tagSuffix = '_源数据';
        } else if (tag === 'cleaned') {
            tagSuffix = '_预处理后';
        } else if (typeof tag === 'string' && tag.length) {
            // 兼容外部传入自定义后缀（建议以下划线开头，若未传入则自动补）
            tagSuffix = tag.startsWith('_') ? tag : '_' + tag;
        }
        
        // 时间区间模式：追加区间标识，优化可读性
        let timeSuffix = '';
        const queryMode = window.CALB_MES_QUERY_MODE || 1;
        const timeRange = window.CALB_MES_TIME_RANGE || {};
        // 模式 ②③（queryMode 2 或 3）都追加区间标识
        if ((queryMode === 2 || queryMode === 3) && timeRange.from && timeRange.to) {
            const from = new Date(timeRange.from);
            const to = new Date(timeRange.to);
            const sameDay = from.getFullYear() === to.getFullYear() 
                && from.getMonth() === to.getMonth() 
                && from.getDate() === to.getDate();
            
            if (sameDay) {
                // 同一天：显示为 _YYYYMMDD_HHmm-HHmm ，更简洁
                const datePart = `${from.getFullYear()}${String(from.getMonth()+1).padStart(2,'0')}${String(from.getDate()).padStart(2,'0')}`;
                const fromTime = `${String(from.getHours()).padStart(2,'0')}${String(from.getMinutes()).padStart(2,'0')}`;
                const toTime = `${String(to.getHours()).padStart(2,'0')}${String(to.getMinutes()).padStart(2,'0')}`;
                timeSuffix = `_${datePart}_${fromTime}-${toTime}`;
            } else {
                // 跨天：显示为 _YYYYMMDD_HHmm至YYYYMMDD_HHmm
                timeSuffix = `_${formatDateTimeForFile(from)}至${formatDateTimeForFile(to)}`;
            }
        }
        
        return `${base}_${date}${timeSuffix}${tagSuffix}.xlsx`;
    }

    // ========== 主世界 → content script 进度广播 ==========
    function emitProgress(pct, text, log, kind) {
        try {
            window.dispatchEvent(new CustomEvent('calb-mes-progress', {
                detail: { pct, text, log, kind }
            }));
        } catch (e) {}
    }

    function emitDone(detail) {
        // 若调用方未提前 finalizeStats，这里兜底固化一次
        finalizeStats();
        const payload = Object.assign({
            startedAt: stats.startTime,
            finishedAt: stats.endTime,
            durationMs: stats.durationMs,
            durationText: formatDuration(stats.durationMs)
        }, detail || {});
        try { window.dispatchEvent(new CustomEvent('calb-mes-done', { detail: payload })); } catch (e) {}
    }

    function emitError(msg) {
        try { window.dispatchEvent(new CustomEvent('calb-mes-error', { detail: { msg } })); } catch (e) {}
    }

    function emitConfigUpdate(updates) {
        try { window.dispatchEvent(new CustomEvent('calb-mes-config-update', { detail: { updates } })); } catch (e) {}
    }

    // ========== ID 缓存 & 日志（通过 content 桥接 chrome.storage.local） ==========
    // v5.5.1：采集编码 ID 缓存按「域名 + 路径（端口）」做关联隔离。
    // 不同环境（测试/生产/不同部署端口）的 tagId 互不通用；跨域名时缓存视为失效，
    // 等同于清空，查询任务会重新从接口拉取并缓存到当前域名下。
    // 改动日志（CHANGE_LOG）跨域名全局保留，不做隔离。
    function _getCacheDomainKey() {
        try {
            // location.origin 形如 "https://xxx.calb.com:port"，含协议+域名+端口，
            // 足以区分测试/生产/多部署环境。fallback 为 hostname 保证鲁棒。
            return (window.location && (window.location.origin || window.location.hostname)) || '';
        } catch (_) { return ''; }
    }
    // v5.6.13：域名切换时**真正清空落盘**（不只是本次读取忽略）。
    // 统一落盘入口：始终写成 { __domain, data } 结构，保证域名比对口径一致。
    function _persistCache(cache, domain) {
        const dom = domain || _getCacheDomainKey();
        const payload = { __domain: dom, data: (cache && typeof cache === 'object') ? cache : {} };
        const d = {}; d[CONFIG.STORAGE_KEYS.TAG_CACHE] = payload;
        return window.CALB_MES_STORAGE.setAsync(d);
    }
    // 清空缓存：写入「当前域名 + 空 data」，旧域名数据即刻失效并不可恢复
    function _resetCacheStorage(domain) {
        return _persistCache({}, domain);
    }

    function loadCache() {
        return window.CALB_MES_STORAGE.getAsync([CONFIG.STORAGE_KEYS.TAG_CACHE, CONFIG.STORAGE_KEYS.CHANGE_LOG])
            .then(s => {
                const raw = s && s[CONFIG.STORAGE_KEYS.TAG_CACHE];
                const log = (s && s[CONFIG.STORAGE_KEYS.CHANGE_LOG]) || [];
                const curDomain = _getCacheDomainKey();
                let cache = {};
                // 兼容旧版：旧结构是裸 map，没有 __domain 字段，第一次升级时把它视作当前域名的缓存
                // （避免升级瞬间全部失效导致重查一波），随后顺手规范化落盘补 __domain 标记。
                if (raw && typeof raw === 'object') {
                    if (raw.__domain) {
                        if (raw.__domain === curDomain) {
                            // 新结构 + 域名匹配：直接取 data
                            cache = (raw.data && typeof raw.data === 'object') ? raw.data : {};
                        } else {
                            // 新结构 + 域名不匹配：缓存整体失效（cache 保持 {}），
                            // 并立即把落盘内容清空为「当前域名 + 空缓存」，
                            // 确保配置页 / 其他标签页 / 后续任何读取都不会再拿到旧域名数据。
                            console.log(`[CALB_MES] 检测到域名切换（${raw.__domain} → ${curDomain}），采集编码 ID 缓存已全部失效并清空，本次查询将重新拉取并缓存。`);
                            try { _resetCacheStorage(curDomain); } catch (_) {}
                        }
                    } else {
                        // 旧结构：视作当前域名的缓存，并规范化落盘（补 __domain）
                        cache = raw;
                        try { _persistCache(cache, curDomain); } catch (_) {}
                    }
                }
                return { cache, log };
            });
    }

    function saveCache(cache) {
        return _persistCache(cache, _getCacheDomainKey());
    }

    // 供面板 / 配置页展示当前缓存归属域名（与业务页面同源）
    function getCacheDomainKey() { return _getCacheDomainKey(); }
    // 读取缓存本体（含归属域名），供配置页展示与判断
    function loadCacheWithDomain() {
        return window.CALB_MES_STORAGE.getAsync([CONFIG.STORAGE_KEYS.TAG_CACHE])
            .then(s => {
                const raw = (s && s[CONFIG.STORAGE_KEYS.TAG_CACHE]) || null;
                const curDomain = _getCacheDomainKey();
                if (raw && typeof raw === 'object' && raw.__domain) {
                    const same = raw.__domain === curDomain;
                    return {
                        domain: raw.__domain,
                        currentDomain: curDomain,
                        matched: same,
                        data: (same && raw.data && typeof raw.data === 'object') ? raw.data : {},
                    };
                }
                // 旧结构（裸 map）：归为当前域名
                return { domain: curDomain, currentDomain: curDomain, matched: true, data: (raw && typeof raw === 'object') ? raw : {} };
            });
    }

    function appendLogs(logEntries) {
        return loadCache().then(({ cache, log }) => {
            const merged = log.concat(logEntries).slice(-2000); // 最多保留 2000 条
            const d = {}; d[CONFIG.STORAGE_KEYS.CHANGE_LOG] = merged;
            return window.CALB_MES_STORAGE.setAsync(d);
        });
    }

    // ========== 运行汇总 ==========
    // 由 runner 在所有工作完成、调用 emitDone 之前先调用 finalizeStats() 固化 endTime/durationMs，
    // 保证 console 汇总、弹窗右上角、截图三处耗时完全一致。
    function finalizeStats() {
        if (!stats.endTime) stats.endTime = Date.now();
        stats.durationMs = Math.max(0, stats.endTime - stats.startTime);
        return stats.durationMs;
    }
    function getDuration() {
        if (stats.durationMs != null) return stats.durationMs;
        return Date.now() - stats.startTime;
    }
    function formatDuration(ms) {
        const totalSec = Math.round((ms || 0) / 1000);
        const h = Math.floor(totalSec / 3600);
        const m = Math.floor((totalSec % 3600) / 60);
        const s = totalSec % 60;
        if (h > 0) return `${h}时${m}分${s}秒`;
        if (m > 0) return `${m}分${s}秒`;
        return `${s}秒`;
    }
    function formatDurationSec(ms) {
        return Math.max(1, Math.round((ms || 0) / 1000)) + 's';
    }
    function printSummary() {
        finalizeStats();
        const durText = formatDuration(stats.durationMs);
        const cpkLine = (stats.cpkTotal > 0)
            ? `\n📐 Cpk 汇总：共 ${stats.cpkTotal} 个测点，达标(Cpk≥${CONFIG.CPK_LEVEL}) ${stats.cpkPassed}，未达标 ${stats.cpkFailed}，无法计算 ${stats.cpkNA}`
            : '';
        console.log(`
============================================================
🎉 所有任务执行完成！
⏱️ 总耗时：${durText}
📊 总任务数：${stats.totalTasks}
✅ 成功：${stats.completedTasks}
❌ 失败：${stats.failedTasks}
📦 常规导出：${stats.normalCount}，虚拟导出：${stats.virtualCount}${cpkLine}
============================================================
        `);
        if (stats.failedList.length) console.warn('失败任务列表：', stats.failedList);
    }

    function resetStats() {
        stats.totalTasks = 0;
        stats.completedTasks = 0;
        stats.failedTasks = 0;
        stats.failedList = [];
        stats.startTime = Date.now();
        stats.endTime = 0;
        stats.durationMs = 0;
        stats.cpkTotal = 0;
        stats.cpkPassed = 0;
        stats.cpkFailed = 0;
        stats.cpkNA = 0;
        stats.normalCount = 0;
        stats.virtualCount = 0;
    }

    // ========== 时间区间处理函数 ==========

    // 格式化时间为 YYYY-MM-DD HH:mm:ss
    function formatDateTime(date) {
        if (!(date instanceof Date)) date = new Date(date);
        const y = date.getFullYear();
        const m = String(date.getMonth() + 1).padStart(2, '0');
        const d = String(date.getDate()).padStart(2, '0');
        const h = String(date.getHours()).padStart(2, '0');
        const min = String(date.getMinutes()).padStart(2, '0');
        const s = String(date.getSeconds()).padStart(2, '0');
        return `${y}-${m}-${d} ${h}:${min}:${s}`;
    }

    // 格式化时间为文件名用的 YYYYMMDD_HHmm，增加分隔符提升可读性
    function formatDateTimeForFile(date) {
        if (!(date instanceof Date)) date = new Date(date);
        const y = date.getFullYear();
        const m = String(date.getMonth() + 1).padStart(2, '0');
        const d = String(date.getDate()).padStart(2, '0');
        const h = String(date.getHours()).padStart(2, '0');
        const min = String(date.getMinutes()).padStart(2, '0');
        return `${y}${m}${d}_${h}${min}`;
    }

    // 解析 YYYY-MM-DD HH:mm:ss 格式字符串为 Date 对象
    function parseDateTime(str) {
        if (!str) return null;
        // 处理 datetime-local 的 T 分隔
        const normalized = String(str).replace('T', ' ');
        const m = normalized.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[ ](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/);
        if (!m) return null;
        return new Date(
            parseInt(m[1]), parseInt(m[2]) - 1, parseInt(m[3]),
            parseInt(m[4] || 0), parseInt(m[5] || 0), parseInt(m[6] || 0)
        );
    }

    /**
     * 生成时间切片
     * 双端闭区间假设，相邻片起点 = 上一片终点 + 1秒，避免重复取边界秒
     * @param {Date|number} from 开始时间
     * @param {Date|number} to 结束时间
     * @param {number} stepMs 步长毫秒
     * @returns {Array<{from: Date, to: Date}>} 切片数组
     */
    function generateTimeSlices(from, to, stepMs) {
        const fromTs = from instanceof Date ? from.getTime() : from;
        const toTs = to instanceof Date ? to.getTime() : to;
        if (fromTs >= toTs) return [];
        stepMs = stepMs || CONFIG.MAX_SLICE_SPAN;
        
        const slices = [];
        let current = fromTs;
        while (current < toTs) {
            const sliceEnd = Math.min(current + stepMs - 1, toTs); // -1毫秒，保证双闭区间不越步长
            slices.push({
                from: new Date(current),
                to: new Date(sliceEnd),
            });
            current = sliceEnd + 1000; // 下一片起点：上一片终点 + 1秒
        }
        // 修正最后一片终点为真实 to
        if (slices.length > 0) {
            slices[slices.length - 1].to = new Date(toTs);
        }
        return slices;
    }

    /**
     * 结果去重：按 包码(materialLotCode) + 采集项(tagCode) + recordDate 去重
     * @param {Array} rows 原始行数组
     * @returns {Array} 去重后数组
     */
    function deduplicateRows(rows) {
        if (!Array.isArray(rows) || rows.length === 0) return [];
        const seen = new Set();
        return rows.filter(row => {
            const key = `${row.materialLotCode || ''}|${row.tagCode || ''}|${row.recordDate || ''}`;
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        });
    }

    window.CALB_MES_UTILS = {
        sliceArray, sleep, randomExtract, parsePastedCodes, extractType, extractModel,
        formatDate, formatDateTime, formatDateTimeForFile, parseDateTime,
        generateTimeSlices, deduplicateRows,
        triggerDownload, triggerXlsxDownload, triggerSvgDownload, csvCell, buildCsv, buildFileName,
        sanitizeFilePart, truncatePart, compressName, buildFileBase,
        sanitizeConfigName, isPlaceholderName,
        emitProgress, emitDone, emitError, emitConfigUpdate,
        loadCache, saveCache, appendLogs, getCacheDomainKey, loadCacheWithDomain,
        printSummary, resetStats, finalizeStats, getDuration, formatDuration, formatDurationSec,
        stats, CONFIG,
    };
})();
