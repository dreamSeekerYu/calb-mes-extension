'use strict';
const path = require('path');
const fs = require('fs');
const http = require('http');
const puppeteer = require('puppeteer-core');

const ROOT = '/home/user/workspace/9140018430646251820';
const EXT = process.argv[2] ? path.resolve(process.argv[2]) : path.join(ROOT, '../..');
const PORT = 19040;
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
    const srv = http.createServer((q, r) => {
        r.writeHead(200, { 'Content-Type': 'text/html;charset=utf-8' });
        r.end('<!doctype html><html><head><meta charset="utf-8"><title>MES</title></head><body><div data-app="calb-mes"><h1>CALB-MES</h1></div></body></html>');
    });
    await new Promise(r => srv.listen(PORT, '127.0.0.1', r));

    const udd = path.join(ROOT, '.pp_worker');
    fs.rmSync(udd, { recursive: true, force: true });

    const browser = await puppeteer.launch({
        executablePath: '/usr/bin/google-chrome',
        headless: 'new',
        enableExtensions: true,
        userDataDir: udd,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu',
            '--enable-unsafe-extension-debugging', '--window-size=1280,900'],
        defaultViewport: { width: 1280, height: 900 },
    });

    console.log('EXT =', EXT);
    const bsession = await browser.target().createCDPSession();
    let extRes;
    try { extRes = await bsession.send('Extensions.loadUnpacked', { path: EXT }); }
    catch (e) { console.log('loadUnpacked ERR', String(e).slice(0, 200)); }
    console.log('loadUnpacked =>', JSON.stringify(extRes));
    await sleep(2500);

    const page = await browser.newPage();
    const logs = [];
    page.on('console', m => logs.push('[' + m.type() + '] ' + m.text()));
    page.on('pageerror', e => logs.push('[pageerror] ' + e.message));

    await page.goto(`http://127.0.0.1:${PORT}/mes`, { waitUntil: 'domcontentloaded' });
    await sleep(3000);

    const inject = await page.evaluate(() => ({ fab: !!document.getElementById('calb-mes-fab') }));
    console.log('注入检测(隔离世界DOM标记):', JSON.stringify(inject));

    // 找 isolated world 上下文
    const client = await page.target().createCDPSession();
    const ctxs = [];
    client.on('Runtime.executionContextCreated', e => ctxs.push(e.context));
    await client.send('Runtime.enable');
    await sleep(1200);
    const iso = ctxs.filter(c => c.auxData && c.auxData.type === 'isolated');
    console.log('上下文数:', ctxs.length, '| isolated:', iso.length, iso.map(c => c.name).join(','));
    const isoId = iso.length ? iso[iso.length - 1].id : null;

    if (isoId) {
        // 1) content script 直接 fetch 两个 worker 资源
        const r1 = await client.send('Runtime.evaluate', {
            contextId: isoId, awaitPromise: true, returnByValue: true,
            expression: `(async function(){
                const out = {};
                for (const p of ['lib/xlsx.mini.min.js','shared/xlsx-worker.js']) {
                    try { const r = await fetch(chrome.runtime.getURL(p)); out[p] = r.ok ? ('OK status='+r.status+' len='+(await r.text()).length) : ('HTTP '+r.status); }
                    catch(e){ out[p] = 'ERR ' + e.message; }
                }
                try { out.ver = chrome.runtime.getManifest().version; } catch(e){ out.ver='?'; }
                try { out.war = (chrome.runtime.getManifest().web_accessible_resources||[]).map(x=>(x.resources||[]).join('|')).join(' ; '); } catch(e){ out.war='?'; }
                return JSON.stringify(out);
            })()`
        });
        console.log('\n[content script fetch 资源]');
        console.log(r1.result && r1.result.value);

        // 2) 隔离世界内直接走本地导出 API（真实触发 buildWorker）
        const r2 = await client.send('Runtime.evaluate', {
            contextId: isoId, awaitPromise: true, returnByValue: true,
            expression: `(async function(){
                try {
                    const api = window.__CALB_MES_XLSX_LOCAL__;
                    if (!api) return 'NO_API';
                    const r = await api.exportSheets([{ name:'S1', aoa:[['列A','列B'],[1,'中文A'],[2,'中文B']] }], 'v5621_local.xlsx');
                    return 'OK bytes=' + (r && r.buffer ? r.buffer.byteLength : 0) + ' fn=' + (r && r.filename);
                } catch(e) { return 'ERR ' + e.message; }
            })()`
        });
        console.log('\n[隔离世界本地导出（走 Blob worker）]');
        console.log(r2.result && r2.result.value);
    }

    // 3) 主世界触发导出请求，看 content script 能否回包
    const r3 = await page.evaluate(() => new Promise(res => {
        let done = false;
        const fin = s => { if (!done) { done = true; res(s); } };
        window.addEventListener('__calb_mes_xlsx_res__', e => fin('RES ' + JSON.stringify({ err: e.detail && e.detail.error || null, fn: e.detail && e.detail.filename || null, bytes: (e.detail && e.detail.buffer && e.detail.buffer.byteLength) || 0 })), { once: true });
        window.dispatchEvent(new CustomEvent('__calb_mes_xlsx_req__', { detail: { id: 'W1', rows: [{ a: 1, b: '中文A' }], columns: [{ field: 'a', headerName: '列A' }, { field: 'b', headerName: '列B' }], filename: 'v5621_test.xlsx', sheetName: 'S1' } }));
        setTimeout(() => fin('RES_TIMEOUT'), 15000);
    }));
    console.log('\n[主世界导出请求]', r3);

    console.log('\n[console 日志 - XLSX/Worker 相关]');
    const rel = logs.filter(l => /XLSX|Worker|xlsx|fetch|ERR_FILE|Failed/.test(l));
    if (!rel.length) console.log('  (无)');
    rel.forEach(l => console.log('  ' + l));

    await browser.close(); srv.close();
})().catch(e => { console.error('ERR', String(e).slice(0, 500)); process.exit(1); });
