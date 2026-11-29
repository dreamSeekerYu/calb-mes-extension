/**
 * ================================================================
 * Cpk / XBar-R 过程能力分析模块
 * ----------------------------------------------------------------
 * 计算依据：
 *   1) 子组大小 n = 1 时：采用「单值-移动极差 (I-MR)」法，
 *      σ_within = MR̄ / d₂(2)，其中 MR̄ 是相邻数据点绝对差的均值，d₂(2)=1.128。
 *   2) 子组大小 n ≥ 2 时：采用「均值-极差 (XBar-R)」法，
 *      σ_within = R̄ / d₂(n)，其中 R̄ 是各子组极差的均值，d₂ 按 n 取 CONFIG.CPK_D2_TABLE。
 * 指标定义：
 *   - Cp  = (USL - LSL) / (6·σ)                潜在过程能力
 *   - Cpu = (USL - X̄) / (3·σ)                  上单侧能力
 *   - Cpl = (X̄ - LSL) / (3·σ)                  下单侧能力
 *   - Cpk = min(Cpu, Cpl)                        实际过程能力
 *   - Ppk = min((USL-X̄),(X̄-LSL)) / (3·σ_overall)  —— 暂不计算，专注 Cpk
 *   - Ca  = |X̄ - (USL+LSL)/2| / ((USL-LSL)/2)    偏移度（百分比）
 *   - 超限率（Out-of-Spec %）= 超出 [LSL, USL] 的样本比例
 * 所有数值字段统一保留 4 位小数（N/A 说明样本不足 / 无上下限 / σ=0）。
 * ================================================================ */
