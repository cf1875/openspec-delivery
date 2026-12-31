# OpenSpec 交付插件

`dsh-openspec-delivery` 是面向 DeepSeek Harness 的 OpenSpec 交付插件。插件为方案、开发和独立审查分别启动 DSH 子代理，审查通过后在隔离的功能分支上提交，推送前等待确认。

> 从 0.8.0 开始，**默认内置通知，无需安装其他通知插件**。升级后想继续使用原来的 Webhook 或 Pharos 提醒，请在「设置 → OpenSpec 交付 → 消息通知」选择 `dsh-pharos` 并保存。

## 当前能力

- 在 **设置 → OpenSpec 交付** 中分别选择三个阶段的模型提供方、模型 ID 和推理级别，保存到当前 DSH profile；
- 从 0.7.0 开始，技术异常只重试当前阶段。开发或返工中断时，新子代理接管原工作副本，不重复生成方案；
- 插件自有的 subagent 阶段编排：按阶段指定模型路由；review 失败自动退回 developer 返工，最多 `maxReviewRounds` 轮；review 通过后由插件确定性提交，不启动多余的 release 子代理；
- 复用独立 worktree、review 返工、tasks 门禁、人工确认 push；
- 通过原生 DSH 命令 `/openspec-delivery <需求>` 或自然语言启动，不再安装或注册同名 skill；
- 提供 `openspec_delivery_config`、`openspec_delivery_prepare`、`openspec_delivery_run`、`openspec_delivery_status`、`openspec_delivery_finalize`、`openspec_delivery_push_args`、`openspec_delivery_push` Host 工具；
- 交付通知可选内置、`dsh-pharos` 或关闭；不监听无关会话、后台命令及全局 Agent 活动；
- 确定性门禁与状态由 `runtime/lib.mjs` 和 `runtime/cli.mjs` 提供。

## 推荐使用入口

在目标仓库的 DSH 会话输入 `/openspec-delivery 为订单列表增加按日期筛选`。命令把需求交给当前会话的助手，由助手调用 `openspec_delivery_prepare` → `openspec_delivery_run`，再用 `openspec_delivery_status` 核实结果。命令本身不直接运行 Git，也不授权推送。

也可以说「请用 OpenSpec 交付插件完成以下需求：……」。没有加载 `commands` 服务的环境可使用这种方式。升级后如有脚本直接调用旧路径下的 CLI，请改为 `node runtime/cli.mjs`；原有运行状态目录不变。

## 消息通知（0.8.0）

在 **设置 → OpenSpec 交付 → 消息通知** 选择通知方式、勾选要提醒的事件，再点击 **保存配置**。不需要新建交付；断点续跑也使用当前通知偏好。模型、重试和 Git 参数仍按交付创建时的快照执行。

| 方式 | 行为 |
| --- | --- |
| **内置通知**（默认） | 默认只在 DSH 页内提醒。保持 DSH 页面打开，最小化也可以。真实提醒可返回发起交付的会话。 |
| **dsh-pharos** | 仅广播 `workflow/phase`。需另装并启用 `dsh-pharos`，在其「消息通知」设置中打开「工作流提醒」和「事件总开关 → 工作流」，首次开启后重启 DSH。由 Pharos 决定渠道和提示时机；不可用时不自动改用内置通知。 |
| **关闭** | 不发送本插件的交付提醒，保留各项选择。会话输出、状态查询、推送确认与独立插件的全局提醒不受影响。 |

默认提醒：方案完成、开发或返工完成、审查通过或退回修复、提交或推送成功、最终执行失败、中断或需要人工处理。**本地提交成功不等于已推送**。内置模式只在 DSH 位于后台时提醒成功结果；失败、阻塞或审查未通过在前台也可提醒。自动重试中的临时故障不当作最终失败。

默认关闭「过程提醒」里的自动重试、阶段开始和子任务进度。开启进度后，在下一次开发或返工尝试开始时监听 `tasks.md` 的勾选数，连续写入可能合并。关闭进度会立即停止发送。

