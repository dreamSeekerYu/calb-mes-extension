// 真实 Chrome 驱动：加载 v5.6.17 → 打开 mes 页 → 注入 mock 触发一组 kMaterial 任务 → 悬停第一个格子 → 读 tooltip 四行
const path = require('path');
const { execSync, execFileSync } = require('child_process');

const ROOT = '/home/user/workspace/9140018430646251820';
const EXT = require('./_stage').extDir();

// chrome 启动
const CDP = require('/opt/cdp-connector');

async function main(){
  await CDP.connect();
  const T = await CDP.newTab({url:'about:blank'});
  await CDP.loadExtension(T, EXT);
  await CDP.goto(T, 'http://mes.local.test/calb/ly/product/process/dataView');
  await CDP.sleep(1500);

  // 打开面板
  await T.Runtime.evaluate({
    expression: `(() => {
      const fab = document.getElementById('calb-mes-fab');
      if(fab) fab.click();
    })()`,
    awaitPromise: false
  });
  await CDP.sleep(800);

  // 切换到 material-trace tab
  await T.Runtime.evaluate({
    expression: `(() => {
      const hr = document.getElementById('calb-mes-panel-host').shadowRoot;
      const btns = hr.querySelectorAll('.proj-tab');
      for(const b of btns){
        if(b.textContent.includes('客供条码追溯')){ b.click(); break; }
      }
    })()`,
    awaitPromise: false
  });
  await CDP.sleep(500);

  // 注入 mock fetch（拦截 rawMaterialQuery，立即返回 1 条模拟行）
  await T.Page.addScriptToEvaluateOnNewDocument({source: `
    window.__MT_TRIGGERED__ = [];
    const _origFetch = window.fetch;
    window.fetch = async function(url, opts){
      if(typeof url === 'string' && url.includes('/calb/material/lot/rel/rawMaterialQuery')){
        window.__MT_TRIGGERED__.push({url, opts});
        return new Response(JSON.stringify({
          success: true, total: 1, rows: [{
            parentMaterialLotCode:'PROD1', parentMaterialCode:'PC1', parentMaterialName:'产品名',
            materialLotCode:'MAT1', materialCode:'MC1', materialName:'原材料名',
            kMaterialLotCode:'KMAT1', kMaterialCode:'KMC1', kMaterialName:'客供件名',
            employeeName:'张三', lastUpdateDate:'2026-11-03 10:00:00'
          }]
        }), {status:200, headers:{'Content-Type':'application/json'}});
      }
      return _origFetch.apply(this, arguments);
    };
  `});
  await CDP.sleep(200);

  // 在客供件条码输入框填入 2 行（模拟 2 个请求），点开始查询
  await T.Runtime.evaluate({
    expression: `(() => {
      const hr = document.getElementById('calb-mes-panel-host').shadowRoot;
      const root = hr.querySelector('[data-plugin-id="material-trace"]').shadowRoot;
      const txt = root.querySelector('#mt-k-codes');
      // 触发 React-like 输入：直接设值并派发 input 事件
      const nativeInputValueSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype,'value').set;
      nativeInputValueSetter.call(txt, 'K001\\nK002');
      txt.dispatchEvent(new Event('input', {bubbles:true}));
    })()`,
    awaitPromise: false
  });
  await CDP.sleep(300);

  // 点击开始查询
  await T.Runtime.evaluate({
    expression: `(() => {
      const hr = document.getElementById('calb-mes-panel-host').shadowRoot;
      const root = hr.querySelector('[data-plugin-id="material-trace"]').shadowRoot;
      root.querySelector('#mt-start-btn').click();
    })()`,
    awaitPromise: false
  });

  // 等待任务完成（点阵弹窗自动弹出）
  await CDP.sleep(2500);

  // 读 tooltip 四行（需要 dispatch mousemove 到第一个格子）
  // 找到 taskMgr 的 shadow-root
  const read = await T.Runtime.evaluate({
    expression: `(() => {
      const hr = document.getElementById('calb-mes-panel-host').shadowRoot;
      const modal = hr.querySelector('.taskmgr-modal');
      if(!modal) return {err:'no modal'};
      const mr = modal.shadowRoot ? null : null;
      // taskModal 直接在 panel shadowRoot 内部（taskMgr-wrap 是 panel shadow 的直接子元素）
      const wrap = hr.querySelector('.taskmgr-modal');
      const can = wrap.querySelector('.taskmgr-canvas-hover');
      const rect = can.getBoundingClientRect();
      // hover 到第一个格子：bg canvas 内部坐标 (20, 分组标题+cellSize/2)，大致 (20, 60)
      const ev = new MouseEvent('mousemove', {clientX: rect.left + 24, clientY: rect.top + 60, bubbles:true});
      can.dispatchEvent(ev);
      const tip = wrap.querySelector('.taskmgr-tip');
      if(!tip) return {err:'no tip', html: wrap.innerHTML.slice(0,500)};
      const rows = Array.from(tip.querySelectorAll('.row')).map(r => r.textContent.trim());
      return {rows, tipHtml: tip.innerHTML.slice(0,1500), rect:{w:rect.width,h:rect.height}};
    })()`,
    awaitPromise: false,
    returnByValue: true
  });

  console.log('=== tooltip 读取结果 ===');
  console.log(JSON.stringify(read.result.value, null, 2));

  await CDP.done();
}

main().catch(e=>{ console.error(e); process.exit(1); });
