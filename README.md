# CALB MES 数据导出助手（Chrome 扩展）

面向 CALB MES 系统的数据导出与任务进度可视化 Chrome 扩展，采用 **Manifest V3 + 严格分层 + 插件化** 架构。

> 本仓库为**源码仓库**，仓库根目录即扩展本体（`manifest.json` 就在根）。
> 在 Chrome「扩展程序 → 加载已解压的扩展程序」中，直接选择本仓库根目录即可。

---

## 目录结构

```
.
├── manifest.json            # 扩展清单（版本号唯一真源）
├── background.js            # Service Worker
├── content.js               # 内容脚本主入口（装配各模块）
├── bootstrap.js             # 页面注入引导
├── console-hook.js          # 控制台钩子
├── options.html / .js       # 设置页
├── icon16/48/128.png        # 图标
├── config/                  # 运行参数（并发、错峰、熔断等）
├── core/                    # 核心：任务管理、弹窗绘制、调度、导出
├── kernel/                  # 插件宿主
├── plugins/                 # 业务插件（product-measure / material-trace / assembly-actual）
├── shared/                  # 共享：队列、端点闸门、调度器、XLSX 桥接与 Worker
├── lib/                     # 第三方库（xlsx.mini.min.js，vendored）
├── templates/               # 配置表标准模板
│
├── tools/                   # 命令行工具：verify（自检）/ pack（打包）/ bump-version（发版）
│   └── dev/                 # 开发期工具：启动调试 Chrome、文件监听热更新（不参与打包）
├── tests/                   # 测试脚本（不参与打包）
├── docs/                    # 文档
├── dist/                    # 打包中间产物（git 忽略）
├── release/                 # 交付 zip 产物（git 忽略）
└── .vscode/                 # 编辑器调试与任务
```

---

## 常用命令

| 命令 | 作用 |
| --- | --- |
| `npm run verify` | 结构自检：manifest 完整性、版本一致性、引用文件存在性、仓库纯净度 |
| `npm run pack` | 按白名单打包 → 生成 `release/calb-mes-extension-v<版本>.zip` 并逐文件校验 |
| `npm run build` | 自检 + 打包（推荐，等价于 VS Code 的 `Ctrl+Shift+B`） |
| `npm run version:bump -- 5.6.35 --note "变更说明"` | 同步版本号到 manifest / package.json / CHANGELOG |
| `npm run dev` | **开发热更新**：启动调试 Chrome + 监听源码，保存即自动重载扩展并刷新页面 |
| `npm run dev:chrome` | 只启动调试 Chrome（已装好本扩展，带调试端口 9222） |
| `npm run dev:once` | 手动触发一次"重载扩展 + 刷新页面" |

---

## 开发流程（推荐）

1. **开分支**：`git switch -c fix/hover-offset`
2. **改代码**：在 VS Code 中编辑。按 F5 选 **"① 热更新开发（推荐）"**，改完保存会自动重载扩展并刷新页面（详见 `docs/开发流程与版本管理说明.md` 第三节）
3. **自检打包**：`npm run build`（或 `Ctrl+Shift+B`）
4. **提交**：`git add -A && git commit -m "fix: 修复 hover 紫框漂移"`
5. **发布版本**：合并回 `main` 后 `npm run version:bump -- 5.6.35`，再 `git tag v5.6.35`

> 版本号只改 `manifest.json`（由 `bump-version` 脚本自动同步其它文件），**不要手工改目录名或复制整份目录**。

---

## 交付说明

- 交付物统一来自 `release/` 目录下的 zip，由 `npm run pack` 自动生成并校验。
- 使用者拿到 zip 后：**复制到本地磁盘 → 解压 → 指向解压后能看到 `manifest.json` 的那层目录**。
  - ⚠️ 切勿放在 NAS / 网络共享路径（如 `\\whvdi-nas01...`）加载，会导致 Service Worker 无法注册。
  - 加载前请先在 `chrome://extensions` 中彻底移除旧版本，并对 MES 页面按 `Ctrl+Shift+R` 硬刷新。
