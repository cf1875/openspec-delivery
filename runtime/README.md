# OpenSpec 交付流水线（openspec-delivery）

把一个大需求变成一段**经独立审查、已提交到功能分支**的代码，并在每个阶段结束时复用可选的桌面通知。

> 方案（planner）→ 实现（developer）→ 独立 Code Review（reviewer，可返工）→ 提交到独立分支 → **你确认后**再推送。

## 运行形态

本目录是 `dsh-openspec-delivery` 的运行模块，不需要安装独立 skill。阶段编排由插件 Host 端自己实现：

| 组成 | 作用 |
|---|---|
| `prompts.mjs` | planner / developer / reviewer 的阶段提示词与 JSON 返回协议 |
| `engine.mjs` | 插件自有阶段状态机：planner → developer → reviewer（可返工）→ 确定性提交 |
| `delivery.mjs` / `lease.mjs` | 按仓库查找断点、独占执行、处理旧状态和提交对账 |
| `retry.mjs` | 异常分类、是否精简上下文、重试预算和退避时间 |
| `git-guard.mjs` / `backup.mjs` | 工作树身份与候选提交树校验、可选本地补丁 |
| `runner.mjs` | 把引擎的 `spawnAgent` 接到 DSH `ctx.subagents.startActivation()`，按阶段传模型与可选推理级别 |
| `notify.mjs` / `notification-stream.mjs` | 结构化事件筛选、去重、内置只读通知流及按需广播 `workflow/phase` |
| `cli.mjs` / `lib.mjs` | 确定性的 Git 与门禁：建 worktree/分支、校验 OpenSpec 产物、提交、确认后推送、状态读写 |
| `config.json` | CLI 的三阶段模型与 Git 偏好（插件模式下以 Host Config 为准） |
| `tests/` | 源码仓库中的自动化测试，不随 npm 包分发 |
| `dsh-pharos`（可选） | 仅在选择 Pharos 模式时接收 `workflow/phase`，使用其自有通知渠道 |

插件模式下，`openspec_delivery_prepare` / `openspec_delivery_run` 在 Host 端完成全部编排；主会话只需要发起 `run`、读取结果并向用户确认推送。没有插件时仍可以用 `cli.mjs` 做确定性的 `prepare` / `finalize` / `push`，但阶段编排（调用模型）只在插件内提供。

## 存储位置与前提

