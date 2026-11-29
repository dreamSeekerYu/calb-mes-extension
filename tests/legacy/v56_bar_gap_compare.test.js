'use strict';
/**
 * v5.6.9 vs v5.6.12 分批条下方白缝像素对比
 * 场景：单文件 200 任务（8行），前 99 个成功，第 100 起 6 个 running（用户截图的黄格位置），
 *       在 t99 后插分批条（afterTaskId），此时条下方应该是 pending 灰格，不应该有白缝。
 */
const path = require('path');
const fs = require('fs');
const http = require('http');
const puppeteer = require('puppeteer-core');

const ROOT = path.resolve(__dirname, '..');
const SHOT = path.join(ROOT, '_artifacts');
fs.mkdirSync(SHOT, { recursive: true });
const PORT = 18925;
const sleep = ms => new Promise(r=>setTimeout(r,ms));

function startServer(){
  return new Promise(res=>{
    const srv=http.createServer((req,rq)=>{
      rq.writeHead(200,{'Content-Type':'text/html;charset=utf-8'});
      rq.end('<!DOCTYPE html><html><head><meta charset="utf-8"></head><body style="margin:0;background:#eef2f7">');
    });
    srv.listen(PORT,()=>res(srv));
  });
}
const DRIVER=`
window.__probe__=window.__probe__||{seq:3000};
window.__probeEmit__=function(runId,ops){
  ops.forEach(o=>{
    window.__probe__.seq++;
    document.dispatchEvent(new CustomEvent('__calb_mes_task_evt__',{detail:{__calb_mes_task__:true,runId,seq:window.__probe__.seq,op:o.op,payload:o.payload}}));
  });
};
`;

