/* ================================================================
 * task.test.js —— v3.9.24 任务进度弹窗 / 状态机专项回归
 *   在 jsdom 中真实加载 content.js + taskStyle/taskManager/taskModal，
 *   覆盖：入口按钮渲染、计划生成、点阵铺格、状态变色、重试橙色环、
 *         失败+重试独特效果、关闭/重开状态不丢、Esc 关闭、徽标数字。
 * ================================================================ */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { JSDOM } = require('jsdom');

const EXT = fs.existsSync(path.resolve(__dirname, '../..'))
  ? path.resolve(__dirname, '../..')
  : path.resolve(__dirname, '../..');
const CONTENT = fs.readFileSync(path.join(EXT, 'content.js'), 'utf8');
const TASKMGR = fs.readFileSync(path.join(EXT, 'core/taskManager.js'), 'utf8');
const TASKSTYLE = fs.readFileSync(path.join(EXT, 'core/taskStyle.js'), 'utf8');
const TASKMODAL = fs.readFileSync(path.join(EXT, 'core/taskModal.js'), 'utf8');
const RUNLOGGER = fs.readFileSync(path.join(EXT, 'core/runLogger.js'), 'utf8');

let pass = 0, fail = 0;
function T(name, fn){ try { fn(); pass++; console.log('  ✅ '+name); } catch(e){ fail++; console.log('  ❌ '+name+' — '+e.message); } }

const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
  url: 'http://10.79.4.133/calb_mes/report/product/data/query/ui',
  runScripts: 'outside-only', pretendToBeVisual: true,
});
const win = dom.window;
// chrome mock
win.chrome = {
  storage:{local:{get(o,cb){cb({});},set(){},onChanged:{addListener(){},removeListener(){}}},sync:{get(o,cb){cb({});},set(){}}},
  runtime:{getURL:p=>'chrome-extension://test/'+p,sendMessage(){},lastError:null},
};
win.CSS = win.CSS || {};
if (!win.CSS.escape) win.CSS.escape = s => String(s).replace(/[^a-zA-Z0-9_\u00a0-\uffff-]/g, ch => '\\'+ch);
const _origAttach = win.Element.prototype.attachShadow;
win.Element.prototype.attachShadow = function(init){ return _origAttach.call(this, Object.assign({}, init, {mode:'open'})); };
let _fetchedCore = {};
win.fetch = async (url) => {
  let p = String(url||''); if(p.startsWith('chrome-extension://test/')) p=p.replace('chrome-extension://test/','');
  // 拦截 core/task*：content.js 自己 fetch 加载会导致重复，我们手动 eval 注入即可
  if (/core\/task(Modal|Manager|Style|Op)\.js$/.test(p)) {
    return {text: async()=>'/* intercepted by test */'};
  }
  const full = path.join(EXT, p);
  if(!fs.existsSync(full)) return {text: async()=>{throw new Error('nf:'+p);}};
  return {text: async()=>fs.readFileSync(full,'utf8')};
};
// chrome mock 补全（与真实 Chrome API 结构一致：storage.onChanged 不在 storage.local 下）
win.chrome = {
  storage:{
    local:{get(o,cb){cb({});},set(){}},
    sync:{get(o,cb){cb({});},set(){}},
    onChanged:{addListener(){},removeListener(){}},
  },
  runtime:{getURL:p=>'chrome-extension://test/'+p,sendMessage(){},lastError:null,onMessage:{addListener(){}}},
};
// 先注入 taskStyle/taskManager/taskModal（直接 eval 在 win 内）
win.eval(TASKSTYLE);
win.eval(TASKMGR);
win.eval(TASKMODAL);
win.eval(RUNLOGGER);
win.eval(CONTENT);

function sleep(ms){ return new Promise(r=>setTimeout(r,ms)); }

