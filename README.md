# OpenSpec 交付插件

`dsh-openspec-delivery` 是面向 DeepSeek Harness 的 OpenSpec 交付插件：在内置 skill 与确定性 Git 门禁之上，**由插件自己实现阶段编排引擎**，通过 DSH 的 subagent 服务按阶段启动独立子代理（planner → developer → reviewer → 提交），每个阶段使用配置的 `provider` / `model`。

> DSH `0.3.0-rc.3` 起移除了原生 `workflow` / `ralph` 工具及其 `workflow/phase` 阶段事件源。0.5.0 起插件不再依赖原生 `workflow`：编排由 Host 端 `engine.mjs` + DSH `ctx.subagents.startActivation()` 完成；阶段通知继续复用 `dsh-pharos`（插件广播它订阅的 `workflow/phase` 事件）。

## 当前能力

- 在 **设置 → OpenSpec 交付** 中配置 planner / developer / reviewer 的 `provider` 与 `model`，保存到当前 DSH profile；
- 插件自有的 subagent 阶段编排：按阶段指定模型路由；review 失败自动退回 developer 返工，最多 `maxReviewRounds` 轮；review 通过后由插件确定性提交，不启动多余的 release 子代理；
- 复用独立 worktree、review 返工、tasks 门禁、人工确认 push；
- 内置 `openspec-delivery` skill，安装插件后可使用 `/openspec-delivery <需求>`；
- 提供 `openspec_delivery_config`、`openspec_delivery_prepare`、`openspec_delivery_run`、`openspec_delivery_status`、`openspec_delivery_finalize`、`openspec_delivery_push_args`、`openspec_delivery_push` Host 工具；
- 阶段通知继续复用 `dsh-pharos`：插件不实现 Toast/Webhook，只广播 `workflow/phase` 事件；`dsh-pharos` 未安装或未开启 `workflowEvents` 时流程照常执行，只少桌面提醒；
- 确定性门禁与状态仍由 `skills/openspec-delivery/lib.mjs` / `cli.mjs` 提供，可在没有插件的情况下手工使用。

## 推荐使用入口

普通用户优先在**新的 DSH 会话**中输入 `/openspec-delivery <需求>`，或直接用自然语言提出需求；skill 会调用 `openspec_delivery_prepare` → `openspec_delivery_run`，自动完成方案、开发、独立审查和 commit，并在 push 前停下来等待明确确认。`openspec_delivery_*` Host tools 是底层接口：`run` 由 skill 调用执行主流程，`finalize` / `push` 只应作为人工确认后的兜底入口，不建议当作普通用户按钮直接操作。

## 运行要求

- DSH `0.4.0-rc.1` 或兼容的 0.4.x 版本，profile 中提供 `subagents` 服务（默认 `spawn` 后端由 `subagent-spawn-in-process` 注册）；DSH 0.3.x 及更早版本没有本插件依赖的 subagent 能力，且已移除 workflow 工具，不在支持范围内；
- 目标仓库基准提交中必须有 `openspec/` 目录（`openspec/config.yaml` 可选）；
- Git 需要本地 `user.name` / `user.email` 与可用的 `origin`（或配置的远端）；
- 阶段 Toast 需要 `dsh-pharos` 且其 `pharos.json` 中 `workflowEvents: true`（首次开启后需重启 DSH 才会建立订阅）；Windows 通知权限/专注助手也会影响显示。

## 安装

在 DSH 的 **插件 → 添加插件** 中选择本目录（本地链接安装），或在插件市场 / npm 安装 `dsh-openspec-delivery`。安装后建议新建一个 Session 验证配置和工具；已有 Session 保留原来的 composition。

## 安全边界

- `openspec_delivery_run` 由 Agent 会话调用，使用 DSH subagent 在隔离 worktree 中读写文件；它不会修改主工作区，也不会 push / merge；
- `openspec_delivery_finalize` 只接受本插件编排引擎写入的 reviewer 通过记录，不能直接绕过独立审查提交；
- `openspec_delivery_push` 必须同时收到 `confirmed: true`、通过 CLI 的确认门禁和 DSH Approval service 的一次性用户审批；skill 仍要求先得到用户明确同意；
- 直接调用 `openspec_delivery_push` 但未确认时，会先解析并提示 `remote/branch/commit` 目标摘要，然后拒绝执行；
- 插件不自动 merge、不推主分支、不归档 OpenSpec change；
- 插件不依赖 `dsh-pharos`，通知能力缺失时优雅降级；
- 当前版本仍保留原 CLI 的部分限制，详见 `PUBLISHING.md` 和内置 skill 文档。
