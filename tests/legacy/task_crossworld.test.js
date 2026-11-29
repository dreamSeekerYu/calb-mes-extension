/* ================================================================
 * task_crossworld.test.js —— 跨 world 事件通道专项
 * 模拟主世界通过 postMessage + 队列双通道发事件，验证 taskManager 接收并派发。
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
win.chrome = {
  storage:{
    local:{get(o,cb){cb({});},set(){}},
    sync:{get(o,cb){cb({});},set(){}},
    onChanged:{addListener(){},removeListener(){}},
  },
  runtime:{getURL:p=>'chrome-extension://test/'+p,sendMessage(){},lastError:null,onMessage:{addListener(){}}},
};
win.CSS = win.CSS || {};
if (!win.CSS.escape) win.CSS.escape = s => String(s).replace(/[^a-zA-Z0-9_\u00a0-\uffff-]/g, ch => '\\'+ch);
const _origAttach = win.Element.prototype.attachShadow;
win.Element.prototype.attachShadow = function(init){ return _origAttach.call(this, Object.assign({}, init, {mode:'open'})); };
win.fetch = async (url) => {
  let p = String(url||''); if(p.startsWith('chrome-extension://test/')) p=p.replace('chrome-extension://test/','');
  if (/core\/task(Modal|Manager|Style|Op)\.js$/.test(p)) return {text: async()=>'/* intercepted */'};
  const full = path.join(EXT, p);
  if(!fs.existsSync(full)) return {text: async()=>{throw new Error('nf:'+p);}};
  return {text: async()=>fs.readFileSync(full,'utf8')};
};
win.eval(TASKSTYLE);
win.eval(TASKMGR);
win.eval(TASKMODAL);
win.eval(RUNLOGGER);
win.eval(CONTENT);

function sleep(ms){ return new Promise(r=>setTimeout(r,ms)); }

(async () => {
  await sleep(300);
  const host = win.document.getElementById('calb-mes-panel-host');
  const shadow = host.shadowRoot;
  const fab = win.document.getElementById('calb-mes-fab');
  fab.dispatchEvent(new win.Event('click',{bubbles:true}));
  await sleep(100);
  function $(s){ return shadow.querySelector(s); }
  function $$(s){ return Array.from(shadow.querySelectorAll(s)); }

  // 先订阅 plan 事件，验证双通道 postMessage 能被 taskManager 收到并转派发
  let planReceived = null;
  win.document.addEventListener('calb-mes-task-plan', (e)=>{ planReceived = e.detail; });

  // 通道 A：postMessage
  win.postMessage({
    __calb_mes_task__: true, op:'plan', seq:1, runId:'r_cw_a',
    payload: { mode:'code', isManual:false, cpkEnabled:true, codeCount:5, timeRangeLabel:'-',
      groups:[{id:'g_1',title:'1-测试A',tasks:[{id:'t_1_0',kind:'measure',label:'A1'}]}] }
  }, '*');
  await sleep(50);

  T('CW01 通道A postMessage 能被 taskManager 收到并派发 calb-mes-task-plan', () => {
    assert.ok(planReceived, 'calb-mes-task-plan 事件被派发');
    assert.ok(planReceived.runId, 'runId 非空');
    assert.strictEqual(planReceived.run.total, 1, 'total=1（收到了刚发的 plan）');
  });

  // 通道 B：轮询队列（手动 push 到 __CALB_MES_TASK_Q__）
  let statusReceived = 0;
  win.document.addEventListener('calb-mes-task-status', ()=>{ statusReceived++; });
  win.__CALB_MES_TASK_Q__ = win.__CALB_MES_TASK_Q__ || [];
  // 先发一个 start 事件到队列
  win.__CALB_MES_TASK_Q__.push({
    __calb_mes_task__: true, op:'start', seq:2, runId:'r_cw_a',
    payload: { taskId: 't_1_0' }
  });
  await sleep(120); // 轮询间隔 50ms，等 2 轮

  T('CW02 通道B __CALB_MES_TASK_Q__ 轮询能被 taskManager 消费并派发 calb-mes-task-status', () => {
    assert.ok(statusReceived >= 1, 'status 事件被派发 count='+statusReceived);
  });

  // 验证 taskModal 最终呈现 1 个绿色/黄色格子（running 态）
  T('CW03 双通道事件最终同步到 taskModal：1 个格子处于 running 或 success 态', () => {
    const cells = $$('.taskmgr-cell');
    assert.strictEqual(cells.length, 1, '应铺 1 个格子，实际='+cells.length);
    const cls = cells[0].className;
    assert.ok(/running|pending/.test(cls), '格子状态类包含 running/pending，class='+cls);
  });

  // 再发 succeed（通过 postMessage），验证状态流转到 success
  win.postMessage({
    __calb_mes_task__: true, op:'succeed', seq:3, runId:'r_cw_a',
    payload: { taskId:'t_1_0', extra:{ rows:100, tookMs:250 } }
  }, '*');
  await sleep(50);
  T('CW04 succeed 经 postMessage 通道传递后，格子变为 success 绿色', () => {
    const cells = $$('.taskmgr-cell');
    assert.ok(cells[0].classList.contains('success'), 'success 类被添加，class='+cells[0].className);
  });

  console.log('\n===== 结果 =====');
  console.log(`通过 ${pass} / 失败 ${fail}`);
  process.exit(fail>0?1:0);
})();
