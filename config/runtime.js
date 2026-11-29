/* ================================================================
 * config/runtime.js — 运行时配置装配（v3）
 * 新增：
 *   - 支持动态列配置 exportColumns：每个 key 一个 bool，决定是否导出该列；
 *     缺省/未设置的列默认导出（保持 v2 全量默认）。
 *   - 支持型号解析规则覆盖（由入口面板提供，start/len）
 * ================================================================ */
(function () {
    'use strict';

    const CFG = window.CALB_MES_CONFIG;
    if (!CFG) { console.error('[CALB MES] config/base.js 未加载'); return; }

    // ========== 1. 拉取 API 自定义配置（通过向 content script 发请求，同步用回调返回） ==========
    function fetchApiConfig(cb) {
        let done = false;
        const respType = '__calb_mes_api_resp__';
        function onResp(e) {
            if (done) return; done = true;
            window.removeEventListener(respType, onResp);
            cb(e.detail || {});
        }
        window.addEventListener(respType, onResp);
        window.dispatchEvent(new CustomEvent('__calb_mes_api_req__', { detail: { respType } }));
        setTimeout(() => { if (!done) onResp(new CustomEvent('x', { detail: {} })); }, 300);
    }

    // ========== 2. 基于 runtimeConfig 构造测点 ==========
    function buildPoints() {
        const rt = window.__CALB_MES_RUNTIME_CONFIG__ || {};
        const exportMode = rt.exportMode || 'merge';
        const selectedModels = rt.selectedModels ? new Set(rt.selectedModels) : null;

        // 【包码模式型号防御层】
        // 配置表往往覆盖多个型号（每型号一张工作表），而用户本次可能只粘了其中部分型号的包码。
        // 上游 content.js 已按"本次包码解析出的型号"过滤过 rt.models，这里再用 codesByModel
        // （权威的"该型号本次有多少条包码"）兜底一次：包码模式下来源包码为空/缺失的型号直接跳过，
        // 不生成任何文件、任务与弹窗卡片，避免出现一排永远"无数据 0/1"的空文件。
        //   - 时间区间模式（queryMode===2）没有包码，不做此判定；
        //   - 手动输入编码模式（MANUAL）的 codesByModel['MANUAL'] 非空，正常通过。
        const queryMode = rt.queryMode || 1;
        const codesByModel = rt.codesByModel || {};
        const modelHasCodes = (m) => {
            const arr = codesByModel[m];
            return Array.isArray(arr) ? arr.length > 0 : !!arr;
        };
        // 只有"包码模式 + 本次确实粘了包码"时才按型号过滤：
        //   · 时间区间模式没有包码 → 不过滤（保留配置表全部型号，由用户在面板上勾选）；
        //   · 包码模式但本次一条包码都没有（例如仅注入测点做联调）→ 也不过滤，避免把
        //     所有型号一刀切掉导致一个任务都不发。判定以"实际包码数据"为准，不依赖调用方
        //     是否显式传 queryMode，避免上下游字段缺失时误伤。
        const hasPackCodes = Object.keys(codesByModel).some(k => {
            const arr = codesByModel[k];
            return Array.isArray(arr) ? arr.length > 0 : !!arr;
        });
        const filterByPack = queryMode !== 2 && hasPackCodes;

        const rawGroups = [];
        (rt.models || []).forEach(mm => {
            if (selectedModels && selectedModels.size && !selectedModels.has(mm.model)) return;
            if (filterByPack && !modelHasCodes(mm.model)) return; // 本次包码无此型号 → 不规划、不展示
            (mm.groups || []).forEach(g => {
                rawGroups.push({
                    fileId: String(g.fileId),
                    model: mm.model,
                    name: g.name || '',
                    virtual: !!g.virtual,
                    dmin: g.dmin,
                    dmax: g.dmax,
                    codes: (g.codes || []).map(c => ({ code: c.code, id: c.id })),
                });
            });
        });

        function toNum(v, fallback) {
            if (v === '' || v == null) return fallback;
            const n = Number(v);
            return isNaN(n) ? fallback : n;
        }

        function buildPointFromGroup(g, nextId, overrideModel, overrideName) {
            const dmin = toNum(g.dmin, CFG.FALLBACK_MIN);
            const dmax = toNum(g.dmax, CFG.FALLBACK_MAX);
            const seen = new Set();
            const dedupCodes = [];
            (g.codes || []).forEach(c => {
                if (!seen.has(c.code)) { seen.add(c.code); dedupCodes.push(c); }
            });
            const tagCode = dedupCodes.map(c => c.code).join(',');
            const tagIdList = dedupCodes.filter(c => c.id).map(c => c.id).join(',');
            // 名称兜底：显式覆盖 > 分组名 > 按编号生成占位名 > 统一"未命名"
            // 任何情况下 name 都必须是字符串，避免下游日志/文件名出现 "undefined"
            let name = overrideName || g.name;
            if (!name || !String(name).trim()) {
                const modelList = (g.models && g.models.size ? Array.from(g.models) : [g.model]).filter(Boolean).join('/');
                name = modelList
                    ? `#${g.fileId}（${modelList}未命名，以编号占位，建议补全）`
                    : `未命名`;
            }
            return {
                id: nextId,
                fileNameId: g.fileId,
                _origFileId: g._origFileId || g.fileId, // split 按 code 拆分后保留的原始编号（用于卡片标题编号段）
                model: overrideModel || g.model || '',
                models: overrideModel ? [overrideModel] : (g.models ? Array.from(g.models) : [g.model]).filter(Boolean),
                name: String(name),
                tagCode,
                tagIdList,
                codes: dedupCodes,
                defaultMinValue: dmin,
                defaultMaxValue: dmax,
                virtual: !!g.virtual,
                type: 'CPK_XBar',
                exportMode,
            };
        }

        function mergeGroupsByFileId(groups) {
            const map = new Map();
            groups.forEach(g => {
                const key = g.fileId;
                if (!map.has(key)) {
                    map.set(key, {
                        fileId: g.fileId,
                        name: g.name && !g.name.startsWith('#') ? g.name : '',
                        nameCandidates: [],
                        virtual: false,
                        dmin: '',
                        dmax: '',
                        codes: [],
                        models: new Set(),
                    });
                }
                const m = map.get(key);
                m.models.add(g.model);
                if (g.name && !g.name.startsWith('#') && !m.name) m.name = g.name;
                if (g.name) m.nameCandidates.push(g.name);
                if (g.virtual) m.virtual = true;
                if (!m.dmin && g.dmin !== '' && g.dmin != null) m.dmin = g.dmin;
                if (!m.dmax && g.dmax !== '' && g.dmax != null) m.dmax = g.dmax;
                // 给每个 code 挂上 _model 字段（不从原对象改，clone 一份避免污染上游）
                g.codes.forEach(c => m.codes.push({ code: c.code, id: c.id, _model: g.model || '' }));
            });
            const result = [];
            map.forEach(m => {
                let name = m.name;
                if (!name) {
                    const modelList = Array.from(m.models).join('/');
                    name = `#${m.fileId}（${modelList}未命名，以编号占位，建议补全）`;
                }
                result.push({
                    fileId: m.fileId,
                    model: Array.from(m.models).join('/'),
                    name,
                    virtual: m.virtual,
                    dmin: m.dmin,
                    dmax: m.dmax,
                    codes: m.codes,
                });
            });
            return result;
        }

        const measureGroups = rawGroups.filter(g => !g.virtual);
        const virtualGroups = rawGroups.filter(g => g.virtual);

        let measurePoints, virtualPoints;
        if (exportMode === 'merge') {
            measurePoints = mergeGroupsByFileId(measureGroups).map((g, i) => buildPointFromGroup(g, i + 1));
            // 合并模式下虚拟测点也走 mergeGroupsByFileId 分组，显式传 model/name 兜底
            const mergedVirtual = mergeGroupsByFileId(virtualGroups);
            virtualPoints = mergedVirtual.map((g, i) =>
                buildPointFromGroup(g, i + 1 + measurePoints.length, g.model, g.name));
        } else {
            // split 模式（分型号导出）语义：
            //   - 「一个文件号 × 一个型号 = 一个文件」：同 (fileId, model) 下的多个采集编码
            //     （例如同一名义采集项对应多个采集通道/传感器）必须合并到同一个导出文件中。
            //   - 不要把"分型号导出"误解成"分编码导出"——按编码拆会导致：
            //       ① 文件名异常（fileNameId 被拼成 "3(XTTJ_MZJL_-5510)" 这种怪样子）；
            //       ② 同型号下出现重复文件号卡片（用户实际看到「3-5510-...」重复四份）。
            //   - 手动输入编码模式（isManual=true）在 planner 侧独立走"一编码一文件"分支，
            //     不经过这里，所以此处无需为手动模式做 code 级拆分。
            //
            // 按 (fileId, model) 合并同组 codes：每个分组只产出一个 point（=一个导出文件）。
            const groupByFileAndModel = (groups) => {
                const map = new Map();
                groups.forEach(g => {
                    const key = `${g.fileId}||${g.model || ''}`;
                    if (!map.has(key)) {
                        map.set(key, {
                            fileId: g.fileId,
                            model: g.model || '',
                            models: new Set(g.model ? [g.model] : []),
                            name: g.name && !String(g.name).startsWith('#') ? g.name : '',
                            nameCandidates: [],
                            virtual: !!g.virtual,
                            dmin: g.dmin,
                            dmax: g.dmax,
                            codes: [],
                            codeSeen: new Set(),
                        });
                    }
                    const m = map.get(key);
                    if (g.name && !String(g.name).startsWith('#') && !m.name) m.name = g.name;
                    if (g.name) m.nameCandidates.push(g.name);
                    if (g.model) m.models.add(g.model);
                    if (g.virtual) m.virtual = true;
                    if ((m.dmin == null || m.dmin === '') && g.dmin != null && g.dmin !== '') m.dmin = g.dmin;
                    if ((m.dmax == null || m.dmax === '') && g.dmax != null && g.dmax !== '') m.dmax = g.dmax;
                    (g.codes || []).forEach(c => {
                        if (c && c.code && !m.codeSeen.has(c.code)) {
                            m.codeSeen.add(c.code);
                            m.codes.push({ code: c.code, id: c.id });
                        }
                    });
                });
                const result = [];
                map.forEach(m => {
                    if (!m.name) {
                        const ml = Array.from(m.models).join('/');
                        m.name = ml
                            ? `#${m.fileId}（${ml}未命名，以编号占位，建议补全）`
                            : `未命名`;
                    }
                    result.push({
                        fileId: m.fileId,
                        model: m.model,
                        models: m.models,
                        name: m.name,
                        virtual: m.virtual,
                        dmin: m.dmin,
                        dmax: m.dmax,
                        codes: m.codes,
                    });
                });
                return result;
            };
            const fillPlaceholder = (g) => {
                if (!g.name || !String(g.name).trim()) {
                    const modelList = (g.models && g.models.size ? Array.from(g.models) : [g.model]).filter(Boolean).join('/') || '';
                    const fallbackName = modelList
                        ? `#${g.fileId}（${modelList}未命名，以编号占位，建议补全）`
                        : `未命名`;
                    return Object.assign({}, g, { name: fallbackName });
                }
                return g;
            };
            // 常规测点：按 (fileId, model) 合并多 code → 一文件一卡片
            const mergedMeasureGroups = groupByFileAndModel(measureGroups);
            // 虚拟测点：每行本来就是独立虚拟采集项，仍按 (fileId, model) 做一次去重合并
            // （保证 split 模式下虚拟文件标题 "[虚拟] 3-5500-虚拟压" 三段式不被误拆）。
            const mergedVirtualGroups = groupByFileAndModel(virtualGroups);
            measurePoints = mergedMeasureGroups.map(fillPlaceholder).map((g, i) => buildPointFromGroup(g, i + 1));
            virtualPoints = mergedVirtualGroups.map(fillPlaceholder).map((g, i) =>
                buildPointFromGroup(g, i + 1 + mergedMeasureGroups.length, g.model, g.name));
        }

        const seenVCodes = new Set();
        const vCodes = [];
        virtualPoints.forEach(p => {
            (p.codes || []).forEach(c => {
                if (!seenVCodes.has(c.code)) { seenVCodes.add(c.code); vCodes.push(c); }
            });
        });
        const virtualBinding = {
            id: 0,
            fileNameId: '0',
            fileName: '虚拟码绑定',
            materialLevel: 'PACK',
            tagCode: vCodes.map(c => c.code).join(','),
            codes: vCodes,
        };

        return { measurePoints, virtualPoints, virtualBinding, exportMode };
    }

    // ========== 3. 列定义（支持按勾选动态裁剪） ==========
    // 默认列：对齐 v1 原始接口字段，默认全部导出
    // 注意：字段名以 MES 接口真实返回为准
    //   materialLotCode=电池包码；tagDescription=采集项名称；
    //   tagCalculateResult=判定结果（cpk.js 兼容 result 别名）；
    //   recordDate=采集日期；minimumValue/maximalValue=规格上下限；
    const COLUMNS_NORMAL_FULL = [
        { key: 'materialLotCode', name: '产品条码', default: true },
        { key: 'tagDescription', name: '采集项名称', default: true },
        { key: 'tagCode', name: '采集项', default: true },
        { key: 'tagValue', name: '采集值', default: true },
        { key: 'tagCalculateResult', name: '判定结果', default: true },
        { key: 'recordDate', name: '采集日期', default: true },
        { key: 'minimumValue', name: '最小值', default: true },
        { key: 'maximalValue', name: '最大值', default: true },
    ];
    // 虚拟码清单列固定（不参与勾选裁剪，避免把"虚拟码"本身也选没了）
    const COLUMNS_VIRTUAL = [
        { key: 'materialCode', name: '产品条码' },
        { key: 'componentCode', name: '元件编码' },
        { key: 'moduelCode', name: '虚拟码' },
        { key: '_model', name: '型号' },
    ];

    // 根据勾选配置裁剪列：
    //   - 8 个固定列（materialLotCode~maximalValue）永远导出，不受勾选影响；
    //   - 扩展列根据 sel[key] 判定（显式 false 不导出，缺省/true 导出；扩展列默认选中）；
    function applyColumnSelection(sel, extras) {
        const out = COLUMNS_NORMAL_FULL.slice();
        if (!Array.isArray(extras) || !extras.length) return out;
        extras.forEach(c => {
            const key = String(c.key);
            const defSel = c.selected !== false;
            const v = sel && typeof sel === 'object' ? sel[key] : undefined;
            const enabled = (v === false) ? false : (v === true ? true : defSel);
            if (enabled) {
                out.push({ key, name: String(c.name || key), default: defSel });
            }
        });
        return out;
    }

    // ========== 4. 暴露到全局 ==========
    function ready() {
        const rt = window.__CALB_MES_RUNTIME_CONFIG__ || {};
        // 注入分片与抽样配置（面板侧持久化后通过 rt 传入；缺省值由 base.js getter 兜底）
        CFG._setApiConfig({
            queryChunk: rt.queryChunk,
            virtualChunk: rt.virtualChunk,
            sampleRatio: rt.sampleRatio,
        });
        const { measurePoints, virtualPoints, virtualBinding, exportMode } = buildPoints();
        // 重装时保留上一轮已回填的 tagIdList：按 tagCode 记账，避免运行中途/运行后再来一次
        // ready()（例如备用配置页的接口地址回调晚到）把已回填的 ID 冲掉，导致请求漏带 tagIdList。
        const prevMap = {};
        const prevPts = (window.CALB_MES_MEASURE_POINTS || []).concat(window.CALB_MES_VIRTUAL_POINTS || []);
        prevPts.forEach(p => { if (p && p.tagCode && p.tagIdList) prevMap[p.tagCode] = p.tagIdList; });
        const carryOver = (p) => {
            if (!p.tagIdList && prevMap[p.tagCode]) p.tagIdList = prevMap[p.tagCode];
        };
        measurePoints.forEach(carryOver);
        virtualPoints.forEach(carryOver);
        window.CALB_MES_MEASURE_POINTS = measurePoints;
        window.CALB_MES_VIRTUAL_POINTS = virtualPoints;
        window.CALB_MES_VIRTUAL_BINDING = virtualBinding;
        // 列：8 个固定列永远导出；额外列（rt.extraColumns 注入）按 rt.exportColumns 勾选
        const extras = Array.isArray(rt.extraColumns) ? rt.extraColumns : [];
        const mergedFull = COLUMNS_NORMAL_FULL.concat(extras.map(c => ({
            key: String(c.key),
            name: String(c.name || c.key),
            default: c.selected !== false,
        })));
        const selected = applyColumnSelection(rt.exportColumns, extras);
        window.CALB_MES_COLUMNS = {
            normal: selected,
            virtual: COLUMNS_VIRTUAL,
            normalAll: mergedFull,
            fixed: COLUMNS_NORMAL_FULL,
            extra: extras,
        };
        // 解析规则：start/len（默认 5/4，即第 6~9 位）
        const rule = rt.parseRule || {};
        window.CALB_MES_PARSE_RULE = {
            start: Number(rule.start) >= 0 ? Number(rule.start) : 5,
            len: Number(rule.len) > 0 ? Number(rule.len) : 4,
        };
        window.CALB_MES_EXPORT_MODE = exportMode;

        // ========== 时间区间查询配置 ==========
        const timeRange = rt.timeRange || {};
        window.CALB_MES_TIME_RANGE = {
            enabled: !!timeRange.enabled,
            from: timeRange.from || null,
            to: timeRange.to || null,
            fromFormatted: timeRange.fromFormatted || '',
            toFormatted: timeRange.toFormatted || '',
        };
        window.CALB_MES_SLICE_UNIT = rt.sliceUnit || CFG.DEFAULT_SLICE_UNIT;
        // 当前查询模式：1=仅包码，2=仅时间区间，3=包码+时间区间
        window.CALB_MES_QUERY_MODE = rt.queryMode || 1;
        // 配置模式：config=导入配置表，manual=手动输入采集编码
        window.CALB_MES_INPUT_MODE = rt.inputMode || 'config';
        // 是否为手动输入编码模式（无需型号/虚拟码处理）
        window.CALB_MES_IS_MANUAL = !!rt.isManual;

        window.__CALB_MES_RUNTIME_READY__ = true;
        try { window.dispatchEvent(new Event('calb-mes-runtime-ready')); } catch(e) {}
    }

    window.CALB_MES_RUNTIME = { ready, buildPoints };

    fetchApiConfig((apiCfg) => {
        if (apiCfg && Object.keys(apiCfg).length) {
            CFG._setApiConfig({
                // baseUrl 始终自动从当前页面地址推导，不接受存储配置覆盖
                measurePath: apiCfg.measurePath,
                virtualPath: apiCfg.virtualPath,
                tagIdPath: apiCfg.tagIdPath,
                forceSerial: !!apiCfg.forceSerial,
            });
        }
        ready();
    });
})();