- 运行状态与 worktree 都在 `%USERPROFILE%\.dsh\storages\openspec-delivery\`，按仓库路径生成的 repoKey 分开；不会把测试状态或 worktree 写进业务仓库。
- 目标仓库基准提交里需要有 `openspec/` 目录；`openspec/config.yaml` 可选（存在时 planner 会读）。完全没初始化 OpenSpec 的仓库会被 `OPENSPEC_NOT_INITIALIZED` 拦住。

## 配置

插件模式下在 DSH **设置 → OpenSpec 交付**（或 profile `cordis.patch.yml` 的插件 `config.models.*`）配置：

| 阶段 | 说明 |
|---|---|
| `models.planner` | 方案阶段（planner 子代理）的 `provider` / `model` |
| `models.developer` | 开发与 review 返工阶段（developer 子代理）的 `provider` / `model` |
| `models.reviewer` | 独立只读 Code Review（reviewer 子代理）的 `provider` / `model` |

其它配置：`maxReviewRounds`（默认返工 3 次，即最多 4 轮 review）、`git.remote`（默认 `origin`）、`git.baseBranch`（默认留空自动判断）、`git.branchPrefix`（默认 `feat/`）、`git.worktreeRoot`、`linkNodeModules`、`stateDir`、`subagentProvider`（默认 `spawn`）。

「异常恢复」设置按交付快照生效：`retry.enabled` 默认 `true`，`retry.maxRetries` 默认 3（0–5，不含首次尝试），`retry.initialDelaySeconds` 默认 10（1–60 秒），`retry.backupOnInterrupt` 默认 `false`。自动重试不是审查返工，每阶段、每轮单独计数。关闭自动重试仍能手动恢复。

- 要换模型或推理级别：在设置页保存，或直接改 Host Config；下一次 `openspec_delivery_prepare` 生效。已创建的运行继续使用快照。
- CLI：在 `config.json` 配置 `models.<role>.provider`、`model` 和可选的 `reasoningEffort`。
- `agentOptions` 包含 `provider`、`model` 和显式选择的 `reasoningEffort` 档位 ID，而不是 API 参数值。选「模型默认」时快照省略该字段，启动子代理时以 `undefined` 清除同模型父会话的档位。无效路由或不支持的档位会被 DSH LLM runtime 拒绝。

## 怎么用

在 DSH 会话里直接说：

```text
/openspec-delivery 给角色管理增加批量导入，支持 CSV 预览、校验、确认后导入。
```

或在自然语言里说「用 openspec-delivery 按 OpenSpec 流程做这个需求」。命令和自然语言走同一套 Host 工具：

1. 用 `openspec_delivery_prepare` 在 `$DSH_HOME\storages\openspec-delivery\runs\<changeId>.json` 记状态，建**独立 worktree + 新分支**（默认 `feat/<changeId>`），不碰主工作区；
2. 调用 `openspec_delivery_run`，插件 Host 端用 DSH subagent 依次跑：planner 写 OpenSpec 文档（不写业务代码）→ developer 按文档实现、跑测试、逐条勾选 `tasks.md` → reviewer 独立只读审查并实际跑验证；失败时带着问题清单退回 developer 修复，再复审（最多返工 `maxReviewRounds` 次）；
3. review 通过后由插件直接调用确定性 `finalize` 提交到功能分支（**不会 push**），然后在会话里告诉你分支、提交、审查结果；手工 finalize 也必须具备本次 reviewer 的通过记录，不能绕过独立审查；
4. **你明确同意推送**之后，才用 `openspec_delivery_push`（`confirmed: true`）推远端；Host 工具还会调用 DSH Approval service 请求一次性用户审批，两个门禁都通过后才执行；之后会再次确认 `status: pushed`。

需求不明确时，planner 在 `design.md` 中记录假设，并用 `openQuestions` 列出问题。交付阻塞或自动重试耗尽后暂停；推送始终需要单独确认。

## 中断和接管

```text
/openspec-delivery status [changeId]
/openspec-delivery resume [changeId] [--provider <id> --model <id> [--effort <id>]]
```

- `status` 只读；无 ID 时按当前仓库列出已有断点的未提交交付。`resume` 无 ID 时仅接管唯一可恢复项；多个候选时返回列表，不能自动选择。无仓库路径时应提供 ID 或明确的仓库绝对路径。对应 Host 工具 `openspec_delivery_status` 和 `openspec_delivery_run`（恢复须显式 `resume: true`）。已有断点不再用 `prepare`；普通 `run` 也不会重启已中断的交付。
- Host 默认回执仅展示当前进度与必要摘要，优先展示阻塞问题；`omitted` 指明被省略的列表项数，`stateFile` 指向原始记录。CLI 的 `status` 仍可查看详细历史，接管时使用完整断点而非对话中的摘录。
- `--provider` 和 `--model` 必须成对指定，`--effort` 可选；仅覆盖此次接管的当前阶段及其自动重试，后续阶段和设置不变。没有提供新的推理档位时，采用新模型默认值。
- 遇到 HTTP 429、超时、网络故障或临时服务端错误，按配置指数退避，若提供 `Retry-After` 则至少等待相应时间。服务端要求等待超过 5 分钟时暂停。原因不明的 HTTP 400、上下文过长、空输出、无效 JSON 最多自动精简重试一次；明确的模型/参数/鉴权问题、拒绝、取消、未知错误不自动重试。
- 每次重试都新建子代理，保留原 worktree，不接回旧对话。开发/返工先核对已勾选和未勾选任务、暂存/未暂存/未跟踪的实际文件、已有测试和上轮意见，再补全和验证。审查中断只重新执行本轮独立审查。正常未通过才消耗业务返工轮数；达到上限后先人工处理，再续跑本轮审查。
- 重启后用 `resume` 重新检查工作副本。若正在退避时进程退出，恢复会延续剩余等待和已用预算；已暂停后由用户明确恢复会获得新的技术重试预算。`running` 的旧版记录没有进程锁，15 分钟内仍有进度的暂不接管。断点或方案证据不足时拒绝恢复，不会静默从头开始。
- 开启备份后，捕获到开发/返工异常或取消时，额外将相对基准的 Git 二进制差异写到状态目录 `backups/<changeId>/`（最多 32 MiB），同一份内容复用路径。不包含未跟踪的忽略项，已受 Git 管理或强制暂存的文件仍可能包含敏感内容。不会自动应用，备份失败会提示；断电或进程崩溃时不能保证另存成功。补丁不是完整工作目录或独立暂存区的副本，勿删除原工作树。

## 阶段与门禁

```text
① OpenSpec 方案
   └─ planner（只写 openspec/changes/<changeId>/）