(async () => {
  await sleep(200); // 等 fetch 异步加载完成
  const host = win.document.getElementById('calb-mes-panel-host');
  assert.ok(host, '面板 host 已渲染');
  const shadow = host.shadowRoot;
  assert.ok(shadow, 'shadow root 可达（测试时为 open）');

  // 打开面板
  const fab = win.document.getElementById('calb-mes-fab');
  assert.ok(fab, 'FAB 按钮存在');
  fab.dispatchEvent(new win.Event('click',{bubbles:true}));
  await sleep(60);

  function $(s){ return shadow.querySelector(s); }
  function $$(s){ return Array.from(shadow.querySelectorAll(s)); }

  T('T01 标题栏已渲染「任务进度」按钮', () => {
    const btn = $('.hd .taskmgr-btn');
    assert.ok(btn, '任务进度按钮存在');
    assert.ok(btn.disabled, '初始按钮置灰（未开始任务）');
  });

  T('T02 点击查询按钮派发 plan 事件后弹窗自动弹出、点阵已铺格', () => {
    // 手动触发 plan 事件（模拟 runner.js 构造计划后发信号）
    const TASK = win.CALB_MES_TASK;
    TASK.plan({
      mode:'code', isManual:false, cpkEnabled:true, codeCount:5, timeRangeLabel:'-',
      groups:[{id:'g_1',title:'1-测试A',tasks:[
        {id:'t_1_0',kind:'measure',label:'A1'},{id:'t_1_1',kind:'measure',label:'A2'},{id:'t_1_2',kind:'measure',label:'A3'}
      ]},{id:'g_2',title:'2-测试B',tasks:[
        {id:'t_2_0',kind:'measure',label:'B1'},{id:'t_2_1',kind:'measure',label:'B2'}
      ]}]
    });
    assert.ok($('.taskmgr-mask'), '弹窗 mask 已插入');
    assert.strictEqual($('.taskmgr-mask').style.display, 'flex', '弹窗自动弹出 (display:flex)');
    assert.strictEqual($$('.taskmgr-group').length, 2, '共 2 个分组');
    assert.strictEqual($$('.taskmgr-cell').length, 5, '共 5 个格子');
    assert.ok($('.taskmgr-cell.pending'), '初始格子都是 pending 灰白色');
    assert.strictEqual($('.taskmgr-stat.total .v').textContent, '5', '总请求数=5');
  });

  T('T03 状态流转 pending→running→success 黄色→绿色', () => {
    const TASK = win.CALB_MES_TASK;
    TASK.start('t_1_0');
    assert.ok($('[data-tid="t_1_0"]').classList.contains('running'), 't_1_0 变黄色 running');
    TASK.succeed('t_1_0', {rows:10, tookMs:200});
    assert.ok($('[data-tid="t_1_0"]').classList.contains('success'), 't_1_0 变绿色 success');
    assert.strictEqual($('.taskmgr-stat.ok .v').textContent, '1', '成功计数+1');
  });

  T('T04 重试：失败+重试独特效果（橙红渐变+警示环）→ 最终成功', () => {
    const TASK = win.CALB_MES_TASK;
    TASK.start('t_1_1');
    TASK.fail('t_1_1', 'HTTP 500');
    assert.ok($('[data-tid="t_1_1"]').classList.contains('failed'), '先红');
    TASK.retry('t_1_1', 'HTTP 500');
    assert.ok($('[data-tid="t_1_1"]').classList.contains('retry'), '重试时为橙红 retry 态，有警示环动效');
    TASK.succeed('t_1_1', {rows:8});
    const c = $('[data-tid="t_1_1"]');
    assert.ok(c.classList.contains('success'), '重试后成功变绿');
    assert.ok(c.classList.contains('has-retries'), '曾重试过的格子有橙色外环标记');
  });

  T('T05 最终失败保留红色 failed 态', () => {
    const TASK = win.CALB_MES_TASK;
    TASK.start('t_1_2');
    TASK.retry('t_1_2', '超时1');
    TASK.retry('t_1_2', '超时2');
    TASK.fail('t_1_2', '最终失败');
    const c = $('[data-tid="t_1_2"]');
    assert.ok(c.classList.contains('failed'), '重试多次仍失败 → 红色');
  });

  T('T06 skip 标记为斜纹灰 + 总进度统计正确', () => {
    const TASK = win.CALB_MES_TASK;
    TASK.start('t_2_0'); TASK.succeed('t_2_0', {rows:1});
    TASK.skip('t_2_1', '前置失败已跳过');
    assert.ok($('[data-tid="t_2_1"]').classList.contains('skipped'), 'skip 是斜纹灰');
    assert.strictEqual($('.taskmgr-bar > i').style.width, '100%', '全部任务完结，进度条 100%');
  });

  T('T07 关闭弹窗✕后，通过「任务进度」按钮可再次打开，状态不丢失', () => {
    $('.taskmgr-close').dispatchEvent(new win.Event('click',{bubbles:true}));
    assert.strictEqual($('.taskmgr-mask').style.display, 'none', '关闭后隐藏');
    $('.hd .taskmgr-btn').dispatchEvent(new win.Event('click',{bubbles:true}));
    assert.strictEqual($('.taskmgr-mask').style.display, 'flex', '按钮可重新打开');
    assert.strictEqual($$('.taskmgr-cell').length, 5, '状态保留：仍是 5 个格子');
    assert.ok($('[data-tid="t_1_0"]').classList.contains('success'), 't_1_0 仍是成功');
    assert.ok($('[data-tid="t_1_2"]').classList.contains('failed'), 't_1_2 仍是失败');
  });

  T('T08 Esc 键优先关闭弹窗（事件捕获）', async () => {
    // 确保弹窗先处于打开态
    $('.hd .taskmgr-btn').dispatchEvent(new win.Event('click',{bubbles:true}));
    await sleep(20);
    const ev = new win.KeyboardEvent('keydown', {key:'Escape', bubbles:true, cancelable:true});
    win.document.body.dispatchEvent(ev);
    await sleep(20);
    assert.strictEqual($('.taskmgr-mask').style.display, 'none', 'Esc 关闭');
  });

  T('T09 徽标数字：最终 3 成功 / 1 失败 / 1 跳过', () => {
    $('.hd .taskmgr-btn').dispatchEvent(new win.Event('click',{bubbles:true}));
    const badge = $('.hd .taskmgr-badge');
    assert.ok(badge, '徽标存在');
    assert.ok(badge.classList.contains('err'), '有失败时徽标变红');
    assert.ok(badge.textContent.indexOf('1')!==-1, '徽标显示失败数量 1');
  });

  T('T10 悬停卡片展示文件/测点/状态', async () => {
    const c = $('[data-tid="t_1_1"]');
    c.dispatchEvent(new win.Event('mouseover',{bubbles:true}));
    await sleep(10);
    const tip = $('.taskmgr-tip');
    assert.ok(tip && tip.style.display !== 'none', '悬停卡片显示');
    assert.ok(tip.textContent.indexOf('测试A') !== -1 || tip.textContent.indexOf('A1')!==-1 || tip.textContent.indexOf('成功')!==-1, '卡片含状态/文件信息');
    c.dispatchEvent(new win.Event('mouseout',{bubbles:true}));
  });

  T('T11 多次查询不串扰：新 plan 重置所有格子', () => {
    const TASK = win.CALB_MES_TASK;
    TASK.plan({mode:'time', isManual:true, cpkEnabled:false, codeCount:0, timeRangeLabel:'2026-10-25 00:00 ~ 23:59',
      groups:[{id:'g_m1',title:'001-手动1',tasks:[{id:'t_m1_0',kind:'measure',label:'m1'}]}]});
    assert.strictEqual($$('.taskmgr-group').length, 1, '新 run 只保留 1 个分组');
    assert.strictEqual($$('.taskmgr-cell').length, 1, '新 run 只保留 1 个格子');
    assert.ok($('[data-tid="t_m1_0"]').classList.contains('pending'), '新格子初始 pending');
    assert.strictEqual($('.taskmgr-head .taskmgr-sub').textContent.indexOf('时间区间')!==-1, true, '副标题切换为时间模式描述');
  });

  console.log('\n===== 结果 =====');
  console.log(`通过 ${pass} / 失败 ${fail}`);
  if (fail>0) process.exit(1);
})();
