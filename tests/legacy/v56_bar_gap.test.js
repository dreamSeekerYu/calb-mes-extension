'use strict';
const path = require('path');
const fs = require('fs');
const http = require('http');
const puppeteer = require('puppeteer-core');

const ROOT = path.resolve(__dirname, '..');
const EXT = require('./_stage').extDir();
const SHOT = path.join(ROOT, '_artifacts');
fs.mkdirSync(SHOT, { recursive: true });
const PORT = 18924;
const sleep = ms => new Promise(r=>setTimeout(r,ms));

function startServer(){
  return new Promise(res=>{
    const srv = http.createServer((req,rq)=>{
      rq.writeHead(200,{'Content-Type':'text/html;charset=utf-8'});
      rq.end('<!DOCTYPE html><html><head><meta charset="utf-8"></head><body style="margin:0;background:#eef2f7">');
    });
    srv.listen(PORT,()=>res(srv));
  });
}

const PATCH = `
window.__drawLog=[];
(function(){
  const isBg=ctx=>{try{return/canvas-bg/.test(ctx.canvas&&ctx.canvas.className||'');}catch(_){return false;}};
  const ocr=CanvasRenderingContext2D.prototype.clearRect;
  CanvasRenderingContext2D.prototype.clearRect=function(x,y,w,h){
    try{if(x===0&&y===0&&isBg(this)){
      let ch=0,wrapH=0;try{ch=this.canvas.height;const wp=this.canvas.parentElement;if(wp)wrapH=wp.clientHeight;}catch(_){}
      window.__drawLog.push({t:Date.now(),w:Math.round(w),h:Math.round(h),ch,wrapH,fills:0,succ:0});
      if(window.__drawLog.length>600)window.__drawLog.shift();
    }}catch(_){}
    return ocr.apply(this,arguments);
  };
  const of=CanvasRenderingContext2D.prototype.fill;
  CanvasRenderingContext2D.prototype.fill=function(){
    try{const L=window.__drawLog;if(L.length&&isBg(this)){const last=L[L.length-1];last.fills++;if(String(this.fillStyle)==='#10b981')last.succ++;}}catch(_){}
    return of.apply(this,arguments);
  };
})();
`;

const DRIVER = `
window.__probe__=window.__probe__||{seq:2000};
window.__probeEmit__=function(runId,ops){
  ops.forEach(o=>{
    window.__probe__.seq++;
    document.dispatchEvent(new CustomEvent('__calb_mes_task_evt__',{detail:{__calb_mes_task__:true,runId,seq:window.__probe__.seq,op:o.op,payload:o.payload}}));
  });
};
`;

function planPayload(fileId,title,n){
  const tasks=[];
  for(let i=0;i<n;i++)tasks.push({id:fileId+'_t'+i,label:'req'+i,kind:'measure'});
  return {mode:'manual',isManual:true,cpkEnabled:false,codeCount:n,pluginId:'assembly-actual',files:[{id:fileId,fileKey:fileId,title,fileName:title,tasks}]};
}

