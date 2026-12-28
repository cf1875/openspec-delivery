---
name: openspec-delivery
description: 用 dsh-openspec-delivery 插件自有的 DSH subagent 编排按阶段完成 OpenSpec 方案编写、代码实现、独立 Code Review、提交与确认后推送，并通过 dsh-pharos 发 Windows 阶段通知。插件自带 planner/developer/reviewer 模型路由，不依赖 DSH 原生 workflow 工具。用户要用多模型自动交付一个需求、按 OpenSpec 流程开发、跑方案→开发→审查流水线时使用。
---

# OpenSpec 交付流水线

用一条状态可查询、支持人工续作的流程把需求变成经过独立审查、已提交的功能分支：

> 方案（planner）→ 实现（developer）→ 独立 Code Review（reviewer，失败可返工）→ 提交到独立分支 → **等你确认后**才 push。

本流程由 `dsh-openspec-delivery` 插件提供：**插件 Host 端自己实现阶段编排引擎**，通过 DSH 的 `ctx.subagents` 为每个阶段启动独立子代理并按阶段传入配置的 provider/model；不再依赖 DSH 0.3.0-rc.3 起已移除的原生 `workflow` 工具。阶段通知仍由独立的 `dsh-pharos` 插件负责（Windows 原生 Toast），本插件只广播它已订阅的 `workflow/phase` 事件，不重复实现通知。

本 skill 所在目录下文称 `<skillDir>`，项目根为当前仓库根目录。核心文件：

- `config.json`：独立 skill 模式的默认三阶段模型与 git 偏好（插件模式下以 Host Config 为准）。
- `prompts.mjs`：planner / developer / reviewer 的阶段提示词与 JSON 返回协议。
- `engine.mjs`：插件自有的阶段状态机（planner → developer → reviewer 返工循环 → 确定性提交）。
- `runner.mjs`：把引擎的 `spawnAgent` 回调接到 DSH `ctx.subagents.startActivation()`。
- `notify.mjs`：向 `dsh-pharos` 广播 `workflow/phase` 阶段事件。
- `cli.mjs` / `lib.mjs`：确定性 git、状态与门禁逻辑。
- `README.md`：安装、配置、限制与手工命令。

## 什么时候用

- 用户说「用 openspec-delivery 跑这个需求」「按 OpenSpec 自动方案→开发→审查→提交」「`/openspec-delivery <需求>`」。
- 用户已经给出需求，希望先出 OpenSpec 方案、再按方案开发，并由另一个模型独立 review。
- 不适用于：只需要改一两个字的微调、只问方案不要代码、或希望自动合并回主分支（本流程不合并、不自动推主分支）。

## 开始前

1. 如果当前工具集中有 `openspec_delivery_config`，先调用它读取插件的有效配置；否则读取 `<skillDir>/config.json`。其中 `models.planner` / `developer` / `reviewer` 分别是三阶段模型，`git.*` 是远端、基准分支、分支前缀、worktree 根，`maxReviewRounds` 是最大返工轮数（默认 2，即最多 3 轮 review），`subagentProvider` 是执行子代理的 DSH 后端名称（默认 `spawn`）。
   - 用户没有要求改模型就**使用当前配置，不要反复询问**。
   - 用户要求改模型：在插件设置页或 Host Config 的 `models.*`（provider/model）里改；改完不需要重启 DSH，下一次 `openspec_delivery_run` 生效。
2. 用户没给需求原文：先问。需求很短也可以直接用；不要替用户扩写需求。
3. 生成 `changeId`：用小写 kebab-case 的英文语义名（如 `se-case-confirm-overwrite`，2-60 字符，不要中文/下划线/空格）。用户已指定就用用户的。不要先查重复，`prepare` 会报 `STATE_EXISTS` / `BRANCH_EXISTS` / `CHANGE_EXISTS`。
4. 默认行为（用户已确认过）：
   - 从当前分支/HEAD 的提交创建独立 worktree 与新分支，**不碰主工作区**（即使主工作区有未提交改动）；不自动合并、不自动归档、不推主分支。
   - review 通过后由插件自动 commit 到功能分支；**push 必须等用户明确确认**（见下文）。这是硬要求，不能跳过。
   - 每个阶段由插件广播 `workflow/phase` 事件，`dsh-pharos` 配置了 `workflowEvents: true` 时会弹 Windows Toast。

## 第 1 步：确定性准备（创建 worktree/分支，不调用模型）

插件模式优先调用 `openspec_delivery_prepare`，把**用户需求原文**作为 `requirement` 原样传入。如果插件工具不可用，才用下面的 CLI 兼容路径：

```powershell
$req = @'
<把用户需求原文放这里>
'@
node "<skillDir>\cli.mjs" prepare --change "<changeId>" --requirement $req
```

需要时可加 `--base "<分支或提交>"` 改基准（默认当前分支/HEAD）。`prepare` 会把运行状态写到 `$DSH_HOME\storages\openspec-delivery\runs\<changeId>.json`，并建好独立 worktree（通常位于 `$DSH_HOME\storages\openspec-delivery\worktrees\...`）与 `feat/<changeId>` 分支。

