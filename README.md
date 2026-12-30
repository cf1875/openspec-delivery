# OpenSpec 交付插件

`dsh-openspec-delivery` 是面向 DeepSeek Harness 的 OpenSpec 交付插件。插件为方案、开发和独立审查分别启动 DSH 子代理，审查通过后在隔离的功能分支上提交，推送前等待确认。

> DSH `0.3.0-rc.3` 起移除了原生 `workflow` / `ralph` 工具及其 `workflow/phase` 阶段事件源。0.5.0 起插件不再依赖原生 `workflow`：编排由 Host 端 `engine.mjs` + DSH `ctx.subagents.startActivation()` 完成；阶段通知继续复用 `dsh-pharos`（插件广播它订阅的 `workflow/phase` 事件）。

## 当前能力

- 在 **设置 → OpenSpec 交付** 中分别选择三个阶段的模型提供方、模型 ID 和推理级别，保存到当前 DSH profile；
- 从 0.7.0 开始，技术异常只重试当前阶段。开发或返工中断时，新子代理接管原工作副本，不重复生成方案；
- 插件自有的 subagent 阶段编排：按阶段指定模型路由；review 失败自动退回 developer 返工，最多 `maxReviewRounds` 轮；review 通过后由插件确定性提交，不启动多余的 release 子代理；
- 复用独立 worktree、review 返工、tasks 门禁、人工确认 push；
- 通过原生 DSH 命令 `/openspec-delivery <需求>` 或自然语言启动，不再安装或注册同名 skill；
- 提供 `openspec_delivery_config`、`openspec_delivery_prepare`、`openspec_delivery_run`、`openspec_delivery_status`、`openspec_delivery_finalize`、`openspec_delivery_push_args`、`openspec_delivery_push` Host 工具；
- 阶段通知继续复用 `dsh-pharos`：插件不实现 Toast/Webhook，只广播 `workflow/phase` 事件；`dsh-pharos` 未安装或未开启 `workflowEvents` 时流程照常执行，只少桌面提醒；
- 确定性门禁与状态由 `runtime/lib.mjs` 和 `runtime/cli.mjs` 提供。

## 推荐使用入口

在目标仓库的 DSH 会话输入 `/openspec-delivery 为订单列表增加按日期筛选`。命令把需求交给当前会话的助手，由助手调用 `openspec_delivery_prepare` → `openspec_delivery_run`，再用 `openspec_delivery_status` 核实结果。命令本身不直接运行 Git，也不授权推送。

也可以说「请用 OpenSpec 交付插件完成以下需求：……」。没有加载 `commands` 服务的环境可使用这种方式。升级后如有脚本直接调用旧路径下的 CLI，请改为 `node runtime/cli.mjs`；原有运行状态目录不变。

## 中断后如何继续（0.7.0）

不要重新提交同一条需求。保留原工作副本、分支和状态目录，在原仓库会话中使用：

```text
/openspec-delivery status
/openspec-delivery status add-order-filter
/openspec-delivery resume add-order-filter
```

`status` 只查询，不启动模型阶段。省略 ID 时，`status` 列出当前仓库已有断点的未提交交付；`resume` 只在有唯一可恢复项时继续，有多个候选则先让你选择。也可以在新会话明确说「继续 add-order-filter 的 OpenSpec 交付」。如果某个模型持续不可用，可仅为这次恢复的阶段及其重试临时换模型：

```text
/openspec-delivery resume add-order-filter --provider my-provider --model my-model --effort high
```

把示例中的 ID 换成实际目录值；`--effort` 可省略，使用新模型的默认档位。后续阶段仍沿用本次交付创建时的配置，不修改全局设置。

- **开发中断**：接管者先核对 OpenSpec、任务勾选、已暂存和未暂存改动，以及未跟踪的新文件。已经实现但尚未验证的部分应补测，半成品应增量补全，不回滚原工作副本。勾选数量不是完成质量的证明。
- **独立审查中断**：新 reviewer 在同一轮重新取证，不再跑方案和开发。返工中断保留上轮意见；技术重试不占用正常返工名额。
- **提交中断**：提交前核对受审内容；工作副本变化则重审。若 Git 已提交但状态尚未落盘，只有父提交、内容、消息、分支和工作树都匹配时才认领已有提交。不会自动推送。
- **需要人工处理**：主动取消、认证错误、明确的配置错误、开发阻塞或返工达到上限都不会自动重试。处理原因后再 `resume`。缺少工作副本、分支不符、存在冲突或断点证据不足时停止，不会擅自新建或覆盖。

### 设置 → OpenSpec 交付 → 异常恢复

默认每个阶段最多额外尝试 **2 次**（范围 0–5），首次等待 **5 秒**（范围 1–60），之后逐次翻倍。超时、网络故障、限流与部分服务端错误可自动重试。原因不明的 HTTP 400、上下文过长或无效输出最多使用精简提示重试一次。服务端要求等待过久时暂停，避免无限重试。设置为 0 或关闭自动重试不影响手动续跑。

「中断时另存本地补丁」默认关闭。开启后，开发或返工的异常被插件捕获时，将当前 Git 待提交内容相对基准的二进制差异存到状态目录 `backups/<changeId>/`。补丁可能含源码和敏感数据，不会自动创建临时提交或自动覆盖文件。它不是完整工作区备份，不能保证在断电、强杀进程时生成。**不要因为有补丁就删除工作副本。**

## 模型与推理级别

先在 **设置 → 模型** 配好模型，再到 **设置 → OpenSpec 交付** 选择。推理级别取自对应提供方下的具体模型，不需要重复填写 API 参数值。例如，映射 `max: ultra` 时选择 `max`，由 DSH 发送 `ultra`。更换模型后推理级别重置为「模型默认」。没有可选档位时无需配置。

`models.<role>.reasoningEffort` 可省略，旧配置沿用模型默认行为。保存只影响之后 **新建** 的交付；已执行 `prepare` 的运行（包括返工和复审）继续使用创建时的模型与推理级别。

## 运行要求

- DSH `^0.4.0-rc.1`，已在 `0.4.0-rc.1` 和 `0.4.0-rc.2` 验证本地加载与配置读取。profile 需提供 `subagents` 服务（默认 `spawn` 后端由 `subagent-spawn-in-process` 注册）；不支持 DSH 0.3.x 及更早版本；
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
