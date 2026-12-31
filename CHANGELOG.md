# Changelog

## 0.8.0

- **交付默认值**：每阶段默认最多重试 3 次，首次等待 10 秒；审查未通过时默认最多返工 3 轮。已保存的自定义设置和交付快照不被覆盖。
- **消息通知**：在「设置 → OpenSpec 交付」选择默认内置通知、`dsh-pharos` 或关闭。新安装及旧配置均默认内置，不依赖额外插件。偏好独立于模型和重试快照，续跑沿用最新通知设置。
- **减少打扰**：默认只提醒阶段结果、提交或推送成功、执行失败和需要处理的暂停。内置模式成功仅在后台提醒，阶段开始、自动重试和子任务进度可单独开启。
- **投递与诊断**：内置通知使用 DSH 鉴权事件流，默认在页内显示。可选系统通知，权限不可用或报告错误时回退页内。提供本机测试、连接状态、跨标签去重和会话跳转；不发送需求、任务正文及原始错误。通知失败不阻止正常交付，不改变推送审批。
- **Windows 页内提醒**：区分客户端权限与 Windows 通知总开关。总开关关闭时直接在 DSH 显示；系统未回执时限时回退。测试提示在设置弹窗内单独显示，不再挤占真实交付消息。
- **页内提醒样式**：普通消息用浅蓝，执行失败用浅红，暂停、需要人工处理或审查退回用浅黄。测试与交付提醒共用卡片样式，配有不同的状态图标，深色主题下自动调整。
- **仅使用 DSH 页内提醒**：内置通知默认开启此开关，不请求或发送系统通知。已明确关闭的设置保持不变。普通、失败、中断三种页内提醒可分别预览，无需更改系统设置。

## 0.7.0

- **DSH 兼容性**：`@deepseek-ai/dsh-tools` 的 peer 依赖由固定 `0.4.0-rc.1` 调整为 `^0.4.0-rc.1`，与 `engines.dsh` 保持一致。开发测试使用 `0.4.0-rc.2`，保留对 `0.4.0-rc.1` 的支持，无需迁移配置或交付断点。
- **阶段恢复**：在工作副本不变的前提下，用 `/openspec-delivery status [changeId]` 查看进度、`/openspec-delivery resume [changeId]` 接续原阶段。支持跨会话、重启、恢复时临时更换当前阶段模型，以及有足够证据的 0.6.0 断点。
- **开发现场接管**：保留半成品、任务勾选和上轮审查意见；新子代理按真实文件核对、增量补全与验证。可选另存本地 Git 补丁，默认关闭。
- **技术重试**：按错误类型区分限流、超时、网络错误、不明确的 HTTP 400、上下文和参数异常；指数退避与等待中取消。技术重试与业务返工独立计数，沿用 dsh-pharos 阶段通知。
- **交付保护**：运行锁与心跳、关键断点必须落盘、核对独立 worktree 及基准提交、审查前后及提交时比较 Git 树。已成功提交而未写状态时可安全对账，不重复提交。推送确认和审批要求不变。

## 0.6.0

- **阶段推理级别**：在「设置 → OpenSpec 交付」为方案、开发和独立审查分别选择模型与推理级别。使用 DSH 模型目录中的档位 ID，切换提供方或模型时重置为模型默认值。开发返工和复审沿用本次交付的配置快照。
- **保存行为**：新建交付读取最新配置，不再缓存启动时的值；设置写入冲突或被拒绝时不再误报保存成功。
- **入口迁移**：移除内置 skill 及其资源导出，`/openspec-delivery <需求>` 改为 DSH 原生命令。保留自然语言入口、七个 Host 工具、独立审查和推送确认。直接调用 CLI 的脚本需改用 `runtime/cli.mjs`；历史运行状态无需迁移。
- **图标**：插件列表与详情页改用蓝绿交付箱图标，设置侧栏沿用原来的线性图标。

