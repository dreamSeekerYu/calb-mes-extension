/**
 * core/runLogger.js —— 运行日志收集器（isolated world）
 *
 * 职责：
 *   1. 在一次运行期间收集所有日志条目（calb-mes-progress 的 log 字段 + calb-mes-console 桥接日志 + 内部事件）
 *   2. 每条日志带 { ts, level, text, fileKey }，fileKey 用于按文件分组
 *   3. 运行结束后，按 fileKey 分组、组内按 ts 升序排列，生成结构化 txt 文本并触发浏览器下载
 *
 * 分组规则（fileKey 推断）：
 *   - 调用方显式传入 fileKey 时优先使用
 *   - 否则从日志文本中用正则提取首个 [xxx] 或 [xxx-xxx] 前缀作为分组 key
 *   - 提取不到的归入「系统/其他」组
 *
 * 系统分组排序：
 *   - 「运行概要」固定在最前（由 finish() 时注入）
 *   - 其后按"首个日志时间"升序排列各文件分组
 *   - 「系统/其他」固定在最后
 */
(function () {
  'use strict';

  const LOG = (window.CALB_MES_LOG = window.CALB_MES_LOG || {});

  let entries = [];       // Array<{ts:number, level:string, text:string, fileKey:string}>
  let runMeta = null;     // { startedAt, queryMode, cpkEnabled, codeCount, ... }
  let finished = false;

  // 从日志文本中提取文件分组 key：
  //   匹配行首的 [xxx] 或 [xxx-xxx]，例如：
  //     "[2-单个模组涂胶量(1P42S)] 查询成功，返回 78 行"  → key="2-单个模组涂胶量(1P42S)"
  //     "[电芯间AC耐压漏电流] Cpk=6.4195 ..."            → key="电芯间AC耐压漏电流"
  //     "[配置表 ID 已回填...]"（历史日志，v5.6.13 起不再产出回填文件）→ key="配置表 ID 已回填..."
  //   不匹配的返回 null
  const FILE_KEY_RE = /^\s*\[([^\[\]]{1,80})\]/;

  function inferFileKey(text) {
    if (!text) return null;
    // 去除 ANSI 颜色残留、%c 样式残留、前导 emoji
    const cleaned = String(text)
      .replace(/\x1b\[[0-9;]*m/g, '')
      .replace(/<[^>]+>/g, '')
      .replace(/^[\s\u00a0\ud83c-\udbff\udc00-\udfff\ufe0f\u200b\u200b-\u2060]+/, '')
      .replace(/^(?:✅|❌|⚠️|⏱️|📊|📦|📐|📌|⏰|🔪|🔀|⏭️|📋|ℹ️|🎉|🔍|▶|▼|💾|📥|📤|🗑️|🔄)\s*/g, '');
    const m = cleaned.match(FILE_KEY_RE);
    if (!m) return null;
    let key = m[1].trim();
    // 过滤掉明显不是文件名的系统前缀（例如 "完成"、"跳过"、"错误"、"自动补全" 开头）
    if (/^(完成|跳过|错误|自动补全|开始|准备|注入|启动)/.test(key)) return null;
    return key;
  }

  function levelWeight(level) {
    switch (level) {
      case 'error': return 4;
      case 'warn':  return 3;
      case 'ok':
      case 'success': return 1;
      case 'info':
      case 'log':   return 0;
      default:      return 0;
    }
  }

  function start(meta) {
    entries = [];
    finished = false;
    runMeta = Object.assign({
      startedAt: Date.now(),
      queryMode: '-',
      cpkEnabled: false,
      codeCount: 0,
      timeRangeLabel: '-'
    }, meta || {});
  }

  /**
   * 添加一条日志
   * @param {string} text   纯文本内容（HTML 会被剥离）
   * @param {object} opts   { level?: 'log'|'info'|'ok'|'warn'|'error', fileKey?: string, ts?: number }
   */
  function add(text, opts) {
    if (finished) return;
    const o = opts || {};
    const plain = String(text == null ? '' : text)
      .replace(/<[^>]+>/g, '')       // 剥离 html 标签
      .replace(/\u00a0/g, ' ')
      .replace(/\s+$/g, '');
    if (!plain) return;
    const ts = o.ts || Date.now();
    const fileKey = o.fileKey || inferFileKey(plain) || '__system__';
    entries.push({
      ts,
      level: o.level || 'log',
      text: plain,
      fileKey
    });
  }

  function _fmtTs(ts) {
    const d = new Date(ts);
    const pad = n => String(n).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3,'0')}`;
  }

  function _fmtDuration(ms) {
    const totalSec = Math.round(ms / 1000);
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    if (h > 0) return `${h}时${m}分${s}秒`;
    if (m > 0) return `${m}分${s}秒`;
    return `${s}秒`;
  }

  function _stripEmoji(text) {
    return String(text).replace(/[\u{1F300}-\u{1F9FF}]|[\u{2600}-\u{27BF}]|\uFE0F/guy, '').trim();
  }

  /**
   * 结束收集，分组排序后生成 txt 文本并触发下载
   * @param {object} summary  { normal, virtual, total, failed, cpkTotal, cpkPassed, cpkFailed, cpkNA, durationMs, startedAt, finishedAt }
   */
  function finish(summary) {
    if (finished) return null;
    finished = true;
    const now = new Date();
    const startedAt = (runMeta && runMeta.startedAt) || (summary && summary.startedAt) || (now.getTime() - (summary && summary.durationMs || 0));
    const finishedAt = (summary && summary.finishedAt) || now.getTime();
    const durationMs = (summary && summary.durationMs) || (finishedAt - startedAt);

    // ==== 分组 ====
    const groups = new Map(); // fileKey -> { key, firstTs, entries: [] }
    entries.forEach(e => {
      if (!groups.has(e.fileKey)) {
        groups.set(e.fileKey, { key: e.fileKey, firstTs: e.ts, entries: [] });
      }
      const g = groups.get(e.fileKey);
      g.entries.push(e);
      if (e.ts < g.firstTs) g.firstTs = e.ts;
    });

    // 系统组单独处理
    const sysGroup = groups.get('__system__');
    groups.delete('__system__');

    // 文件组按 firstTs 升序
    const fileGroups = Array.from(groups.values()).sort((a, b) => a.firstTs - b.firstTs);

    // ==== 构建 txt ====
    const lines = [];
    const pad = n => String(n).padStart(2, '0');
    const Y = now.getFullYear(), M = pad(now.getMonth()+1), D = pad(now.getDate());
    const hh = pad(now.getHours()), mm = pad(now.getMinutes()), ss = pad(now.getSeconds());
    const fileStamp = `${Y}${M}${D}_${hh}${mm}${ss}`;

    lines.push('============================================================');
    lines.push('  CALB MES 数据导出助手 —— 运行日志');
    lines.push('============================================================');
    lines.push('');
    lines.push(`【导出时间】${Y}-${M}-${D} ${hh}:${mm}:${ss}`);
    lines.push(`【开始时间】${_fmtTsFull(startedAt)}`);
    lines.push(`【结束时间】${_fmtTsFull(finishedAt)}`);
    lines.push(`【总 耗 时】${_fmtDuration(durationMs)}`);
    lines.push(`【查询模式】${runMeta && runMeta.queryMode ? (runMeta.queryMode === 1 ? '① 包码+采集项' : '② 时间区间+采集项') : '-'}`);
    lines.push(`【CPK 开关】${runMeta && runMeta.cpkEnabled ? '开启' : '关闭'}`);
    if (runMeta && runMeta.timeRangeLabel && runMeta.timeRangeLabel !== '-') {
      lines.push(`【时间区间】${runMeta.timeRangeLabel}`);
    }
    lines.push(`【包码数量】${runMeta && runMeta.codeCount != null ? runMeta.codeCount : '-'}`);
    lines.push('');
    lines.push('------------------------------------------------------------');
    lines.push('  运行结果汇总');
    lines.push('------------------------------------------------------------');
    if (summary) {
      lines.push(`  总任务数：${summary.total != null ? summary.total : '-'}`);
      lines.push(`  ✅ 成功：${summary.success != null ? summary.success : '-'}`);
      lines.push(`  ❌ 失败：${summary.failed != null ? summary.failed : '-'}`);
      lines.push(`  ⏭️ 跳过：${summary.skipped != null ? summary.skipped : '-'}`);
      lines.push(`  📦 常规导出：${summary.normal != null ? summary.normal : '-'}`);
      lines.push(`  📦 虚拟导出：${summary.virtual != null ? summary.virtual : '-'}`);
      if (summary.cpkTotal > 0) {
        lines.push(`  📐 Cpk 汇总：共 ${summary.cpkTotal} 个测点，达标(Cpk≥1.33) ${summary.cpkPassed}，未达标 ${summary.cpkFailed}，无法计算 ${summary.cpkNA}`);
      }
    }
    lines.push('');

    // ==== 各文件分组 ====
    fileGroups.forEach((g, gi) => {
      const title = g.key;
      lines.push('============================================================');
      lines.push(`  [${gi + 1}] ${title}`);
      lines.push('============================================================');
      // 组内按 ts 升序
      g.entries.sort((a, b) => a.ts - b.ts);
      g.entries.forEach(e => {
        const tag = { error: '❌', warn: '⚠️', ok: '✅', success: '✅' }[e.level] || '·';
        lines.push(`  [${_fmtTs(e.ts)}] ${tag} ${_stripEmoji(e.text)}`);
      });
      lines.push('');
    });

    // ==== 系统/其他 组放最后 ====
    if (sysGroup && sysGroup.entries.length > 0) {
      lines.push('============================================================');
      lines.push('  [系统/其他]');
      lines.push('============================================================');
      sysGroup.entries.sort((a, b) => a.ts - b.ts);
      sysGroup.entries.forEach(e => {
        const tag = { error: '❌', warn: '⚠️', ok: '✅', success: '✅' }[e.level] || '·';
        lines.push(`  [${_fmtTs(e.ts)}] ${tag} ${_stripEmoji(e.text)}`);
      });
      lines.push('');
    }

    lines.push('============================================================');
    lines.push('  日志结束');
    lines.push('============================================================');

    const txt = lines.join('\n');

    // ==== 触发下载 ====
    const fname = `运行日志_${fileStamp}.txt`;
    try {
      const blob = new Blob([txt], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fname;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      setTimeout(() => {
        try { document.body.removeChild(a); } catch (_) {}
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }, 100);
    } catch (e) {
      console.error('[CALB][runLogger] 日志文件下载失败：', e);
    }

    return { fileName: fname, text: txt, entryCount: entries.length };
  }

  function _fmtTsFull(ts) {
    const d = new Date(ts);
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function getEntries() { return entries.slice(); }
  function getEntryCount() { return entries.length; }
  function isFinished() { return finished; }

  LOG.start = start;
  LOG.add = add;
  LOG.finish = finish;
  LOG.getEntries = getEntries;
  LOG.getEntryCount = getEntryCount;
  LOG.isFinished = isFinished;
  LOG.inferFileKey = inferFileKey;
})();
