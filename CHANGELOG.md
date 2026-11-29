# 更新日志

本项目所有值得记录的版本变更都会写入此文件。
版本号唯一真源为 `manifest.json`，格式遵循 Keep a Changelog 风格。

## 未发布（chore）

- 纳入历史回归测试：`tests/legacy/` 共 56 个脚本，内部扩展路径统一指向仓库根，接入 `npm test`。
- 新增批量跑器 `tests/run-legacy.mjs` 与说明 `tests/README.md`。
- 纳入口径：仅收 `.test.js` 用例；一次性调试脚本（`_dbg_*` / `_diag_*` / `_probe_*` / `_repro*`）、
  测试截图与 `node_modules` 一律不入库。

## v5.6.34 - 2026-11-04

- hover 紫框反查物理行改为遍历 `logicRows` 按 `[seg.iStart, seg.iEnd]` 区间匹配，修复分批条下紫框漂移。
- 点阵任务索引统一改用 `seg.iStart + (c - seg.cStart)`，避免分批后错位。
- 分批条真实渲染于对应折断点。
- 补齐 v5.6.34 目录缺失的 8 个顶层文件（background.js 等）。

> 以下为迁移到 Git 版本管理前的历史版本，按迭代顺序倒序排列。

## v5.6.33 - 2026-11-03

- 修复分批条丢失：`computeBatchSlots` 补 `afterIdx` 字段，绘制索引统一使用段内偏移。
- Python + PIL 像素级渲染验证 4 个场景。

## v5.6.32 - 2026-11-03

- 修复折断后下一行未从最左重排的问题。

## v5.6.31 - 2026-11-03

- 修复分批条下错位空洞：`layoutAll()` 补挂 `logicRows` 字段。

## v5.6.30 - 2026-11-02

- 弹窗改挂独立宿主 `#calb-mes-modal-host`（直接挂 documentElement），修复弹窗跑出入口面板。

## v5.6.29 - 2026-11-02

- 遮罩挂载点上移到 shadow root（未能完全修复，v5.6.30 彻底解决）。

## v5.6.28 - 2026-11-02

- 修复点阵空白：`rowTops` 裸引导致 NaN，改为从 `sec.rowTops` 取值。
- `.taskmgr-mask` 改为 `position:fixed`，修复弹窗边界。

## v5.6.27 - 2026-11-01

- 分批导出徽标真折断换行：重写 `computeBatchSlots` / `computeGroupSlots`。

## v5.6.26 - 2026-11-01

- 多行输入去重一致性：三处 `parseCodes()` 内置去重，正则补充中文逗号/分号。

## v5.6.25 - 2026-11-01

- 修复关闭弹窗再打开后计时器停走：`show()` 按任务状态智能恢复计时。

## v5.6.24 - 2026-10-31

- 客供条码追溯三档并发（parent=1 / material=2 / kMaterial=4）。

## v5.6.23 - 2026-10-31

- 修复客供条码追溯"有数据却显示无数据"：`markDone()` 后等待 `waitFinished()` 再 finalize。

## v5.6.22 - 2026-10-31

- 弹窗副标题统一收口到 `buildSubtitle()`，补 material-trace 分支。

## v5.6.21 - 2026-10-30

- 错峰区间统一压缩为 150~250ms（两套闸门取值一致）。

## v5.6.20 - 2026-10-30

- 修复并发齐发问题：`staggerLaunch` 改为原子令牌。
- 总并发 4→3，`/ui` 端点单独限 1，熔断阈值 3→2。

## v5.6.19 - 2026-10-29

- 修复滚动 hover 坐标飘逸；截图侧 `CELL` 随 `SHOT_SCALE` 动态计算。