(async()=>{
  const srv = await startServer();
  const browser = await puppeteer.launch({
    headless:true,executablePath:'/usr/bin/google-chrome-stable',
    args:['--no-sandbox','--disable-setuid-sandbox','--disable-dev-shm-usage','--disable-gpu','--hide-scrollbars',`--disable-extensions-except=${EXT}`,`--load-extension=${EXT}`],
  });
  const page = await browser.newPage();
  page.setViewport({width:500,height:900});
  const errs=[];
  page.on('pageerror',e=>errs.push(e.message));
  page.on('console',m=>{if(m.type()==='error'&&!/manifest|favicon/i.test(m.text()))errs.push(m.text());});

  await page.goto(`http://127.0.0.1:${PORT}/`,{waitUntil:'networkidle2',timeout:10000});
  await page.evaluateOnNewDocument(PATCH);
  await page.evaluateOnNewDocument(DRIVER);
  await page.goto(`http://127.0.0.1:${PORT}/`,{waitUntil:'networkidle2',timeout:10000});
  await sleep(1500);

  const ready = await page.evaluate(()=>new Promise(res=>{
    let w=0;const t=()=>{w+=100;if(window.CALB_MES_TASK&&window.CALB_MES_TASK_MODAL)return res(true);if(w>6000)return res(false);setTimeout(t,100);};t();
  }));
  if(!ready){console.log('hook not ready');await browser.close();process.exit(1);}
  await page.evaluate(PATCH);
  await page.evaluate(DRIVER);

  // 注入patch到isolated world
  await page.evaluate(`(()=>{${PATCH}})();(()=>{${DRIVER}})();`);

  // B1：单文件500个任务（约20行），分批条插在中间（第100个任务=第4行末尾），条上方running，条下方pending
  const runId='r_b1_'+Date.now();
  const N=500;
  const files=[planPayload('f_b1','001-TEST_GROUP',N).files[0]];
  await page.evaluate((r,f)=>window.__probeEmit__(r,[{op:'plan',payload:{mode:'manual',isManual:true,cpkEnabled:false,codeCount:1,pluginId:'assembly-actual',files:f}}]),runId,files);
  await sleep(500);

  // 完成前200个任务（8行满）
  const ops=[];
  for(let i=0;i<200;i++)ops.push({op:'succeed',payload:{taskId:'f_b1_t'+i,extra:{rows:50}}});
  // 把第100~105个设为running（条上方黄格，对应用户截图）
  // 实际上第100个任务是条要插入的位置（afterTaskId=f_b1_t99）
  for(const chunk=0;ops.length;){}
  for(let i=0;i<ops.length;i+=50){
    await page.evaluate((r,o)=>window.__probeEmit__(r,o),runId,ops.slice(i,i+50));
    await sleep(30);
  }
  // 让6个任务保持running（200~205 = 第8行中段），对应用户截图红框位置
  // 我们实际在t100处插分批条（第4行末尾），把t100~t105置为running观察
  await sleep(200);
  await page.evaluate((r)=>window.__probeEmit__(r,[{op:'batchDone',payload:{fileId:'f_b1',seq:1,fileName:'原材料反向查询包码_全量数据.xlsx',rows:100240,afterTaskId:'f_b1_t99'}}]),runId);
  await sleep(500);

  const b64=await page.screenshot({encoding:'base64'});
  fs.writeFileSync(path.join(SHOT,'v569_B1_bar_mid.png'),Buffer.from(b64,'base64'));

  // 像素分析：找绿格带的最底部Y、找白色/透明空白行
  const stat = await page.evaluate(async(b64)=>{
    const img=new Image();
    await new Promise((res,rej)=>{img.onload=res;img.onerror=rej;img.src='data:image/png;base64,'+b64;});
    const c=document.createElement('canvas');c.width=img.width;c.height=img.height;
    const g=c.getContext('2d');g.drawImage(img,0,0);
    const d=g.getImageData(0,0,c.width,c.height).data;
    let firstGreen=-1,lastGreen=-1,firstGray=-1,lastGray=-1;
    const blankRows=[]; // y→是否有内容
    for(let y=0;y<c.height;y++){
      let hasG=false,hasGr=false,hasPurple=false;
      for(let x=40;x<c.width-40;x++){
        const i=(y*c.width+x)*4;const r=d[i],gr=d[i+1],b=d[i+2];
        if(gr>140&&r<120&&b<140){hasG=true;}
        if(r>220&&gr>220&&b>230){hasGr=true;}
      }
      if(hasG&&firstGreen<0)firstGreen=y;
      if(hasG)lastGreen=y;
      if(hasGr&&firstGray<0)firstGray=y;
      if(hasGr)lastGray=y;
    }
    // 分批条浅绿色 (16,185,129,0.08 ≈ 白色偏绿) - 找有绿色描边的行
    let barY=-1;
    for(let y=0;y<c.height;y++){
      let greenStrokePx=0;
      for(let x=40;x<c.width-40;x+=2){
        const i=(y*c.width+x)*4;const r=d[i],g=d[i+1],b=d[i+2],a=d[i+3];
        // rgba(16,185,129,0.35)描边 → G高R中B低
        if(g>120&&r<120&&b<150&&Math.abs(r-16)<60&&Math.abs(b-129)<60){greenStrokePx++;}
      }
      if(greenStrokePx>30){barY=y;break;}
    }
    // 找 bar 下方从哪里开始有灰色/绿色（空白缝高度）
    let gapBelowBar=0;let firstContentAfterBar=-1;
    if(barY>0){
      for(let y=barY+10;y<c.height;y++){
        let has=false;
        for(let x=40;x<c.width-40;x+=3){
          const i=(y*c.width+x)*4;const r=d[i],gr=d[i+1],b=d[i+2];
          if((gr>140&&r<120&&b<140)||(r>200&&gr>200&&b>210)){has=true;break;}
        }
        if(has){firstContentAfterBar=y;break;}
        gapBelowBar++;
      }
    }
    return {w:c.width,h:c.height,firstGreen,lastGreen,firstGray,lastGray,barY,gapBelowBar,firstContentAfterBar,errors:window.__errorLog||[]};
  },b64);

  console.log('B1 像素统计：',JSON.stringify(stat,null,2));
  console.log('page errors:',errs);
  await browser.close();
  srv.close();
})().catch(e=>{console.error('FAIL:',e);process.exit(1);});
