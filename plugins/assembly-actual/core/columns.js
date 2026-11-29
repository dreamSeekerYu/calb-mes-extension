/* ================================================================
 * plugins/assembly-actual/core/columns.js — 装配实际 导出示列配置
 *
 * 设计原则（可拓展性）：
 *   · 列配置集中在唯一一处维护（本文件），后续新增/调整字段只改这里；
 *   · 每个导出模式（modeName）对应一份列定义 columns[modeName]；
 *     - 未显式配置的模式会 fallback 到 'default'（自动推断全部列）；
 *   · 每一列支持字段名别名（aliases），兼容后端字段大小写/下划线命名差异；
 *   · 列顺序即导出顺序，title 为最终中文表头，width 为 xlsx 列宽（可选）；
 *   · 新增导出模式只需在 modeMap 加一项、在 columns 加一份列定义即可，
 *     不必改动 runner.js 主流程或其他模块；
 *
 * 列分组（二次联查 full/relation 模式）：
 *   · 默认列（8 列，精简模式下导出）：条码 / 装配时间 / 原材料条码 / 物料编码 /
 *     物料名称 / 装配数量 / 强制装配 / 替代装配
 *   · 拓展列（其余列，精简模式下隐藏；非精简模式下按"备用配置页勾选/面板勾选"
 *     决定是否导出，默认不勾选（即"非精简但全不勾选"时仍只导默认 8 列））
 * ================================================================ */
