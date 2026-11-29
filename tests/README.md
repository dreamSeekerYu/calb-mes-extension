# 测试目录

本目录存放扩展的测试脚本，**不参与打包**（`tools/pack.mjs` 的白名单已排除）。

## 约定

- 文件名建议以 `.test.mjs` 结尾，例如 `taskModal.geometry.test.mjs`。
- 测试脚本可直接 `import` 被 `tools/lib/paths.mjs` 暴露的路径常量定位源码。
- 需要 DOM 环境时使用 puppeteer / jsdom，请在仓库根执行 `npm i -D <包名>` 安装（`node_modules/` 已被 git 忽略）。

## 运行

```bash
node tests/<某个测试>.test.mjs
```

> 完整回归脚本计划在后续迭代中统一接入（如 `npm test` 串行执行本目录下全部用例）。