- 读 stdout 的 JSON。`ok:false` 时**停止**，把 `error.code` / `error.message` 告诉用户；不要自行绕过或创建目录。
- 成功时记下 `changeId`、`worktreePath`、`branch`、`stateFile`、`linkedNodeModules`。`openspec_delivery_run` 只需要 `changeId`，其余字段会自动从运行状态读取。
- `prepare` 可能会给工作副本里的 `node_modules` 建目录符号链接（不是 junction；复用主仓库依赖，避免重新安装；没有权限时自动跳过）。不要运行 `pnpm install`。
- 把预计的 `changeId`、`branch`、`worktreePath`、三阶段模型告诉用户（一行摘要即可），然后直接进入第 2 步，无需再等确认。

## 第 2 步：调用 `openspec_delivery_run` 执行阶段编排

1. 调用插件工具 `openspec_delivery_run`，参数只有 `{ "changeId": "<changeId>" }`。
   - **不要**自己调用 `subagent` / `subagent_fork` 工具去模拟阶段，也不要寻找已被 DSH 移除的 `workflow` 工具。
   - 如果工具集中没有 `openspec_delivery_run`：停止，告诉用户当前 profile 未启用 `dsh-openspec-delivery` 插件或 DSH 版本低于 0.4.0-rc.1；不要用普通 subagent 循环假装是同一流程，也不要修改 profile 来强行获取。
2. 该工具在 Host 端运行插件自有状态机：用 DSH `ctx.subagents` 为每个阶段启动独立子代理——**planner**（读仓库规则与代码，产出 `openspec/changes/<changeId>/{.openspec.yaml,proposal.md,design.md,tasks.md,specs/**/spec.md}`，不写业务代码）→ **developer**（按 tasks/design/specs 实现并跑验证，逐条把 tasks.md 改成 `[x]`）→ **reviewer**（独立只读 Code Review：Standards + Spec/OpenSpec 双维度，实际跑测试/构建，返回结构化 verdict/issues/checks/tasksRemaining）。每个阶段使用配置的 provider/model。
   - review 不通过（或有 critical/high、或 tasks 未勾完）→ 把问题交回 developer 修复 → 再 review；最多返工 `maxReviewRounds` 次，仍不过则停在 `needs-human`，**不提交、不推送**。
   - review 通过后由插件直接调用确定性 `finalize`：校验产物与 tasks 全部勾选，单行提交，不 push（release 不再单独启动子代理）。
3. 工具调用会等整条流水线结束后才返回（可能需要数分钟）；期间保持等待，不要重复调用。阶段推进时插件广播 `workflow/phase`，dsh-pharos 若已启用 `workflowEvents` 会弹 Windows Toast；没装或没开 dsh-pharos 不影响交付流程。
4. 读取返回值后，**立即**运行一次只读状态确认（优先用 `openspec_delivery_status`）：

```powershell
node "<skillDir>\cli.mjs" status --change "<changeId>"
```

返回的 `status` 是持久生命周期（`prepared` / `committed` / `pushed`），`engineStatus` 与 `stage` 是编排引擎的最新进度（`ready-to-push` / `needs-human` / `failed` / `commit-failed` / `cancelled` 等）。

- 如果工具返回值是 `ready-to-push`，但 `status` 的 `status` 不是 `committed`：以 CLI 状态为准，不要对用户说“已提交”。报告不一致与 `worktreePath` 让用户处理。
- 如果 `engineStatus` / 返回值是 `needs-human` / `failed` / `commit-failed` / `cancelled`：把 `stage`、`review.issues`、`blockers` 或 `message` 用中文摘要告诉用户；**绝不能**自行 push 或绕过 review/门禁。可以提示用户：修改 worktree 后让助手重新走 reviewer；`openspec_delivery_finalize` 也会拒绝缺少本次 reviewer 通过记录的状态；或确认后重新调用 `openspec_delivery_run`（会从方案阶段重跑，仅当 `status` 仍为 `prepared`）。
- `ready-to-push` 时向用户汇报：`branch`、`commitHash`（可短写）、`commitSubject`、`reviewRounds`、`review.summary`、关键 `filesChanged`、`worktreePath`，以及 planner 的 `openQuestions` / `assumptions`（如果有）。然后**明确问用户**：“是否把这一个提交推送到 `<remote>/<branch>`？”
- **在用户明确回答“推送/可以/推”之前，不得执行 push，也不得调用 `openspec_delivery_push`。** 用户说“不推/先这样”就停，功能分支与 worktree 保留。

## 第 3 步：用户确认推送之后

1. 可选：先调用 `openspec_delivery_push_args`（只读）预览 `remote` / `branch` / `commitHash`；独立 skill 模式运行：

```powershell
node "<skillDir>\cli.mjs" push-args --change "<changeId>"
```

   若返回 `ALREADY_PUSHED` / `NOT_COMMITTED` 等错误，按错误提示告诉用户，不要绕路。