(function () {
    'use strict';

    /**
     * 列配置项格式：
     * {
     *   key:      'materialLotCode',           // 主字段名（写入 Excel data key）
     *   title:    '产品条码',                   // 中文表头
     *   aliases:  ['materiallotcode', 'MATERIALLOTCODE', 'material_Lot_Code'], // 兼容别名
     *   width:    28,                          // 可选：列宽
     *   group:    'default' | 'extra',         // default=精简默认列 / extra=拓展列
     *   defaultSelected: true/false,           // 拓展列在"非精简模式"下的默认勾选（默认 false，需用户手动勾选才导出）
     *   formatter(v, row) { return v; }        // 可选：值格式化
     * }
     */
    // Y/N 标识 → 中文「是/否」（用于强制装配/替代装配）
    function yesNo(v) {
        if (v === null || v === undefined || v === '') return '';
        if (v === true) return '是';
        if (v === false) return '否';
        const s = String(v).trim().toUpperCase();
        if (s === 'Y' || s === 'YES' || s === 'TRUE' || s === '1') return '是';
        if (s === 'N' || s === 'NO' || s === 'FALSE' || s === '0') return '否';
        return String(v);
    }

    // 空值安全取值（保留 0 / false 等合法值，仅 null/undefined 记空）
    function raw(v) { return v === null || v === undefined ? '' : v; }

    /**
     * 二层联查导出列（19 列）
     * 与 MES 系统「装配实际」导出模板逐列表头、顺序完全一致。
     *
     * 字段来源分两类：
     *   ① 二阶段联查接口 /report/product/assembly/performance/dl/query/ui 直接返回；
     *   ② 接口不返回、需由一阶段结果按 eoId 关联回填：
     *      · 条码     ← 一阶段 materialLotCode（电池包条码）
     *      runner.js 在二阶段结果行上注入 parentBarcode 字段。
     *
     * 列分组：group='default' → 默认列（表头精简开启时导出）；
     *         group='extra'   → 拓展列（精简关闭且勾选后才导出，默认不勾选）。
     */
    const STAGE2_COLUMNS = [
        // -------- 默认 8 列 --------
        {
            key: 'parentBarcode', title: '条码', group: 'default',
            aliases: ['barcode', 'parentBarcode', 'materialLotCode_parent'],
            width: 32, formatter: raw,
        },
        {
            key: 'eventTime', title: '装配时间', group: 'default',
            aliases: ['eventtime', 'EVENTTIME', 'assembleTime', 'assemblyTime'],
            width: 24, formatter: raw,
        },
        {
            key: 'materialLotCode', title: '原材料条码', group: 'default',
            aliases: ['materiallotcode', 'MATERIALLOTCODE', 'materialLot_Code'],
            width: 36, formatter: raw,
        },
        {
            key: 'materialCode', title: '物料编码', group: 'default',
            aliases: ['materialcode', 'MATERIALCODE', 'matCode'],
            width: 20, formatter: raw,
        },
        {
            key: 'materialName', title: '物料名称', group: 'default',
            aliases: ['materialname', 'MATERIALNAME', 'matName'],
            width: 40, formatter: raw,
        },
        {
            key: 'assembleQty', title: '装配数量', group: 'default',
            aliases: ['assembleqty', 'ASSEMBLEQTY', 'qty', 'quantity'],
            width: 12, formatter: raw,
        },
        {
            key: 'assembleExcessFlag', title: '强制装配', group: 'default',
            aliases: ['assembleexcessflag', 'ASSEMBLEEXCESSFLAG'],
            width: 12, formatter: yesNo,
        },
        {
            key: 'substituteFlag', title: '替代装配', group: 'default',
            aliases: ['substituteflag', 'SUBSTITUTEFLAG'],
            width: 12, formatter: yesNo,
        },
        // -------- 拓展列 --------
        {
            key: 'parentEoNum', title: '执行作业', group: 'extra', defaultSelected: false,
            aliases: ['eoNum', 'parentEoNum', 'workOrderNum'],
            width: 20, formatter: raw,
        },
        {
            key: 'operationName', title: '工艺', group: 'extra', defaultSelected: false,
            aliases: ['operationname', 'OPERATIONNAME'],
            width: 14, formatter: raw,
        },
        {
            key: 'operationDes', title: '工艺描述', group: 'extra', defaultSelected: false,
            aliases: ['operationdes', 'OPERATIONDES'],
            width: 26, formatter: raw,
        },
        {
            key: 'workcellName', title: '工作单元', group: 'extra', defaultSelected: false,
            aliases: ['workcellname', 'WORKCELLNAME', 'workcellCode'],
            width: 30, formatter: raw,
        },
        {
            key: 'equipNum', title: '设备编码', group: 'extra', defaultSelected: false,
            aliases: ['equipnum', 'EQUIPNUM', 'equipmentCode'],
            width: 30, formatter: raw,
        },
        {
            key: 'slurryStatus', title: '浆料当前状态', group: 'extra', defaultSelected: false,
            aliases: ['slurrystatus', 'SLURRYSTATUS'],
            width: 16, formatter: raw,
        },
        {
            key: 'slurrySelected', title: '浆料选中状态', group: 'extra', defaultSelected: false,
            aliases: ['slurryselected', 'SLURRYSELECTED'],
            width: 16, formatter: raw,
        },
        {
            key: 'eventId', title: '事件ID', group: 'extra', defaultSelected: false,
            aliases: ['eventid', 'EVENTID'],
            width: 22, formatter: raw,
        },
        {
            key: 'description', title: '事件类型', group: 'extra', defaultSelected: false,
            aliases: ['description', 'DESCRIPTION', 'eventType'],
            width: 24, formatter: raw,
        },
        {
            key: 'requestDesc', title: '请求类型', group: 'extra', defaultSelected: false,
            aliases: ['requestdesc', 'REQUESTDESC'],
            width: 26, formatter: raw,
        },
        {
            key: 'userName', title: '操作人', group: 'extra', defaultSelected: false,
            aliases: ['username', 'USERNAME', 'user'],
            width: 14, formatter: raw,
        },
    ];

    const columns = {
        // 默认（模式未配置时）：自动推断全部列，保持向后兼容
        default: null,

        // ---------- 模式1：只导物料名称(电池包号) ----------
        // 严格按需求三列：产品条码/物料名称/物料编码；其余字段全部不导出。
        nameOnly: [
            {
                key: 'materialLotCode',
                title: '产品条码',
                group: 'default',
                aliases: ['materiallotcode', 'MATERIALLOTCODE', 'materialLot_Code', 'barcode'],
                width: 32,
            },
            {
                key: 'materialName',
                title: '物料名称',
                group: 'default',
                aliases: ['materialname', 'MATERIALNAME', 'matName'],
                width: 36,
            },
            {
                key: 'materialCode',
                title: '物料编码',
                group: 'default',
                aliases: ['materialcode', 'MATERIALCODE', 'matCode'],
                width: 24,
            },
        ],

        // ---------- 模式2：全量数据（二层联查 19 列模板）----------
        full: STAGE2_COLUMNS,

        // ---------- 模式3：对应关系（同 19 列模板，仅保留命中的原材料条码行）----------
        relation: STAGE2_COLUMNS,
    };

    /**
     * 根据模式名取【原始全量】列配置（不分精简/非精简，给配置页展示用）
     * @param {string} modeName  模式名：nameOnly/full/relation/...
     * @returns {Array|null}  列配置数组；null 表示调用方应回退到自动推断
     */
    function getColumns(modeName) {
        const cols = columns[modeName];
        if (Array.isArray(cols) && cols.length) {
            return cols.map(c => Object.assign({}, c, {
                aliases: Array.isArray(c.aliases) ? c.aliases.slice() : [],
            }));
        }
        return null;
    }

    /**
     * 按「表头精简 + 拓展列勾选」过滤列，得到真正要导出的列。
     * @param {string}  modeName      模式名
     * @param {Object}  [opts]
     * @param {boolean} [opts.compact=true]       是否精简表头（默认 true：只导出默认列）
     * @param {Object}  [opts.extraState={}]      { key: true/false } 拓展列勾选；未设置的键取 defaultSelected
     * @returns {Array|null}  最终导出列数组
     */
    function getEffectiveColumns(modeName, opts) {
        const all = getColumns(modeName);
        if (!all) return null;
        const opt = opts || {};
        const compact = opt.compact !== false; // 默认 true
        const extraState = opt.extraState || {};
        return all.filter(c => {
            if (c.group !== 'extra') return true; // 默认列始终保留
            if (compact) return false;            // 精简模式：拓展列全部隐藏
            // 非精简：拓展列按勾选判定（未设置取 defaultSelected，默认 false=不勾选）
            const v = extraState[c.key];
            if (v === true) return true;
            if (v === false) return false;
            return c.defaultSelected === true;
        });
    }

    /**
     * 在一行返回数据中根据列定义取值（处理别名）
     */
    function pickValue(row, colDef) {
        if (!row || typeof row !== 'object') return '';
        if (row[colDef.key] !== undefined && row[colDef.key] !== null) {
            return colDef.formatter ? colDef.formatter(row[colDef.key], row) : row[colDef.key];
        }
        const aliases = colDef.aliases || [];
        for (let i = 0; i < aliases.length; i++) {
            const a = aliases[i];
            if (row[a] !== undefined && row[a] !== null) {
                return colDef.formatter ? colDef.formatter(row[a], row) : row[a];
            }
        }
        return '';
    }

    /**
     * 按列配置把 rows 转成 [header, ...body] 二维数组
     * @param {Array}   rows     数据行
     * @param {string}  modeName 导出模式名
     * @param {Object}  [opts]   传给 getEffectiveColumns：compact/extraState
     * @returns {{header: string[], body: Array<Array>, cols: Array}}
     */
    function buildTableByColumns(rows, modeName, opts) {
        const cols = getEffectiveColumns(modeName, opts);
        if (!cols) return null;
        const header = cols.map(c => c.title);
        const body = (rows || []).map(r => cols.map(c => pickValue(r, c)));
        return {
            header,
            body,
            cols: cols.map(c => ({
                key: c.key,
                title: c.title,
                name: c.title,
                width: c.width,
            })),
        };
    }

    /**
     * 取某模式下「拓展列」元信息（供备用配置页展示）
     * @returns {Array<{key,title,defaultSelected}>}
     */
    function getExtraColumnsMeta(modeName) {
        const all = getColumns(modeName) || [];
        return all.filter(c => c.group === 'extra').map(c => ({
            key: c.key,
            title: c.title,
            name: c.title,
            defaultSelected: !!c.defaultSelected,
        }));
    }

    /**
     * 取某模式下「默认列」key 集合（给面板/状态判断用）
     */
    function getDefaultKeys(modeName) {
        const all = getColumns(modeName) || [];
        return all.filter(c => c.group !== 'extra').map(c => c.key);
    }

    window.CALB_MES_ASSEMBLY_COLUMNS = {
        columns,
        getColumns,
        getEffectiveColumns,
        getExtraColumnsMeta,
        getDefaultKeys,
        pickValue,
        buildTableByColumns,
    };
})();
