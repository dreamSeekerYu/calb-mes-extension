/* ================================================================
 * core/api.js — 接口请求层（v2）
 * 变更：
 *   1. API 地址从 CONFIG.BASE_URL + 各 PATH 拼接（可在备用配置页自定义）
 *   2. 量测 / 虚拟绑定接口沿用 v1
 *   3. 新增 queryTagIdChain：采集编码 ID **严格链式串行**查询，不并发
 * ================================================================ */
(function () {
    'use strict';
    const { sleep, stats, CONFIG, emitProgress } = window.CALB_MES_UTILS;

    const API = {
        get MEASURE_QUERY() { return CONFIG.BASE_URL + CONFIG.MEASURE_PATH; },
        get VIRTUAL_BINDING_QUERY() { return CONFIG.BASE_URL + CONFIG.VIRTUAL_PATH; },
        get TAG_ID_QUERY() { return CONFIG.BASE_URL + CONFIG.TAG_ID_PATH; },
    };

    function headers() {
        return {
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
            'accept': 'application/json, text/javascript, */*; q=0.01',
            'X-CSRF-TOKEN': CONFIG.X_CSRF_TOKEN,
        };
    }

    async function request(url, body, opt, retryCount = 0) {
        // v4.1.8 修复：加 AbortController 超时 + 重试时对外通知（UI 变橙色"重试中"）+
        // 失败时真实抛出错误，外层不得吞错。之前外层 catch { return [] } 把超时装成"成功0行"，
        // 导致熔断失效、所有格串行跑满 4 次重试、并发池被占满、UI 显示全部黄格卡死。
        //
        // v5.2.4 新增：发请求前先向调度闸门"登记端点"——由 runner 注入的
        // __CALB_MES_ENDPOINT_GATE__ 负责：端点级并发上限、启动错峰、失败熔断。
        // api.js 自身不感知调度策略，只在 fetch 前后调用 acquire/release，保持解耦。
        // 装配实际的 assembly-api 走同一套 request 入口，也自动接入保护。
        const gate = window.__CALB_MES_ENDPOINT_GATE__;
        let epKey = null;
        if (gate && typeof gate.acquire === 'function') {
            epKey = (typeof gate.keyOf === 'function') ? gate.keyOf(url) : url;
            await gate.acquire(epKey);
        }
        const timeoutMs = (CONFIG && CONFIG.REQUEST_TIMEOUT_MS) || 45000;
        const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
        let success = false;
        try {
            const fetchOpts = {
                method: 'POST', headers: headers(), body, credentials: 'include',
            };
            if (ctrl) fetchOpts.signal = ctrl.signal;
            const resp = await fetch(url, fetchOpts);
            if (!resp.ok) {
                // 4xx（除 408 超时 / 429 限流）属"请求本身有问题"（地址/路径写错、无权限、参数非法），
                // 重试无意义——只会白等 2s+4s+8s 并让格子长时间发黄。挂 status 供下方 catch 判定为致命错误。
                const e = new Error(resp.status === 404
                    ? `HTTP 404（接口地址或路径不存在，请检查接口地址配置）：${url}`
                    : `HTTP ${resp.status}：${url}`);
                e.status = resp.status;
                throw e;
            }
            const text = await resp.text();
            let json;
            try { json = JSON.parse(text); }
            catch (e) { throw new Error(`返回非 JSON（可能登录过期/接口地址错误）：${text.slice(0, 120)}`); }
            success = true;
            return json;
        } catch (err) {
            // AbortController 触发的超时：统一抛成 TimeoutError 便于上层识别
            if (err && err.name === 'AbortError') {
                err = new Error(`请求超时（>${timeoutMs/1000}s 无响应）`);
                err.isTimeout = true;
            }
            // 致命错误（4xx 且非 408/429）：不重试，直接抛出，避免无意义等待与格子长时间发黄
            if (err && err.status && err.status >= 400 && err.status < 500
                && err.status !== 408 && err.status !== 429) {
                console.error(`[${opt && opt.fileName || 'API'}] 致命错误（HTTP ${err.status}），不重试：${err.message}`);
                throw err;
            }
            if (retryCount < CONFIG.MAX_RETRY) {
                // v5.2.4：指数退避 + 随机抖动（±25%），避免多个失败请求在同一毫秒同时重试
                // 造成"重试雪崩"（3 个请求同毫秒同时发、同毫秒再超时）。
                const base = CONFIG.RETRY_BASE_INTERVAL * Math.pow(2, retryCount);
                const jitter = Math.floor(base * 0.25 * (Math.random() * 2 - 1)); // -25% ~ +25%
                const delay = Math.max(200, base + jitter);
                const nextRetry = retryCount + 1;
                const retryMsg = `${err.message}，${(delay/1000).toFixed(1)}s 后第${nextRetry}次重试（共${CONFIG.MAX_RETRY}次）`;
                console.warn(`[${opt && opt.fileName || 'API'}] 请求失败：${retryMsg}`);
                // 对外通知重试（runner 通过 onRetry 回调设置 TASKOP.retry，格子变橙色）
                if (opt && typeof opt.onRetry === 'function') {
                    try { opt.onRetry({ attempt: nextRetry, max: CONFIG.MAX_RETRY, reason: err.message, delayMs: delay }); } catch (_) {}
                }
                // v5.2.4：失败重试前先把当前端点令牌释放回去（让其他端点/其他任务有机会跑），
                // sleep 完后下一轮递归再重新 acquire——避免"重试时一直占着端点槽位，把别的请求堵死"。
                if (gate && epKey && typeof gate.release === 'function') {
                    try { gate.release(epKey, false); } catch (_) {}
                    epKey = null;  // 标记已释放，finally 不会重复 release
                }
                await sleep(delay);
                return request(url, body, opt, nextRetry);
            }
            console.error(`[${opt && opt.fileName || 'API'}] 重试耗尽：${err.message}`);
            // 不再这里自增 stats.failedTasks——交给 runner 在 catch 里统一统计，
            // 避免和 queryMeasure 外层吞错组合出"失败数被双算"或"吞错后仍计失败"的错位
            throw err;
        } finally {
            if (timer) clearTimeout(timer);
            // 成功路径 + 重试耗尽最终失败路径：在这里 release 端点槽位
            // （重试路径的中途 release 在上面 catch 分支里已处理，epKey 已置 null）
            if (gate && epKey && typeof gate.release === 'function') {
                try { gate.release(epKey, success); } catch (_) {}
            }
        }
    }

    /** 量测数据查询（分片串行）—— 常规测点传电池包码，虚拟测点传虚拟码，接口参数一致；支持时间区间查询
     * v4.1.8 关键修复：不再 catch { return [] } 吞错；超时/网络/HTTP 错误必须真实冒泡到 runner，
     * 否则 runner 的"失败即熔断后续格"永不触发，导致所有格串行跑满重试、并发池被占死。
     */
    async function queryMeasure(opt, codeStr, timeSlice, retryCount = 0) {
        // tagIdList 兜底：优先用测点自身回填值；若为空（例如测点对象被重装过），
        // 用运行时公布的 ID 映射表按测点自带采集编码重新拼一次，确保请求一定带上 ID。
        let tagIdList = opt.tagIdList || '';
        if (!tagIdList && opt.codes && opt.codes.length && window.CALB_MES_TAG_ID_MAP) {
            const m = window.CALB_MES_TAG_ID_MAP;
            tagIdList = opt.codes.map(c => m[c.code]).filter(v => v != null && v !== '').join(',');
        }
        const { formatDateTime } = window.CALB_MES_UTILS;
        const params = {
            queryMode: 1,
            tagCode: opt.tagCode,
            tagIdList: tagIdList,
            isExport: true,
            page: 1,
            pagesize: CONFIG.QUERY_PAGE_SIZE,
        };
        // 仅当 codeStr 非空时才传 materialLotCode（模式 ② 不传）
        if (codeStr && codeStr.trim()) {
            params.materialLotCode = codeStr;
        }
        // 传时间区间参数
        if (timeSlice && timeSlice.from && timeSlice.to) {
            params.recordDateFrom = formatDateTime(timeSlice.from);
            params.recordDateTo = formatDateTime(timeSlice.to);
        }
        const body = new URLSearchParams(params);
        const json = await request(API.MEASURE_QUERY, body, opt, 0);
        const rows = (json && (json.rows || json.data || json.list)) || [];
        const codeCount = codeStr ? codeStr.split(',').filter(Boolean).length : 0;
        const idCount = tagIdList ? tagIdList.split(',').filter(Boolean).length : 0;
        const timeInfo = timeSlice ? ` [${params.recordDateFrom} ~ ${params.recordDateTo}]` : '';
        
        // 从返回结果中自动提取【采集项名称】更新测点文件名，仅在以下场景生效：
        // 仅手动输入编码模式（初始name是采集编码本身）：使用接口返回的真实采集项名称
        // 导入配置表模式：始终保留配置表中定义的分组名称，不被接口返回值覆盖
        if (!codeStr && rows.length > 0 && opt && opt.codes && opt.codes.length === 1) {
            // 判断是否为手动输入模式：点的初始名称等于采集编码（说明未从配置表传入自定义名称）
            const isManualInputMode = (!opt.name || opt.name === opt.codes[0].code);
            if (isManualInputMode) {
                for (const row of rows) {
                    const desc = row && (row.tagDescription || row['采集项名称'] || row.TAGDESCRIPTION);
                    if (desc && String(desc).trim()) {
                        opt.fileName = String(desc).trim();
                        opt.name = opt.fileName;
                        break;
                    }
                }
            }
        }
        
        // opt.fileName 在 fetchAndExport 里是请求返回之后才赋值的，首次请求时可能是 undefined；
        // 这里统一用 name || fileName 兜底，避免日志出现 "8-undefined"
        const pName = opt.name || opt.fileName || '未命名';
        console.log(`%c[${opt.fileNameId}-${pName}] ${opt.virtual?'虚拟码':'包码'}${codeCount}条${timeInfo} / 采集编码${idCount}个ID${tagIdList?'(已携带 tagIdList: ' + tagIdList.slice(0,60) + (tagIdList.length>60?'...':'') + ')':'(⚠️ 未携带 tagIdList)'} 查询成功，返回 ${rows.length} 行`,
            'color:green');
        return rows;
    }

    /** 虚拟码绑定查询（分片串行）
     * v4.1.8 同步修复：不再 catch { return [] } 吞错；真实失败必须冒泡。
     */
    async function queryVirtualBinding(opt, codeStr, retryCount = 0) {
        const body = new URLSearchParams({
            page: 1,
            pagesize: CONFIG.VIRTUAL_PAGE_SIZE,
            materialLevel: (window.CALB_MES_VIRTUAL_BINDING && window.CALB_MES_VIRTUAL_BINDING.materialLevel) || 'PACK',
            materialCode: codeStr,
        });
        const json = await request(API.VIRTUAL_BINDING_QUERY, body, opt, 0);
        const rows = (json && json.rows) || [];
        console.log(`%c[${opt.fileName || '虚拟绑定'}] ${codeStr.split(',').length} 条包码查询成功，返回 ${rows.length} 行`, 'color:green');
        return rows;
    }

    /**
     * 分片串行执行（量测/虚拟绑定共用）
     */
    async function processChunks(opt, chunks, fetcher, onProgress) {
        let all = [];
        const total = chunks.length;
        for (let i = 0; i < total; i++) {
            // v3.9.38：分片间隔移到下一次请求之前，避免 measureWrap release 后进入 reserved 空窗
            if (i > 0) await sleep(CONFIG.CHUNK_PAUSE_MS);
            const rows = await fetcher(opt, chunks[i].join(','));
            all = all.concat(rows);
            if (onProgress) onProgress(i+1, total);
        }
        return all;
    }

    /**
     * 采集编码 ID 查询 —— 严格链式串行（不可并发）
     * @param {string[]} tagCodes 采集编码列表
     * @param {Object} cache 已有的 {code: id} 缓存
     * @returns {{results:Object, updates:Array, added:number, changed:number, unchanged:number, failed:Array}}
     *   results: {code: id} 本次涉及到的编码的最新 id 映射
     *   updates: [{tagCode, oldId, newId, action}] 用于日志 / 回填配置
     */
    async function queryTagIdChain(tagCodes, cache) {
        const results = {};
        const updates = [];
        const failed = [];
        const log = [];
        let added = 0, changed = 0, unchanged = 0;
        const total = tagCodes.length;

        for (let i = 0; i < total; i++) {
            const code = tagCodes[i];
            // 缓存命中直接用
            if (cache && Object.prototype.hasOwnProperty.call(cache, code) && cache[code] != null && cache[code] !== '') {
                results[code] = cache[code];
                unchanged++;
            } else {
                try {
                    const body = new URLSearchParams({
                        page: 1,
                        pagesize: CONFIG.TAG_ID_PAGE_SIZE,
                        tagCode: code,
                    });
                    const json = await request(API.TAG_ID_QUERY, body, { fileName: 'ID查询-' + code }, 0);
                    const rows = (json && (json.rows || json.data || json.list || json.records)) || [];
                    // 取第一条匹配 tagCode 的 id；兼容多种字段命名（不同环境字段名不一）
                    let id = '';
                    for (const r of rows) {
                        const rCode = r.tagCode || r.code || r.tag_code || r.tagName || r.name;
                        const rId = r.tagId || r.id || r.tag_id || r.entityId || r.pkId || r.tagEntityId;
                        if (String(rCode) === code && rId != null && rId !== '') { id = String(rId); break; }
                    }
                    // 若接口查询无结果但 rows 存在且只有一条，也尝试取 id
                    if (!id && rows.length === 1) {
                        id = String(rows[0].tagId || rows[0].id || rows[0].tag_id || rows[0].entityId || rows[0].pkId || rows[0].tagEntityId || '');
                    }
                    const oldId = (cache && cache[code]) || '';
                    results[code] = id;
                    if (!oldId && id) {
                        added++;
                        updates.push({ tagCode: code, oldId: '', newId: id, action: '新增' });
                        log.push(`[ID] ${code} → ${id}（新增）`);
                    } else if (oldId && id && oldId !== id) {
                        changed++;
                        updates.push({ tagCode: code, oldId, newId: id, action: '变更' });
                        log.push(`[ID] ${code}：${oldId} → ${id}（变更）`);
                    } else {
                        unchanged++;
                    }
                    // 链式间隔
                    if (i < total - 1) await sleep(CONFIG.TAG_ID_CHAIN_INTERVAL);
                } catch (err) {
                    failed.push({ code, error: err.message });
                    updates.push({ tagCode: code, oldId: cache[code] || '', newId: '', action: '失败', msg: err.message });
                    log.push(`[ID] ${code} 查询失败：${err.message}`);
                }
            }
            // 进度
            if ((i+1) % 5 === 0 || i === total - 1) {
                emitProgress(Math.min(15, (i+1)/total*15), `采集编码 ID 链式查询 ${i+1}/${total}（新增${added} 变更${changed}）`,
                    log.length ? log[log.length-1] : '');
            }
        }
        return { results, updates, added, changed, unchanged, failed, log };
    }

    window.CALB_MES_API = { API, queryMeasure, queryVirtualBinding, processChunks, queryTagIdChain };
})();
