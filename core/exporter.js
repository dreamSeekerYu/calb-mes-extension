/* ================================================================
 * core/exporter.js — CSV 导出层（v2）
 * 变更：
 *   1. 移除 includeType / prioritiesCodeList 过滤（配置外置，按选项卡选择）
 *   2. writeRawData 补齐双引号转义（v1 BUG：原数据转义不一致）
 *   3. 文件名通过 buildFileName 构造，支持 merge / split 两种规则
 *   4. Cpk 收集与原 v1 一致；虚拟码清单去重导出
 *   5. 导出时使用的 COLUMNS/VIRTUAL_POINTS 均从运行时配置读取
 * ================================================================ */
(function () {
    'use strict';
    const { sleep, formatDate, triggerXlsxDownload, buildFileName, emitConfigUpdate, stats, CONFIG } = window.CALB_MES_UTILS;
    const API = window.CALB_MES_API;
    const CPK = window.CALB_MES_CPK;

    function filterVirtual(array = []) {
        if (!Array.isArray(array) || !array.length) return { filterResKey: [], filterResvalue: [] };
        const obj = {};
        array.forEach(item => {
            if (item && item.moduelCode && !(item.moduelCode in obj)) obj[item.moduelCode] = item;
        });
        return { filterResKey: Object.keys(obj), filterResvalue: Object.values(obj) };
    }

    function writeRawData(data, columnsConfig, opt) {
        const header = columnsConfig.map(col => col.title || col.name);
        const keys = columnsConfig.map(col => col.key);
        const rows = data.map(row => keys.map(k => (row[k] == null ? '' : row[k])));
        // 原始接口返回数据：文件名统一加「_源数据」标识，与预处理后文件区分
        const fileName = buildFileName(opt, 'raw', opt.exportMode);
        triggerXlsxDownload(fileName, columnsConfig, [header, ...rows], opt.name || '源数据');
        console.log(`%c[${opt.fileNameId}-${opt.name}] 源数据导出成功，${data.length} 行 → ${fileName}`, 'color:red');
    }

    function writeCsv(tableData, columnsConfig, opt) {
        const data = tableData || [];
        if (!data.length) {
            console.log(`%c[${opt.fileNameId}-${opt.name}] 查询结果为空，跳过导出`, 'color:#9ca3af');
            if (CPK && opt && opt.type === 'CPK_XBar') CPK.collectEmpty(opt);
            return;
        }

        // Cpk 测点分支
        if (CPK && typeof CPK.collect === 'function' && opt && opt.type === 'CPK_XBar') {
            const result = CPK.collect(opt, data);
            if (!result) {
                // CPK 未生效（关闭/异常）时，按原始数据单份导出
                writeRawData(data, columnsConfig, opt);
                return;
            }
            const removed = (result.removedByResult || 0) + (result.removedByDedup || 0);
            if (removed > 0) {
                // 有删减 → 双份：先导出「源数据」，再导出「预处理后」
                writeRawData(data, columnsConfig, opt);
                console.log(`%c[${opt.fileNameId}-${opt.name}] 预处理有删减（剔NG ${result.removedByResult} / 去重 ${result.removedByDedup}），双份导出（源数据 + 预处理后）`, 'color:#f59e0b');
            } else {
                console.log(`%c[${opt.fileNameId}-${opt.name}] 预处理无删减，仅导出预处理文件（无需源数据副本）`, 'color:#10b981');
            }
            // 预处理后明细：文件名加「_预处理后」标识；单份/双份均导出此份（单份时无 _源数据，只有正式结果）
            CPK.exportCleaned(result, opt, columnsConfig, buildFileName(opt, removed > 0 ? 'cleaned' : '', opt.exportMode));
            return;
        }

        // 非 Cpk 测点：直接导出源数据（单份）
        writeRawData(data, columnsConfig, opt);
    }

    // 前置声明
    let fetchAndExport;

    async function exportCSV(tableData, opt) {
        const data = tableData || [];
        const VIRTUAL_POINTS = window.CALB_MES_VIRTUAL_POINTS;
        const { normal: NORMAL_COLS, virtual: VIRTUAL_COLS } = window.CALB_MES_COLUMNS;

        // 虚拟码绑定：fileNameId='0'
        if (String(opt.fileNameId) === '0') {
            const { filterResKey, filterResvalue } = filterVirtual(data);
            // 导出虚拟码清单（xlsx）
            const vHeader = VIRTUAL_COLS.map(c => c.title || c.name);
            const vRows = filterResvalue.map(row => VIRTUAL_COLS.map(c => (row[c.key] == null ? '' : row[c.key])));
            triggerXlsxDownload(
                buildFileName({fileNameId:'0',name:'虚拟码清单'}, false, opt.exportMode),
                VIRTUAL_COLS,
                [vHeader, ...vRows],
                '虚拟码清单'
            );
            console.log(`%c虚拟码去重完成：${filterResKey.length} 条`, 'color:red');
            stats.virtualCount++;

            if (!filterResKey.length) {
                console.warn('⚠️ 未获取到唯一虚拟码，跳过虚拟测点');
                return { filterResKey: [], needVirtualQuery: false };
            }
            // 不再在此处主动发起虚拟测点查询；由调用方（runner.js）根据返回的 filterResKey
            // 自行循环 VIRTUAL_POINTS 并传入 taskAllocator，确保虚拟测点每个请求都在弹窗里占一格
            return { filterResKey, needVirtualQuery: true };
        }

        // v5.5.1：所有文件合并导出（fileNameId='merge-all'）—— 列集合 = NORMAL_COLS + 溯源两列，
        // 并打 __mergeAll 标记让 content 侧在 XLSX 超限时触发 SVG 兜底。
        if (String(opt.fileNameId) === 'merge-all') {
            const { triggerSvgDownload } = window.CALB_MES_UTILS || {};
            const mergeCols = NORMAL_COLS.concat([
                { key: '_来源文件', name: '来源文件', title: '来源文件' },
                { key: '_采集项编码', name: '采集项编码', title: '采集项编码' },
            ]);
            const header = mergeCols.map(col => col.title || col.name);
            const keys = mergeCols.map(col => col.key);
            const rows = (data || []).map(row => keys.map(k => (row[k] == null ? '' : row[k])));
            const fileName = opt.fileName || '全量合并数据';
            // 派发带 __mergeAll 标记的导出事件，content 侧会在失败时触发 SVG 兜底回传
            try {
                window.dispatchEvent(new CustomEvent('calb-mes-xlsx-export', {
                    detail: {
                        fileName: String(fileName) + '.xlsx',
                        __mergeAll: true,
                        __mergeAllFileName: fileName,
                        sheet: {
                            name: '数据',
                            columns: mergeCols,
                            rows: [header, ...rows],
                        },
                    },
                }));
                // 注册一次兜底监听器：隔离世界/Worker 都失败时回传此事件，触发 SVG 导出
                const onFallback = (e2) => {
                    const d2 = e2 && e2.detail;
                    if (d2 && d2.__token === ('merge-all-' + fileName)) {
                        window.removeEventListener('calb-mes-xlsx-fallback-svg', onFallback);
                        if (typeof triggerSvgDownload === 'function') {
                            triggerSvgDownload(fileName, mergeCols, [header, ...rows]);
                        }
                    }
                };
                window.addEventListener('calb-mes-xlsx-fallback-svg', onFallback);
                // 3 分钟后自动清理兜底监听，防止内存泄漏
                setTimeout(() => {
                    try { window.removeEventListener('calb-mes-xlsx-fallback-svg', onFallback); } catch (_) {}
                }, 180000);
            } catch (e) {
                console.error('[CALB MES] 派发合并 xlsx 导出事件失败：', e);
                if (typeof triggerSvgDownload === 'function') {
                    triggerSvgDownload(fileName, mergeCols, [header, ...rows]);
                }
            }
            stats.normalCount++;
            return { needVirtualQuery: false };
        }

        // 常规量测
        writeCsv(data, NORMAL_COLS, opt);
        stats.normalCount++;
        return { needVirtualQuery: false };
    }

    /**
     * ID 回填：把本次查询到的采集编码 ID 写回运行时配置，并通过事件通知 content 侧持久化到 history
     */
    function applyTagIdUpdates(updates) {
        if (!updates || !updates.length) return;
        const rt = window.__CALB_MES_RUNTIME_CONFIG__;
        if (!rt) return;
        const map = {};
        updates.forEach(u => { if (u.newId) map[u.tagCode] = u.newId; });
        rt.models.forEach(m => {
            m.groups.forEach(g => {
                g.codes.forEach(c => { if (map[c.code]) c.id = map[c.code]; });
            });
        });
        emitConfigUpdate(updates);
    }

    window.CALB_MES_EXPORTER = {
        filterVirtual, writeCsv, writeRawData, exportCSV, applyTagIdUpdates,
        setFetchAndExport: fn => { fetchAndExport = fn; },
    };
})();
