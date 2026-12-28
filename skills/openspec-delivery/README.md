# OpenSpec 交付流水线（openspec-delivery）

把一个大需求变成一段**经独立审查、已提交到功能分支**的代码，并在每个阶段结束时复用可选的桌面通知。

> 方案（planner）→ 实现（developer）→ 独立 Code Review（reviewer，可返工）→ 提交到独立分支 → **你确认后**再推送。

## 运行形态

本目录既是 `dsh-openspec-delivery` 插件内置的 skill 资源，也可作为用户级 skill 手工使用。0.5.0 起**不再依赖 DSH 原生 `workflow` 工具**（DSH `0.3.0-rc.3` 已移除该工具及执行引擎），阶段编排由插件 Host 端自己实现：

| 组成 | 作用 |
|---|---|
| `SKILL.md` | `/openspec-delivery` 的入口，告诉 assistant 怎样一步步调用 |
| `prompts.mjs` | planner / developer / reviewer 的阶段提示词与 JSON 返回协议 |
| `engine.mjs` | 插件自有阶段状态机：planner → developer → reviewer（可返工）→ 确定性提交 |
| `runner.mjs` | 把引擎的 `spawnAgent` 接到 DSH `ctx.subagents.startActivation()`，按阶段传 provider/model |
| `notify.mjs` | 广播 `dsh-pharos` 订阅的 `workflow/phase` 阶段事件（不实现 Toast/Webhook） |
| `cli.mjs` / `lib.mjs` | 确定性的 Git 与门禁：建 worktree/分支、校验 OpenSpec 产物、提交、确认后推送、状态读写 |
| `config.json` | 独立 skill 模式的三阶段模型与 Git 偏好（插件模式下以 Host Config 为准） |
| `tests/` | 不调用模型的编排/适配器测试 + 临时 git 仓库的 CLI 集成测试 |
| `dsh-pharos`（现成插件） | 订阅 `workflow/phase` 发 Windows 原生 Toast；本流程不复制通知实现 |

插件模式下，`openspec_delivery_prepare` / `openspec_delivery_run` 在 Host 端完成全部编排；主会话只需要发起 `run`、读取结果并向用户确认推送。没有插件时仍可以用 `cli.mjs` 做确定性的 `prepare` / `finalize` / `push`，但阶段编排（调用模型）只在插件内提供。

## 安装位置（全局，不在任何仓库内）

