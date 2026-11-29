/* ================================================================
 * options.js — 备用配置页（独立标签页）
 * 功能：接口地址、默认导出选项、历史配置（配置表/解析规则/列配置）、缓存/日志管理
 * ================================================================ */
(function () {
    'use strict';

    const DEFAULTS = {
        baseUrl: 'http://10.79.4.133/calb_mes',
        measurePath: '/report/product/data/query/ui',
        virtualPath: '/calb/ly/product/binding/relation/query',
        tagIdPath: '/report/data/record/tag/query',
        forceSerial: false, // 强制单路串行查询开关（全局共用同一条 max=1 串行通道）
        exportMode: 'merge',
        parseRule: { start: 5, len: 4 }, // 代码原始默认规则
        defaultTab: 'product-measure', // 助手面板默认启动 Tab
    };

    // 固定 8 列始终导出，不参与列配置历史的勾选
    const FIXED_COLUMNS = [
        { key: 'materialLotCode', name: '产品条码' },
        { key: 'tagDescription', name: '采集项名称' },
        { key: 'tagCode', name: '采集项' },
        { key: 'tagValue', name: '采集值' },
        { key: 'tagCalculateResult', name: '判定结果' },
        { key: 'recordDate', name: '采集日期' },
        { key: 'minimumValue', name: '最小值' },
        { key: 'maximalValue', name: '最大值' },
    ];

    const KEYS = {
        API: 'calb_api_config',
        EXPORT: 'calb_export_default',
        HISTORY: 'calb_config_history',
        DEFAULT_CONFIG: 'calb_default_config_id',
        DEFAULT_CONFIG_AT: 'calb_default_config_at', // 设置默认配置的时刻（面板据此判定"默认项优先"）
        CONFIG_SELECTED: 'calb_config_selected_id', // 面板手选的历史配置
        CONFIG_SELECTED_AT: 'calb_config_selected_at',
        RULE_HISTORY: 'calb_parse_rule_history',
        RULE_DEFAULT: 'calb_parse_rule_default_id',
        RULE_DEFAULT_AT: 'calb_parse_rule_default_at',
        RULE_CURRENT: 'calb_parse_rule', // 面板实时使用的规则（与历史同步）
        RULE_SELECTED: 'calb_parse_rule_selected_id',
        RULE_SELECTED_AT: 'calb_parse_rule_selected_at',
        COLS_HISTORY: 'calb_cols_history',
        COLS_DEFAULT: 'calb_cols_default_id',
        COLS_DEFAULT_AT: 'calb_cols_default_at',
        COLS_CURRENT: 'calb_export_columns', // 面板实时使用的列勾选
        COLS_SELECTED: 'calb_cols_selected_id',
        COLS_SELECTED_AT: 'calb_cols_selected_at',

        // ===== 装配实际 独立列配置 =====
        ASM_COLS_HISTORY: 'calb_asm_cols_history',
        ASM_COLS_DEFAULT: 'calb_asm_cols_default_id',
        ASM_COLS_DEFAULT_AT: 'calb_asm_cols_default_at',
        ASM_COLS_CURRENT: 'calb_asm_export_columns',   // 面板实时使用的拓展列勾选
        ASM_COLS_SELECTED: 'calb_asm_cols_selected_id',
        ASM_COLS_SELECTED_AT: 'calb_asm_cols_selected_at',
        ASM_COMPACT_DEFAULT: 'calb_asm_compact_default', // 「表头精简」默认状态（面板重启后生效）
        ASM_EXTRA_COLUMNS_META: 'calb_asm_extra_columns_meta', // 注入的拓展列元信息（可选，options 自带兜底）
        ASM_EXTRA_COLUMNS_DEFAULT: 'calb_asm_extra_columns_default', // 注入的拓展列默认勾选

        TAG_CACHE: 'calb_tag_id_cache',
        CHANGE_LOG: 'calb_change_log',
        EXTRA_COLUMNS_META: 'calb_extra_columns_meta', // 代码注入的扩展列元信息（key→name）
        EXTRA_COLUMNS_DEFAULT: 'calb_extra_columns_default', // 代码注入的扩展列默认勾选（key→bool）
        DEFAULT_TAB: 'calb_default_tab', // 助手面板默认启动 Tab（product-measure / assembly-actual / ...）
    };

    /* 装配实际 拓展列元信息（与 plugins/assembly-actual/core/columns.js 保持一致）
     * 用于在 content.js 尚未注入时 options 页也能正确展示；
     * content.js 会把 runtime 的列元信息写入 calb_asm_extra_columns_meta，若存在则以此为准覆盖。
     * 所有拓展列默认勾选为 false（即"非精简模式"默认也不导，需手动勾选）。
     */
    const ASM_FIXED_COLUMNS = [ // 默认 8 列（表头精简开启时导出；非精简时也始终导出）
        { key: 'parentBarcode', name: '条码' },
        { key: 'eventTime', name: '装配时间' },
        { key: 'materialLotCode', name: '原材料条码' },
        { key: 'materialCode', name: '物料编码' },
        { key: 'materialName', name: '物料名称' },
        { key: 'assembleQty', name: '装配数量' },
        { key: 'assembleExcessFlag', name: '强制装配' },
        { key: 'substituteFlag', name: '替代装配' },
    ];
    const ASM_EXTRA_COLUMNS_FALLBACK = [
        { key: 'parentEoNum',       name: '执行作业',       defaultSelected: false },
        { key: 'operationName',     name: '工艺',           defaultSelected: false },
        { key: 'operationDes',      name: '工艺描述',       defaultSelected: false },
        { key: 'workcellName',      name: '工作单元',       defaultSelected: false },
        { key: 'equipNum',          name: '设备编码',       defaultSelected: false },
        { key: 'slurryStatus',      name: '浆料当前状态',   defaultSelected: false },
        { key: 'slurrySelected',    name: '浆料选中状态',   defaultSelected: false },
        { key: 'eventId',           name: '事件ID',         defaultSelected: false },
        { key: 'description',       name: '事件类型',       defaultSelected: false },
        { key: 'requestDesc',       name: '请求类型',       defaultSelected: false },
        { key: 'userName',          name: '操作人',         defaultSelected: false },
    ];

    /* 扩展列"生效勾选"判定（与 content.js 完全一致）：
     *   cols[key] === true  → 勾选
     *   cols[key] === false → 未勾选
     *   cols[key] 未设置    → 取代码默认值（缺失时按勾选兼容处理）
     */
    function isExtraColEnabled(cols, key, defs) {
        const v = cols ? cols[key] : undefined;
        if (v === true) return true;
        if (v === false) return false;
        const d = defs ? defs[key] : undefined;
        return d === undefined ? true : d !== false;
    }

    /* ================= 内置默认记录 =================
     * 插件初始化时，为「型号解析规则」和「采集项导出列配置」各生成一条内置默认记录，
     * 内容取代码原始默认值；该记录长期保留、不可删除（清空历史也不会清除）。
     */
    const BUILTIN_RULE_ID = '__builtin_parse_rule__';
    const BUILTIN_COLS_ID = '__builtin_cols__';
    const BUILTIN_ASM_COLS_ID = '__builtin_asm_cols__';
    const BUILTIN_RULE_ALIAS = '代码默认（内置）';
    const BUILTIN_COLS_ALIAS = '代码默认（内置）';
    const BUILTIN_ASM_COLS_ALIAS = '代码默认（精简8列）';

    async function ensureBuiltinDefaults() {
        const s = await get([KEYS.RULE_HISTORY, KEYS.COLS_HISTORY, KEYS.ASM_COLS_HISTORY]);
        const toSet = {};

        const ruleList = (s[KEYS.RULE_HISTORY] || []).slice();
        if (!ruleList.some(x => x.id === BUILTIN_RULE_ID)) {
            ruleList.push({
                id: BUILTIN_RULE_ID,
                start: DEFAULTS.parseRule.start,
                len: DEFAULTS.parseRule.len,
                alias: BUILTIN_RULE_ALIAS,
                builtin: true,
                savedAt: 0, // 时间置 0：排序时排最后，不会被当作"最近一次"优先选中
            });
            toSet[KEYS.RULE_HISTORY] = ruleList;
        }

        const colsList = (s[KEYS.COLS_HISTORY] || []).slice();
        if (!colsList.some(x => x.id === BUILTIN_COLS_ID)) {
            colsList.push({
                id: BUILTIN_COLS_ID,
                alias: BUILTIN_COLS_ALIAS,
                builtin: true,
                savedAt: 0,
                columns: {}, // {} = 代码默认：固定列全导出，扩展列按各列 selected 默认值
            });
            toSet[KEYS.COLS_HISTORY] = colsList;
        }

        const asmColsList = (s[KEYS.ASM_COLS_HISTORY] || []).slice();
        if (!asmColsList.some(x => x.id === BUILTIN_ASM_COLS_ID)) {
            asmColsList.push({
                id: BUILTIN_ASM_COLS_ID,
                alias: BUILTIN_ASM_COLS_ALIAS,
                builtin: true,
                savedAt: 0,
                columns: {}, // {} = 代码默认：默认 8 列，拓展列全部不勾选
            });
            toSet[KEYS.ASM_COLS_HISTORY] = asmColsList;
        }

        if (Object.keys(toSet).length) await set(toSet);
    }

    const $ = (id) => document.getElementById(id);
    const toast = (msg, isError) => {
        const t = $('toast');
        t.textContent = msg;
        t.classList.toggle('error', !!isError);
        t.classList.add('show');
        setTimeout(() => t.classList.remove('show'), 2000);
    };
    const uid = () => 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

    // ---------- storage helpers ----------
    const get = (keys) => new Promise(r => chrome.storage.local.get(keys, r));
    const set = (obj) => new Promise(r => chrome.storage.local.set(obj, r));
    const remove = (keys) => new Promise(r => chrome.storage.local.remove(keys, r));

    function fmtTime(ts) {
        if (!ts) return '';
        const d = new Date(ts);
        const pad = n => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    }

    // ---------- 配置详情模态弹窗（仿 Excel 多 sheet 表格） ----------
    function esc(s) { return String(s == null ? '' : s).replace(/[&<>]/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;' }[c])); }
    function charWidth(c) {
        // ASCII/控制字符 = 1，中文/全角/中日韩符号 = 2
        const code = c.codePointAt(0);
        if (code < 0x7f) return 1;
        if (code >= 0xff01 && code <= 0xff60) return 2; // 全角ASCII
        if (code >= 0x4e00 && code <= 0x9fff) return 2; // CJK 汉字
        if (code >= 0x3000 && code <= 0x303f) return 2; // 中日韩符号
        if (code >= 0xff65 && code <= 0xff9f) return 1; // 半角片假名
        return 1;
    }
    function strWidth(s) {
        s = String(s == null ? '' : s);
        // 换行按多行取最长
        const lines = s.split(/\r?\n/);
        let max = 0;
        for (const line of lines) {
            let w = 0;
            for (const ch of line) w += charWidth(ch);
            if (w > max) max = w;
        }
        return max;
    }
    function cell(val, cls, extra) {
        const empty = val === '' || val == null;
        const text = empty ? '<span class="empty-cell">—</span>' : esc(val);
        return `<td${cls ? ` class="${cls}"` : ''}${extra||''}>${text}</td>`;
    }
    function openConfigDetailModal() {
        const mask = $('configDetailModal');
        mask.classList.add('open');
        // 禁止 body 滚动
        document.body.style.overflow = 'hidden';
    }
    function closeConfigDetailModal() {
        const mask = $('configDetailModal');
        mask.classList.remove('open');
        document.body.style.overflow = '';
    }
    function showConfigDetailModal(item) {
        const models = (item.models || []).slice();
        // 按型号名稳定排序（数字优先、再字母）
        models.sort((a, b) => String(a.model).localeCompare(String(b.model), 'zh-Hans-CN', { numeric: true }));

        let totalRows = 0;
        models.forEach(m => totalRows += (m.rows || []).length);

        // 标题
        $('cdm-title').textContent = `配置详情：${item.alias || (item.originalFileName || '未命名配置')}`;
        const defModelHint = models.length ? models.map(m => m.model).join(', ') : '—';
        $('cdm-meta').innerHTML = `
            <div>导入时间：${fmtTime(item.importedAt)}${item.originalFileName ? `　·　源文件：${esc(item.originalFileName)}` : ''}</div>
            <div>覆盖型号：${esc(defModelHint)}（共 ${models.length} 个型号 / ${totalRows} 条采集项）${item.fingerprintVersion ? `　·　指纹版本：v${item.fingerprintVersion}` : ''}</div>
        `;

        // 渲染 sheet 标签
        const tabs = $('cdm-tabs');
        const panes = $('cdm-panes');
        tabs.innerHTML = '';
        panes.innerHTML = '';

        if (!models.length) {
            tabs.innerHTML = '<div style="padding:12px;color:#9ca3af;font-size:13px;">该配置没有可用的型号表</div>';
            panes.innerHTML = '';
        } else {
            models.forEach((m, idx) => {
                // 标签
                const tab = document.createElement('button');
                tab.className = 'sheet-tab' + (idx === 0 ? ' active' : '');
                tab.textContent = m.model;
                tab.setAttribute('data-idx', idx);
                tab.addEventListener('click', () => switchSheet(idx));
                tabs.appendChild(tab);

                // 表 pane
                const pane = document.createElement('div');
                pane.className = 'sheet-pane' + (idx === 0 ? ' active' : '');
                pane.setAttribute('data-idx', idx);
                pane.innerHTML = renderModelSheet(m);
                panes.appendChild(pane);
            });
        }

        // 说明：配置内容指纹仅用于「同内容导入去重」，属内部数据，不在界面展示。

        openConfigDetailModal();
    }
    function renderModelSheet(m) {
        const COLUMNS = [
            { key: 'fileId', name: '编号', cls: 'centered' },
            { key: 'code',   name: '采集编码' },
            { key: 'id',     name: 'ID' },
            { key: 'virtual',name: '虚拟', cls: 'centered' },
            { key: 'dmin',   name: '下限', cls: 'num' },
            { key: 'dmax',   name: '上限', cls: 'num' },
            { key: 'name',   name: '导出文件名称' },
        ];
        const DEFAULT_MIN = 0;
        const DEFAULT_MAX = 1600;
        const rows = (m.rows || []).slice();
        // 按编号→采集编码稳定排序
        rows.sort((a, b) => {
            const k1 = `${a.fileId || ''}\t${a.code || ''}`;
            const k2 = `${b.fileId || ''}\t${b.code || ''}`;
            return k1.localeCompare(k2, 'zh-Hans-CN', { numeric: true });
        });

        // 计算各列列宽（按内容自适应）
        const widths = COLUMNS.map(c => strWidth(c.name) + 2);
        rows.forEach(r => {
            COLUMNS.forEach((c, i) => {
                let v;
                if (c.key === 'virtual') v = r.virtual ? '虚拟' : '';
                else v = r[c.key];
                if (v == null || v === '') v = c.key === 'dmin' || c.key === 'dmax' ? '(回退)' : '';
                const w = strWidth(v) + 2;
                if (w > widths[i]) widths[i] = w;
            });
        });
        // 限制列宽范围
        widths.forEach((w, i) => { widths[i] = Math.min(50, Math.max(8, w)); });

        let html = '<table class="sheet-table"><colgroup>';
        widths.forEach(w => { html += `<col style="width:${w}ch;">`; });
        html += '</colgroup><thead><tr>';
        COLUMNS.forEach(c => { html += `<th>${esc(c.name)}</th>`; });
        html += '</tr></thead><tbody>';

        if (!rows.length) {
            html += `<tr><td colspan="${COLUMNS.length}" class="centered" style="color:#9ca3af;padding:24px;">该型号下没有采集项</td></tr>`;
        } else {
            rows.forEach(r => {
                html += '<tr>';
                COLUMNS.forEach(c => {
                    if (c.key === 'virtual') {
                        if (r.virtual) html += `<td class="centered"><span class="vbadge">虚拟</span></td>`;
                        else html += `<td class="centered"></td>`;
                    } else if (c.key === 'dmin') {
                        const has = r.dmin !== undefined && r.dmin !== null && r.dmin !== '';
                        const v = has ? r.dmin : DEFAULT_MIN;
                        const tip = has ? '' : `<span class="na-tip">(回退${DEFAULT_MIN})</span>`;
                        html += `<td class="num">${esc(v)}${tip}</td>`;
                    } else if (c.key === 'dmax') {
                        const has = r.dmax !== undefined && r.dmax !== null && r.dmax !== '';
                        const v = has ? r.dmax : DEFAULT_MAX;
                        const tip = has ? '' : `<span class="na-tip">(回退${DEFAULT_MAX})</span>`;
                        html += `<td class="num">${esc(v)}${tip}</td>`;
                    } else if (c.key === 'id') {
                        html += cell(r.id || '', c.cls);
                    } else {
                        html += cell(r[c.key], c.cls);
                    }
                });
                html += '</tr>';
            });
        }
        html += '</tbody></table>';
        return html;
    }
    function switchSheet(idx) {
        document.querySelectorAll('#cdm-tabs .sheet-tab').forEach(t => {
            t.classList.toggle('active', Number(t.getAttribute('data-idx')) === idx);
        });
        document.querySelectorAll('#cdm-panes .sheet-pane').forEach(p => {
            p.classList.toggle('active', Number(p.getAttribute('data-idx')) === idx);
        });
    }
    function bindConfigDetailModal() {
        $('cdm-close').addEventListener('click', closeConfigDetailModal);
        $('configDetailModal').addEventListener('click', (e) => {
            if (e.target.id === 'configDetailModal') closeConfigDetailModal();
        });
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                const mask = $('configDetailModal');
                if (mask.classList.contains('open')) closeConfigDetailModal();
            }
        });
    }

    // ---------- API 配置 ----------
    function syncForceSerialText() {
        const cb = $('forceSerial');
        const txt = $('forceSerialTxt');
        if (!cb || !txt) return;
        const on = !!cb.checked;
        txt.textContent = on ? '已开启（单路串行）' : '已关闭';
        txt.classList.toggle('on', on);
    }
    async function loadApi() {
        const s = await get(KEYS.API);
        const cfg = s[KEYS.API] || {};
        // baseUrl 自动跟随页面地址，配置页仅展示提示，不读取/不写入存储
        $('baseUrl').value = '自动跟随当前页面域名';
        $('measurePath').value = cfg.measurePath || DEFAULTS.measurePath;
        $('virtualPath').value = cfg.virtualPath || DEFAULTS.virtualPath;
        $('tagIdPath').value = cfg.tagIdPath || DEFAULTS.tagIdPath;
        $('forceSerial').checked = cfg.forceSerial === true;
        syncForceSerialText();
    }
    async function loadDefaultTab() {
        const s = await get(KEYS.DEFAULT_TAB);
        const val = s[KEYS.DEFAULT_TAB] || DEFAULTS.defaultTab;
        const sel = $('defaultTab');
        // 动态填充：若后续新增插件 id 还未写入 options.html 硬编码 options，
        // 这里自动补一个选项，保证不会出现"保存后下拉里找不到"的情况
        const known = Array.from(sel.options).map(o => o.value);
        if (val && !known.includes(val)) {
            const opt = document.createElement('option');
            opt.value = val; opt.textContent = val;
            sel.appendChild(opt);
        }
        sel.value = known.includes(val) ? val : DEFAULTS.defaultTab;
    }
    async function saveDefaultTab() {
        const sel = $('defaultTab');
        const val = (sel.value || DEFAULTS.defaultTab);
        await set({ [KEYS.DEFAULT_TAB]: val });
        const txt = sel.options[sel.selectedIndex] ? sel.options[sel.selectedIndex].textContent : val;
        toast('已保存默认启动 Tab：' + txt + '；下次打开助手即生效。');
    }
    async function saveApi() {
        const s = await get(KEYS.API);
        const oldCfg = s[KEYS.API] || {};
        const cfg = {
            // baseUrl 不保存，始终自动跟随页面
            measurePath: $('measurePath').value.trim() || DEFAULTS.measurePath,
            virtualPath: $('virtualPath').value.trim() || DEFAULTS.virtualPath,
            tagIdPath: $('tagIdPath').value.trim() || DEFAULTS.tagIdPath,
            forceSerial: !!$('forceSerial').checked,
        };
        await set({ [KEYS.API]: cfg });
        toast('接口配置已保存（服务根地址已自动跟随页面域名）'
            + (cfg.forceSerial ? '；已开启强制单路串行查询' : ''));
    }
    async function resetApi() {
        const s = await get(KEYS.API);
        const oldCfg = s[KEYS.API] || {};
        // 仅重置三个接口路径，baseUrl保持自动跟随
        const resetCfg = {
            measurePath: DEFAULTS.measurePath,
            virtualPath: DEFAULTS.virtualPath,
            tagIdPath: DEFAULTS.tagIdPath,
            forceSerial: DEFAULTS.forceSerial,
        };
        await set({ [KEYS.API]: resetCfg });
        await loadApi();
        toast('已恢复接口路径默认值（服务根地址保持自动跟随页面）');
    }

    // ---------- 导出默认 ----------
    async function loadExport() {
        const s = await get(KEYS.EXPORT);
        const mode = (s[KEYS.EXPORT] && s[KEYS.EXPORT].mode) || DEFAULTS.exportMode;
        document.querySelectorAll('input[name="exportMode"]').forEach(r => { r.checked = (r.value === mode); });
    }
    async function saveExport() {
        const mode = document.querySelector('input[name="exportMode"]:checked').value;
        await set({ [KEYS.EXPORT]: { mode } });
        toast('默认导出选项已保存');
    }

    // ========== 历史导入配置 ==========
    async function renderHistory() {
        const s = await get([KEYS.HISTORY, KEYS.DEFAULT_CONFIG]);
        const list = s[KEYS.HISTORY] || [];
        const defId = s[KEYS.DEFAULT_CONFIG] || null;
        const body = $('historyBody');
        body.innerHTML = '';
        if (!list.length) { $('historyEmpty').style.display = 'block'; return; }
        $('historyEmpty').style.display = 'none';
        list.slice().sort((a,b) => b.importedAt - a.importedAt).forEach(item => {
            const tr = document.createElement('tr');
            const isDefault = item.id === defId;
            const isLatest = !isDefault && defId === null && list[0].id === item.id;
            const tagHtml = isDefault
                ? '<span class="tag default">指定默认</span>'
                : (isLatest ? '<span class="tag">最近一次</span>' : '');
            let tagCount = 0;
            (item.models || []).forEach(m => {
                if (Array.isArray(m.rows) && m.rows.length) tagCount += m.rows.length;
                else tagCount += (m.groups || []).reduce((n, g) => n + ((g.codes && g.codes.length) || 0), 0);
            });
            tr.innerHTML = `
                <td>${fmtTime(item.importedAt)}</td>
                <td>
                    <span class="alias">${item.alias || '未命名'}</span>
                    ${item.originalFileName ? `<div style="font-size:11px;color:#9ca3af;margin-top:2px;word-break:break-all;">源文件：${item.originalFileName}</div>` : ''}
                </td>
                <td>${(item.models||[]).map(m=>m.model).join(', ')}</td>
                <td>${(item.models||[]).length} 个型号 / ${tagCount} 条采集项</td>
                <td>${tagHtml}</td>
                <td>
                    <div class="op">
                        <button class="btn btn-ghost" data-area="config" data-act="setdef" data-id="${item.id}">设为默认</button>
                        <button class="btn btn-ghost" data-area="config" data-act="rename" data-id="${item.id}">重命名</button>
                        <button class="btn btn-ghost" data-area="config" data-act="detail" data-id="${item.id}">详情</button>
                        <button class="btn btn-danger" data-area="config" data-act="del" data-id="${item.id}">删除</button>
                    </div>
                </td>
            `;
            body.appendChild(tr);
        });
    }

    // ========== 型号解析规则历史 ==========
    async function loadRuleHistory() {
        const s = await get([KEYS.RULE_HISTORY, KEYS.RULE_DEFAULT, KEYS.RULE_CURRENT]);
        let list = s[KEYS.RULE_HISTORY] || [];
        let defId = s[KEYS.RULE_DEFAULT] || null;
        // 如果当前 RULE_CURRENT 不在历史里（旧版本升级、首启等），用默认 5,4 初始化一条"代码默认"记录
        const cur = s[KEYS.RULE_CURRENT];
        if (!list.length) {
            // 没有历史记录时：不主动写入，让默认回退到代码默认（5,4）
            return { list: [], defId: null, cur: cur || DEFAULTS.parseRule };
        }
        return { list, defId, cur: cur || DEFAULTS.parseRule };
    }
    async function renderRuleHistory() {
        const { list, defId } = await loadRuleHistory();
        const body = $('ruleBody');
        body.innerHTML = '';
        if (!list.length) { $('ruleEmpty').style.display = 'block'; return; }
        $('ruleEmpty').style.display = 'none';
        list.slice().sort((a,b) => b.savedAt - a.savedAt).forEach(item => {
            const isBuiltin = !!item.builtin;
            const isDefault = item.id === defId;
            const sorted = list.slice().sort((a,b) => b.savedAt - a.savedAt);
            const latestUser = sorted.find(x => !x.builtin) || null;
            const isLatest = !isBuiltin && !isDefault && defId === null && latestUser && latestUser.id === item.id;
            const tagFinal = isBuiltin
                ? '<span class="tag builtin">内置</span>'
                : (isDefault ? '<span class="tag default">指定默认</span>'
                             : (isLatest ? '<span class="tag">最近一次</span>' : ''));
            const tr = document.createElement('tr');
            tr.innerHTML = `
                <td>${isBuiltin ? '内置默认' : fmtTime(item.savedAt)}</td>
                <td><span class="alias">${item.alias || '未命名'}</span></td>
                <td>${item.start}</td>
                <td>${item.len}</td>
                <td>${tagFinal}</td>
                <td>
                    <div class="op">
                        <button class="btn btn-ghost" data-area="rule" data-act="apply" data-id="${item.id}">使用</button>
                        <button class="btn btn-ghost" data-area="rule" data-act="setdef" data-id="${item.id}">设为默认</button>
                        <button class="btn btn-ghost" data-area="rule" data-act="rename" data-id="${item.id}"${isBuiltin ? ' disabled title="内置默认记录别名不可修改"' : ''}>重命名</button>
                        <button class="btn btn-danger" data-area="rule" data-act="del" data-id="${item.id}"${isBuiltin ? ' disabled title="内置默认记录不可删除"' : ''}>删除</button>
                    </div>
                </td>
            `;
            body.appendChild(tr);
        });
    }
    async function addRule() {
        const start = Number($('newRuleStart').value);
        const len = Number($('newRuleLen').value);
        const alias = $('newRuleAlias').value.trim();
        if (!(Number.isFinite(start) && start >= 0)) { toast('起始位置必须 ≥ 0', true); return; }
        if (!(Number.isFinite(len) && len >= 1)) { toast('长度必须 ≥ 1', true); return; }
        const s = await get(KEYS.RULE_HISTORY);
        const list = s[KEYS.RULE_HISTORY] || [];
        // 完全相同的(start,len)只保留一条，更新别名和时间
        const exist = list.find(x => x.start === Math.floor(start) && x.len === Math.floor(len));
        const item = exist || {
            id: uid(),
            start: Math.floor(start),
            len: Math.floor(len),
            alias: '',
            savedAt: Date.now(),
        };
        if (alias) item.alias = alias;
        item.savedAt = Date.now();
        const newList = exist ? list : [...list, item];
        await set({
            [KEYS.RULE_HISTORY]: newList,
            [KEYS.RULE_CURRENT]: { start: item.start, len: item.len },
        });
        $('newRuleAlias').value = '';
        toast(exist ? '该规则已存在，已更新并切换使用' : '已添加并切换使用');
        renderRuleHistory();
    }
    async function resetRuleToCodeDefault() {
        await set({
            [KEYS.RULE_CURRENT]: { ...DEFAULTS.parseRule },
            // 记为"面板手选代码默认"，其时间戳晚于默认项时重开面板不会被默认项覆盖
            [KEYS.RULE_SELECTED]: '__code_default__',
            [KEYS.RULE_SELECTED_AT]: Date.now(),
        });
        // 如果历史里有(5,4)那条，把它设为当前，但不改 defaultId；没有就仅设 current
        const s = await get(KEYS.RULE_HISTORY);
        const list = s[KEYS.RULE_HISTORY] || [];
        const codeDefault = list.find(x => x.start === 5 && x.len === 4);
        if (!codeDefault) {
            const item = { id: uid(), start: 5, len: 4, alias: '代码默认', savedAt: Date.now() };
            await set({ [KEYS.RULE_HISTORY]: [...list, item] });
        }
        toast('已切回代码默认（起始 5 / 长度 4）');
        renderRuleHistory();
    }

    // ========== 导出列配置历史 ==========
    async function loadColsHistory() {
        const s = await get([KEYS.COLS_HISTORY, KEYS.COLS_DEFAULT, KEYS.COLS_CURRENT, KEYS.EXTRA_COLUMNS_META, KEYS.EXTRA_COLUMNS_DEFAULT]);
        const list = s[KEYS.COLS_HISTORY] || [];
        const defId = s[KEYS.COLS_DEFAULT] || null;
        const meta = s[KEYS.EXTRA_COLUMNS_META] || {}; // { key: name }
        const defs = s[KEYS.EXTRA_COLUMNS_DEFAULT] || {}; // { key: bool } 代码默认勾选
        // columns 当前勾选状态（原始值，未设置的键交给 isExtraColEnabled 按代码默认值判定）
        let cur = s[KEYS.COLS_CURRENT] || {};
        return { list, defId, cur, meta, defs };
    }
    async function renderColsHistory() {
        const { list, defId, meta, defs } = await loadColsHistory();
        const body = $('colsBody');
        body.innerHTML = '';
        if (!list.length) { $('colsEmpty').style.display = 'block'; return; }
        $('colsEmpty').style.display = 'none';
        list.slice().sort((a,b) => b.savedAt - a.savedAt).forEach(item => {
            const isBuiltin = !!item.builtin;
            const isDefault = item.id === defId;
            const sorted = list.slice().sort((a,b) => b.savedAt - a.savedAt);
            const latestUser = sorted.find(x => !x.builtin) || null;
            const isLatest = !isBuiltin && !isDefault && defId === null && latestUser && latestUser.id === item.id;
            const tagHtml = isBuiltin
                ? '<span class="tag builtin">内置</span>'
                : (isDefault ? '<span class="tag default">指定默认</span>'
                             : (isLatest ? '<span class="tag">最近一次</span>' : ''));
            // 扩展列勾选摘要（按"生效口径"统计，未设置的键取代码默认值）
            const cols = item.columns || {};
            const extraKeys = Object.keys(meta);
            const enabled = extraKeys.filter(k => isExtraColEnabled(cols, k, defs)).length;
            const summary = extraKeys.length
                ? `扩展列 ${enabled}/${extraKeys.length} 勾选`
                : '（暂无可选扩展列）';
            const tr = document.createElement('tr');
            tr.innerHTML = `
                <td>${isBuiltin ? '内置默认' : fmtTime(item.savedAt)}</td>
                <td><span class="alias">${item.alias || '未命名'}</span></td>
                <td>${summary}<div style="font-size:11px;color:#9ca3af;margin-top:2px;">固定 8 列始终导出</div></td>
                <td>${tagHtml}</td>
                <td>
                    <div class="op">
                        <button class="btn btn-ghost" data-area="cols" data-act="apply" data-id="${item.id}">使用</button>
                        <button class="btn btn-ghost" data-area="cols" data-act="setdef" data-id="${item.id}">设为默认</button>
                        <button class="btn btn-ghost" data-area="cols" data-act="rename" data-id="${item.id}"${isBuiltin ? ' disabled title="内置默认记录别名不可修改"' : ''}>重命名</button>
                        <button class="btn btn-ghost" data-area="cols" data-act="detail" data-id="${item.id}">详情</button>
                        <button class="btn btn-danger" data-area="cols" data-act="del" data-id="${item.id}"${isBuiltin ? ' disabled title="内置默认记录不可删除"' : ''}>删除</button>
                    </div>
                    <div class="detail"><pre></pre></div>
                </td>
            `;
            body.appendChild(tr);
        });
    }
    async function addCols() {
        const alias = $('newColsAlias').value.trim();
        const { cur, meta, defs } = await loadColsHistory();
        // 快照按"生效口径"物化：每条记录都带全量扩展列的显式 true/false，
        // 后续代码新增扩展列时不会因为"未设置"而被误判为已勾选
        const snapshot = {};
        Object.keys(meta).forEach(k => { snapshot[k] = isExtraColEnabled(cur, k, defs); });
        const item = {
            id: uid(),
            alias: alias || '',
            savedAt: Date.now(),
            columns: snapshot, // 保存当前勾选状态快照
        };
        // 去重：内容完全一致则更新别名/时间
        const s = await get(KEYS.COLS_HISTORY);
        const list = s[KEYS.COLS_HISTORY] || [];
        const fingerprint = JSON.stringify(item.columns, Object.keys(item.columns).sort());
        const exist = list.find(x => JSON.stringify(x.columns, Object.keys(x.columns||{}).sort()) === fingerprint);
        const newList = exist ? list.map(x => x.id===exist.id ? { ...x, savedAt: Date.now(), alias: alias || x.alias } : x) : [...list, item];
        await set({
            [KEYS.COLS_HISTORY]: newList,
            [KEYS.COLS_CURRENT]: item.columns,
        });
        $('newColsAlias').value = '';
        toast(exist ? '该列配置已存在，已更新并切换使用' : '已添加并切换使用');
        renderColsHistory();
    }
    async function resetColsToCodeDefault() {
        // 代码默认：{} → 扩展列按各列 selected 默认值；固定列永远导出
        await set({
            [KEYS.COLS_CURRENT]: {},
            [KEYS.COLS_SELECTED]: '__code_default__',
            [KEYS.COLS_SELECTED_AT]: Date.now(),
        });
        toast('已恢复代码默认列配置');
        renderColsHistory();
    }

    // ========== 装配实际 导出列配置历史 ==========
    function getAsmExtraMetaDefs(s) {
        // 优先使用 content.js 注入的运行时元信息，缺失时走代码内置兜底
        const meta = (s && s[KEYS.ASM_EXTRA_COLUMNS_META]) || {};
        const defs = (s && s[KEYS.ASM_EXTRA_COLUMNS_DEFAULT]) || {};
        const hasMeta = Object.keys(meta).length > 0;
        if (hasMeta) return { meta, defs };
        // 兜底：使用代码内置列表
        const fmeta = {}; const fdefs = {};
        ASM_EXTRA_COLUMNS_FALLBACK.forEach(c => {
            fmeta[c.key] = c.name || c.key;
            fdefs[c.key] = c.defaultSelected === true;
        });
        return { meta: fmeta, defs: fdefs };
    }
    async function loadAsmColsHistory() {
        const s = await get([KEYS.ASM_COLS_HISTORY, KEYS.ASM_COLS_DEFAULT, KEYS.ASM_COLS_CURRENT,
                            KEYS.ASM_EXTRA_COLUMNS_META, KEYS.ASM_EXTRA_COLUMNS_DEFAULT]);
        const list = s[KEYS.ASM_COLS_HISTORY] || [];
        const defId = s[KEYS.ASM_COLS_DEFAULT] || null;
        const { meta, defs } = getAsmExtraMetaDefs(s);
        let cur = s[KEYS.ASM_COLS_CURRENT] || {};
        return { list, defId, cur, meta, defs };
    }
    async function renderAsmColsHistory() {
        const { list, defId, meta, defs } = await loadAsmColsHistory();
        const body = $('asmColsBody');
        if (!body) return;
        body.innerHTML = '';
        if (!list.length) { $('asmColsEmpty').style.display = 'block'; return; }
        $('asmColsEmpty').style.display = 'none';
        list.slice().sort((a,b) => b.savedAt - a.savedAt).forEach(item => {
            const isBuiltin = !!item.builtin;
            const isDefault = item.id === defId;
            const sorted = list.slice().sort((a,b) => b.savedAt - a.savedAt);
            const latestUser = sorted.find(x => !x.builtin) || null;
            const isLatest = !isBuiltin && !isDefault && defId === null && latestUser && latestUser.id === item.id;
            const tagHtml = isBuiltin
                ? '<span class="tag builtin">内置</span>'
                : (isDefault ? '<span class="tag default">指定默认</span>'
                             : (isLatest ? '<span class="tag">最近一次</span>' : ''));
            const cols = item.columns || {};
            const extraKeys = Object.keys(meta);
            const enabled = extraKeys.filter(k => isExtraColEnabled(cols, k, defs)).length;
            const summary = extraKeys.length
                ? `拓展列 ${enabled}/${extraKeys.length} 勾选`
                : '（暂无可选拓展列）';
            const tr = document.createElement('tr');
            tr.innerHTML = `
                <td>${isBuiltin ? '内置默认' : fmtTime(item.savedAt)}</td>
                <td><span class="alias">${item.alias || '未命名'}</span></td>
                <td>${summary}<div style="font-size:11px;color:#9ca3af;margin-top:2px;">默认 8 列始终导出；仅「表头精简」关闭时拓展列生效</div></td>
                <td>${tagHtml}</td>
                <td>
                    <div class="op">
                        <button class="btn btn-ghost" data-area="asm-cols" data-act="apply" data-id="${item.id}">使用</button>
                        <button class="btn btn-ghost" data-area="asm-cols" data-act="setdef" data-id="${item.id}">设为默认</button>
                        <button class="btn btn-ghost" data-area="asm-cols" data-act="rename" data-id="${item.id}"${isBuiltin ? ' disabled title="内置默认记录别名不可修改"' : ''}>重命名</button>
                        <button class="btn btn-ghost" data-area="asm-cols" data-act="detail" data-id="${item.id}">详情</button>
                        <button class="btn btn-danger" data-area="asm-cols" data-act="del" data-id="${item.id}"${isBuiltin ? ' disabled title="内置默认记录不可删除"' : ''}>删除</button>
                    </div>
                    <div class="detail"><pre></pre></div>
                </td>
            `;
            body.appendChild(tr);
        });
    }
    async function addAsmCols() {
        const alias = ($('newAsmColsAlias').value || '').trim();
        const { cur, meta, defs } = await loadAsmColsHistory();
        const snapshot = {};
        Object.keys(meta).forEach(k => { snapshot[k] = isExtraColEnabled(cur, k, defs); });
        const item = {
            id: uid(),
            alias: alias || '',
            savedAt: Date.now(),
            columns: snapshot,
        };
        const s = await get(KEYS.ASM_COLS_HISTORY);
        const list = s[KEYS.ASM_COLS_HISTORY] || [];
        const fingerprint = JSON.stringify(item.columns, Object.keys(item.columns).sort());
        const exist = list.find(x => JSON.stringify(x.columns, Object.keys(x.columns||{}).sort()) === fingerprint);
        const newList = exist ? list.map(x => x.id===exist.id ? { ...x, savedAt: Date.now(), alias: alias || x.alias } : x) : [...list, item];
        await set({
            [KEYS.ASM_COLS_HISTORY]: newList,
            [KEYS.ASM_COLS_CURRENT]: item.columns,
        });
        $('newAsmColsAlias').value = '';
        toast(exist ? '该列配置已存在，已更新并切换使用' : '已添加并切换使用');
        renderAsmColsHistory();
    }
    async function resetAsmColsToCodeDefault() {
        await set({
            [KEYS.ASM_COLS_CURRENT]: {},
            [KEYS.ASM_COLS_SELECTED]: '__code_default__',
            [KEYS.ASM_COLS_SELECTED_AT]: Date.now(),
        });
        toast('已恢复代码默认列配置（精简 8 列）');
        renderAsmColsHistory();
    }
    async function handleAsmColsAction(act, id, btnEl) {
        const s = await get([KEYS.ASM_COLS_HISTORY, KEYS.ASM_COLS_DEFAULT,
                            KEYS.ASM_EXTRA_COLUMNS_META, KEYS.ASM_EXTRA_COLUMNS_DEFAULT]);
        let list = s[KEYS.ASM_COLS_HISTORY] || [];
        const { meta, defs } = getAsmExtraMetaDefs(s);
        const item = list.find(x => x.id === id);
        if (!item) return;
        if (act === 'apply' || act === 'setdef') {
            const eff = {};
            Object.keys(meta).forEach(k => { eff[k] = isExtraColEnabled(item.columns || {}, k, defs); });
            const toSet = {
                [KEYS.ASM_COLS_CURRENT]: eff,
                [KEYS.ASM_COLS_SELECTED]: id,
                [KEYS.ASM_COLS_SELECTED_AT]: Date.now(),
            };
            if (act === 'setdef') {
                toSet[KEYS.ASM_COLS_DEFAULT] = id;
                toSet[KEYS.ASM_COLS_DEFAULT_AT] = Date.now();
            }
            await set(toSet);
            toast(act === 'setdef' ? '已设为默认列配置并切换使用' : '已切换使用');
            renderAsmColsHistory();
        } else if (act === 'del') {
            if (!confirm(`确认删除列配置「${item.alias || fmtTime(item.savedAt)}」？`)) return;
            list = list.filter(x => x.id !== id);
            const toSet = { [KEYS.ASM_COLS_HISTORY]: list };
            if (s[KEYS.ASM_COLS_DEFAULT] === id) {
                toSet[KEYS.ASM_COLS_DEFAULT] = '';
                toSet[KEYS.ASM_COLS_DEFAULT_AT] = Date.now();
                toSet[KEYS.ASM_COLS_CURRENT] = {}; // 回代码默认
            }
            await set(toSet);
            renderAsmColsHistory();
        } else if (act === 'rename') {
            const name = prompt('为该配置设置别名：', item.alias || '');
            if (name === null) return;
            item.alias = name.trim();
            await set({ [KEYS.ASM_COLS_HISTORY]: list });
            renderAsmColsHistory();
        } else if (act === 'detail') {
            const td = btnEl.closest('td');
            const det = td.querySelector('.detail');
            if (det.classList.contains('open')) { det.classList.remove('open'); return; }
            const isBuiltin = !!item.builtin;
            // 默认列（只读灰色标签）
            const fixedHtml = ASM_FIXED_COLUMNS.map(c => `<label style="background:#f3f4f6;"><input type="checkbox" checked disabled> ${c.name}<span style="color:#9ca3af;margin-left:4px;">(${c.key} · 默认列)</span></label>`).join('');
            const extraKeys = Object.keys(meta);
            const extraHtml = extraKeys.length
                ? extraKeys.map(k => {
                    const name = meta[k] || k;
                    const checked = isExtraColEnabled(item.columns || {}, k, defs);
                    const dis = isBuiltin ? 'disabled' : '';
                    return `<label><input type="checkbox" data-asm-col="${k}" ${checked?'checked':''} ${dis}> ${name}<span style="color:#9ca3af;margin-left:4px;">(${k})</span></label>`;
                  }).join('')
                : '<div style="grid-column:1/-1;color:#9ca3af;font-size:12px;padding:6px;">（暂无可选拓展列）</div>';
            const readonlyTip = isBuiltin
                ? '<div style="font-size:12px;color:#6b7280;background:#eff6ff;border:1px solid #bfdbfe;border-radius:4px;padding:6px 8px;margin-bottom:8px;">🔒 代码默认配置为只读，只能查看。点击"保存当前设置为新记录"可新增自定义记录后再修改。</div>'
                : '';
            const saveBtnHtml = isBuiltin
                ? ''
                : '<div style="margin-top:10px;"><button class="btn btn-primary" id="asm-cols-detail-save">保存勾选到该记录</button></div>';
            det.innerHTML = `
                ${readonlyTip}
                <div style="font-size:12px;color:#6b7280;margin-bottom:6px;">默认列（精简模式下始终导出，非精简模式也保留）：</div>
                <div class="check-grid">${fixedHtml}</div>
                <div style="font-size:12px;color:#6b7280;margin:10px 0 6px;">拓展列（仅在「表头精简」关闭时按勾选追加导出；精简开启时全部隐藏）：</div>
                <div class="check-grid" id="asm-cols-detail-grid">${extraHtml}</div>
                ${saveBtnHtml}
            `;
            document.querySelectorAll('.detail.open').forEach(d => { if (d!==det) d.classList.remove('open'); });
            det.classList.add('open');
            if (!isBuiltin) {
                const saveBtn = det.querySelector('#asm-cols-detail-save');
                saveBtn.addEventListener('click', async () => {
                    det.querySelectorAll('input[data-asm-col]').forEach(cb => {
                        item.columns = item.columns || {};
                        item.columns[cb.dataset.asmCol] = cb.checked;
                    });
                    item.savedAt = Date.now();
                    await set({ [KEYS.ASM_COLS_HISTORY]: list });
                    const cur = await get(KEYS.ASM_COLS_CURRENT);
                    const curCols = cur[KEYS.ASM_COLS_CURRENT] || {};
                    const allKeys = Object.keys({ ...curCols, ...item.columns });
                    const same = allKeys.every(k => isExtraColEnabled(curCols, k, defs) === isExtraColEnabled(item.columns, k, defs));
                    if (same) await set({ [KEYS.ASM_COLS_CURRENT]: { ...item.columns } });
                    toast('列配置已保存');
                    renderAsmColsHistory();
                    det.classList.remove('open');
                });
            }
        }
    }

    // ========== 通用 action 分发 ==========
    async function handleAction(area, act, id, btnEl) {
        if (area === 'config') return handleHistoryAction(act, id, btnEl);
        if (area === 'rule') return handleRuleAction(act, id, btnEl);
        if (area === 'cols') return handleColsAction(act, id, btnEl);
        if (area === 'asm-cols') return handleAsmColsAction(act, id, btnEl);
    }
    async function handleHistoryAction(act, id, btnEl) {
        const s = await get([KEYS.HISTORY, KEYS.DEFAULT_CONFIG]);
        let list = s[KEYS.HISTORY] || [];
        const item = list.find(x => x.id === id);
        if (!item) return;
        if (act === 'setdef') {
            // 设为默认的同时记下时刻，并同步"面板手选"记录：
            // 面板重新打开/页面刷新后会以该默认项为准并同步展示。
            await set({
                [KEYS.DEFAULT_CONFIG]: id,
                [KEYS.DEFAULT_CONFIG_AT]: Date.now(),
                [KEYS.CONFIG_SELECTED]: id,
                [KEYS.CONFIG_SELECTED_AT]: Date.now(),
            });
            toast('已设为默认配置');
            renderHistory();
        } else if (act === 'del') {
            if (!confirm(`确认删除「${item.alias || fmtTime(item.importedAt)}」？`)) return;
            list = list.filter(x => x.id !== id);
            const toSet = { [KEYS.HISTORY]: list };
            if (s[KEYS.DEFAULT_CONFIG] === id) {
                toSet[KEYS.DEFAULT_CONFIG] = (list[0] && list[0].id) || '';
                toSet[KEYS.DEFAULT_CONFIG_AT] = Date.now();
            }
            await set(toSet);
            renderHistory();
        } else if (act === 'rename') {
            if (item.builtin) { toast('内置默认记录别名不可修改', true); return; }
            const name = prompt('为该配置设置别名：', item.alias || '');
            if (name === null) return;
            item.alias = name.trim();
            await set({ [KEYS.HISTORY]: list });
            renderHistory();
        } else if (act === 'detail') {
            showConfigDetailModal(item);
        }
    }
    async function handleRuleAction(act, id) {
        const s = await get([KEYS.RULE_HISTORY, KEYS.RULE_DEFAULT]);
        let list = s[KEYS.RULE_HISTORY] || [];
        const item = list.find(x => x.id === id);
        if (!item) return;
        if (act === 'apply' || act === 'setdef') {
            const toSet = {
                [KEYS.RULE_CURRENT]: { start: item.start, len: item.len },
                // 「使用」也记为面板手选（含时刻），其时间戳晚于默认项时可覆盖默认
                [KEYS.RULE_SELECTED]: id,
                [KEYS.RULE_SELECTED_AT]: Date.now(),
            };
            if (act === 'setdef') {
                toSet[KEYS.RULE_DEFAULT] = id;
                toSet[KEYS.RULE_DEFAULT_AT] = Date.now();
            }
            await set(toSet);
            toast(act === 'setdef' ? '已设为默认规则并切换使用' : '已切换使用');
            renderRuleHistory();
        } else if (act === 'del') {
            if (item.builtin) { toast('内置默认记录不可删除', true); return; }
            if (!confirm(`确认删除规则「${item.alias || `${item.start},${item.len}`}」？`)) return;
            list = list.filter(x => x.id !== id);
            const toSet = { [KEYS.RULE_HISTORY]: list };
            if (s[KEYS.RULE_DEFAULT] === id) {
                toSet[KEYS.RULE_DEFAULT] = '';
                toSet[KEYS.RULE_DEFAULT_AT] = Date.now();
                // 切回代码默认
                toSet[KEYS.RULE_CURRENT] = { ...DEFAULTS.parseRule };
            }
            await set(toSet);
            renderRuleHistory();
        } else if (act === 'rename') {
            const name = prompt('为该规则设置别名：', item.alias || '');
            if (name === null) return;
            item.alias = name.trim();
            await set({ [KEYS.RULE_HISTORY]: list });
            renderRuleHistory();
        }
    }
    async function handleColsAction(act, id, btnEl) {
        const s = await get([KEYS.COLS_HISTORY, KEYS.COLS_DEFAULT, KEYS.EXTRA_COLUMNS_META, KEYS.EXTRA_COLUMNS_DEFAULT]);
        let list = s[KEYS.COLS_HISTORY] || [];
        const meta = s[KEYS.EXTRA_COLUMNS_META] || {};
        const defs = s[KEYS.EXTRA_COLUMNS_DEFAULT] || {};
        const item = list.find(x => x.id === id);
        if (!item) return;
        if (act === 'apply' || act === 'setdef') {
            // 物化为"生效口径"全量映射（未设置的键取代码默认值），
            // 保证面板与导出拿到的都是显式 true/false
            const eff = {};
            Object.keys(meta).forEach(k => { eff[k] = isExtraColEnabled(item.columns || {}, k, defs); });
            const toSet = {
                [KEYS.COLS_CURRENT]: eff,
                // 「使用」也记为面板手选（含时刻），其时间戳晚于默认项时可覆盖默认
                [KEYS.COLS_SELECTED]: id,
                [KEYS.COLS_SELECTED_AT]: Date.now(),
            };
            if (act === 'setdef') {
                toSet[KEYS.COLS_DEFAULT] = id;
                toSet[KEYS.COLS_DEFAULT_AT] = Date.now();
            }
            await set(toSet);
            toast(act === 'setdef' ? '已设为默认列配置并切换使用' : '已切换使用');
            renderColsHistory();
        } else if (act === 'del') {
            if (!confirm(`确认删除列配置「${item.alias || fmtTime(item.savedAt)}」？`)) return;
            list = list.filter(x => x.id !== id);
            const toSet = { [KEYS.COLS_HISTORY]: list };
            if (s[KEYS.COLS_DEFAULT] === id) {
                toSet[KEYS.COLS_DEFAULT] = '';
                toSet[KEYS.COLS_DEFAULT_AT] = Date.now();
                toSet[KEYS.COLS_CURRENT] = {}; // 回代码默认
            }
            await set(toSet);
            renderColsHistory();
        } else if (act === 'rename') {
            const name = prompt('为该列配置设置别名：', item.alias || '');
            if (name === null) return;
            item.alias = name.trim();
            await set({ [KEYS.COLS_HISTORY]: list });
            renderColsHistory();
        } else if (act === 'detail') {
            const td = btnEl.closest('td');
            const det = td.querySelector('.detail');
            if (det.classList.contains('open')) { det.classList.remove('open'); return; }
            const isBuiltin = !!item.builtin;
            // 构造详情面板：固定列展示 + 扩展列可勾选（内置记录只读：禁用复选框 + 无保存按钮）
            const fixedHtml = FIXED_COLUMNS.map(c => `<label style="background:#f3f4f6;"><input type="checkbox" checked disabled> ${c.name}<span style="color:#9ca3af;margin-left:4px;">(${c.key} · 固定)</span></label>`).join('');
            const extraKeys = Object.keys(meta);
            const extraHtml = extraKeys.length
                ? extraKeys.map(k => {
                    const name = meta[k] || k;
                    const checked = isExtraColEnabled(item.columns || {}, k, defs);
                    const dis = isBuiltin ? 'disabled' : '';
                    return `<label><input type="checkbox" data-col="${k}" ${checked?'checked':''} ${dis}> ${name}<span style="color:#9ca3af;margin-left:4px;">(${k})</span></label>`;
                  }).join('')
                : '<div style="grid-column:1/-1;color:#9ca3af;font-size:12px;padding:6px;">（暂无可选扩展列，扩展列由代码注入后自动出现在此处）</div>';
            const readonlyTip = isBuiltin
                ? '<div style="font-size:12px;color:#6b7280;background:#eff6ff;border:1px solid #bfdbfe;border-radius:4px;padding:6px 8px;margin-bottom:8px;">🔒 代码默认配置为只读，只能查看。可通过面板"导入配置表"新增自定义记录后再修改。</div>'
                : '';
            const saveBtnHtml = isBuiltin
                ? ''
                : '<div style="margin-top:10px;"><button class="btn btn-primary" id="cols-detail-save">保存勾选到该记录</button></div>';
            det.innerHTML = `
                ${readonlyTip}
                <div style="font-size:12px;color:#6b7280;margin-bottom:6px;">固定列（始终导出）：</div>
                <div class="check-grid">${fixedHtml}</div>
                <div style="font-size:12px;color:#6b7280;margin:10px 0 6px;">可扩展列（${isBuiltin?'系统默认，不可修改':'可勾选修改'}）：</div>
                <div class="check-grid" id="cols-detail-grid">${extraHtml}</div>
                ${saveBtnHtml}
            `;
            document.querySelectorAll('.detail.open').forEach(d => { if (d!==det) d.classList.remove('open'); });
            det.classList.add('open');
            if (!isBuiltin) {
                const saveBtn = det.querySelector('#cols-detail-save');
                saveBtn.addEventListener('click', async () => {
                    det.querySelectorAll('input[data-col]').forEach(cb => {
                        item.columns = item.columns || {};
                        item.columns[cb.dataset.col] = cb.checked;
                    });
                    item.savedAt = Date.now();
                    await set({ [KEYS.COLS_HISTORY]: list });
                    // 如果当前正在使用这条，同步更新当前
                    const cur = await get(KEYS.COLS_CURRENT);
                    const curCols = cur[KEYS.COLS_CURRENT] || {};
                    // 判断是否是当前生效的：逐列按"生效口径"比较（未设置的键取代码默认值）
                    const allKeys = Object.keys({ ...curCols, ...item.columns });
                    const same = allKeys.every(k => isExtraColEnabled(curCols, k, defs) === isExtraColEnabled(item.columns, k, defs));
                    if (same) await set({ [KEYS.COLS_CURRENT]: { ...item.columns } });
                    toast('列配置已保存');
                    renderColsHistory();
                    det.classList.remove('open');
                });
            }
        }
    }

    async function clearHistory() {
        if (!confirm('确认清空全部历史导入配置？此操作不可恢复。')) return;
        await remove([KEYS.HISTORY, KEYS.DEFAULT_CONFIG]);
        renderHistory();
    }

    // ---------- 缓存/日志 ----------
    async function refreshCacheLog() {
        const s = await get([KEYS.TAG_CACHE, KEYS.CHANGE_LOG]);
        const raw = s[KEYS.TAG_CACHE] || {};
        const log = s[KEYS.CHANGE_LOG] || [];
        // v5.6.13：缓存结构为 { __domain, data }，与业务页面域名绑定；
        // 旧结构（裸 map，无 __domain）按「当前页面归属」兼容展示，不把 __domain/data 误计为条目。
        let domain = '';
        let entries = 0;
        if (raw && typeof raw === 'object' && raw.__domain) {
            domain = String(raw.__domain);
            entries = (raw.data && typeof raw.data === 'object') ? Object.keys(raw.data).length : 0;
        } else if (raw && typeof raw === 'object' && Object.keys(raw).length) {
            domain = '（旧版缓存，未绑定域名）';
            entries = Object.keys(raw).length;
        }
        if ($('cacheDomain')) $('cacheDomain').value = domain || '（暂无缓存）';
        $('cacheCount').value = `${entries} 条`;
        $('logCount').value = `${log.length} 条`;
        $('logPre').textContent = log.length
            ? log.slice(-200).map(l => `[${fmtTime(l.ts)}] ${l.action} | ${l.tagCode}${l.oldId!==undefined?' old='+l.oldId:''}${l.newId!==undefined?' new='+l.newId:''}${l.msg?' | '+l.msg:''}`).join('\n')
            : '(暂无日志)';
    }
    function toggleLog() { $('logDetail').classList.toggle('open'); }
    async function exportLogCsv() {
        const s = await get(KEYS.CHANGE_LOG);
        const log = s[KEYS.CHANGE_LOG] || [];
        if (!log.length) { toast('暂无日志', true); return; }
        const rows = [['时间','操作','采集编码','原ID','新ID','备注']];
        log.forEach(l => rows.push([fmtTime(l.ts), l.action, l.tagCode, l.oldId ?? '', l.newId ?? '', l.msg || '']));
        const csv = '\ufeff' + rows.map(r => r.map(v => {
            const s = String(v == null ? '' : v).replace(/"/g,'""');
            return `"${s}"`;
        }).join(',')).join('\n');
        const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `ID改动日志_${new Date().toISOString().slice(0,10).replace(/-/g,'')}.csv`;
        a.click();
        URL.revokeObjectURL(a.href);
    }
    async function clearCache() {
        if (!confirm('确认清空采集编码 ID 缓存？将清除全部已绑定域名的缓存，下次查询将重新链式查询并缓存全部编码。')) return;
        await remove(KEYS.TAG_CACHE);
        refreshCacheLog();
        toast('ID 缓存已清空');
    }
    async function clearLog() {
        if (!confirm('确认清空改动日志？')) return;
        await remove(KEYS.CHANGE_LOG);
        refreshCacheLog();
    }

    // ---------- 标准模板下载 ----------
    /* 模板文件随扩展打包在 templates/ 目录，由 options 页直接下载。
       options 页属于扩展自身源（chrome-extension://），可直接读取自身资源，
       无需额外权限，也不必将该文件暴露给普通网页。
       实现要点：先把模板读成 Blob 再用 blob: URL 触发下载——blob URL 与页面同源，
       浏览器一定采用 download 属性里的文件名（直接链 chrome-extension:// 时，
       部分环境会忽略 download 属性而落盘成默认名）。 */
    const TEMPLATE_PATH = 'templates/配置表标准模板.xlsx';
    const TEMPLATE_NAME = '配置表标准模板.xlsx';
    const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

    const errMsg = (e) => (e && e.message ? e.message : String(e));

    /* 兜底：直接以扩展内 URL 触发下载（blob 路径不可用时使用） */
    function anchorDownload(url) {
        const a = document.createElement('a');
        a.href = url;
        a.download = TEMPLATE_NAME;
        a.rel = 'noopener';
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        setTimeout(() => { try { a.remove(); } catch (_) {} }, 1000);
    }

    async function downloadTemplate() {
        let url;
        try {
            url = chrome.runtime.getURL(TEMPLATE_PATH);
        } catch (e) {
            toast('无法获取模板地址：' + errMsg(e), true);
            return;
        }
        try {
            const resp = await fetch(url);
            if (!resp.ok) throw new Error('HTTP ' + resp.status);
            const buf = await resp.arrayBuffer();
            if (!buf || buf.byteLength < 4) throw new Error('文件为空');
            const blob = new Blob([buf], { type: XLSX_MIME });
            const blobUrl = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = blobUrl;
            a.download = TEMPLATE_NAME;
            a.rel = 'noopener';
            a.style.display = 'none';
            document.body.appendChild(a);
            a.click();
            setTimeout(() => {
                try { a.remove(); } catch (_) {}
                try { URL.revokeObjectURL(blobUrl); } catch (_) {}
            }, 3000);
            toast('模板已开始下载：' + TEMPLATE_NAME + '（' + (buf.byteLength / 1024).toFixed(1) + ' KB）');
        } catch (e) {
            // Blob 路径失败时不阻断用户：退回直接链接下载
            anchorDownload(url);
            toast('已按链接方式下载模板（' + errMsg(e) + '）');
        }
    }

    // ---------- 事件委托（所有 data-act 按钮） ----------
    function bind() {
        $('downloadTemplate').addEventListener('click', downloadTemplate);
        $('saveApi').addEventListener('click', saveApi);
        $('resetApi').addEventListener('click', resetApi);
        $('saveDefaultTab').addEventListener('click', saveDefaultTab);
        $('forceSerial').addEventListener('change', syncForceSerialText);
        $('saveExport').addEventListener('click', saveExport);
        $('clearHistory').addEventListener('click', clearHistory);
        $('viewLog').addEventListener('click', toggleLog);
        $('exportLog').addEventListener('click', exportLogCsv);
        $('clearCache').addEventListener('click', clearCache);
        $('clearLog').addEventListener('click', clearLog);
        $('addRule').addEventListener('click', addRule);
        $('resetRuleToDefault').addEventListener('click', resetRuleToCodeDefault);
        $('addCols').addEventListener('click', addCols);
        $('resetColsToDefault').addEventListener('click', resetColsToCodeDefault);
        $('addAsmCols').addEventListener('click', addAsmCols);
        $('resetAsmColsToDefault').addEventListener('click', resetAsmColsToCodeDefault);

        // ===== 双层分区切换：顶层（通用设置 / 页面级设置）+ 页面级（产品加工 / 装配实际 / ...） =====
        // 每个锚点卡片归属：key = card.id，value = { top: 'general'|'page', page?: 'pm'|'asm' }
        // 后续新增插件/页面级选项卡，只需在此表追加 page 条目，并在 HTML 中加 .page-tab[data-page="xxx"] 与 .page-pane[data-page-pane="xxx"] 即可。
        const AREA_MAP = {
            // 通用设置（接口地址卡片没有 id，但本分区只剩「接口地址」「关于」两项）
            // 页面级设置 · 产品加工参数
            'template':       { top: 'page', page: 'pm' },
            'parse-rule':     { top: 'page', page: 'pm' },
            'config-history': { top: 'page', page: 'pm' },
            'cols':           { top: 'page', page: 'pm' },
            'cache-log':      { top: 'page', page: 'pm' },
            // 页面级设置 · 装配实际
            'asm-cols':       { top: 'page', page: 'asm' },
        };
        function switchTopTab(scope) {
            document.querySelectorAll('.top-tab').forEach(t => t.classList.toggle('active', t.dataset.top === scope));
            document.querySelectorAll('.top-pane').forEach(p => p.classList.toggle('active', p.dataset.topPane === scope));
        }
        function switchPageTab(page) {
            if (!page) return;
            document.querySelectorAll('.page-tab').forEach(t => t.classList.toggle('active', t.dataset.page === page));
            document.querySelectorAll('.page-pane').forEach(p => p.classList.toggle('active', p.dataset.pagePane === page));
        }
        document.querySelectorAll('.top-tab').forEach(t => t.addEventListener('click', () => switchTopTab(t.dataset.top)));
        document.querySelectorAll('.page-tab').forEach(t => t.addEventListener('click', () => switchPageTab(t.dataset.page)));
        // 根据锚点自动切到对应面板
        function ensureAreaVisible(area) {
            const info = AREA_MAP[area];
            if (!info) return;
            if (info.top) switchTopTab(info.top);
            if (info.page) switchPageTab(info.page);
        }
        // 暴露给 focusCard 使用
        window.__calbOptsEnsureArea = ensureAreaVisible;

        document.addEventListener('click', (e) => {
            const btn = e.target.closest('button[data-act]');
            if (!btn) return;
            handleAction(btn.dataset.area, btn.dataset.act, btn.dataset.id, btn);
        });
    }

    // ---------- 卡片定位（跳转锚点收口） ----------
    /* 入口面板的「⚙ 型号解析 / 📂 导入配置表 / ⚙ 导出文件列表」会打开本页并带 #hash 定位，
       对应锚点分别是 parse-rule / config-history / cols。
       原生 hash 滚动有两个问题：
         ① 本页表格是异步渲染的，渲染完成后版面变高，目标卡片会被顶偏；
         ② 已打开本页时再次点击同一按钮，hash 未变化不会触发 hashchange。
       这里统一收口：加载后（含渲染后）定位一次 + hashchange 监听 + 运行时消息广播。 */
    let _pendingFocusArea = null;

    function focusCard(area, smooth) {
        if (!area) return false;
        const el = document.getElementById(area);
        if (!el) return false;
        // 先切到对应顶层分区 + 页面 tab（如果锚点位于折叠的 pane 内）
        if (typeof window.__calbOptsEnsureArea === 'function') {
            window.__calbOptsEnsureArea(area);
        }
        // 切换 pane 后需要等一帧让 display:block 生效，再读取 getBoundingClientRect 才准确
        const doScroll = () => {
            const top = Math.max(0, el.getBoundingClientRect().top + window.pageYOffset - 16);
            try {
                window.scrollTo({ top: top, behavior: smooth ? 'smooth' : 'auto' });
            } catch (_) {
                window.scrollTo(0, top);
            }
            el.classList.remove('card-focus');
            void el.offsetWidth;
            el.classList.add('card-focus');
            clearTimeout(el._focusTimer);
            el._focusTimer = setTimeout(() => el.classList.remove('card-focus'), 1700);
        };
        requestAnimationFrame(doScroll);
        return true;
    }

    function focusFromHash(smooth) {
        const area = (location.hash || '').replace(/^#/, '');
        if (!area) return false;
        return focusCard(area, smooth);
    }

    if (chrome.runtime && chrome.runtime.onMessage) {
        chrome.runtime.onMessage.addListener((msg) => {
            if (!msg || msg.type !== 'options_focus') return;
            if (document.readyState === 'loading') _pendingFocusArea = msg.area;
            else focusCard(msg.area, true);
        });
    }
    window.addEventListener('hashchange', () => focusFromHash(true));

    // ---------- init ----------
    /* ================= 版本号单一来源 =================
     * 全工程版本号只在 manifest.json 的 version 定义一次，
     * 备用配置页（关于区 / 页脚）在运行时读取，避免出现多处版本号不同步。
     */
    function renderAppVersion() {
        let ver = '-';
        try {
            ver = (chrome.runtime.getManifest && chrome.runtime.getManifest().version) || '-';
        } catch (_) {}
        const nodes = document.querySelectorAll('.app-version');
        for (let i = 0; i < nodes.length; i++) nodes[i].textContent = ver;
    }

    document.addEventListener('DOMContentLoaded', async () => {
        renderAppVersion();
        bind();
        bindConfigDetailModal();
        // v5.6.18 U6：进入页面时先按 hash 提前切到对应顶层/页面 Tab（例如面板里
        // 「⚙ 导出列配置」跳转 options.html#asm-cols）。此前在 await 后才 focusCard，
        // 而 focusCard 里虽调 ensureAreaVisible 切 Tab，但同帧内 display:block 刚切换
        // 布局未稳定，getBoundingClientRect() 仍读 0，导致滚动定位停在通用设置页。
        // 这里在数据加载前就先切到目标 Tab，让后续异步渲染在正确 pane 内完成。
        const preArea = _pendingFocusArea || (location.hash || '').replace(/^#/, '');
        if (preArea && typeof window.__calbOptsEnsureArea === 'function') {
            try { window.__calbOptsEnsureArea(preArea); } catch (_) {}
        }
        await ensureBuiltinDefaults();
        await Promise.all([loadApi(), loadExport(), loadDefaultTab()]);
        await Promise.all([renderHistory(), renderRuleHistory(), renderColsHistory(), renderAsmColsHistory()]);
        await refreshCacheLog();

        // 数据渲染完成后再定位一次：异步表格渲染会改变版面高度，早定位会被顶偏
        const initialArea = _pendingFocusArea || (location.hash || '').replace(/^#/, '');
        if (initialArea) {
            _pendingFocusArea = null;
            // 一帧 + 80ms + 320ms 三次滚动兜底（display:block 切换、表格异步渲染都会改变版面）
            requestAnimationFrame(() => focusCard(initialArea, false));
            setTimeout(() => { try { if (typeof window.__calbOptsEnsureArea === 'function') window.__calbOptsEnsureArea(initialArea); } catch (_) {} focusCard(initialArea, false); }, 80);
            setTimeout(() => focusCard(initialArea, true), 320);
        }

        // storage 变化时实时刷新
        chrome.storage.onChanged.addListener((changes, area) => {
            if (area !== 'local') return;
            if (changes[KEYS.HISTORY] || changes[KEYS.DEFAULT_CONFIG] || changes[KEYS.DEFAULT_CONFIG_AT]) renderHistory();
            if (changes[KEYS.RULE_HISTORY] || changes[KEYS.RULE_DEFAULT] || changes[KEYS.RULE_DEFAULT_AT] || changes[KEYS.RULE_CURRENT]) renderRuleHistory();
            if (changes[KEYS.COLS_HISTORY] || changes[KEYS.COLS_DEFAULT] || changes[KEYS.COLS_DEFAULT_AT] || changes[KEYS.COLS_CURRENT] || changes[KEYS.EXTRA_COLUMNS_META]) renderColsHistory();
            if (changes[KEYS.ASM_COLS_HISTORY] || changes[KEYS.ASM_COLS_DEFAULT] || changes[KEYS.ASM_COLS_DEFAULT_AT] ||
                changes[KEYS.ASM_COLS_CURRENT] || changes[KEYS.ASM_EXTRA_COLUMNS_META]) renderAsmColsHistory();
            if (changes[KEYS.TAG_CACHE] || changes[KEYS.CHANGE_LOG]) refreshCacheLog();
        });
    });
})();
