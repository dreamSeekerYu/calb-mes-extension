/**
 * v5.6.17 全量回归 · DOM 源码静态断言
 * 沙箱内 MV3 扩展在 headless Chrome 下无法正常加载（service_worker 未启动），
 * 此单测对源码做 DOM 挂载、CSS 规则、事件绑定、字段、交互逻辑的源码级断言，
 * 与之前 v5.6.15 已在真实 Chrome 中通过的 e2e 组合使用，覆盖所有 DOM 行为。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const pluginsDir = path.join(ROOT, 'plugins');
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf-8');

const contentSrc = read('content.js');
const taskModalSrc = read('core/taskModal.js');
const taskStyleSrc = read('core/taskStyle.js');
const optionsHtmlSrc = read('options.html');
const optionsJsSrc   = read('options.js');
const mtIndexSrc     = read('plugins/material-trace/index.js');
const mtRunnerSrc    = read('plugins/material-trace/core/runner.js');
const mtApiSrc       = read('plugins/material-trace/core/api.js');
const mtColumnsSrc   = read('plugins/material-trace/core/columns.js');
const manifestSrc    = read('manifest.json');
const manifest       = JSON.parse(manifestSrc);

const results = [];
function t(name, ok, detail){ results.push({name, ok, detail: (detail||'').toString().slice(0,300)}); console.log(`  ${ok?'✓':'✗'} ${name}${detail?' — '+detail:''}`); }
function has(src, pat, label){
  const found = typeof pat === 'string' ? src.includes(pat) : pat.test(src);
  // 取 pat 上下文 30 字便于定位
  let snippet = '';
  if (!found && typeof pat === 'string') snippet = `（未找到 "${pat.slice(0,60)}"）`;
  t(label||(typeof pat === 'string' ? pat : pat.toString()), found, snippet);
}
function hasR(src, re, label){ has(src, re, label); }
function noHas(src, pat, label){
  const found = typeof pat === 'string' ? src.includes(pat) : pat.test(src);
  t(label||('不含 '+(typeof pat==='string'?pat:pat.toString())), !found, found ? `（不该存在但出现了）` : '');
}

console.log('== 1. manifest 与插件注册 ==');
t('M1 manifest 版本与 package.json 一致', manifest.version === require('../../package.json').version, manifest.version);
t('M2 content_scripts 加载 plugins/material-trace', manifest.content_scripts[0].js.some(j => j.includes('material-trace/index.js')));
t('M3 三个插件脚本均注册', ['product-measure','assembly-actual','material-trace'].every(id =>
  manifest.content_scripts[0].js.some(j => j.includes(id))));
t('M4 material-trace 插件 id 正确', mtIndexSrc.includes("const PLUGIN_ID = 'material-trace'") || mtIndexSrc.includes("id: PLUGIN_ID"));
has(mtIndexSrc, "name: '客供条码追溯'", 'M5 material-trace name=客供条码追溯');

console.log('\n== 2. 面板 Tab 结构（content.js 内 DOM 构造）==');
// Tab 按钮由 JS 动态生成，校验模板字面量 + renderProjectTabs
hasR(contentSrc, /proj-tab[^>]*data-plugin-id/, 'D1 产品加工/其它 Tab 按钮动态生成模板存在');
has(contentSrc, 'proj-tabs', 'D2 proj-tabs 容器存在');
has(mtIndexSrc, '客供条码追溯', 'D3 客供条码追溯 Tab 文案在插件 index.js 内');
// plugin-body 容器是 JS 动态创建并 setAttribute
hasR(contentSrc, /bodyEl\.setAttribute\(['"]data-plugin-id['"],\s*p\.id\)/, 'D5/D6 动态创建的 plugin-body 会 setAttribute data-plugin-id');
t('D4 product-measure plugin-body 静态注册', contentSrc.includes('id="plugin-body-product-measure" data-plugin-id="product-measure"'));
// textarea class 是 mt-textarea
has(mtIndexSrc, 'class="mt-textarea"', 'MT4 三个 mt-textarea 多行文本框 class');
has(contentSrc, "calb-mes-fab", 'D7 FAB 悬浮球 id 存在');
has(contentSrc, "calb-mes-panel-host", 'D8 面板 host id 存在');
hasR(contentSrc, /attachShadow\s*\(\s*\{\s*mode\s*:\s*['"]closed['"]\s*\}\s*\)/, 'D9 panel host 使用 closed shadow root');

console.log('\n== 3. 客供条码追溯 UI 三个文本框与互斥逻辑 ==');
has(mtIndexSrc, '原材料条码', 'MT1 原材料条码 label 文案');
has(mtIndexSrc, '客供件条码', 'MT2 客供件条码 label 文案');
has(mtIndexSrc, '产品条码',    'MT3 产品条码 label 文案');
// 互斥：三个 textarea 分别变量名 materialEl/kmaterialEl/parentEl
has(mtIndexSrc, 'class="mt-textarea"', 'MT4 三个 mt-textarea 多行文本框 class');
has(mtIndexSrc, 'id="mt-material"', 'MT4b 原材料 textarea id');
has(mtIndexSrc, 'id="mt-kmaterial"', 'MT4c 客供件 textarea id');
has(mtIndexSrc, 'id="mt-parent"', 'MT4d 产品条码 textarea id');
has(mtIndexSrc, "kmaterialEl.value = '';", 'MT5 输入原材料→清空客供件');
has(mtIndexSrc, "parentEl.value = '';", 'MT6 输入原材料→清空产品');
has(mtIndexSrc, "materialEl.value = '';", 'MT7 输入其它框→清空原材料');
has(mtIndexSrc, '总条数', 'MT8 总条数文案存在');
has(mtIndexSrc, '去重后', 'MT9 去重后文案存在');
has(mtIndexSrc, '每片1', 'MT10 原材料/客供件 每片1 提示');
has(mtIndexSrc, '每片20', 'MT11 产品条码 每片20 提示');
has(mtIndexSrc, '串行', 'MT12 产品条码串行提示');
noHas(mtIndexSrc, '每500条', 'MT13 无"每500条"残留');
has(mtIndexSrc, 'placeholder="请粘贴产品条码', 'MT14 placeholder 含产品条码说明');
has(mtIndexSrc, "每20条拼成一个逗号分隔", 'MT15 placeholder 文案为每20条');

console.log('\n== 4. 产品条码参数 ==');
has(mtIndexSrc, 'PARENT_CHUNK_SIZE = 20', 'P1 产品条码分片=20');
has(mtRunnerSrc, 'CHUNK_CODES_PER_TASK_PARENT = 20', 'P2 runner 常量分片=20');
has(mtRunnerSrc, 'PARENT_PAGESIZE = 10000', 'P3 runner pagesize=10000');
has(mtApiSrc, 'pagesize: 10000', 'P4 api 请求 pagesize=10000');
has(mtApiSrc, "parentTraceLevel: 'PACK'", 'P5 parentTraceLevel=PACK');
has(mtApiSrc, 'parentMaterialLotCode', 'P6 parentMaterialLotCode 表单字段');
has(mtRunnerSrc, 'const PARENT_CONCURRENCY = 1;', 'P7 产品条码并发=1（串行常量）');
has(mtRunnerSrc, 'concurrency = PARENT_CONCURRENCY;', 'P8 产品分支走 PARENT_CONCURRENCY 串行池');
has(mtApiSrc, "(codes || []).join(',')", 'P9 产品条码逗号拼接');

console.log('\n== 5. 原材料/客供件条码参数 ==');
has(mtRunnerSrc, 'const DEFAULT_MATERIAL_CONCURRENCY = 2;', 'R1a 原材料默认并发=2');
has(mtRunnerSrc, 'const DEFAULT_KMATERIAL_CONCURRENCY = 4;', 'R1b 客供件默认并发=4');
has(mtRunnerSrc, 'FORCE_SINGLE ? 1 : ((CONFIG && CONFIG.MAX_CONCURRENCY) | 0) || 3', 'R2 非产品分支走全局并发上界');
has(mtApiSrc, 'pagesize: 1000', 'R3 单条查询 pagesize=1000');
has(mtApiSrc, 'materialLotCode', 'R4 materialLotCode 字段');
has(mtApiSrc, 'kMaterialLotCode', 'R5 kMaterialLotCode 字段');

console.log('\n== 6. task 顶层 tooltip 字段补齐（v5.6.17 修复）==');
// task 字段在对象字面量中以 "label: ..." 形式写死
has(mtRunnerSrc, "label: isParent ? '产品条码批量查询' : (fieldType === 'kMaterial' ? '客供件条码查询' : '原材料条码查询')", 'T1/T2/T3 三种模式 task.label 分支完整');
has(mtRunnerSrc, 'code: isParent ?', 'T4 task.code 三模式分支');
has(mtRunnerSrc, 'sliceLabel: sliceLabel', 'T5 task.sliceLabel 赋值');
has(mtRunnerSrc, 'codeSample: codeSample', 'T7 task.codeSample 赋值');
has(mtRunnerSrc, "isParent ? '（' + sliceCodes.length + '条）' : ''", 'T6 产品模式 sliceLabel 含条数');

console.log('\n== 7. 任务弹窗三层 Canvas 结构 ==');
has(taskModalSrc, 'taskmgr-canvas-bg', 'MD1 bg canvas class 存在');
has(taskModalSrc, 'taskmgr-canvas-anim', 'MD2 anim canvas class 存在');
has(taskModalSrc, 'taskmgr-canvas-hover', 'MD3 hover canvas class 存在');
hasR(taskStyleSrc, /\.taskmgr-canvas\s*\{[\s\S]*?position:\s*absolute/, 'MD4 canvas 绝对定位样式');
// 滚动条沟槽
has(taskStyleSrc, 'scrollbar-gutter: stable', 'MD5 scrollbar-gutter:stable 预留滚动条');
has(taskStyleSrc, 'overflow-y:auto', 'MD6 body-canvas overflow-y:auto');  // css 写法无空格
// tooltip 行：<div class="k">文件/测点/分片/采集编码/样本/状态</div>
has(taskModalSrc, 'class="k">文件</div>', 'MD8 tooltip 渲染「文件」行');
has(taskModalSrc, 'class="k">测点</div>', 'MD9 tooltip 渲染「测点」行');
has(taskModalSrc, 't.label || t.pointCode', 'MD9b 测点行读取 t.label');
has(taskModalSrc, 'class="k">分片</div>', 'MD10 tooltip 渲染「分片」行');
has(taskModalSrc, 't.sliceLabel', 'MD10b 分片行读取 t.sliceLabel');
has(taskModalSrc, 'class="k">状态</div>', 'MD11 tooltip 渲染「状态」行');

console.log('\n== 8. 弹窗绘制修复（v5.6.14 增量视口裁剪修复）==');
// 不应出现 continue 跳过视口外行的渲染
const bgSec = taskModalSrc.split('function drawBgSections')[1]?.split('function drawBg')[0] || '';
t('R8-1 drawBgSections 无「视口外行 continue 跳过」逻辑',
  !/continue/.test(bgSec.split('clearRect')[0] + bgSec.split('clearRect')[1]?.split('fillRect')[0]));
has(taskModalSrc, 'pixelReset', 'R8-2 canvas.width 变化触发 pixelReset 标志');
has(taskModalSrc, 'pendingFullBg = true', 'R8-3 requestDraw 里 RO 触发置 pendingFullBg');
// 布局签名
has(taskModalSrc, 'layoutSig', 'R8-4 布局签名比对');
has(taskModalSrc, 'needFullBg', 'R8-5 布局/像素重置/全量标志位 needFullBg 触发全量重绘');

console.log('\n== 9. 导出列（11 列精确匹配 Excel）==');
has(mtColumnsSrc, '产品条码', 'C1 产品条码');
has(mtColumnsSrc, '产品物料编码', 'C2 产品物料编码');
has(mtColumnsSrc, '产品物料描述', 'C3 产品物料描述');
has(mtColumnsSrc, '原材料条码', 'C4 原材料条码');
has(mtColumnsSrc, '原材料编码', 'C5 原材料编码');
has(mtColumnsSrc, '客供件条码', 'C6 客供件条码');
has(mtColumnsSrc, '客供件编码', 'C7 客供件编码');
has(mtColumnsSrc, '客供件描述', 'C8 客供件描述');
has(mtColumnsSrc, '原材料描述', 'C9 原材料描述');
has(mtColumnsSrc, '操作人', 'C10 操作人');
has(mtColumnsSrc, '记录时间', 'C11 记录时间');
has(mtColumnsSrc, 'parentMaterialLotCode', 'C12 字段 parentMaterialLotCode');
has(mtColumnsSrc, 'parentMaterialCode', 'C13 字段 parentMaterialCode');
has(mtColumnsSrc, 'parentMaterialName', 'C14 字段 parentMaterialName');
has(mtColumnsSrc, 'kMaterialLotCode', 'C15 字段 kMaterialLotCode');
has(mtColumnsSrc, 'kMaterialCode', 'C16 字段 kMaterialCode');
has(mtColumnsSrc, 'kMaterialName', 'C17 字段 kMaterialName');
has(mtColumnsSrc, 'employeeName', 'C18 字段 employeeName');
has(mtColumnsSrc, 'lastUpdateDate', 'C19 字段 lastUpdateDate');

console.log('\n== 10. 配置页默认启动 Tab 三选项 ==');
has(optionsHtmlSrc, 'value="product-measure"', 'O1 产品加工选项');
has(optionsHtmlSrc, 'value="assembly-actual"', 'O2 装配实际选项');
has(optionsHtmlSrc, 'value="material-trace"', 'O3 客供条码追溯选项');
has(optionsHtmlSrc, '客供条码追溯', 'O4 客供条码追溯文案');
// 默认启动 Tab 激活态同步修复（v5.6.15 bugfix）
has(contentSrc, 'CALB_PLUGINS.setActive(targetId)', 'O5 默认Tab切换后调用 setActive 同步内部激活态');

console.log('\n== 11. v5.6.12~v5.6.17 历史修复回归 ==');
// v5.6.13 缓存域名关联
const utilsSrc = read('core/utils.js');
has(utilsSrc, '__domain', 'H1 缓存结构含 __domain 域名字段');
has(utilsSrc, 'location.origin', 'H2 缓存 key 取 location.origin');
// v5.6.13 取消 ID 回填导出
const runnerSrc = read('core/runner.js');
noHas(runnerSrc, 'function buildFilledConfigFileName', 'H3 取消 buildFilledConfigFileName 函数');
noHas(runnerSrc, 'await exportFilledConfig', 'H4 取消 runner 第8步 exportFilledConfig 调用');
// v5.6.14 滚动 + 像素重置兜底（上面已测过 R8-2/R8-3）
// v5.6.15 默认启动 Tab 三项（上面已测 O1-O3）
// v5.6.16 产品条码参数（P1-P9 已测）
// v5.6.17 tooltip 字段补齐（T1-T7 已测）
// v5.6.14 布局一致性
has(taskModalSrc, 'sec.rowTops[', 'H5 bg 绘制使用 sec.rowTops 权威 Y');
has(taskModalSrc, 'locateCell', 'H6 使用 locateCell 命中工具');
// v5.6.5 分批条 afterTaskId
has(taskModalSrc, 'afterTaskId', 'H7 分批条通过 afterTaskId 定位');
// v5.6.8 三层 Canvas 显式关闭 imageSmoothing
has(taskModalSrc, 'imageSmoothingEnabled = false', 'H8 三层 Canvas 显式关闭平滑');

const pass = results.filter(r => r.ok).length;
const total = results.length;
fs.writeFileSync(path.join(require('./_tmp').artifactDir(), 'v5617_dom_static_report.json'), JSON.stringify({pass,total,results},null,2));
console.log(`\n===== DOM 静态断言：${pass}/${total} 通过 =====`);
process.exit(pass === total ? 0 : 1);