- 插件内置 skill：随 `dsh-openspec-delivery` 包安装，资源基准目录由 `<skill_resources>` 提供。
- 独立 skill 模式：`%USERPROFILE%\.dsh\skills\openspec-delivery\`（本机 `C:\Users\Administrator\.dsh\skills\openspec-delivery`，下称 `<skillDir>`）。
- 运行状态与 worktree 都在 `%USERPROFILE%\.dsh\storages\openspec-delivery\`，按仓库路径生成的 repoKey 分开；不会把测试状态或 worktree 写进业务仓库。
- 目标仓库基准提交里需要有 `openspec/` 目录；`openspec/config.yaml` 可选（存在时 planner 会读）。完全没初始化 OpenSpec 的仓库会被 `OPENSPEC_NOT_INITIALIZED` 拦住。

## 配置

插件模式下在 DSH **设置 → OpenSpec 交付**（或 profile `cordis.patch.yml` 的插件 `config.models.*`）配置：

| 阶段 | 说明 |
|---|---|
| `models.planner` | 方案阶段（planner 子代理）的 `provider` / `model` |
| `models.developer` | 开发与 review 返工阶段（developer 子代理）的 `provider` / `model` |
| `models.reviewer` | 独立只读 Code Review（reviewer 子代理）的 `provider` / `model` |

其它配置：`maxReviewRounds`（默认 2，即最多 3 轮 review）、`git.remote` / `git.baseBranch` / `git.branchPrefix` / `git.worktreeRoot`、`linkNodeModules`、`stateDir`、`subagentProvider`（默认 `spawn`）。

- 要换模型：在设置页保存，或直接改 Host Config；不需要重启 DSH，下一次 `openspec_delivery_run` 生效。已开始的运行不会中途切换。
- 独立 skill 模式：改 `config.json` 的 `models.<role>.provider` / `model`。
- 阶段子代理通过 DSH `ctx.subagents.startActivation({ provider: 'spawn', agentOptions: { provider, model } })` 启动，**不经过** `subagent` 工具的 `subagentModelSelection` 白名单；路由是否有效由 DSH LLM runtime 在启动子代理时校验，无效会以阶段 failed 报错。
- 本轮未提供按阶段 `reasoningEffort` 配置；需要时可在后续版本扩展 `models.<role>`。

## 怎么用

在 DSH 会话里直接说：

```text
/openspec-delivery 给角色管理增加批量导入，支持 CSV 预览、校验、确认后导入。
```

或在自然语言里说「用 openspec-delivery 按 OpenSpec 流程做这个需求」。assistant 会加载本 skill 并：

1. 用 `openspec_delivery_prepare` 在 `$DSH_HOME\storages\openspec-delivery\runs\<changeId>.json` 记状态，建**独立 worktree + 新分支**（默认 `feat/<changeId>`），不碰主工作区；
2. 调用 `openspec_delivery_run`，插件 Host 端用 DSH subagent 依次跑：planner 写 OpenSpec 文档（不写业务代码）→ developer 按文档实现、跑测试、逐条勾选 `tasks.md` → reviewer 独立只读审查并实际跑验证；失败时带着问题清单退回 developer 修复，再复审（最多返工 `maxReviewRounds` 次）；
3. review 通过后由插件直接调用确定性 `finalize` 提交到功能分支（**不会 push**），然后在会话里告诉你分支、提交、审查结果；手工 finalize 也必须具备本次 reviewer 的通过记录，不能绕过独立审查；
4. **你明确同意推送**之后，才用 `openspec_delivery_push`（`confirmed: true`）推远端；Host 工具还会调用 DSH Approval service 请求一次性用户审批，两个门禁都通过后才执行；之后会再次确认 `status: pushed`。

默认会**问到用户**的地方只有：推送确认。需求不明确时，流程会让 planner 把假设写进 `design.md`，并把需要确认的问题放在返回值 `openQuestions` 里，不会在无人值守的流程里停下来等。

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
- 子代理最后一条回复必须只输出一个 ` ```json ` 代码块；`engine.mjs` 解析并校验为结构化结果（planner 的 `summary/commitSubject/artifacts/assumptions/openQuestions`、developer 的 `status/summary/changedFiles/tests/blockers`、reviewer 的 `verdict/summary/issues/checks/tasksRemaining`）。解析失败按该阶段 `failed` 停止，不会误提交；
- 子代理以父 Agent 的 cwd 启动，提示词要求所有写入使用工作副本绝对路径，不得写主仓库；
- `activation.result` 结算后调用幂等的 `dispose()` 释放容量；释放失败只记日志，不覆盖结果。

`cli.mjs finalize` 的确定性检查（不通过就不提交）：

- `openspec/changes/<changeId>/` 下必须有 `.openspec.yaml`、`proposal.md`、`design.md`、`tasks.md`、至少一份 `specs/**/spec.md`；
- 运行状态必须包含本插件 reviewer 写入的 `reviewPassed: true`、`review.verdict=pass` 与 `review.tasksRemaining=0`；直接手工 finalize 或伪造 `confirmed` 不能绕过该门禁；
- `tasks.md` 里不能有未勾选的 `- [ ]` 任务，复选框格式必须是 `- [x] …`（不是 `- [X]` 等）；
- 本次必须有实际改动；commit message 必须是单行 Conventional Commit、不能带正文/引号/反引号/`$`；本仓库记忆要求禁止 Co-Authored-By；
- CLI `push` 必须带 `--confirmed`；Host `openspec_delivery_push` 还必须获得 DSH Approval service 的 `allowed-once`；只能推功能分支，不 force push、不合并基准分支、不推主分支、不归档 OpenSpec change。