## 0.5.1

- 修复 npm 包遗漏 `cordis.patch.yml` 的发布阻断，确保从 npm / dshmarket 安装时能加载 bundle patch；版本递增到 `0.5.1`，不覆盖已发布的 `0.5.0`；
- finalize / push / push-args 统一要求插件自有编排写入的独立 Code Review 通过记录，阻断直接调用 finalize 绕过 reviewer；
- Host `openspec_delivery_push` 接入 DSH Approval service，除了对话中的 `confirmed: true` 外还必须取得一次性用户审批，审批不可用或拒绝时 fail closed；
- 将顶层静态导入的 `@deepseek-ai/dsh-tools` 与 `@deepseek-ai/schemastery` 声明为必需 peer dependency，并更新验证用例与安全文档。

## 0.5.0

- 原生 subagent 编排：新增 `engine.mjs` / `runner.mjs` / `prompts.mjs` / `notify.mjs`，由插件 Host 端通过 DSH `ctx.subagents.startActivation()` 按阶段启动独立子代理（planner → developer → reviewer 返工循环 → 确定性提交），不再依赖 DSH 原生 `workflow` 工具（该工具已在 `v0.3.0-rc.3` 移除）；
- 新增 Host 工具 `openspec_delivery_run`：读取 `prepare` 写入的运行状态，按配置的 `models.*.provider/model` 路由每个阶段，review 通过后直接调用 `finalizeRun` 提交（release 不再单独启动子代理）；
- 阶段通知继续复用 `dsh-pharos`：插件只广播其 `workflowEvents` 订阅的 `workflow/phase` 事件，不再自行实现 Toast/Webhook；`openspec_delivery_push` 在确认后直接推送并发送推送阶段通知；
- 运行状态新增 `engine` 字段记录编排进度（`status` / `stage` / `reviewRound` / `review` / `commitHash` 等），`openspec_delivery_status` 与 CLI `status` 顶层返回 `engineStatus` 与 `stage`；新增 `recordEngineState` / `loadRun` 辅助函数；
- 移除 `workflow.js` 与 `push-workflow.js`；新增 `npm test`（`node --test`，覆盖编排引擎、subagent/通知适配器与 CLI 集成）；
- 更新内置 skill、设置页文案、locale、README 与 `subagentProvider` 配置项（默认 `spawn`）。

## 0.4.0

- 适配 DSH `0.4.0-rc.1`：将 `engines.dsh` 从 `^0.3.0-rc.5` 调整为 `^0.4.0-rc.1`，并将可选 peer `@deepseek-ai/dsh-tools` 对齐到 `0.4.0-rc.1`；
- 在 DSH `0.4.0-rc.1` 上确认 Host Config、`defineTool` 工具、内置 skill 注册与 Settings 页面槽位接口仍然可用；
- 标注 DSH `0.3.0-rc.3` 升级指南已移除原生 `workflow` 工具与 `workflow/phase` 事件，依赖它的阶段编排需要后续迁移。

## 0.3.0

- 将 planner、developer、reviewer 的 provider/model 配置改为基于 DSH `llm-pi-ai` 配置目录的下拉选择；
- 修复模型目录 namespace，确保页面显示当前 DSH profile 中真实配置的 provider 和 model；
- 保留未出现在目录中的现有配置值，避免历史配置丢失。

## 0.2.0

- 增加插件自有的 DSH Settings 页面；
- 支持在 `设置 → OpenSpec 交付` 配置 planner、developer、reviewer 的 provider/model；
- 保存配置时复用 DSH 官方 settings service，并保留 review 轮数和 Git 基础选项。

## 0.1.0

- 创建 DSH OpenSpec 交付插件原型；
- 内置现有 `openspec-delivery` skill、workflow 和 CLI；
- 增加 planner/developer/reviewer 模型 Config 与 Host 工具入口；
- 复用 `workflow/phase`，不重复实现消息提醒。
