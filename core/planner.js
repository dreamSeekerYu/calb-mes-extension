/* ================================================================
 * core/planner.js — v4.1.0 文件与任务规划（纯函数 · 决策中枢）
 *
 * 【分层定位】这是主流程里唯一决定"生成几份文件 / 每份文件有哪些任务 /
 *   虚拟测点走哪条路径"的模块。
 *   - 输入：一份显式 context（由 runner 组装，包含查询模式/采集项来源/导出方式/
 *          测点/时间分片/包码分桶/编码ID映射等全部决策信息）
 *   - 输出：{ files: FileUnit[], virtualPhase: { strategy, … }, totalEstimate }
 *   - 不读 window、不发请求、不操作 DOM、不做调度。
 *
 * 【决策树（严格对齐用户手绘流程）】
 *   第一层 查询模式 queryMode：
 *     1  = 电池包码 + 采集项
 *     2  = 时间区间 + 采集项
 *     isManual=true 视为「手动输入采集项」分支（等价于时间模式下的"采集项=输入"叶节点）
 *
 *   第二层 采集项来源（由 isManual 决定）：
 *     isManual=true  → 手动输入采集编码（每个编码 = 一个文件）
 *     isManual=false → 从导入的配置表产生（merge/split 分支见第三层）
 *
 *   第三层 导出方式 exportMode（仅对配置表来源生效）：
 *     'merge' = 同文件 ID 合并导出
 *     'split' = 按型号分开导出
 *
 *   虚拟测点路由（关键决策）：
 *     - 手动模式（isManual=true）：不处理虚拟测点 → virtualPhase.strategy = 'skip'
 *     - 时间模式 + 配置表：虚拟采集项编码与常规采集项一致，直接按编码×时间片查询，
 *       不做包码→虚拟码绑定 → virtualPhase.strategy = 'inline'（第一阶段与常规文件并发）
 *     - 包码模式 + 配置表：先抽样包码 → 调虚拟码绑定接口拿到虚拟码清单 →
 *       再用虚拟码清单分片查虚拟测点 → virtualPhase.strategy = 'bind-then-query'
 *       （第二阶段顺序追加）
 *
 * 【FileUnit 字段契约】（对齐 taskModal/taskManager 已有消费）
 *   id            : 'f_xxx'（由 caller 分配）
 *   fileKey       : 唯一键（同一次 run 内不重复）
 *   title         : 弹窗卡片标题字符串
 *   fileName      : 导出基础文件名（不含日期后缀，不含 _源数据/_预处理后；由 exporter 补）
 *   fileNameId    : 文件编号（取自配置表）
 *   model         : 型号段（split 单型号时有值，merge/手动为空字符串）
 *   exportName    : 采集项名称（展示用）
 *   isVirtual     : bool
 *   exportMode    : 'merge'/'split'
 *   pointDef      : 传给 queryMeasure/exportCSV 的测点原型
 *   models        : 涉及的型号数组（徽标用；planner 统一计算，不重复显示）
 *   codes         : 展示用编码数组
 *   tasks         : Task[]
 *
 * 【Task 字段契约】
 *   id     : 't_xxx'（由 planner 分配）
 *   kind   : 'measure' | 'virtualMeasure' | 'virtualBinding'
 *   label  : 日志/tooltip 展示文本
 *   meta   : { kind, codeStr, timeSlice, opt, tagCode, sliceIndex?, chunkIndex? }
 * ================================================================ */