2. 用户明确确认后，调用 `openspec_delivery_push`：
   - 参数：`{ "changeId": "<changeId>", "confirmed": true }`。`confirmed` 只有在用户明确说“推送/可以推/确认推送”后才能传 `true`；随后插件还会请求 DSH Approval service 的一次性 `allowed-once` 用户审批，审批拒绝或不可用时 fail closed。
   - 插件直接调用确定性 `push`（不启动子代理、不改代码），并广播阶段事件：「已确认推送 → 正在推送分支 `<branch>`」→「分支 `<branch>` 已推送 → OpenSpec 交付全部完成」；失败时广播「推送未成功 → 请查看会话中的原因」。
   - 独立 skill 模式（无插件工具）才使用 CLI：

```powershell
node "<skillDir>\cli.mjs" push --change "<changeId>" --confirmed
```

3. 再用 `openspec_delivery_status` 或 `node "<skillDir>\cli.mjs" status --change "<changeId>"` 确认 `status === "pushed"`，然后向用户报告：`branch`、`commitHash`、`remote`、`remoteUrl`、`worktreePath`，并说明**没有自动合并回基准分支**。
   - 如果 `push-failed` 或状态仍是 `committed`：如实转述错误（常见为认证/网络/远端拒绝/非 fast-forward），不要 force push，不要换分支重试；等用户决定。
   - 如果用户之后又说“推送”，从第 3 步重来；不要重复提交。

## 通知与排障

- 阶段 Toast 仍由 `dsh-pharos` 实现，插件只负责广播它订阅的 `workflow/phase` 事件（载荷与旧 DSH 原生 workflow 相同：`{ id, meta: { name: "OpenSpec 交付 · <changeId>", description } }` + 阶段标题）。用户看到的阶段推进文案与旧版一致，例如「① 方案完成 → 开始编码实现」「② 开发完成 → 开始独立 Code Review」「③ Code Review 通过 → 开始提交代码」「④ 已提交 → 等待你确认是否推送」；推送阶段有「已确认推送」「已推送」两条。
- 插件不再广播 `workflow/agent-start` / `workflow/agent-end`，所以不会再产生子代理启动/结束噪音；`pharos.json` 里针对 `keyword: "openspec-delivery:"` 的旧静默规则保留无妨（现在用不到），删除也不会放出噪音。
- 如果用户说没看到弹窗：不要重跑工作流；先检查 `dsh-pharos` 是否启用、是否重启过 DSH（`workflowEvents` 订阅在 dsh-pharos 启动时建立，首次开启需重启）、以及 `$DSH_HOME\profiles\<profile>\pharos.json` 里 `workflowEvents: true` 是否仍在。Windows 通知权限/专注助手也可能静音。
- 阶段弹窗是 Windows 原生 Toast，不要求 DSH 在前台；切到浏览器、IDEA 等窗口也会显示（前提是 DSH 仍在运行、Windows 通知权限开启、未处于专注助手/勿扰）。不要为了等弹窗把 DSH 窗口一直放在最前面。
- 没有 `dsh-pharos` 时不要自行实现通知；继续执行流程并在最终报告中说明阶段 Toast 未启用即可。

## 硬性约束

- 主流程只能通过插件工具 `openspec_delivery_run`（插件 Host 端 subagent 编排）执行；它不可用时停止并告知用户，不要用普通 subagent 循环假装是同一流程。
- 不直接编辑业务代码，不手工 `git commit` / `git push` / 切换或合并主分支；所有写操作都交给上面的编排引擎与 CLI。
- 不绕过 `cli.mjs` 的门禁：`REVIEW_REQUIRED`（缺少 reviewer 通过记录）、`UNCHECKED_TASKS`（tasks.md 还有未勾选）、`CONFIRMATION_REQUIRED`（未确认 push）、`WORKTREE_DIRTY`、`HEAD_MISMATCH`、`ARTIFACTS_INCOMPLETE` 都是阻塞条件。
- 不改主仓库当前工作区；不删用户的未提交改动；不改无关文件；不把密钥写进任何文件。
- push 只能发生在用户明确确认之后；push 目标是功能分支 `<branch>`，不是基准分支。不 force push、不 merge、不 delete branch、不 archive OpenSpec change。
- 单行 commit message（Conventional Commit，中文），不要 body、不要 Co-Authored-By。

## 插件工具的安全约束

- `openspec_delivery_prepare` 会创建 worktree、分支和状态文件，属于确定性写操作；调用前必须已经确认用户要求执行本流程。
- `openspec_delivery_run` 会启动子代理读写工作副本并最终提交，属于高影响写操作；只应在用户明确要求执行本流程且 `prepare` 成功后调用。它需要由 Agent 会话调用（DSH subagent 以当前 Agent 为父级）。
- `openspec_delivery_finalize` 只允许在 review 通过且 tasks 全勾选后使用，不会 push 或 merge。
- `openspec_delivery_push` 的 `confirmed` 只有在用户明确说“推送/可以推/确认推送”后才能传 `true`；Host 工具还必须通过 DSH Approval service 的一次性用户审批，不能用模型自行推断、伪造或代替用户确认。
- 没有 `dsh-pharos` 时不要自行实现通知；继续执行流程并在最终报告中说明阶段 Toast 未启用即可。