(function () {
    const { formatDate, triggerXlsxDownload, stats, CONFIG, buildFileName } = window.CALB_MES_UTILS;

    // Cpk 过程能力评级（基于 GB/T 4091 / AIAG SPC 手册常见分级）
    function gradeCpk(cpk, level) {
        if (cpk == null || isNaN(cpk)) return 'N/A';
        if (cpk >= 2.00) return 'A+ 过程能力过剩';
        if (cpk >= 1.67) return 'A 过程能力充足';
        if (cpk >= level) return 'B 过程能力合格';
        if (cpk >= 1.00) return 'C 过程能力不足';
        if (cpk >= 0.67) return 'D 过程能力严重不足';
        return 'E 过程能力极差';
    }

    /** 解析 tagValue：容忍 "123.4"、"1.2 N·m"、""、null、"--" 等非数值情况 */
    function parseNumber(v) {
        if (v == null) return NaN;
        if (typeof v === 'number') return isFinite(v) ? v : NaN;
        const s = String(v).trim();
        if (!s || s === '--' || s === 'N/A' || s === 'null' || s === 'undefined') return NaN;
        // 只取首个数字片段（容忍单位后缀如 "12.3mm"、"3.5 N·m"）
        const m = s.match(/[-+]?\d+(\.\d+)?([eE][-+]?\d+)?/);
        if (!m) return NaN;
        const n = parseFloat(m[0]);
        return isFinite(n) ? n : NaN;
    }

    /** 计算数组均值 */
    function mean(arr) {
        let s = 0;
        for (let i = 0; i < arr.length; i++) s += arr[i];
        return s / arr.length;
    }

    /**
     * 计算组内标准差 σ_within
     * @param {number[]} values 已清洗的数值数组
     * @param {number}   n      子组大小
     */
    function estimateSigmaWithin(values, n) {
        const d2Table = CONFIG.CPK_D2_TABLE || {};

        // --- 子组大小 = 1：单值-移动极差 I-MR ---
        if (n <= 1) {
            if (values.length < 2) return NaN;
            let mrSum = 0, mrCount = 0;
            for (let i = 1; i < values.length; i++) {
                mrSum += Math.abs(values[i] - values[i - 1]);
                mrCount++;
            }
            const mrBar = mrSum / mrCount;
            return mrBar / (d2Table[2] || 1.128);
        }

        // --- 子组大小 ≥ 2：XBar-R ---
        const d2 = d2Table[n];
        if (!d2) {
            console.warn(`⚠️ CPK_D2_TABLE 中缺少 n=${n} 的 d2 常数，已回退到 n=1 的移动极差法`);
            return estimateSigmaWithin(values, 1);
        }
        const ranges = [];
        for (let i = 0; i + n <= values.length; i += n) {
            let subMin = Infinity, subMax = -Infinity;
            for (let j = 0; j < n; j++) {
                const v = values[i + j];
                if (v < subMin) subMin = v;
                if (v > subMax) subMax = v;
            }
            ranges.push(subMax - subMin);
        }
        // 若末尾剩余不足一组，丢掉（或单元素无极差，不影响统计）
        if (ranges.length === 0) return NaN;
        const rBar = mean(ranges);
        return rBar / d2;
    }

    /**
     * 数据预处理（按用户要求，在 Cpk 计算前必须执行）：
     *   步骤1：删除 tagCalculateResult 值不是 'OK' 的数据（不合格/异常判定结果剔除）。
     *          注意：trim 后再比较，容忍前后空格；空值/缺失视为非 OK。
     *   步骤2：以 (materialLotCode, tagCode) 相同为一组，按 recordDate 时间先后排序，
     *          每组只保留时间最靠后的一条记录（同一电池包同一测点可能存在重测/复检，
     *          取最新值参与过程能力分析）。
     *   步骤3：返回按 recordDate 升序排列的干净数据，供 I-MR/XBar-R 按时间顺序使用。
     *
     * @param {Array} rows 接口原始返回行
     * @returns {{ cleaned: Array, removedByResult: number, removedByDedup: number, totalIn: number }}
     */
    function preprocessForCpk(rows) {
        const totalIn = Array.isArray(rows) ? rows.length : 0;
        if (!totalIn) return { cleaned: [], removedByResult: 0, removedByDedup: 0, totalIn: 0 };

        // ---------- 步骤 1：只保留结果判定为 'OK' ----------
        // 接口返回字段名在不同环境可能是 tagCalculateResult 或 result，兼容两者。
        const okRows = [];
        let removedByResult = 0;
        rows.forEach(r => {
            let judge = '';
            if (r) {
                const pick = (k) => (r[k] != null ? String(r[k]).trim() : '');
                judge = pick('tagCalculateResult') || pick('result') || '';
            }
            if (judge === 'OK') {
                okRows.push(r);
            } else {
                removedByResult++;
            }
        });

        // ---------- 步骤 2：按 (materialLotCode, tagCode) 去重，保留 recordDate 最新 ----------
        // recordDate 可能是 "2024-01-01 12:34:56" / "2024-01-01T12:34:56" / 毫秒时间戳，统一转 Date 比较；
        // 若无法解析为合法时间，则按字符串字典序比较（ISO 样式字符串字典序 == 时间序）。
        function timeKey(v) {
            if (v == null) return '';
            const s = String(v).trim();
            if (!s) return '';
            const d = new Date(s.replace(/-/g, '/').replace('T', ' '));
            if (!isNaN(d.getTime())) return String(d.getTime());
            return s; // 无法解析则回退为字符串比较
        }

        const latestMap = new Map(); // key = materialLotCode + '\u0001' + tagCode
        okRows.forEach(r => {
            const lot = (r && r.materialLotCode != null) ? String(r.materialLotCode).trim() : '';
            const tag = (r && r.tagCode != null) ? String(r.tagCode).trim() : '';
            const key = lot + '\u0001' + tag;
            const t = timeKey(r && r.recordDate);
            if (!latestMap.has(key)) {
                latestMap.set(key, { row: r, time: t });
            } else {
                const prev = latestMap.get(key);
                if (t > prev.time) {
                    latestMap.set(key, { row: r, time: t });
                }
            }
        });

        const cleaned = Array.from(latestMap.values())
            .sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0)) // 步骤3：按时间升序
            .map(x => x.row);

        const removedByDedup = okRows.length - cleaned.length;

        return { cleaned, removedByResult, removedByDedup, totalIn };
    }

    /**
     * 单个测点的 Cpk 计算
     * @param {Object} point  测点配置（含 fileName/fileNameId/type）
     * @param {Array}  rows   该测点全部行数据（原始接口返回，将在内部做预处理）
     * @returns {Object} Cpk 汇总行
     */
    function computePointCpk(point, rows) {
        // ---------- 数据预处理 ----------
        const { cleaned, removedByResult, removedByDedup, totalIn } = preprocessForCpk(rows);

        const row = {
            fileNameId: point.fileNameId,
            fileName: (point.fileName || point.name || '未命名'),
            pointType: point.type || '',
            subgroupSize: CONFIG.CPK_SUBGROUP_SIZE,
            totalIn,
            removedByResult,
            removedByDedup,
            sampleCount: 0,
            invalidCount: 0,
            mean: 'N/A',
            stdWithin: 'N/A',
            LSL: 'N/A',
            USL: 'N/A',
            target: 'N/A',
            tolerance: 'N/A',
            Cp: 'N/A',
            Cpu: 'N/A',
            Cpl: 'N/A',
            Cpk: 'N/A',
            Ca: 'N/A',
            outOfSpecCount: 0,
            outOfSpecRate: 'N/A',
            grade: 'N/A',
            remark: '',
        };

        // 解析数值 + 提取规格限
        //   优先级：① 数据行 minimumValue / maximalValue（MES 每行带的规格）
        //           ② 测点配置的 defaultMinValue / defaultMaxValue（兜底，默认 0~1600）
        //   同一测点数据行规格一致（理论上），取首个有效值；若上下限都缺失（行里空+配置没写），
        //   则后续分支会命中"未提供规格限"的 N/A 备注。
        const values = [];
        let lsl = NaN, usl = NaN;
        let lslFromData = false, uslFromData = false; // 标记是否来自数据行（区分配置默认值）
        let invalid = 0;
        cleaned.forEach(r => {
            const v = parseNumber(r && r.tagValue);
            if (isNaN(v)) { invalid++; return; }
            values.push(v);
            if (isNaN(lsl)) {
                const vLsl = parseNumber(r && r.minimumValue);
                if (!isNaN(vLsl)) { lsl = vLsl; lslFromData = true; }
            }
            if (isNaN(usl)) {
                const vUsl = parseNumber(r && r.maximalValue);
                if (!isNaN(vUsl)) { usl = vUsl; uslFromData = true; }
            }
        });
        // 数据行缺失规格时，回退到测点配置的 defaultMinValue/defaultMaxValue
        let lslFromDefault = false, uslFromDefault = false;
        if (isNaN(lsl) && point && point.defaultMinValue != null) {
            const dLsl = parseNumber(point.defaultMinValue);
            if (!isNaN(dLsl)) { lsl = dLsl; lslFromDefault = true; }
        }
        if (isNaN(usl) && point && point.defaultMaxValue != null) {
            const dUsl = parseNumber(point.defaultMaxValue);
            if (!isNaN(dUsl)) { usl = dUsl; uslFromDefault = true; }
        }

        row.sampleCount = values.length;
        row.invalidCount = invalid;

        if (values.length < CONFIG.CPK_MIN_SAMPLES) {
            row.remark = `有效样本不足（${values.length} < ${CONFIG.CPK_MIN_SAMPLES}）`;
            row.cleanedRows = cleaned; row.values = values; row.lsl = lsl; row.usl = usl;
            return row;
        }

        const xBar = mean(values);
        const sigma = estimateSigmaWithin(values, CONFIG.CPK_SUBGROUP_SIZE);

        row.mean = Number(xBar.toFixed(4));
        row.stdWithin = isNaN(sigma) ? 'N/A' : Number(sigma.toFixed(4));

        const hasLSL = !isNaN(lsl);
        const hasUSL = !isNaN(usl);

        if (hasLSL) row.LSL = Number(lsl.toFixed(4));
        if (hasUSL) row.USL = Number(usl.toFixed(4));
        if (hasLSL && hasUSL) {
            row.target = Number(((lsl + usl) / 2).toFixed(4));
            row.tolerance = Number((usl - lsl).toFixed(4));
        }

        // 备注规格限来源，便于人工核查（数据行返回的 vs 配置兜底的）
        const specNotes = [];
        if (lslFromDefault) specNotes.push('LSL 采用配置默认值');
        if (uslFromDefault) specNotes.push('USL 采用配置默认值');
        if (!hasLSL && !hasUSL) specNotes.push('数据与配置均未提供规格限');
        else if (!hasLSL) specNotes.push('未提供下限');
        else if (!hasUSL) specNotes.push('未提供上限');

        // 超限计数
        let outOfSpec = 0;
        values.forEach(v => {
            if ((hasLSL && v < lsl) || (hasUSL && v > usl)) outOfSpec++;
        });
        row.outOfSpecCount = outOfSpec;
        row.outOfSpecRate = Number((outOfSpec / values.length * 100).toFixed(2)) + '%';

        // 没有标准差（所有值完全相同）或没有规格限
        if (!isFinite(sigma) || sigma <= 0) {
            row.remark = '样本无变异 (σ=0)，无法计算 Cpk' + (specNotes.length ? '；' + specNotes.join('，') : '');
            row.cleanedRows = cleaned; row.values = values; row.lsl = lsl; row.usl = usl;
            return row;
        }
        if (!hasLSL && !hasUSL) {
            row.remark = specNotes.join('，') || '该测点未提供规格限 (无最小/最大值)';
            row.cleanedRows = cleaned; row.values = values; row.lsl = lsl; row.usl = usl;
            return row;
        }

        // 计算 Cp/Cpu/Cpl/Cpk/Ca
        if (hasLSL && hasUSL) {
            const cp = (usl - lsl) / (6 * sigma);
            row.Cp = Number(cp.toFixed(4));
            const ca = Math.abs(xBar - (lsl + usl) / 2) / ((usl - lsl) / 2);
            row.Ca = Number((ca * 100).toFixed(2)) + '%';
        }
        let cpu = NaN, cpl = NaN;
        if (hasUSL) cpu = (usl - xBar) / (3 * sigma);
        if (hasLSL) cpl = (xBar - lsl) / (3 * sigma);
        if (hasUSL) row.Cpu = Number(cpu.toFixed(4));
        if (hasLSL) row.Cpl = Number(cpl.toFixed(4));

        const cpkArr = [cpu, cpl].filter(v => !isNaN(v));
        if (cpkArr.length === 0) {
            row.remark = specNotes.join('，') || '规格限缺失，无法计算 Cpk';
            row.cleanedRows = cleaned; row.values = values; row.lsl = lsl; row.usl = usl;
            return row;
        }
        const cpk = Math.min.apply(null, cpkArr);
        row.Cpk = Number(cpk.toFixed(4));
        row.grade = gradeCpk(cpk, CONFIG.CPK_LEVEL);
        // 正常计算完后若有规格限来源说明，也写入备注
        if (specNotes.length) row.remark = specNotes.join('，');
        // 正常计算完的分支也挂载清洗数据，供导出明细 CSV 用
        row.cleanedRows = cleaned;
        row.values = values;
        row.lsl = lsl;
        row.usl = usl;
        return row;
    }

    // 运行期收集所有测点的 Cpk 结果
    const cpkResults = [];

    /**
     * 判断是否开启CPK计算（读取面板单选开关，通过全局变量传入沙箱）
     */
    function isCpkEnabled() {
        try {
            // 优先读取启动时传入的CPK开关配置
            if (typeof window.__CALB_MES_CPK_ENABLED__ !== 'undefined') {
                return !!window.__CALB_MES_CPK_ENABLED__;
            }
            // 兜底：尝试访问面板影子根（兼容旧场景）
            // 面板宿主 id 为 #calb-mes-panel-host（不是标签名 calb-mes-fab）；
            // v4.2.0 起 CPK 控件由 radio 改为 switch(#cpk-switch)，此处两种控件都兼容；
            // 面板为 closed 影子根时取不到 shadowRoot，按默认开启处理。
            const hostEl = document.getElementById('calb-mes-panel-host');
            const sr = hostEl && hostEl.shadowRoot;
            if (sr) {
                const sw = sr.getElementById('cpk-switch');
                if (sw) return !!sw.checked;
                const radio = sr.querySelector('input[name="cpkEnabled"]:checked');
                if (radio) return radio.value === 'yes';
            }
            return true; // 默认开启
        } catch(e) {
            return true;
        }
    }

    /**
     * 导出单个测点 Cpk 预处理后的明细 CSV
     *
     * 表头与原始数据导出 CSV 保持完全一致（同一 columnsConfig、同一 title、同一列顺序、
     * 同一 key 取值），仅内容为预处理（剔除NG → 去重保留最新 → 按时间升序）之后的数据，
     * 方便直接与原始 CSV 逐行对照核查清洗结果。
     *
     * @param {Object} result          computePointCpk 的返回结果（含 cleanedRows）
     * @param {Object} point           测点配置
     * @param {Array}  columnsConfig   列配置数组 [{key, title}, ...]，由 writeCsv 传入，
     *                                 保证与原始 CSV 使用完全相同的一套表头。
     */
    function exportCleaned(result, point, columnsConfig, fileNameOverride) {
        if (!result || !point) return;
        const cleaned = Array.isArray(result.cleanedRows) ? result.cleanedRows : [];
        if (cleaned.length === 0) return;

        // 表头：与原数据完全一致（name/title + 列顺序）
        const header = columnsConfig.map(col => col.title || col.name);
        const keys = columnsConfig.map(col => col.key);
        const rows = cleaned.map(row => keys.map(k => (row[k] == null ? '' : row[k])));

        // 兜底命名（正常情况下由 exporter 通过 buildFileName 传入 fileNameOverride）：
        // 走与正式导出完全相同的压缩规则，保证两处命名一致
        const fname = fileNameOverride
            || buildFileName({ fileNameId: point.fileNameId, model: point.model, name: (point.fileName || point.name || '未命名') }, 'cleaned', point && point.exportMode);
        triggerXlsxDownload(fname, columnsConfig, [header, ...rows], (point.name || '预处理后数据'));
        console.log(`%c📋 [${(point.fileName || point.name || '未命名')}] 预处理后明细已导出（共 ${cleaned.length} 条清洗后数据）`, 'color:#10b981');
    }

    /**
     * 对单个测点的导出数据做 Cpk 计算（如果该测点 type 命中），并把结果暂存到 cpkResults。
     *
     * 只负责「预处理 + 计算 + 暂存 + 日志」，不下载任何文件；
     * 由 exporter.writeCsv 先调用本函数拿到预处理结果，据此判断预处理是否删除过数据：
     *   - 删除过数据 → 原数据文件与预处理文件内容不同，两份都要导出；
     *   - 未删除数据 → 两份内容一致，只导出预处理后的文件；
     * 最后再由 exporter.writeCsv 调用 exportCleaned 导出预处理明细 CSV。
     *
     * @returns {Object|null} 计算成功返回 result（含 cleanedRows / removedByResult / removedByDedup 等）；
     *                        非 CPK 测点或计算异常返回 null（调用方将保守导出「原数据」文件）。
     */
    function collect(point, rows) {
        if (!point || point.type !== 'CPK_XBar') return null;
        const cpkEnabled = isCpkEnabled();
        const totalIn = Array.isArray(rows) ? rows.length : 0;

        // 不计算CPK时，仅预处理获取基础统计信息，跳过CPK计算
        if (!cpkEnabled) {
            try {
                const { cleaned, removedByResult, removedByDedup } = preprocessForCpk(rows);
                const baseRow = {
                    fileNameId: point.fileNameId, fileName: (point.fileName || point.name || '未命名'), pointType: point.type,
                    subgroupSize: CONFIG.CPK_SUBGROUP_SIZE,
                    totalIn: totalIn,
                    removedByResult: removedByResult, removedByDedup: removedByDedup,
                    sampleCount: cleaned.length, invalidCount: totalIn - cleaned.length,
                    mean: '', stdWithin: '', LSL: '', USL: '', target: '', tolerance: '',
                    Cp: '', Cpu: '', Cpl: '', Cpk: '', Ca: '',
                    outOfSpecCount: '', outOfSpecRate: '', grade: '',
                    remark: '已跳过CPK计算',
                    cleanedRows: cleaned, values: [], lsl: NaN, usl: NaN,
                };
                cpkResults.push(baseRow);
                console.log(`%c📐 [${(point.fileName || point.name || '未命名')}] 已跳过CPK计算，仅保留基础数据统计`, 'color:#6b7280');
                return baseRow;
            } catch (e) {
                console.error(`❌ [${(point.fileName || point.name || '未命名')}] CPK预处理异常：${e.message}`);
                cpkResults.push({
                    fileNameId: point.fileNameId, fileName: (point.fileName || point.name || '未命名'), pointType: point.type,
                    subgroupSize: CONFIG.CPK_SUBGROUP_SIZE,
                    totalIn: totalIn,
                    removedByResult: 0, removedByDedup: 0,
                    sampleCount: 0, invalidCount: 0,
                    mean: '', stdWithin: '', LSL: '', USL: '', target: '', tolerance: '',
                    Cp: '', Cpu: '', Cpl: '', Cpk: '', Ca: '',
                    outOfSpecCount: '', outOfSpecRate: '', grade: '',
                    remark: '已跳过CPK计算（预处理异常：' + e.message + '）',
                    cleanedRows: [], values: [], lsl: NaN, usl: NaN,
                });
                return null;
            }
        }

        // 开启CPK时执行正常计算逻辑
        try {
            const result = computePointCpk(point, rows);
            cpkResults.push(result);
            const cpkStr = (typeof result.Cpk === 'number') ? `Cpk=${result.Cpk} (${result.grade})` : `Cpk=N/A (${result.remark})`;
            console.log(`%c📐 [${(point.fileName || point.name || '未命名')}] ${cpkStr}  |  原始${result.totalIn}条，剔除NG/空${result.removedByResult}条，去重${result.removedByDedup}条，有效n=${result.sampleCount}，X̄=${result.mean}, σ=${result.stdWithin}, LSL=${result.LSL}, USL=${result.USL}`, 'color:#8b5cf6');
            return result;
        } catch (e) {
            console.error(`❌ [${(point.fileName || point.name || '未命名')}] Cpk 计算异常：${e.message}`);
            cpkResults.push({
                fileNameId: point.fileNameId, fileName: (point.fileName || point.name || '未命名'), pointType: point.type,
                subgroupSize: CONFIG.CPK_SUBGROUP_SIZE,
                totalIn: totalIn,
                removedByResult: 0, removedByDedup: 0,
                sampleCount: 0, invalidCount: 0,
                mean: 'N/A', stdWithin: 'N/A', LSL: 'N/A', USL: 'N/A', target: 'N/A', tolerance: 'N/A',
                Cp: 'N/A', Cpu: 'N/A', Cpl: 'N/A', Cpk: 'N/A', Ca: 'N/A',
                outOfSpecCount: 0, outOfSpecRate: 'N/A', grade: 'N/A',
                remark: '计算异常：' + e.message,
                cleanedRows: [], values: [], lsl: NaN, usl: NaN,
            });
            return null;
        }
    }

    /**
     * 过滤后无符合型号的数据时登记空行，避免 CPK 汇总 CSV 里该测点缺行。
     */
    function collectEmpty(point, reason = '过滤后无符合型号的数据') {
        if (!point || point.type !== 'CPK_XBar') return;
        const cpkEnabled = isCpkEnabled();
        cpkResults.push({
            fileNameId: point.fileNameId, fileName: (point.fileName || point.name || '未命名'), pointType: point.type,
            subgroupSize: CONFIG.CPK_SUBGROUP_SIZE,
            totalIn: 0,
            removedByResult: 0, removedByDedup: 0,
            sampleCount: 0, invalidCount: 0,
            mean: cpkEnabled ? 'N/A' : '', stdWithin: cpkEnabled ? 'N/A' : '',
            LSL: cpkEnabled ? 'N/A' : '', USL: cpkEnabled ? 'N/A' : '',
            target: cpkEnabled ? 'N/A' : '', tolerance: cpkEnabled ? 'N/A' : '',
            Cp: cpkEnabled ? 'N/A' : '', Cpu: cpkEnabled ? 'N/A' : '', Cpl: cpkEnabled ? 'N/A' : '',
            Cpk: cpkEnabled ? 'N/A' : '', Ca: cpkEnabled ? 'N/A' : '',
            outOfSpecCount: cpkEnabled ? 0 : '', outOfSpecRate: cpkEnabled ? 'N/A' : '',
            grade: cpkEnabled ? 'N/A' : '',
            remark: cpkEnabled ? reason : '已跳过CPK计算，' + reason,
        });
    }
    /** 导出 CPK 汇总 CSV（由 runner 在所有任务结束后调用） */
    function exportCpkSummary() {
        if (cpkResults.length === 0) {
            console.log('📐 没有任何 type="CPK_XBar" 的测点，跳过 CPK 汇总导出');
            return;
        }
        const cpkEnabled = isCpkEnabled();
        // 基础列：始终展示
        const columns = [
            { key: 'fileNameId',       title: 'fileNameId' },
            { key: 'fileName',         title: '测点名称' },
            { key: 'pointType',        title: '分析类型' },
            { key: 'subgroupSize',     title: '子组大小n' },
            { key: 'totalIn',          title: '原始数据条数' },
            { key: 'removedByResult',  title: '剔除非OK条数' },
            { key: 'removedByDedup',   title: '按包码+测点去重条数' },
            { key: 'sampleCount',      title: '有效样本数' },
            { key: 'invalidCount',     title: '无效数据条数' },
        ];
        // 开启CPK计算时追加CPK相关统计列
        if (cpkEnabled) {
            columns.push(
                { key: 'mean',             title: '均值 X̄' },
                { key: 'stdWithin',        title: '组内标准差 σ' },
                { key: 'LSL',              title: '规格下限 LSL' },
                { key: 'USL',              title: '规格上限 USL' },
                { key: 'target',           title: '目标值 T' },
                { key: 'tolerance',        title: '公差 T/2' },
                { key: 'Cp',               title: 'Cp' },
                { key: 'Cpu',              title: 'Cpu' },
                { key: 'Cpl',              title: 'Cpl' },
                { key: 'Cpk',              title: 'Cpk' },
                { key: 'Ca',               title: '偏移度 Ca' },
                { key: 'outOfSpecCount',   title: '超限条数' },
                { key: 'outOfSpecRate',    title: '超限率 %' },
                { key: 'grade',            title: '能力评价' },
            );
        }
        // 备注列始终展示
        columns.push({ key: 'remark', title: '备注' });

        const header = columns.map(c => c.title);
        const rows = cpkResults.map(r => columns.map(c => (r[c.key] == null ? '' : r[c.key])));
        triggerXlsxDownload(`CPK_汇总_${formatDate()}.xlsx`, columns, [header, ...rows], cpkEnabled ? 'CPK汇总' : '数据统计汇总');

        // 控制台摘要
        if (cpkEnabled) {
            const passed = cpkResults.filter(r => typeof r.Cpk === 'number' && r.Cpk >= CONFIG.CPK_LEVEL).length;
            const failed = cpkResults.filter(r => typeof r.Cpk === 'number' && r.Cpk < CONFIG.CPK_LEVEL).length;
            const na = cpkResults.length - passed - failed;
            console.log(`%c📊 Cpk 汇总已导出：共 ${cpkResults.length} 个测点，达标(Cpk≥${CONFIG.CPK_LEVEL}) ${passed} 个，未达标 ${failed} 个，无法计算 ${na} 个`,
                'color:#8b5cf6;font-weight:bold');
            stats.cpkTotal = cpkResults.length;
            stats.cpkPassed = passed;
            stats.cpkFailed = failed;
            stats.cpkNA = na;
        } else {
            console.log(`%c📊 数据统计汇总已导出：共 ${cpkResults.length} 个测点，已跳过CPK计算`,
                'color:#6b7280;font-weight:bold');
            stats.cpkTotal = cpkResults.length;
            stats.cpkPassed = 0;
            stats.cpkFailed = 0;
            stats.cpkNA = cpkResults.length;
        }
    }

    /**
     * v5.0.1 修复：每次 run 开始前重置累积结果，避免上次运行的测点结果污染本次汇总表/统计。
     * 必须在 runner.js main() 的最开头调用。
     */
    function reset() {
        cpkResults.length = 0;
    }

    window.CALB_MES_CPK = { reset, collect, collectEmpty, exportCleaned, exportCpkSummary };
})();
