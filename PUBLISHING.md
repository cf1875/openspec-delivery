# 发布准备清单

公开仓库：`https://github.com/cf1875/openspec-delivery`。本次发布版本 `0.8.0`。先本地验收，维护者明确确认后才执行对外发布步骤。

发布前检查：

1. 在干净的插件源码目录运行 `npm install --include=dev --ignore-scripts --no-package-lock`，用 `npm ls @deepseek-ai/dsh-tools @deepseek-ai/schemastery --depth=0` 核对开发依赖，再运行 `npm test` 和 `npm run test:host`。旧 `rc.1` 依赖树原地升级若报 `ERESOLVE`，在独立干净目录重新安装；不要强制忽略 peer 冲突；
2. `npm pack --dry-run` 确认 `index.js`、`client.js`、**`cordis.patch.yml`**、`locale/`、`icon.svg`、`runtime/*.mjs`、`runtime/config.json` 与文档均在包内，且没有 `skills/` 或测试文件；
3. 在本地验证 `status`、`resume`、中途接管、独立审查、推理级别与异常恢复的保存回读；确认旧配置、推送审批和七个 Host 工具正常；
4. 核对内置模式、Pharos 和关闭三种模式；验收内置系统通知、未授权时的页内提醒、成功仅后台、断线重连与防重复。验收通过且确认发布后，推送已复核的提交和 `v0.8.0` 标签，在 GitHub 创建 Release，发布说明取自 `CHANGELOG.md`；
5. 发布 npm 包：`npm publish --access public --registry https://registry.npmjs.org/`，不要覆盖已发布的版本；
6. 检查已上架的 dshmarket / Discover 条目与 npm 版本、图标是否同步，无需重复提交上架申请。

## 兼容范围

- `engines.dsh` 与 `@deepseek-ai/dsh-tools` 的 peer 范围均为 `^0.4.0-rc.1`；仅开发测试固定使用 `@deepseek-ai/dsh-tools@0.4.0-rc.2`，不提高用户的最低版本要求；
- 需要 DSH profile 提供 `subagents` 服务与 `spawn` 后端（`subagent-spawn-in-process`）；默认 `subagentProvider: spawn`；
- 内置通知无需其他插件。`pharos` 模式才广播 `workflow/phase`，需要在 Pharos 开启 `workflowEvents` 及工作流事件总开关；
- 更早的 DSH 0.3.x 没有本插件使用的 subagent API，且原生 workflow 已被移除，不在支持范围内。