Review 门禁：reviewer 返回 `verdict`、`issues`、`checks`、`tasksRemaining`；引擎只有当 `verdict=pass`、没有 critical/high、`tasksRemaining=0` 时才允许进入提交。达到返工上限后停在 `needs-human`，不提交、不推送，把问题与 worktree 交给人处理。

## 阶段 Windows 弹窗

- 通知仍由 **`dsh-pharos`**（本机 0.8.0）提供，本流程不实现通知通道。
- 插件 Host 端在每个阶段广播 `workflow/phase` 事件（载荷与旧 DSH 原生 workflow 相同：`{ id, meta: { name: "OpenSpec 交付 · <changeId>", description } }` + 阶段标题）。dsh-pharos 在 `workflowEvents: true` 时于启动时订阅该事件并按其配置弹 Windows 原生 Toast。
  - 唯一前提：`$DSH_HOME\profiles\<profile>\pharos.json` 中 `workflowEvents: true` 且 dsh-pharos 已加载；**首次开启 `workflowEvents` 后需重启 DSH** 才会建立订阅。`dsh-pharos` 未安装或关闭时流程照常执行，只是没有桌面提醒。
- **这是 Windows 全局的系统 Toast，不是 DSH 页面内提示**：dsh-pharos 通过 WinRT `ToastNotificationManager`（AUMID `LeoCjw.DshPharos`）发通知。你切到浏览器、IDEA 等其它窗口，只要 DSH 仍在后台运行（可以最小化），阶段弹窗照样会出现在 Windows 右下角并留在通知中心。
  - 只有完全退出 DSH 才会中断运行与通知；`workflow/phase` 通知不要求 DSH 在前台。
  - 唯一可能「看不到」的是 Windows 侧拦截：通知权限关闭、专注助手/勿扰、或在系统里把 DSH 通知静音。
- 你会看到类似（Windows 原生 Toast，点击凭据只按 dsh-pharos 自身逻辑跳转）：
  - `工作流「OpenSpec 交付 · xxx」进入阶段：① 需求已确认 → 开始编写 OpenSpec 方案`
  - `…进入阶段：① OpenSpec 方案完成 → 开始编码实现`
  - `…进入阶段：② 编码实现完成 → 开始独立 Code Review`
  - （返工）`…进入阶段：Code Review 第 1 轮未通过 → 退回修复（阻塞问题 N 个）`
  - `…进入阶段：③ Code Review 通过 → 开始提交代码到 feat/xxx`
  - `…进入阶段：④ 已提交 abcdef1234 → 等待你确认是否推送`
  - （确认后）`…进入阶段：已确认推送 → 正在推送分支 feat/xxx` → `…进入阶段：分支 feat/xxx 已推送 → OpenSpec 交付全部完成`
- 插件不再广播 `workflow/agent-start` / `workflow/agent-end`，因此不会再产生子代理启动/结束噪音；`pharos.json` 里针对 `keyword: "openspec-delivery:"` 的旧静默规则保留无妨（现在用不到）。
- 没看到 Toast 时，先检查 dsh-pharos 是否启用、`pharos.json` 的 `workflowEvents`、是否重启过 DSH、Windows 通知权限/专注助手。**不要用重跑流程来排障**。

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

- `runs/<changeId>.json`：需求、模型、worktreePath、branch、baseSha、`status`（`prepared → committed → pushed`）、`engine`（编排进度：`status` / `stage` / `reviewRound` / `review` / `commitHash` 等）、`commitHash` 等；
- `worktrees/...`：隔离工作副本。

