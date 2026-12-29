# OpenSpec 交付插件

`dsh-openspec-delivery` 是面向 DeepSeek Harness 的 OpenSpec 交付插件。插件为方案、开发和独立审查分别启动 DSH 子代理，审查通过后在隔离的功能分支上提交，推送前等待确认。

> DSH `0.3.0-rc.3` 起移除了原生 `workflow` / `ralph` 工具及其 `workflow/phase` 阶段事件源。0.5.0 起插件不再依赖原生 `workflow`：编排由 Host 端 `engine.mjs` + DSH `ctx.subagents.startActivation()` 完成；阶段通知继续复用 `dsh-pharos`（插件广播它订阅的 `workflow/phase` 事件）。

## 当前能力

- 在 **设置 → OpenSpec 交付** 中分别选择三个阶段的模型提供方、模型 ID 和推理级别，保存到当前 DSH profile；
- 插件自有的 subagent 阶段编排：按阶段指定模型路由；review 失败自动退回 developer 返工，最多 `maxReviewRounds` 轮；review 通过后由插件确定性提交，不启动多余的 release 子代理；
- 复用独立 worktree、review 返工、tasks 门禁、人工确认 push；
- 通过原生 DSH 命令 `/openspec-delivery <需求>` 或自然语言启动，不再安装或注册同名 skill；
- 提供 `openspec_delivery_config`、`openspec_delivery_prepare`、`openspec_delivery_run`、`openspec_delivery_status`、`openspec_delivery_finalize`、`openspec_delivery_push_args`、`openspec_delivery_push` Host 工具；
- 阶段通知继续复用 `dsh-pharos`：插件不实现 Toast/Webhook，只广播 `workflow/phase` 事件；`dsh-pharos` 未安装或未开启 `workflowEvents` 时流程照常执行，只少桌面提醒；
- 确定性门禁与状态由 `runtime/lib.mjs` 和 `runtime/cli.mjs` 提供。

## 推荐使用入口

在目标仓库的 DSH 会话输入 `/openspec-delivery 为订单列表增加按日期筛选`。命令把需求交给当前会话的助手，由助手调用 `openspec_delivery_prepare` → `openspec_delivery_run`，再用 `openspec_delivery_status` 核实结果。命令本身不直接运行 Git，也不授权推送。

也可以说「请用 OpenSpec 交付插件完成以下需求：……」。没有加载 `commands` 服务的环境可使用这种方式。升级后如有脚本直接调用旧路径下的 CLI，请改为 `node runtime/cli.mjs`；原有运行状态目录不变。

## 模型与推理级别

先在 **设置 → 模型** 配好模型，再到 **设置 → OpenSpec 交付** 选择。推理级别取自对应提供方下的具体模型，不需要重复填写 API 参数值。例如，映射 `max: ultra` 时选择 `max`，由 DSH 发送 `ultra`。更换模型后推理级别重置为「模型默认」。没有可选档位时无需配置。

`models.<role>.reasoningEffort` 可省略，旧配置沿用模型默认行为。保存只影响之后 **新建** 的交付；已执行 `prepare` 的运行（包括返工和复审）继续使用创建时的模型与推理级别。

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
- `openspec_delivery_push` 必须先得到用户明确同意，传入 `confirmed: true`，并通过 CLI 的确认门禁和 DSH Approval service 的一次性用户审批；
- 直接调用 `openspec_delivery_push` 但未确认时，会先解析并提示 `remote/branch/commit` 目标摘要，然后拒绝执行；
- 插件不自动 merge、不推主分支、不归档 OpenSpec change；
- 插件不依赖 `dsh-pharos`，通知能力缺失时优雅降级；
- 状态查询、手工命令与限制详见 [运行说明](runtime/README.md)。