② 编码实现
   └─ developer（只改工作副本；跑相关测试；tasks.md 逐条 [x]）
③ 独立 Code Review（最多 1 + maxReviewRounds 轮）
   ├─ fail → developer 修复 → 再 review
   └─ pass → ④ 提交
④ 提交到功能分支（不 push）
   └─ finalize（插件直接执行，不再启动 release 子代理）：校验 reviewer 通过记录 + 产物 + tasks 全部 [x] + 单行 Conventional Commit
⑤ 用户确认 + DSH 一次性审批 → 推送 → 完成（openspec_delivery_push 执行）
```

子代理与引擎的契约：

- 每个阶段启动一个独立的 DSH subagent 会话，使用当前调用 Agent 作为父级（`delivery: 'caller'`，结果直接返回给插件，不往父会话注入完成通知）；子代理的 provider/model 来自 `models.<role>`；
- 子代理最后一条回复只输出一个 JSON 代码块；`engine.mjs` 解析并校验为结构化结果（planner 的 `summary/commitSubject/artifacts/assumptions/openQuestions`、developer 的 `status/summary/changedFiles/tests/blockers`、reviewer 的 `verdict/summary/issues/checks/tasksRemaining`）。非法输出不能推动阶段；
- 子代理请求显式传入工作副本 `cwd`，提示词仍要求使用工作副本内的绝对路径，不得写主仓库；
- 取消时主动调用已启动子代理的 `dispose()` 并等待清理；正常结算也释放容量。

`cli.mjs finalize` 的确定性检查（不通过就不提交）：

- `openspec/changes/<changeId>/` 下必须有 `.openspec.yaml`、`proposal.md`、`design.md`、`tasks.md`、至少一份 `specs/**/spec.md`；
- 运行状态必须包含本插件 reviewer 写入的 `reviewPassed: true`、`review.verdict=pass` 与 `review.tasksRemaining=0`，不得有阻塞问题或失败检查；直接手工 finalize 或伪造 `confirmed` 不能绕过该门禁；
- 审查前后以临时索引计算完整候选 Git 树，须与暂存树和实际提交内容一致。提交前内容变化时恢复会退回独立审查；已有提交仅在父提交、内容、消息、分支及工作树均通过核验后补记；
- `tasks.md` 里不能有未勾选的 `- [ ]` 任务，支持 `- [x]` 与 `- [X]`；
- 本次必须有实际改动；commit message 必须是单行 Conventional Commit、不能带正文/引号/反引号/`$`；本仓库记忆要求禁止 Co-Authored-By；
- CLI `push` 必须带 `--confirmed`；Host `openspec_delivery_push` 还必须获得 DSH Approval service 的 `allowed-once`；只能推功能分支，不 force push、不合并基准分支、不推主分支、不归档 OpenSpec change。

Review 门禁：reviewer 返回 `verdict`、`issues`、`checks`、`tasksRemaining`；引擎只有当 `verdict=pass`、没有 critical/high、`tasksRemaining=0` 时才允许进入提交。达到返工上限后停在 `needs-human`，不提交、不推送，把问题与 worktree 交给人处理。

## 消息通知

在 **设置 → OpenSpec 交付 → 消息通知** 保存。`notifications` 为实时偏好，不写入交付快照。0.7.x 旧配置和断点不需要迁移。

| 配置键（`notifications.*`） | 默认值 | 含义 |
| --- | --- | --- |
| `mode` | `builtin` | 仅一个出口：`builtin`、`pharos` 或 `off` |
| `inAppOnly` | `true` | 仅内置模式：默认只显示 DSH 页内提醒，跳过 Windows 开关探测、系统授权和系统投递。显式设为 `false` 时优先使用系统通知。事件和前后台筛选不变 |
| `plannerDone`、`developerDone`、`reviewerDone` | `true` | 方案、开发（含返工）、审查（通过或退回修复） |
| `deliveryDone` | `true` | 本地提交完成等待确认；用户另行审批后的推送成功 |
| `failure`、`paused` | `true` | 最终技术故障或提交/推送失败；人工阻塞、返工超限、取消或检查暂停。一次停止只产生一个对应事件 |
| `retry`、`start`、`progress` | `false` | 自动退避、阶段开始或恢复、开发或返工的勾选计数。进度监听从下一次开发尝试生效，短时间连续写入合并；不包含任务正文 |
| `backgroundOnly` | `true` | 仅内置模式成功结果受前后台限制。失败、暂停和退回修复不受此项限制 |

- Host 只传递事件种类、静态中英文描述、必要计数及变更/会话标识。内置 Client 使用同源、需鉴权的 `GET /openspec-delivery/api/notifications/stream` 事件流，无历史重放。不会新增监听端口或向外部发送 Webhook。未连接客户端、独立 CLI 和缺少 Web 服务时不弹窗，不影响交付。
- 同一只读地址在本机已登录客户端请求 `Accept: application/json` 时，仅返回 `windowsToastEnabled` 布尔值或 `null`。Windows 通过系统 `reg.exe query` 只读检查当前用户 `PushNotifications` 下的 `ToastEnabled`；查询失败、开关缺失或非 Windows 时视为未知。不读取其它通知偏好，不修改系统设置，不以远端 Host 的状态代替浏览器所在设备的状态。
- 内置事件携带发送时的 `inAppOnly`；该标记或客户端已保存的偏好任一为真时直接走 `shell.overlay`。仅页内事件使用 SSE 的 `in-app` 事件名，防止尚未刷新的旧客户端误发系统通知。关闭该选项后，若检测到 Windows 总开关关闭，仍直接使用页内提醒。其余情况优先使用已授权的系统通知；不可用、报错、提前关闭或请求后 2 秒没有显示/点击回执时回退页内。系统勿扰仍可能隐藏已报告显示的横幅。
- 「测试页内提醒」的普通、失败、中断三种预览仅在当前设置页显示，7 秒后消失，不占用真实消息队列。预览与「测试系统通知」分开，只有用户点击系统授权测试才请求权限。
- Host 按单次运行的事件、阶段和轮次去重。Client 通过 Web Locks 与有限的同源随机 ID 记录减少重复，不保存通知正文。多个设备或禁用本地存储的窗口之间不能保证全局只显示一次。
- `pharos` 只广播 `workflow/phase(info, title)`。在 Pharos 中开启 `workflowEvents` 和工作流事件总开关；首次启用后重启 DSH。外部渠道、发送时机及其独立的通用会话提醒由 Pharos 决定。未安装时不自动切换通道。`off` 不影响 DSH 审批或其他插件。

## worktree、分支与 node_modules

- `prepare` 默认从当前 HEAD 建新 worktree：

  ```text
  $DSH_HOME\storages\openspec-delivery\worktrees\<repo-key>\<changeId>
  ```

  并建 `feat/<changeId>` 分支。主仓库当前所在分支和工作区都不动；主仓库有未提交改动也**不会被带进**本次变更。
- **提交只发生在 worktree 的 feature 分支**；不 merge、不 archive、不创建 PR。推送后原分支不变。
- 主仓库已有 `node_modules` 时，会在 worktree 的对应位置建一个**目录符号链接**（不是 junction），共用依赖，启动快且不重复占盘。符号链接创建需要 Windows 的符号链接权限；失败时不会降级为 junction，而是不链接。
  - **不要**在 worktree 里运行 `pnpm install`：它会改主仓库共享的 `node_modules`。依赖变更请当作 blocker，回到主仓库处理。
  - 删 worktree 时，验证过 `git worktree remove --force` 只会移除 symlink、不动主仓库 `node_modules`；仍建议不要用会跟随符号链接的递归删除工具。
- worktree 与运行状态默认保留，方便你回看；目前**不自动清理**。

## 运行状态与手工命令

状态目录：`$DSH_HOME\storages\openspec-delivery\`

- `runs/<changeId>.json`：需求、模型、重试配置快照、worktreePath、branch、baseSha、`status`（`prepared → committed → pushed`）、`engine`（`stage` 是下一步；`checkpoints` 按阶段和轮次保存进度、尝试次数及模型；另有 `reviewRound`、`lastError`、`nextRetryAt`、`reviewTree` 等）；
- `runs/<changeId>.lock/`：当前写入者的进程标记和心跳，退出时自动释放；确认本机进程已退出的残留锁才会自动接管；
- `worktrees/...`：隔离工作副本。

```powershell
# 从插件根目录执行
$cli = '.\runtime\cli.mjs'

