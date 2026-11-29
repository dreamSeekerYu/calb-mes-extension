/* ================================================================
 * plugins/material-trace/core/columns.js — 客供条码追溯 导出列
 *
 * 列顺序与中文表头严格按照用户提供的 Excel 第一行：
 *   A 产品条码        = parentMaterialLotCode
 *   B 产品物料编码     = parentMaterialCode
 *   C 产品物料描述     = parentMaterialName
 *   D 原材料条码       = materialLotCode
 *   E 原材料编码       = materialCode
 *   F 客供件条码       = kMaterialLotCode   （注意：用户Excel表头写"原材料编码"在G列，
 *                                              但结合JSON返回字段，F列应为客供件条码）
 *   G 客供件编码       = kMaterialCode
 *   H 客供件描述       = kMaterialName
 *   I 原材料描述       = materialName
 *   J 操作人          = employeeName
 *   K 记录时间        = lastUpdateDate
 *
 * 与用户提供的 JSON 返回逐字段对齐，不自动推断列，保证导出 Excel 与样例格式一致。
 * ================================================================ */
(function () {
    'use strict';

    function raw(v) { return (v === null || v === undefined) ? '' : v; }

    // 唯一导出模式（全部数据一份，与用户需求一致）
    const ALL_COLUMNS = [
        {
            key: 'parentMaterialLotCode',
            title: '产品条码',
            aliases: ['parentmateriallotcode', 'PARENTMATERIALLOTCODE', 'productCode', 'productLotCode'],
            width: 34,
            formatter: raw,
        },
        {
            key: 'parentMaterialCode',
            title: '产品物料编码',
            aliases: ['parentmaterialcode', 'PARENTMATERIALCODE', 'productMaterialCode'],
            width: 20,
            formatter: raw,
        },
        {
            key: 'parentMaterialName',
            title: '产品物料描述',
            aliases: ['parentmaterialname', 'PARENTMATERIALNAME', 'productMaterialName'],
            width: 40,
            formatter: raw,
        },
        {
            key: 'materialLotCode',
            title: '原材料条码',
            aliases: ['materiallotcode', 'MATERIALLOTCODE'],
            width: 36,
            formatter: raw,
        },
        {
            key: 'materialCode',
            title: '原材料编码',
            aliases: ['materialcode', 'MATERIALCODE'],
            width: 20,
            formatter: raw,
        },
        {
            key: 'kMaterialLotCode',
            title: '客供件条码',
            aliases: ['kmateriallotcode', 'KMATERIALLOTCODE', 'kMatLotCode'],
            width: 36,
            formatter: raw,
        },
        {
            key: 'kMaterialCode',
            title: '客供件编码',
            aliases: ['kmaterialcode', 'KMATERIALCODE', 'kMatCode'],
            width: 20,
            formatter: raw,
        },
        {
            key: 'kMaterialName',
            title: '客供件描述',
            aliases: ['kmaterialname', 'KMATERIALNAME', 'kMatName'],
            width: 40,
            formatter: raw,
        },
        {
            key: 'materialName',
            title: '原材料描述',
            aliases: ['materialname', 'MATERIALNAME'],
            width: 40,
            formatter: raw,
        },
        {
            key: 'employeeName',
            title: '操作人',
            aliases: ['employeename', 'EMPLOYEENAME', 'operator', 'operatorName'],
            width: 14,
            formatter: raw,
        },
        {
            key: 'lastUpdateDate',
            title: '记录时间',
            aliases: ['lastupdatedate', 'LASTUPDATEDATE', 'updateTime', 'lastUpdate'],
            width: 22,
            formatter: raw,
        },
    ];

    const columns = {
        default: ALL_COLUMNS,
        all: ALL_COLUMNS,
    };

    function getColumns(modeName) {
        const cols = columns[modeName] || columns.default;
        if (Array.isArray(cols) && cols.length) {
            return cols.map(function (c) {
                return Object.assign({}, c, {
                    aliases: Array.isArray(c.aliases) ? c.aliases.slice() : [],
                });
            });
        }
        return null;
    }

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

    function buildTableByColumns(rows, modeName) {
        const cols = getColumns(modeName);
        if (!cols) return null;
        const header = cols.map(function (c) { return c.title; });
        const body = (rows || []).map(function (r) {
            return cols.map(function (c) { return pickValue(r, c); });
        });
        return {
            header: header,
            body: body,
            cols: cols.map(function (c) {
                return { key: c.key, title: c.title, name: c.title, width: c.width };
            }),
        };
    }

    window.CALB_MES_TRACE_COLUMNS = {
        columns: columns,
        getColumns: getColumns,
        pickValue: pickValue,
        buildTableByColumns: buildTableByColumns,
    };
})();
