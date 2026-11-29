/**
 * v5.6.x 弹窗重开像素级复现测试
 * 原理：打开一个普通页面，content.js 会自动加载；注入脚本通过 window.CALB_MES_TASK 模拟任务流
 */
const path = require('path');
const fs = require('fs');
const puppeteer = require('puppeteer-core');

const EXT_DIR = path.resolve(__dirname, '../..');
const SHOT_DIR = path.resolve(__dirname, '..', '回归测试截图');
if (!fs.existsSync(SHOT_DIR)) fs.mkdirSync(SHOT_DIR, { recursive: true });

function isGreen(r,g,b){return g>140 && r<120 && b<140;}
function isGrayEmpty(r,g,b){return r>225&&g>225&&b>230;}
function isPurpleHead(r,g,b){return r>120&&r<180&&g>70&&g<140&&b>200;}

(async () => {
  // 先找 content script 注入规则：扩展在哪些页面加载
  const manifest = JSON.parse(fs.readFileSync(path.join(EXT_DIR,'manifest.json'),'utf8'));
  console.log('manifest content_scripts matches:', JSON.stringify(manifest.content_scripts[0].matches));
  // 多数扩展用 "<all_urls>" 或 "*://*/*"，找一个不会404的普通页面
  const testUrl = 'data:text/html;charset=utf-8,' + encodeURIComponent(`
    <!doctype html><html><head><meta charset="utf-8"><title>CALB MES Test</title>
    <style>
      body{margin:0;padding:20px;font-family:sans-serif;background:#fff;min-height:2000px;}
      .hd{display:flex;justify-content:space-between;align-items:center;padding:10px 16px;background:#f3f4f6;}
      .hd-right{display:flex;gap:8px;align-items:center;}
      .close-btn{padding:6px 12px;}
      #panel{position:fixed;top:0;right:0;width:420px;height:100vh;background:#fff;box-shadow:-2px 0 8px rgba(0,0,0,.15);overflow:auto;z-index:9999;}
    </style></head><body>
    <div class="hd"><div class="hd-left">CALB MES 数据导出测试</div><div class="hd-right"><button class="close-btn">关闭</button></div></div>
    <div id="panel"></div>
    <h1>test page</h1><p>此页面用于触发扩展 content script。</p>
    </body></html>
  `);

  const browser = await puppeteer.launch({
    headless: true,
    executablePath: '/usr/bin/google-chrome-stable',
    args: [
      '--no-sandbox','--disable-setuid-sandbox','--disable-dev-shm-usage',
      '--disable-gpu','--hide-scrollbars',
      `--disable-extensions-except=${EXT_DIR}`,
      `--load-extension=${EXT_DIR}`,
    ],
  });
  const page = await browser.newPage();
  page.setViewport({ width: 1200, height: 900 });

  const errors = [];
  page.on('pageerror', e => errors.push('pageerror: '+e.message));
  page.on('console', m => {
    const t = m.type();
    if (t==='error' || t==='warn') {
      // 过滤扩展内部日志中无关内容
      const txt = m.text();
      if (!/manifest|favicon|deprecat/i.test(txt)) errors.push('console['+t+']: '+txt);
    }
  });

  console.log('加载测试页...');
  await page.goto(testUrl, { waitUntil: 'networkidle2', timeout:15000 }).catch(e=>console.log('goto warn:', e.message));
  await new Promise(r=>setTimeout(r,2500)); // 等content script加载+挂载

  // 取 service worker target id
  const targets = await browser.targets();
  console.log('当前targets:', targets.map(t=>({type:t.type(),url:t.url().slice(0,80)})));

  // 等 CALB_MES_TASK 和 taskModal 就绪
  const ready = await page.evaluate(() => {
    return new Promise(resolve => {
      let waited = 0;
      const tick = () => {
        waited += 100;
        const hasT = !!window.CALB_MES_TASK;
        const hasM = !!window.CALB_MES_TASK_MODAL;
        if (hasT && hasM) return resolve({ hasT, hasM, waited });
        if (waited > 5000) return resolve({ hasT, hasM, waited, keys: Object.keys(window).filter(k=>k.startsWith('CALB')) });
        setTimeout(tick, 100);
      };
      tick();
    });
  });
  console.log('扩展钩子就绪：', ready);

  if (!ready.hasT || !ready.hasM) {
    console.log('错误：扩展钩子未就绪，无法继续');
    await browser.close();
    process.exit(1);
  }

  // 通过 T 的公开API注入18个文件×14格=252个任务，模拟用户截图场景
  // 关键：不调用真正的onPlan/onStatus/onDone（这会启动真实任务），而是**直接调用modal的api**+**直接构造run数据**
  // 先看T提供了哪些接口
  const tApi = await page.evaluate(() => {
    const t = window.CALB_MES_TASK;
    return Object.keys(t).filter(k => typeof t[k] === 'function' || typeof t[k] === 'object').slice(0,50);
  });
  console.log('CALB_MES_TASK keys:', tApi);

  await browser.close();
})().catch(err => { console.error('测试失败:', err); process.exit(1); });