**仅使用 DSH 页内提醒** 默认开启。即使 Windows 已开启通知且 DSH 已获授权，插件也只在 DSH 右下角显示提醒。若希望优先使用系统通知，关闭此开关并保存即可。已保存的关闭选择会保留，事件勾选和「仅在 DSH 位于后台时提醒成功结果」不受影响。

- **测试页内提醒**：点击「普通通知」（浅蓝）、「失败通知」（浅红）或「中断通知」（浅黄）即可预览。无需保存、授权或启动交付，不受后台限制。再次点击会替换上一次预览并重新计时，7 秒后自动消失，也可手动关闭。
- **测试系统通知**：仅在未启用「仅使用 DSH 页内提醒」且系统渠道可用或可授权时显示。首次授权可点击「授权并测试系统通知」。Windows 总开关关闭、缺少权限、发送失败或 2 秒内未收到显示回执时，内置通知改用页内提醒。

系统返回显示回执也不保证用户看到横幅，例如勿扰模式或单应用通知限制仍可能隐藏它。`openspec_delivery_config` 的 `builtinStreamStatus: connected` 只表示已有客户端连接。断开期间的事件不补发，用 `/openspec-delivery status` 查看进度。

同一交付事件不会同时走两个通知渠道。Pharos 还可能独立监听一般 Agent 会话。使用系统通知时会尽量跳过 Pharos 已提示的同一子代理结果；开启「仅使用 DSH 页内提醒」时仍会展示页内卡片，不会修改 Pharos 的设置。如仍有重复，请检查 Pharos 的「子代理过滤」或用其路由规则将特定会话静音。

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

默认每个阶段最多额外尝试 **3 次**（范围 0–5），首次等待 **10 秒**（范围 1–60），之后逐次翻倍。超时、网络故障、限流与部分服务端错误可自动重试。原因不明的 HTTP 400、上下文过长或无效输出最多使用精简提示重试一次。服务端要求等待过久时暂停，避免无限重试。设置为 0 或关闭自动重试不影响手动续跑。

「中断时另存本地补丁」默认关闭。开启后，开发或返工的异常被插件捕获时，将当前 Git 待提交内容相对基准的二进制差异存到状态目录 `backups/<changeId>/`。补丁可能含源码和敏感数据，不会自动创建临时提交或自动覆盖文件。它不是完整工作区备份，不能保证在断电、强杀进程时生成。**不要因为有补丁就删除工作副本。**

### 设置 → OpenSpec 交付 → 高级交付配置

审查未通过时默认最多返工 **3 轮**（含首次审查最多审查 4 次），与技术重试分开计数。Git 远端默认 `origin`，基准分支留空自动判断，功能分支前缀默认 `feat/`。已保存的自定义值和已有交付快照优先。

## 模型与推理级别

先在 **设置 → 模型** 配好模型，再到 **设置 → OpenSpec 交付** 选择。推理级别取自对应提供方下的具体模型，不需要重复填写 API 参数值。例如，映射 `max: ultra` 时选择 `max`，由 DSH 发送 `ultra`。更换模型后推理级别重置为「模型默认」。没有可选档位时无需配置。

`models.<role>.reasoningEffort` 可省略，旧配置沿用模型默认行为。保存只影响之后 **新建** 的交付；已执行 `prepare` 的运行（包括返工和复审）继续使用创建时的模型与推理级别。

## 运行要求

- DSH `^0.4.0-rc.1`，已在 `0.4.0-rc.1` 和 `0.4.0-rc.2` 验证本地加载与配置读取。profile 需提供 `subagents` 服务（默认 `spawn` 后端由 `subagent-spawn-in-process` 注册）；不支持 DSH 0.3.x 及更早版本；
- 目标仓库基准提交中必须有 `openspec/` 目录（`openspec/config.yaml` 可选）；
- Git 需要本地 `user.name` / `user.email` 与可用的 `origin`（或配置的远端）；
- 内置提醒使用 DSH 的 Web 服务与已连接的桌面端或浏览器；单独运行 CLI 不弹窗。通知不可用不影响交付。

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