async function runVersion(extDir, tag) {
  const srv=await startServer();
  const browser=await puppeteer.launch({
    headless:true,executablePath:'/usr/bin/google-chrome-stable',
    args:['--no-sandbox','--disable-setuid-sandbox','--disable-dev-shm-usage','--disable-gpu','--hide-scrollbars',`--disable-extensions-except=${extDir}`,`--load-extension=${extDir}`],
  });
  const page=await browser.newPage();
  page.setViewport({width:500,height:900});
  const errs=[];
  page.on('pageerror',e=>errs.push(e.message));
  await page.goto(`http://127.0.0.1:${PORT}/`,{waitUntil:'networkidle2',timeout:10000});
  await sleep(1500);
  await page.evaluate(DRIVER);
  const ready=await page.evaluate(()=>new Promise(res=>{let w=0;const t=()=>{w+=100;if(window.CALB_MES_TASK&&window.CALB_MES_TASK_MODAL)return res(true);if(w>6000)return res(false);setTimeout(t,100);};t();}));
  if(!ready){await browser.close();srv.close();return null;}

  // 单文件 200 任务
  const runId='r_'+tag+'_'+Date.now();
  const N=200;
  const files=[{id:'f1',fileKey:'f1',title:'001-原材料反向查询包码',fileName:'f1',tasks:Array.from({length:N},(_,i)=>({id:'f1_t'+i,label:'req'+i,kind:'measure'}))}];
  await page.evaluate((r,f)=>window.__probeEmit__(r,[{op:'plan',payload:{mode:'manual',isManual:true,cpkEnabled:false,codeCount:1,pluginId:'assembly-actual',files:f}}]),runId,files);
  await sleep(500);
  // 完成 t0 ~ t98（99个成功）
  for(let i=0;i<99;i++){
    await page.evaluate((r,i)=>window.__probeEmit__(r,[{op:'succeed',payload:{taskId:'f1_t'+i,extra:{rows:100}}}]),runId,i);
  }
  await sleep(200);
  // 在t99后插分批条（afterTaskId='f1_t99'——该任务还在pending状态）→ 条插在第4行末尾
  await page.evaluate((r)=>window.__probeEmit__(r,[{op:'batchDone',payload:{fileId:'f1',seq:1,fileName:'原材料反向查询包码_全量数据.xlsx',rows:100098,afterTaskId:'f1_t99'}}]),runId);
  await sleep(600);
  // 把 t100~t105 设为 running（对应用户截图黄格在条下方？不——afterTaskId=t99意味着条插在t99所在行末尾，t100起已经是条下方新行）
  for(let i=100;i<=105;i++){
    await page.evaluate((r,i)=>window.__probeEmit__(r,[{op:'running',payload:{taskId:'f1_t'+i}}]),runId,i);
  }
  await sleep(500);

  const b64=await page.screenshot({encoding:'base64'});
  fs.writeFileSync(path.join(SHOT,tag+'_bar_gap.png'),Buffer.from(b64,'base64'));

  // 像素分析：找分批条（绿色描边条），测量其下方到第一个非白内容（绿/黄/灰格）之间的像素距离
  const stat=await page.evaluate(async(b64)=>{
    const img=new Image();
    await new Promise((res,rej)=>{img.onload=res;img.onerror=rej;img.src='data:image/png;base64,'+b64;});
    const c=document.createElement('canvas');c.width=img.width;c.height=img.height;
    const g=c.getContext('2d');g.drawImage(img,0,0);
    const d=g.getImageData(0,0,c.width,c.height).data;
    // 找分批条：横向连续、有绿色描边色的横条区域
    let barTop=-1,barBot=-1;
    for(let y=60;y<c.height-30;y++){
      let inRow=0;
      for(let x=40;x<c.width-40;x+=2){
        const i=(y*c.width+x)*4;const r=d[i],gr=d[i+1],b=d[i+2];
        // 条的浅绿色背景 rgba(16,185,129,0.08) 接近白，但有绿色描边 rgba(16,185,129,0.35)
        if(gr>120&&gr<220&&r<140&&b<160&&Math.abs(gr-185)<70)inRow++;
      }
      if(inRow>50){if(barTop<0)barTop=y;barBot=y;}
    }
    if(barTop<0)return {error:'bar not found'};
    // 从 barBot+1 往下找第一个有绿/黄/灰格内容的Y
    const isContent=(r,g,b)=>{
      // 绿色格
      if(g>140&&r<120&&b<140)return true;
      // 黄色running（带渐变 #fde68a→#f59e0b）
      if(r>180&&g>140&&b<120)return true;
      // 灰色未开始 #e2e8f0 边框 #cbd5e1
      if(r>200&&g>210&&b>220&&r<240&&g<245&&b<255)return true;
      return false;
    };
    let firstContentY=-1;
    for(let y=barBot+1;y<c.height;y++){
      for(let x=40;x<c.width-40;x+=2){
        const i=(y*c.width+x)*4;
        if(isContent(d[i],d[i+1],d[i+2])){firstContentY=y;break;}
      }
      if(firstContentY>0)break;
    }
    const gap=firstContentY-barBot;
    // 再往下100px统计绿/灰/白像素，识别白缝
    let whitePx=0,contentPx=0;
    for(let y=barBot+1;y<barBot+25;y++){
      for(let x=40;x<c.width-40;x++){
        const i=(y*c.width+x)*4;const r=d[i],gr=d[i+1],b=d[i+2];
        if(r>248&&gr>248&&b>250)whitePx++; // 纯白（缝）
        else if(isContent(r,gr,b))contentPx++;
      }
    }
    return {w:c.width,h:c.height,barTop,barBot,firstContentY,gap,whitePx,contentPx};
  },b64);
  await browser.close();
  srv.close();
  return stat;
}

(async()=>{
  const oldStat=await runVersion(require('./_stage').extDir(),'current-a');
  const newStat=await runVersion(require('./_stage').extDir(),'current-b');
  console.log('===== v5.6.9（修复前）像素分析 =====');
  console.log(JSON.stringify(oldStat,null,2));
  console.log('===== v5.6.12（修复后）像素分析 =====');
  console.log(JSON.stringify(newStat,null,2));
  if(oldStat&&newStat){
    console.log('\n===== 对比结论 =====');
    console.log('v5.6.9  条下纯白像素：'+oldStat.whitePx+', 内容像素：'+oldStat.contentPx+', 到首条内容间距：'+oldStat.gap+'px');
    console.log('v5.6.12 条下纯白像素：'+newStat.whitePx+', 内容像素：'+newStat.contentPx+', 到首条内容间距：'+newStat.gap+'px');
    const oldGap=(oldStat.whitePx>2000||oldStat.gap>10)?'有白缝(BUG)':'无白缝';
    const newGap=(newStat.whitePx>2000||newStat.gap>10)?'有白缝(BUG)':'无白缝(OK)';
    console.log('v5.6.9: '+oldGap);
    console.log('v5.6.12: '+newGap);
  }
})().catch(e=>{console.error('FAIL:',e);process.exit(1);});
