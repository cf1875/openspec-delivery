# 发布准备清单

公开仓库：`https://github.com/cf1875/openspec-delivery`。本次待发布版本 `0.6.0`，继续使用 DSH `0.4.0-rc.1` 的 subagent 编排。

发布前检查：

1. 运行 `npm test`；在两个 peer dependency 可用的环境运行 `npm run test:host`；
2. `npm pack --dry-run` 确认 `index.js`、`client.js`、**`cordis.patch.yml`**、`locale/`、`icon.svg`、`runtime/*.mjs`、`runtime/config.json` 与文档均在包内，且没有 `skills/` 或测试文件；
3. 在测试 profile 验证 `/openspec-delivery` 命令、七个 Host 工具、三阶段推理级别的保存与回读，以及插件图标和设置侧栏图标。用旧配置升级，确认已创建的交付仍使用原快照；
4. 确认版本号后发布 npm 包：`npm publish --access public --registry https://registry.npmjs.org/`，不要覆盖已发布的版本；
5. 在 GitHub 创建 Release：推送 tag `v0.6.0`，发布说明取自 `CHANGELOG.md`，注明 CLI 路径变化；
6. 检查已上架的 dshmarket / Discover 条目与 npm 版本、图标是否同步，无需重复提交上架申请。

## 兼容范围

- `engines.dsh`: `^0.4.0-rc.1`；
- 需要 DSH profile 提供 `subagents` 服务与 `spawn` 后端（`subagent-spawn-in-process`）；默认 `subagentProvider: spawn`；
- 阶段通知复用 `dsh-pharos` 的 `workflowEvents`（插件广播 `workflow/phase` 事件）；未安装 dsh-pharos 时流程照常执行，仅无桌面提醒；
- 更早的 DSH 0.3.x 没有本插件使用的 subagent API，且原生 workflow 已被移除，不在支持范围内。
