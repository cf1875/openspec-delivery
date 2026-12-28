# 发布准备清单

当前源码已绑定公开 GitHub 仓库 `https://github.com/cf1875/openspec-delivery`。0.5.1 是针对 0.5.0 发布包遗漏 bundle patch 与安全门禁缺口的修正版，继续使用 DSH `0.4.0-rc.1` 的 subagent 编排。

发布前检查：

1. `npm test` 通过（30 项：CLI 集成 + 编排引擎 + subagent/通知适配器）；
2. `npm pack --dry-run` 通过，确认 `index.js`、`client.js`、**`cordis.patch.yml`**、`locale/`、`icon.svg`、`skills/openspec-delivery/`（含 `engine.mjs` / `runner.mjs` / `notify.mjs` / `prompts.mjs` / `cli.mjs` / `lib.mjs` / `tests/`）与文档均在包内；
3. 在 DSH `0.4.0-rc.1` profile 中重新加载插件，确认 Host Config、`openspec_delivery_run` 等工具与设置页仍可用；
4. 发布 npm 包：`npm publish --access public --registry https://registry.npmjs.org/`（本机 `.npmrc` 默认 registry 是镜像，发布时必须显式指定 npmjs）；当前修正版使用 `0.5.1`，不可覆盖已发布的 `0.5.0`；
5. 在 GitHub 创建 Release：推送 tag `v0.5.1`，标题 `dsh-openspec-delivery v0.5.1`，说明复制 `CHANGELOG.md` 的 `0.5.1` 内容；
6. 给公开 GitHub 仓库添加 `dsh-plugin` 等 topics；
7. 复制仓库根目录的 `MARKET_SUBMISSION.yml` 到 `awesome-dsh-plugin/data/plugins/cf1875__openspec-delivery.yml`，提交 catalog PR，等待 dshmarket/Discover 同步。

## 兼容范围

- `engines.dsh`: `^0.4.0-rc.1`；
- 需要 DSH profile 提供 `subagents` 服务与 `spawn` 后端（`subagent-spawn-in-process`）；默认 `subagentProvider: spawn`；
- 阶段通知复用 `dsh-pharos` 的 `workflowEvents`（插件广播 `workflow/phase` 事件）；未安装 dsh-pharos 时流程照常执行，仅无桌面提醒；
- 更早的 DSH 0.3.x 没有本插件使用的 subagent API，且原生 workflow 已被移除，不在支持范围内。