```powershell
$cli = "$env:USERPROFILE\.dsh\skills\openspec-delivery\cli.mjs"

# 只看状态（不调用模型）
node $cli status --change <changeId>

# 只读预览推送参数（仅 committed 状态有效）
node $cli push-args --change <changeId>

# 用户明确确认后推送（不要绕过本命令）
node $cli push --change <changeId> --confirmed

# 手工重跑提交检查（worktree 已改好且 tasks 全勾选时）
node $cli finalize --change <changeId> --commit-subject "feat: 中文一行"
```

状态机的 `status`：`prepared → committed → pushed`；引擎的 `engine.status`：`running` / `ready-to-push` / `needs-human` / `failed` / `commit-failed` / `cancelled` / `committed` / `pushed`。`status` 命令会把 `engineStatus` 与 `stage` 提升到顶层便于读取。

常见错误码：
`INVALID_CHANGE_ID` / `STATE_EXISTS` / `BRANCH_EXISTS` / `CHANGE_EXISTS` / `ARTIFACTS_INCOMPLETE` / `UNCHECKED_TASKS` / `EMPTY_CHANGE` / `CONFIRMATION_REQUIRED` / `WORKTREE_DIRTY` / `HEAD_MISMATCH` / `PUSH_FAILED` / `ALREADY_PUSHED` / `INVALID_STATE` / `RUN_IN_PROGRESS`。错误都在 stdout JSON 的 `error.code` / `error.message`。

## 限制与验收边界（请先读）

- **不是完全无人值守**：review 通过后会自动 commit，但 push 永远要你确认；review 多轮仍不过会停在 `needs-human`。这是有意的。
- **不能自动合并、归档、建 PR**。它交付的是已审查并推送的功能分支，合入由你决定。
- **无自动断点恢复**：中断或失败后保留 worktree 与状态；可以人工修复后 `finalize`，或在 `status` 仍为 `prepared` 时重新调用 `openspec_delivery_run`（会从方案阶段重跑）。`engine.status === 'running'` 且 15 分钟内更新过的运行会被拒绝并发重跑（`RUN_IN_PROGRESS`）。
- **review 是“模型只读”而不是沙箱**：reviewer 可能被 prompt 禁止改文件，但它运行在完整工具面下；确定性门禁（产物存在、tasks 勾选、commit 格式、push 确认）在 CLI 里，review 本身的质量取决于模型与它真正跑了哪些检查。
- **依赖环境**：DSH `0.4.0-rc.1+` 且 profile 提供 `subagents` 服务（默认 `spawn` 后端）；目标仓库需要 `openspec/` 目录；Git 需要本地 `user.name`/`user.email` 和可推送的 `origin`。
- **shell 引号**：commit subject 不能包含双引号、反引号或 `$`；planner 生成的非法 subject 会回退为 `feat: 实现 <changeId>`，并由 CLI 再校验一次。
- **阶段通知的点击**：dsh-pharos 的 workflow 帧以 runId 作为 sessionId，点击大概率不会像普通会话通知那样精确跳回；不要依赖通知点击导航。

## 验证

不调用真实模型、只用临时 Git 仓库的自动化测试：

```powershell
cd E:\MyRepository\dsh-openspec-delivery
npm test
```

等价于：

```powershell
node --test skills/openspec-delivery/tests/cli.test.mjs skills/openspec-delivery/tests/engine.test.mjs skills/openspec-delivery/tests/runner.test.mjs
```

当前 30 项全部通过。覆盖：独立 worktree/主工作区隔离、未勾选 tasks 拒绝提交、finalize 不推送、无 `--confirmed` 拒绝推送、远端 bare 仓库真实 push、幂等重复调用、状态迁移、编排引擎阶段顺序与模型路由、review 返工/上限/blocked/取消/子代理异常结束、planner 非法返回、不安全 commitSubject 回退、JSON 代码块解析与归一化、通知与进度写入失败降级、subagent runner 契约（spawn 后端、agentOptions、delivery caller、dispose）、dsh-pharos `workflow/phase` 事件载荷、无 `openspec/config.yaml` 的兼容与未初始化拒绝。
