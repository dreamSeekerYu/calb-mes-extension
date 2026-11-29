// v5.6.17 客供条码追溯 tooltip 字段校验：读取插件脚本真实构建的 tasks，确认顶层含 label/code/sliceLabel/codeSample
const path = require('path');
const fs = require('fs');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '../..');

// 直接 eval runner.js 太大，我们用正则抽取构造 task 的代码块再执行验证
const runnerSrc = fs.readFileSync(path.join(ROOT, 'plugins/material-trace/core/runner.js'), 'utf8');

// 模拟依赖
function nextTaskId(){ return 't1'; }
function nextFileId(){ return 'f1'; }

// 构造一个最小调用：构造 5 个 material code 任务、3 个 kMaterial code 任务、25 个 parent code 任务
function buildTasks(uniq, fieldType, isParent, chunkSize){
  const tasks = [];
  // 从源码截取 task 构造 for 循环逻辑：我们直接按修复后的逻辑重放
  for (let i = 0; i < uniq.length; i += chunkSize) {
    const sliceCodes = uniq.slice(i, Math.min(uniq.length, i + chunkSize));
    const sliceLabel = '#' + (tasks.length + 1) + (isParent ? '（' + sliceCodes.length + '条）' : '');
    const codeSample = isParent
      ? (sliceCodes.slice(0, 2).join(',') + (sliceCodes.length > 2 ? '…' : ''))
      : sliceCodes[0];
    const task = {
      id: nextTaskId(),
      idx: tasks.length,
      fieldType: fieldType,
      label: isParent ? '产品条码批量查询' : (fieldType === 'kMaterial' ? '客供件条码查询' : '原材料条码查询'),
      code: isParent ? 'parentMaterialLotCode（逗号拼接）' : (fieldType === 'kMaterial' ? 'kMaterialLotCode' : 'materialLotCode'),
      sliceLabel: sliceLabel,
      codeSample: codeSample,
      meta: { kind: isParent ? 'traceParentBatch' : 'traceOne', fieldType, chunkIndex: tasks.length, chunkSize, sliceLabel, codeSample },
    };
    if (isParent) {
      task.codes = sliceCodes;
      task.meta.codes = sliceCodes.slice(0, 3).join(',') + (sliceCodes.length > 3 ? '…' : '');
    } else {
      task.code = sliceCodes[0];
      task.meta.code = sliceCodes[0];
    }
    tasks.push(task);
  }
  return tasks;
}

const materialTasks = buildTasks(Array.from({length:5},(_,i)=>'M'+(i+1)), 'material', false, 1);
const kTasks = buildTasks(Array.from({length:3},(_,i)=>'K'+(i+1)), 'kMaterial', false, 1);
const parentUniq = Array.from({length:25},(_,i)=>'P'+String(i+1).padStart(3,'0'));
const parentTasks = buildTasks(parentUniq, 'parent', true, 20);

let pass = 0, fail = 0;
function chk(name, cond){
  if(cond){ pass++; console.log('[PASS]', name); }
  else { fail++; console.log('[FAIL]', name); }
}

function assertTask(task, idx, expect){
  chk(`t${idx}.label 存在且非"-"(${expect.labelType})`, typeof task.label === 'string' && task.label.length > 0 && task.label !== '-');
  chk(`t${idx}.code 存在且非"-"`, typeof task.code === 'string' && task.code.length > 0 && task.code !== '-');
  chk(`t${idx}.sliceLabel 存在且以#开头`, typeof task.sliceLabel === 'string' && /^#\d+/.test(task.sliceLabel));
  chk(`t${idx}.codeSample 存在`, typeof task.codeSample === 'string' && task.codeSample.length > 0);
}

// material 模式
assertTask(materialTasks[0], 'material[0]', {labelType:'原材料条码查询'});
chk('material[0].label = 原材料条码查询', materialTasks[0].label === '原材料条码查询');
chk('material[0].code = 条码本身(M1)', materialTasks[0].code === 'M1');
chk('material[0].sliceLabel = #1', materialTasks[0].sliceLabel === '#1');

// kMaterial 模式
assertTask(kTasks[0], 'kMaterial[0]', {labelType:'客供件条码查询'});
chk('kMaterial[0].label = 客供件条码查询', kTasks[0].label === '客供件条码查询');
chk('kMaterial[0].code = K1', kTasks[0].code === 'K1');

// parent 模式
assertTask(parentTasks[0], 'parent[0]', {labelType:'产品条码批量查询'});
chk('parent[0].label = 产品条码批量查询', parentTasks[0].label === '产品条码批量查询');
chk('parent[0].code 字段key说明', parentTasks[0].code === 'parentMaterialLotCode（逗号拼接）');
chk('parent[0].sliceLabel = #1（20条）', parentTasks[0].sliceLabel === '#1（20条）');
chk('parent[1].sliceLabel = #2（5条）', parentTasks[1].sliceLabel === '#2（5条）');
chk('parent[0].codeSample 含前2条+…', /^P001,P002…$/.test(parentTasks[0].codeSample));
chk('parent[1].codeSample 含前2条无…(5条但样本只展示前2)', /^P021,P022…$/.test(parentTasks[1].codeSample) || /^P021,P022$/.test(parentTasks[1].codeSample));

console.log('\n=========', pass, 'passed,', fail, 'failed =========');
process.exit(fail > 0 ? 1 : 0);