(function () {
    'use strict';

    // ========== ID 分配（局部，不影响外部） ==========
    let _tSeq = 0;
    function nextTid() { _tSeq++; return 't_' + Date.now().toString(36) + '_' + _tSeq; }
    function resetSeq() { _tSeq = 0; }

    // ========== 辅助函数 ==========
    function resolveId(idMap, code, fallback) {
        return (idMap && idMap[code]) || fallback || '';
    }

    function buildFileNameSafe(point, exportMode, fallbackName, utils) {
        try {
            const p = Object.assign({}, point);
            if (fallbackName) p.name = fallbackName;
            return utils.buildFileName(p, false, exportMode);
        } catch (e) {
            return (fallbackName || (point && point.name) || '导出') + '.xlsx';
        }
    }

    /**
     * 把一个测点原型在给定「编码集合 + 时间分片」下展开为 Task 列表
     * @param {object} proto     point 原型（pointDef 雏形）
     * @param {object} opts
     *   - kind         : 'measure' | 'virtualMeasure'
     *   - labelPrefix  : 任务名前缀（如"[虚拟] 涂胶量"）
     *   - codesForChunk: 包码模式下的包码数组（按 QUERY_CHUNK_SIZE 分块后再传入）；时间模式传 null
     *   - timeSlices   : 时间分片数组；包码模式传 null/[]
     *   - CONFIG       : 配置常量
     *   - utils        : { formatDateTime, sliceArray }
     */
    function expandTasks(proto, opts) {
        const { kind, labelPrefix, codesForChunk, timeSlices, CONFIG, utils } = opts;
        const tasks = [];
        const pushSkip = (reason) => {
            tasks.push({
                id: nextTid(), kind,
                label: `${labelPrefix}（${reason}）`,
                meta: { kind, skip: true, skipReason: reason, opt: proto, codeStr: '', timeSlice: null, tagCode: proto.tagCode },
            });
        };

        if (timeSlices && timeSlices.length) {
            // 时间模式（v5.2.3 修正）：接口原生支持 tagCode/tagIdList 逗号拼接且顺序 1:1。
            //   - 时间模式+导入配置表（merge/split）：同一 FileUnit 下的多个 codes 必须合并到一次请求，
            //     tagCode=code1,code2,...,codeN ，tagIdList=id1,id2,...,idN ，顺序严格对齐；
            //   - 时间模式+手动输入编码：每个 FileUnit 仅一个 code（planner 已拆成一码一文件），
            //     因此下面走同样的合并逻辑也天然是"一对一"，不需要单独分支。
            // 格粒度 = 一个时间片一个格；并发池按 MAX_CONCURRENCY 自动调度。
            const codeList = (proto.codes && proto.codes.length)
                ? proto.codes.filter(c => c && c.code)
                : [{ code: proto.tagCode || '', id: proto.tagIdList }];
            const resolvedCodes = [];
            let firstSkipReason = '';
            codeList.forEach(c => {
                const sid = resolveId(opts.idMap, c.code, c.id);
                if (c.code && !sid) {
                    if (!firstSkipReason) firstSkipReason = `编码 ${c.code} 无有效ID`;
                } else {
                    resolvedCodes.push({
                        code: c.code || '',
                        sid: sid || c.id || proto.tagIdList || '',
                        _model: c._model || proto.model || '',
                    });
                }
            });
            if (!resolvedCodes.length) {
                pushSkip(firstSkipReason || '无有效采集编码');
            } else {
                // 合并成逗号串：tagCode 与 tagIdList 位置严格 1:1
                const mergedTagCode = resolvedCodes.map(rc => rc.code).join(',');
                const mergedTagIdList = resolvedCodes.map(rc => rc.sid).join(',');
                // codes 保持多码数组回传（runner/export/CPK 仍需逐条识别测点归属）
                const mergedCodes = resolvedCodes.map(rc => ({ code: rc.code, id: rc.sid }));
                // 用任一 code 所属 model 作为 _model（split 下 codes 同 model；merge 下为空/多型号）
                const mergedModel = resolvedCodes[0]._model
                    || (resolvedCodes.every(rc => rc._model === resolvedCodes[0]._model) ? resolvedCodes[0]._model : '');
                const mergedOpt = Object.assign({}, proto, {
                    tagCode: mergedTagCode,
                    tagIdList: mergedTagIdList,
                    codes: mergedCodes,
                });
                const multiCodeHint = (resolvedCodes.length > 1) ? ` ·${resolvedCodes.length}码` : '';
                timeSlices.forEach((sl, si) => {
                    tasks.push({
                        id: nextTid(), kind,
                        label: `${labelPrefix} ${utils.formatDateTime(sl.from)}~${utils.formatDateTime(sl.to)}${multiCodeHint}`,
                        meta: {
                            kind, codeStr: '', timeSlice: sl,
                            opt: mergedOpt,
                            tagCode: mergedTagCode,
                            _model: mergedModel,
                            sliceIndex: si,
                            codeIndex: 0,
                        },
                    });
                });
            }
        } else {
            // 包码模式：按包码分块展开
            const chunks = utils.sliceArray(codesForChunk || [], CONFIG.QUERY_CHUNK_SIZE);
            if (!chunks.length) {
                pushSkip('无可查询包码');
            } else {
                chunks.forEach((ck, ci) => {
                    tasks.push({
                        id: nextTid(), kind,
                        label: `${labelPrefix} 批次${ci + 1}/${chunks.length}`,
                        meta: { kind, codeStr: ck.join(','), timeSlice: null, opt: proto, tagCode: proto.tagCode, chunkIndex: ci },
                    });
                });
            }
        }
        return tasks;
    }

    // ========== 构造一个 FileUnit ==========
    /**
     * @param {object} params
     *   - rawPoint        : runtime.js 装配出的原始测点（或手动模式下合成的 point）
     *   - exportMode      : 'merge' | 'split'
     *   - kind            : 'measure' | 'virtualMeasure'
     *   - modelOverride   : 强制型号（split 虚拟测点在 bind-then-query 阶段用）
     *   - codesForChunk   : 包码模式下该文件应查询的包码数组（时间模式传 null/[]）
     *   - timeSlices      : 时间分片数组（包码模式传 null/[]）
     *   - idMap/CONFIG/utils
     */
    function makeFileUnit(params) {
        const {
            rawPoint, exportMode, kind, codesForChunk, timeSlices,
            idMap, CONFIG, utils, titlePrefix, fileKeySuffix,
        } = params;

        const isVirtual = kind === 'virtualMeasure';
        const fileNameId = String(rawPoint.fileNameId != null ? rawPoint.fileNameId : '').trim();
        const model = String(rawPoint.model || '').trim();

        // --- 点原型（传给 queryMeasure + exportCSV）---
        const pointDef = Object.assign({}, rawPoint, {
            virtual: isVirtual,
            exportMode,
        });

        const exportName = String(pointDef.name || pointDef.fileName || '未命名').trim() || '未命名';
        // split 模式下按 code 拆分后，编号段使用原始 fileId（如 "4"）而不是带括号的 "${fileId}(${code})"；
        // 同时取采集编码末 4 位作为短区分后缀（同一 fileId 多 code 时能看到差异）。
        const displayFileId = String(
            (pointDef._origFileId != null && pointDef._origFileId !== '') ? pointDef._origFileId : fileNameId
        ).trim();
        const codeForSuffix = (pointDef.codes && pointDef.codes.length === 1)
            ? String(pointDef.codes[0].code || '').trim()
            : '';
        // shortSuffix 仅用于"同一 fileId 下挂多个采集编码"场景（由 runtime.flattenByCode 拆出来，
        // 此时 fileNameId 形如 "4(S01)"、_origFileId="4"）。虚拟测点及普通单 code 文件不加后缀。
        const isMultiCodeSplit = (exportMode === 'split'
            && pointDef._origFileId
            && String(pointDef.fileNameId || '').indexOf('(') !== -1);
        const shortSuffix = isMultiCodeSplit ? `·${codeForSuffix.slice(-4)}` : '';

        // --- 卡片标题：split=编号-型号-名称·短码；merge=编号-名称；虚拟加 [虚拟] 前缀 ---
        // 注意：括号后缀（如 (1P50S)/(1P42S)/(软铜+硬铜)）原样保留，不再剥离
        const segs = [];
        segs.push(displayFileId);
        if (exportMode === 'split' && model && model !== 'MANUAL') segs.push(model);
        segs.push(exportName + shortSuffix);
        let cardTitle = segs.join('-');
        if (isVirtual) cardTitle = `[虚拟] ${cardTitle}`;
        if (titlePrefix) cardTitle = `${titlePrefix} ${cardTitle}`;

        // --- 导出基础文件名（planner 只给基础名，exporter 加日期/后缀）---
        const fileName = buildFileNameSafe(pointDef, exportMode, exportName, utils);

        // --- 唯一 fileKey ---
        const fileKey = [
            'f',
            isVirtual ? 'V' : 'M',
            fileNameId || 'X',
            (exportMode === 'split') ? (model || 'x') : 'ALL',
            fileKeySuffix || '',
        ].join('_');

        // --- 任务展开 ---
        const labelPrefix = (isVirtual ? '[虚拟] ' : '') + exportName;
        const tasks = expandTasks(pointDef, {
            kind, labelPrefix, codesForChunk, timeSlices,
            idMap, CONFIG, utils,
        });

        // --- 涉及型号 ---
        const models = (exportMode === 'split' && model) ? [model] :
            (Array.isArray(rawPoint.models) ? rawPoint.models.filter(Boolean) :
                (model ? [model] : []));

        return {
            id: undefined,                // 由 caller 分配
            fileKey,
            title: cardTitle,
            fileName,
            fileNameId,
            model,
            exportName,
            isVirtual,
            exportMode,
            pointDef,
            models,
            codes: (pointDef.codes || []).map(c => c.code).filter(Boolean),
            hitModels: [],                // 跑完后由 runner 根据实际返回 rows 填充
            tasks,
        };
    }

    // ========== 按 (fileId, model) 分组虚拟测点（split 模式下严格按型号拆，不跨型号合并）==========
    // split 模式：一个 (fileId, model) 一个虚拟点原型 → 一个独立虚拟文件
    // merge 模式：同 fileId 跨型号 codes 合并为一个虚拟点原型 → 一个跨型号虚拟文件
    function groupVirtualPoints(virtualPoints, idMap, exportMode) {
        if (exportMode === 'split') {
            // split 模式严格按型号：直接返回 runtime 已经拆好的点，但要合并同 (fileId,model) 的 codes
            const map = new Map();
            virtualPoints.forEach(p => {
                const key = `${p.fileNameId}||${p.model || ''}`;
                if (!map.has(key)) {
                    map.set(key, {
                        fileNameId: String(p.fileNameId),
                        model: p.model || '',
                        models: p.models || (p.model ? [p.model] : []),
                        name: p.name && !String(p.name).startsWith('#') ? p.name : '',
                        nameCandidates: [],
                        dmin: p.defaultMinValue, dmax: p.defaultMaxValue,
                        codes: [], tagCodeSeen: new Set(),
                    });
                }
                const m = map.get(key);
                if (p.name && !String(p.name).startsWith('#') && !m.name) m.name = p.name;
                if (p.name) m.nameCandidates.push(p.name);
                (p.codes || []).forEach(c => {
                    if (c && c.code && !m.tagCodeSeen.has(c.code)) {
                        m.tagCodeSeen.add(c.code); m.codes.push(c);
                    }
                });
                if ((m.dmin == null || m.dmin === '') && p.defaultMinValue != null) m.dmin = p.defaultMinValue;
                if ((m.dmax == null || m.dmax === '') && p.defaultMaxValue != null) m.dmax = p.defaultMaxValue;
            });
            const result = [];
            map.forEach(m => {
                if (!m.name) m.name = `#${m.fileNameId}（${m.model || ''}未命名）`;
                const tagCode = m.codes.map(c => c.code).join(',');
                const tagIdList = m.codes.map(c => resolveId(idMap, c.code, c.id)).filter(Boolean).join(',');
                result.push({
                    fileNameId: m.fileNameId, model: m.model, models: m.models,
                    name: m.name, codes: m.codes, tagCode, tagIdList,
                    defaultMinValue: m.dmin, defaultMaxValue: m.dmax,
                    virtual: true, type: 'CPK_XBar',
                });
            });
            return result;
        }
        // merge 模式：按 fileId 跨型号合并 codes（和之前行为一致）
        return mergeVirtualPointsByFileId(virtualPoints, idMap);
    }

    // 兼容保留旧函数（被 groupVirtualPoints 在 merge 分支调用）
    function mergeVirtualPointsByFileId(virtualPoints, idMap) {
        const map = new Map();
        virtualPoints.forEach(p => {
            const fid = String(p.fileNameId);
            if (!map.has(fid)) {
                map.set(fid, {
                    fileNameId: fid, name: p.name && !String(p.name).startsWith('#') ? p.name : '',
                    nameCandidates: [], dmin: p.defaultMinValue, dmax: p.defaultMaxValue,
                    codes: [], models: new Set(), tagCodeSeen: new Set(),
                });
            }
            const m = map.get(fid);
            (p.models && p.models.length ? p.models : [p.model]).forEach(x => { if (x) m.models.add(x); });
            if (p.name && !String(p.name).startsWith('#') && !m.name) m.name = p.name;
            if (p.name) m.nameCandidates.push(p.name);
            (p.codes || []).forEach(c => {
                if (c && c.code && !m.tagCodeSeen.has(c.code)) {
                    m.tagCodeSeen.add(c.code); m.codes.push(c);
                }
            });
            if ((m.dmin == null || m.dmin === '') && p.defaultMinValue != null) m.dmin = p.defaultMinValue;
            if ((m.dmax == null || m.dmax === '') && p.defaultMaxValue != null) m.dmax = p.defaultMaxValue;
        });
        const merged = [];
        map.forEach(m => {
            let name = m.name;
            if (!name) {
                const ml = Array.from(m.models).join('/');
                name = ml ? `#${m.fileNameId}（${ml}未命名）` : '未命名';
            }
            const tagCode = m.codes.map(c => c.code).join(',');
            const tagIdList = m.codes.map(c => resolveId(idMap, c.code, c.id)).filter(Boolean).join(',');
            merged.push({
                fileNameId: m.fileNameId,
                model: Array.from(m.models).join('/'),
                models: Array.from(m.models),
                name, codes: m.codes, tagCode, tagIdList,
                defaultMinValue: m.dmin, defaultMaxValue: m.dmax,
                virtual: true, type: 'CPK_XBar',
            });
        });
        return merged;
    }

    // ========== 主入口：buildPlan ==========
    /**
     * context 字段：
     *   queryMode     : 1 | 2
     *   isManual      : bool
     *   exportMode    : 'merge' | 'split'（手动模式由 caller 预覆盖为 'split'）
     *   cpkEnabled    : bool（仅用于统计/预估，不影响 planner 输出文件数；双份导出由 exporter 处理）
     *   measurePoints : runtime.js 装配的常规测点数组
     *   virtualPoints : runtime.js 装配的虚拟测点数组
     *   allCodes      : 包码模式下解析出的包码数组（手动模式下也是用户输入的采集编码）
     *   codesByModel  : { model: [code...] }（包码模式）
     *   timeSlices    : 时间分片数组（包码模式为空数组）
     *   idMap         : { code: tagId }
     *   CONFIG        : 配置常量
     *   utils         : { formatDateTime, sliceArray, buildFileName }
     */
    function buildPlan(context) {
        resetSeq();
        const {
            queryMode = 1,
            isManual = false,
            exportMode: _exportMode = 'merge',
            measurePoints = [],
            virtualPoints = [],
            allCodes = [],
            codesByModel = {},
            timeSlices = [],
            idMap = {},
            CONFIG = {},
            utils = {},
        } = context;

        // 手动模式强制 split
        const exportMode = isManual ? 'split' : _exportMode;

        // 识别是否是时间模式（isManual 时用户输入编码+时间范围，本质也是时间查询）
        const isTimeMode = (queryMode === 2);
        // isManual 时，measurePoints 是 content.js 给每个输入编码虚拟出的 MANUAL 型号 point，
        // 其 codes 里就是用户输入的那个采集编码；按 split 规则每个编码一个文件，天然正确。

        const files = [];
        const addFile = (fu) => { if (fu) files.push(fu); };

        // ---------- 分支 1：手动输入编码（一个编码 = 一个文件，无虚拟阶段） ----------
        if (isManual) {
            measurePoints.forEach(pt => {
                addFile(makeFileUnit({
                    rawPoint: pt, exportMode: 'split', kind: 'measure',
                    // 手动+时间：按编码×时间片；手动+包码：理论场景保留（码分块）
                    codesForChunk: isTimeMode ? [] : allCodes,
                    timeSlices: isTimeMode ? timeSlices : [],
                    idMap, CONFIG, utils,
                }));
            });
            return {
                files,
                virtualPhase: { strategy: 'skip' },
                totalEstimate: files.reduce((a, f) => a + f.tasks.filter(t => !t.meta || !t.meta.skip).length, 0),
            };
        }

        // ---------- 分支 2/3：配置表来源（merge / split） ----------
        // 2a. 常规测点文件：merge 时 runtime 已经按 fileId 合并过；split 时一个 (fileId,model) = 一个 point
        measurePoints.forEach(pt => {
            // 包码模式：该文件需要查询的包码集合
            //   - merge：点里已经合并了跨型号 codes 集合，需要把涉及型号的 codesByModel 合并
            //   - split：点里只有单一 model，直接取 codesByModel[model]
            let codesForChunk = [];
            if (!isTimeMode) {
                if (exportMode === 'split') {
                    codesForChunk = codesByModel[pt.model] || [];
                } else {
                    const bucket = new Set();
                    const models = (pt.models && pt.models.length) ? pt.models : (pt.model ? [pt.model] : []);
                    models.forEach(m => {
                        String(m == null ? '' : m).split('/').forEach(part => {
                            const t = part.trim();
                            if (t && codesByModel[t]) codesByModel[t].forEach(c => bucket.add(c));
                        });
                    });
                    codesForChunk = Array.from(bucket);
                }
            }
            addFile(makeFileUnit({
                rawPoint: pt, exportMode, kind: 'measure',
                codesForChunk: isTimeMode ? [] : codesForChunk,
                timeSlices: isTimeMode ? timeSlices : [],
                idMap, CONFIG, utils,
            }));
        });

        // 2b. 虚拟测点处理路径：按决策树选策略
        let virtualPhase;
        if (isTimeMode) {
            // 时间模式+配置表：虚拟测点与常规测点完全一致，直接 inline 查，不做绑定
            // split 模式下 runtime.js 对 virtualPoints 按 (fileId,model) 拆开，但虚拟测点
            // 本质也是"采集编码 × 时间片"直查，按型号拆是合理的（和常规测点保持一致），
            // 所以这里直接沿用 runtime 的拆分结果，不再额外合并。
            virtualPoints.forEach(pt => {
                addFile(makeFileUnit({
                    rawPoint: pt, exportMode, kind: 'virtualMeasure',
                    codesForChunk: [],   // 时间模式不带包码
                    timeSlices,
                    idMap, CONFIG, utils,
                }));
            });
            virtualPhase = { strategy: 'inline' };
        } else {
            // 包码模式+配置表：先抽样包码 → 按型号分别调虚拟码绑定接口 →
            // 反查得到每个型号对应的虚拟码清单 → 第二阶段按 (fileId, model) 分文件查虚拟测点
            // 关键点：
            //   1) split 模式严格按型号拆（每个型号一个虚拟文件，对应该型号虚拟码），
            //      绑定请求也要按型号发（传入该型号抽样包码），这样反查结果天然带型号归属；
            //   2) merge 模式跨型号合并，一次抽样 allCodes 绑定；
            //   3) 绑定接口自身走独立通道（runner 里有专用串行池，不占主 3 路并发），
            //      在主文件查询启动时就并行启动，尽早完成。
            const groupedVirtual = groupVirtualPoints(virtualPoints, idMap, exportMode);
            // 收集所有唯一虚拟编码（用于提前查询 tagId）
            const bindCodesAll = [];
            const bindCodeSeen = new Set();
            groupedVirtual.forEach(p => {
                (p.codes || []).forEach(c => {
                    if (c && c.code && !bindCodeSeen.has(c.code)) {
                        bindCodeSeen.add(c.code); bindCodesAll.push(c.code);
                    }
                });
            });
            // 按型号组织绑定计划：merge 模式一个 "_all" 桶；split 模式每个 model 一个桶
            const bindGroups = [];
            if (exportMode === 'split') {
                Object.keys(codesByModel).forEach(model => {
                    const codesForModel = codesByModel[model] || [];
                    if (codesForModel.length) {
                        bindGroups.push({ model, codes: codesForModel });
                    }
                });
            } else {
                bindGroups.push({ model: '', codes: allCodes });
            }
            virtualPhase = {
                strategy: 'bind-then-query',
                // 给第二阶段用的分组虚拟点（split=按fileId+model；merge=按fileId）
                virtualPointsForQuery: groupedVirtual,
                // 所有待绑定的虚拟采集编码（用于让 runner 判断"是否需要跑绑定阶段"）
                bindCodes: bindCodesAll,
                // 绑定分组计划：每一项对应一次独立的绑定批次（串行跑，不占主池）
                // runner 会在主文件启动前就开始异步跑这些绑定请求，与主查询并行
                bindGroups,
                // split/merge 标志，第二阶段按此决定是否要按型号过滤虚拟码
                exportMode,
            };
        }

        const totalEstimate = files.reduce((a, f) => a + f.tasks.filter(t => !t.meta || !t.meta.skip).length, 0)
            + (virtualPhase.strategy === 'bind-then-query'
                ? Math.ceil(Math.ceil(allCodes.length / CONFIG.VIRTUAL_SAMPLE_RATIO) / CONFIG.VIRTUAL_CHUNK_SIZE)  // 绑定批次（抽样 1/N 包码）
                + 0  // 虚拟测点查询部分在追加后再统计，这里只给预估值
                : 0);

        return { files, virtualPhase, totalEstimate };
    }

    // 暴露给 runner 第二阶段用：用「绑定反查出的各型号虚拟码清单」构建虚拟测点 FileUnit 列表
    // virtualCodesByModel:
    //   - merge 模式：{ '__ALL__': [code,...] }（key 由 runner 统一给）
    //   - split 模式：{ '5800': [code,...], 'A0M1W': [code,...] }
    function buildVirtualFilesForBindPhase(params) {
        const { virtualPointsForQuery, virtualCodesByModel, idMap, CONFIG, utils, exportMode } = params;
        const files = [];
        virtualPointsForQuery.forEach(pt => {
            // 根据该虚拟点归属的 model 取对应虚拟码集合
            let vCodesForFile;
            if (exportMode === 'split') {
                vCodesForFile = (virtualCodesByModel && virtualCodesByModel[pt.model]) || [];
                if (!vCodesForFile.length) return; // 该型号无虚拟码，跳过
            } else {
                vCodesForFile = (virtualCodesByModel && (virtualCodesByModel.__ALL__ || virtualCodesByModel[''])) || [];
                if (!vCodesForFile.length) return;
            }
            files.push(makeFileUnit({
                rawPoint: pt,
                exportMode,          // split 模式保留 split（型号已在 pt.model 中），不再强制 merge
                kind: 'virtualMeasure',
                codesForChunk: vCodesForFile, // 该文件对应的虚拟码批次
                timeSlices: [],
                idMap, CONFIG, utils,
                fileKeySuffix: '_v',
            }));
        });
        return files;
    }

    // 暴露：构造单个「虚拟码绑定」FileUnit（按型号分批）
    //   · 绑定阶段在弹窗中独立展示进度（一张卡、一串格，每个格是一批包码的绑定请求）；
    //   · 跑完后导出 xlsx《虚拟码清单(型号)》：电池包码 → 虚拟采集编码 映射；
    //   · 返回 filterResKey 给第二阶段虚拟测点查询使用。
    function buildBindingFileUnit(params) {
        const { sampleCodes, model, idMap, CONFIG, utils, exportMode, batchIndex, batchTotal } = params;
        const chunks = utils.sliceArray(sampleCodes, CONFIG.VIRTUAL_CHUNK_SIZE);
        const modelSeg = model ? `-${model}` : '';
        const proto = {
            fileNameId: '0', name: `虚拟码绑定${modelSeg}`, fileName: `虚拟码绑定${modelSeg}`,
            codes: [], tagCode: '', tagIdList: '',
            virtual: true, model: model || '', models: model ? [model] : [],
            defaultMinValue: null, defaultMaxValue: null, type: 'CPK_XBar',
        };
        const def = makeFileUnit({
            rawPoint: proto, exportMode: 'split', kind: 'measure',
            codesForChunk: [], timeSlices: [],
            idMap, CONFIG, utils, fileKeySuffix: `_bind_${model || '__ALL__'}`,
        });
        // 覆写标题/文件名：编号 0 为虚拟码绑定专用
        def.title = `0${modelSeg}-虚拟码绑定`;
        def.fileName = `虚拟码清单${modelSeg}`;
        def.fileKey = `f_virtual_binding_${model || '__ALL__'}`;
        def.isVirtual = false;     // 绑定本身不是虚拟测点
        def.isBinding = true;      // 标记为绑定通道，走独立 bindPool 串行
        def.isBindingFile = true;  // 标记导出虚拟码清单（runner 识别走 fileNameId='0' 分支）
        def.bindingModel = model || ''; // runner 用这个字段把结果按型号归集
        def.tasks = chunks.map((ck, i) => ({
            id: nextTid(), kind: 'virtualBinding',
            label: `虚拟码绑定${modelSeg} 批次${i + 1}/${chunks.length}${batchTotal > 1 ? ` (组${batchIndex}/${batchTotal})` : ''}`,
            meta: { kind: 'virtualBinding', codeStr: ck.join(','), timeSlice: null, opt: { fileName: def.fileName, fileNameId: '0' }, tagCode: '' },
        }));
        return def;
    }

    window.CALB_MES_PLANNER = { buildPlan, buildVirtualFilesForBindPhase, buildBindingFileUnit };
})();
