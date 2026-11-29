/* ================================================================
 * config/base.js — 基础配置
 * 接口地址优先读 chrome.storage.local 里用户自定义的（备用配置页设置）；
 * 否则使用内置默认值。
 * ================================================================ */
(function () {
    'use strict';

    function deriveBaseUrl() {
        try {
            const origin = window.location.origin;
            const pathname = window.location.pathname || '';
            // 按页面地址自动推导：如果当前页面在 /calb_mes 路径下，说明应用部署在此上下文
            if (pathname === '/calb_mes' || pathname.startsWith('/calb_mes/')) {
                return origin + '/calb_mes';
            }
            // 根路径部署或其他上下文，直接使用页面源地址
            return origin;
        } catch (e) {
            // 极端环境兜底，兼容原有默认值
            return 'http://10.79.4.133/calb_mes';
        }
    }

    const DEFAULTS = {
        get baseUrl() { return deriveBaseUrl(); },
        measurePath: '/report/product/data/query/ui',
        virtualPath: '/calb/ly/product/binding/relation/query',
        tagIdPath: '/report/data/record/tag/query',
        assemblyPath: '/report/product/assembly/performance/query/ui',
        assemblyDlPath: '/report/product/assembly/performance/dl/query/ui',
        // 装配实际「一次查询」单页返回条数：设为超大值，一次取回全部结果，避免分页漏数据
        assemblyPageSize: 1000000,
        // 装配实际「二次联查」(dl/query/ui) 独立并发上限（默认 6 路）
        assemblyDlMaxConcurrency: 6,
        // 装配实际「二次联查」累积分批导出阈值（默认 10 万行）；超过则在下一次请求前切片导出释放内存
        assemblyDlBatchRows: 100000,
    };

    // 在主世界里 chrome.storage 不能直接用，但可以通过 window 注入的同步值读，
    // 这里提供同步兜底；真正的自定义配置会被 runtime.js 覆盖。
    // 注意：baseUrl 始终自动从页面地址推导，不接受外部覆盖
    const externalCfg = window.__CALB_MES_API_CONFIG__ || {};
    delete externalCfg.baseUrl; // 强制忽略外部传入的baseUrl，始终自动推导
    const cfg = Object.assign({}, DEFAULTS, externalCfg);

    window.CALB_MES_CONFIG = {

        // ========== 接口配置 ==========
        get BASE_URL() { return deriveBaseUrl(); }, // 实时推导，始终跟随当前页面
        get MEASURE_PATH() { return cfg.measurePath; },
        get VIRTUAL_PATH() { return cfg.virtualPath; },
        get TAG_ID_PATH() { return cfg.tagIdPath; },
        get ASSEMBLY_PATH() { return cfg.assemblyPath; },
        get ASSEMBLY_DL_PATH() { return cfg.assemblyDlPath || '/report/product/assembly/performance/dl/query/ui'; },
        // 装配实际「一次查询」单页返回条数（默认 1000000，可通过备用配置页覆盖）
        get ASSEMBLY_PAGE_SIZE() { return cfg.assemblyPageSize || 1000000; },
        // 装配实际「二次联查」独立并发上限（默认 6）
        get ASSEMBLY_DL_MAX_CONCURRENCY() {
            const n = parseInt(cfg.assemblyDlMaxConcurrency, 10);
            return (n > 0) ? n : 6;
        },
        // 装配实际「二次联查」累积分批导出阈值（默认 10 万行），超过则在下一次请求前切片导出释放内存
        get ASSEMBLY_DL_BATCH_ROWS() {
            const n = parseInt(cfg.assemblyDlBatchRows, 10);
            return (n > 0) ? n : 100000;
        },

        // CSRF 令牌：自动从页面 meta 标签读取
        get X_CSRF_TOKEN() {
            const meta = document.querySelector('meta[name="_csrf"]');
            return meta ? meta.content : '';
        },

        // ========== 待查询电池包码 ==========
        get MATERIAL_LOT_CODES_RAW() {
            return window.__CALB_MES_PENDING_CODES__ || '';
        },

        // ========== 请求节奏 ==========
        // 采集项查询分片大小（条/批）：默认 200，步长 50，范围 100~600；用户可在面板「分片与抽样」调整
        get QUERY_CHUNK_SIZE() {
            const n = parseInt(cfg.queryChunk, 10);
            return (n > 0) ? n : 200;
        },
        // 虚拟码绑定分片大小（条/批）：默认 20，步长 10，范围 10~50
        get VIRTUAL_CHUNK_SIZE() {
            const n = parseInt(cfg.virtualChunk, 10);
            return (n > 0) ? n : 20;
        },
        QUERY_INTERVAL: 800,       // 任务错峰间隔：同一并发池内排队启动，不再等 6 秒
        CHUNK_PAUSE_MS: 0,         // 单采集编码时间分片查询间隔，防止限流
                                    // v3.9.38：从 300ms 改为 0ms。
                                    // 原因：同文件（同 groupKey）已严格链式串行、全局最多 MAX_CONCURRENCY(=3) 路并发，
                                    // 后端保护已由"同 gkey ≤1 + 全局 ≤3"天然满足；分片间 sleep 的唯一效果是在 release
                                    // 后到下一次 acquire 之间制造空窗——3 个 reserved 槽位把并发池堵死空转，吞吐仅 30%。
                                    // 实测：0ms+微任务延迟drain → 利用率 94%、QPS 16.6；50ms → 75%；300ms → 29%。
                                    // 如后续实测后端限流明显，可调到 30-50ms，但不要回到 300ms。
        STAGE_GAP_MS: 1000,
        MAX_CONCURRENCY: 3,        // v5.6.20：总并发 4→3（后端实测 4 路压 /ui 会集体 45s 超时）
        get FORCE_SINGLE_SERIAL() { return !!cfg.forceSerial; }, // 强制全局单路串行开关（备用配置页控制）：开启时所有接口（含数据查询+虚拟码绑定+后续追加任务）共用同一条 max=1 的池，严格串行；同文件请求自然优先

        // v5.2.4 调度优化参数（解决"同 URL 并发尖刺同时挂掉"问题）：
        MAX_PER_ENDPOINT: 2,       // v5.6.20：同端点上限 4→2（重查询 /ui 端点会再单独收紧到 1）
        MAX_HEAVY_UI_PER_ENDPOINT: 1, // v5.6.20：/ui 结尾的量测/装配查询端点默认仅 1 路在飞，避免打挂网关
        LAUNCH_STAGGER_MS: 150,    // v5.6.21：错峰最小间隔 200→150ms（总错峰区间压缩到 150~250ms）；
                                    // 原子令牌模型保证严格等间隔，压缩总时长同时保留真错峰
        STAGGER_JITTER_MS: 100,    // v5.6.21：错峰抖动保持 100ms（总区间 = 150 + [0,100) = 150~250ms）
        CONSECUTIVE_FAIL_THRESHOLD: 2, // v5.6.20：连续失败阈值 3→2（后端一过载就 45s 超时，等 3 次会拖垮整轮）
        BREAK_OPEN_MS: 8000,        // 熔断开路时长（毫秒）：到期后进入 half-open，放行 1 个探测请求
        BREAK_PROBE_MS: 2000,       // half-open 探测前额外等待，让后端有时间恢复

        MAX_RETRY: 3,
        RETRY_BASE_INTERVAL: 2000,
        REQUEST_TIMEOUT_MS: 45000, // 单次请求超时：45s 无响应视为失败，触发重试，避免后端挂起导致任务永久卡黄
        TASK_HARD_TIMEOUT_MS: 60000, // 单个任务（含重试）硬超时：超过 60s 强制失败，防止令牌泄漏

        // ========== 业务参数 ==========
        // 虚拟码绑定时的随机抽样分母 N（抽取 1/N 包码做绑定查询）：默认 8，最小 1 取全量
        get VIRTUAL_SAMPLE_RATIO() {
            const n = parseInt(cfg.sampleRatio, 10);
            return (n >= 1) ? n : 8;
        },
        QUERY_PAGE_SIZE: 2147483600,
        VIRTUAL_PAGE_SIZE: 60000,
        TAG_ID_PAGE_SIZE: 30,       // ID 查询接口单页 30 条，单条查询
        TAG_ID_CHAIN_INTERVAL: 80,  // 链式调用相邻两次请求的间隔 ms

        // ========== Cpk 参数 ==========
        CPK_SUBGROUP_SIZE: 1,
        CPK_LEVEL: 1.33,
        CPK_MIN_SAMPLES: 2,
        CPK_D2_TABLE: {1: 1.128, 2: 1.128, 3: 1.693, 4: 2.059, 5: 2.326, 6: 2.534, 7: 2.704, 8: 2.847, 9: 2.970, 10: 3.078},

        // ========== 时间区间查询参数 ==========
        TIME_RANGE_ENABLED: true,
        // 分片单位：毫秒值
        SLICE_UNIT: {
            MIN15: 15 * 60 * 1000,
            HOUR1: 60 * 60 * 1000,
            HOUR12: 12 * 60 * 60 * 1000,
            DAY1: 24 * 60 * 60 * 1000,
            WEEK1: 7 * 24 * 60 * 60 * 1000,
        },
        DEFAULT_SLICE_UNIT: 'WEEK1',  // 默认分片步长：1周
        MAX_SLICE_SPAN: 7 * 24 * 60 * 60 * 1000,  // 最大单片跨度：7天，超过则必须分片
        BLOCK_FUTURE_TIME: true,  // 拦截未来时间，不截断
        MAX_REQUEST_WARNING: 100,  // 总请求数超过此值时预警
        MAX_REQUEST_BLOCK: 3000,  // 总请求数超过此值时阻断

        // ========== 默认规格限（配置表未填写时回退） ==========
        FALLBACK_MIN: 0,
        FALLBACK_MAX: 1600,

        // ========== 存储 Key ==========
        STORAGE_KEYS: {
            API: 'calb_api_config',
            TAG_CACHE: 'calb_tag_id_cache',
            CHANGE_LOG: 'calb_change_log',
            HISTORY: 'calb_config_history',
            DEFAULT_CONFIG: 'calb_default_config_id',
        },
    };

    // 允许后续覆盖
    window.CALB_MES_CONFIG._setApiConfig = function (patch) {
        Object.keys(patch || {}).forEach(k => { if (patch[k] != null) cfg[k] = patch[k]; });
    };

    // 简易事件广播
    window.CALB_MES_CONFIG.emit = function (type, detail) {
        try {
            window.dispatchEvent(new CustomEvent(type, { detail }));
        } catch (e) {}
    };

    // ========== 主世界 storage 代理（通过 content script 桥接） ==========
    function storageCall(action, payload, cb) {
        const respType = '__calb_mes_storage_resp__' + Date.now() + '_' + Math.random().toString(36).slice(2,6);
        let done = false;
        function onResp(e) {
            if (done) return; done = true;
            window.removeEventListener(respType, onResp);
            cb && cb(e.detail);
        }
        window.addEventListener(respType, onResp);
        window.dispatchEvent(new CustomEvent('__calb_mes_storage_req__', {
            detail: Object.assign({ action, respType }, payload)
        }));
        setTimeout(() => { if (!done) onResp(new CustomEvent('x', { detail: { error: 'timeout' } })); }, 1500);
    }
    window.CALB_MES_STORAGE = {
        get(keys, cb) { storageCall('get', { keys }, cb); },
        set(data, cb) { storageCall('set', { data }, cb); },
        // Promise 版本
        getAsync(keys) { return new Promise(r => this.get(keys, r)); },
        setAsync(data) { return new Promise(r => this.set(data, r)); },
    };
})();