# 只看状态（不调用模型）
node $cli status --change <changeId>

# 只读预览推送参数（仅 committed 状态有效）
node $cli push-args --change <changeId>

# 用户明确确认后推送（不要绕过本命令）
node $cli push --change <changeId> --confirmed

# 手工重跑提交检查（worktree 已改好且 tasks 全勾选时）
node $cli finalize --change <changeId> --commit-subject "feat: 中文一行"
```

状态机的 `status`：`prepared → committed → pushed`；引擎的 `engine.status`：`running` / `paused` / `ready-to-push` / `needs-human` / `failed`（旧版）/ `commit-failed` / `cancelled` / `committed` / `pushed`。`status` 命令会把 `engineStatus` 与 `stage` 提升到顶层。Host 的查询还会核对现场，提供 `resume` 可用性；已无运行锁的中途退出可显示 `interrupted`。

常见错误码：
`INVALID_CHANGE_ID` / `STATE_EXISTS` / `BRANCH_EXISTS` / `CHANGE_EXISTS` / `ARTIFACTS_INCOMPLETE` / `UNCHECKED_TASKS` / `EMPTY_CHANGE` / `CONFIRMATION_REQUIRED` / `WORKTREE_DIRTY` / `HEAD_MISMATCH` / `PUSH_FAILED` / `ALREADY_PUSHED` / `INVALID_STATE` / `RUN_IN_PROGRESS`。错误都在 stdout JSON 的 `error.code` / `error.message`。

## 限制与验收边界（请先读）

- **不是完全无人值守**：review 通过后会自动 commit，但 push 永远要你确认；review 多轮仍不过会停在 `needs-human`。这是有意的。
- **不能自动合并、归档、建 PR**。它交付的是已审查并推送的功能分支，合入由你决定。
- **恢复不等于撤销**：新代理可核对落盘改动，不能恢复旧代理未保存的思路，也不能自动撤销外部副作用。运行锁只协调使用同一插件状态目录的流程，不会阻止外部编辑器或人手修改文件。
- **review 是“模型只读”而不是沙箱**：reviewer 可能被 prompt 禁止改文件，但它运行在完整工具面下；确定性门禁（产物存在、tasks 勾选、commit 格式、push 确认）在 CLI 里，review 本身的质量取决于模型与它真正跑了哪些检查。
- **依赖环境**：DSH `0.4.0-rc.1+` 且 profile 提供 `subagents` 服务（默认 `spawn` 后端）；目标仓库需要 `openspec/` 目录；Git 需要本地 `user.name`/`user.email` 和可推送的 `origin`。
- **shell 引号**：commit subject 不能包含双引号、反引号或 `$`；planner 生成的非法 subject 会回退为 `feat: 实现 <changeId>`，并由 CLI 再校验一次。
- **通知点击**：有父会话 ID 时尝试打开本次交付的调用会话；归档、删除或已退出 DSH 后可能无法跳转。点击提醒不授权推送。

## 验证

不调用真实模型、只用临时 Git 仓库的自动化测试：

```powershell
cd E:\MyRepository\dsh-openspec-delivery
npm test
npm run test:host
```

测试覆盖工作区隔离、提交和推送门禁、状态迁移、阶段顺序与模型路由、开发返工与复审、异常和取消、子代理接口与阶段通知。
