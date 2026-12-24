---
name: openspec-delivery
description: 用 DSH 原生 workflow 按阶段完成 OpenSpec 方案编写、代码实现、独立 Code Review、提交与确认后推送，并通过 dsh-pharos 发 Windows 阶段通知。用户要用多模型自动交付一个需求、按 OpenSpec 流程开发、跑方案→开发→审查流水线时使用。
---

# OpenSpec 交付流水线

用一条状态可查询、支持人工续作的流程把需求变成经过独立审查、已提交的功能分支：

> 方案（planner）→ 实现（developer）→ 独立 Code Review（reviewer，失败可返工）→ 提交到独立分支 → **等你确认后**才 push。

这是可独立运行、也可由 `dsh-openspec-delivery` 插件内置的 **skill + DSH 原生 workflow 脚本 + 本地 Node CLI**。插件模式下，planner/developer/reviewer 模型从 Host Config 读取；没有插件时仍兼容 `%USERPROFILE%\.dsh\skills\openspec-delivery` 的 `config.json`。阶段通知由独立的 `dsh-pharos` 插件提供（Windows 原生 Toast），本 skill 不重复实现通知。

本 skill 所在目录下文称 `<skillDir>`，项目根为当前仓库根目录。核心文件：

- `config.json`：三阶段模型与 git 偏好。
- `workflow.js`：交给 `workflow` 工具的主脚本正文（方案→开发→审查→提交）。
- `push-workflow.js`：用户确认推送后的收尾 workflow 脚本。
- `cli.mjs` / `lib.mjs`：确定性 git、状态与门禁逻辑。
- `README.md`：安装、配置、限制与手工命令。

## 什么时候用

- 用户说「用 openspec-delivery 跑这个需求」「按 OpenSpec 自动方案→开发→审查→提交」「`/openspec-delivery <需求>`」。
- 用户已经给出需求，希望先出 OpenSpec 方案、再按方案开发，并由另一个模型独立 review。
- 不适用于：只需要改一两个字的微调、只问方案不要代码、或希望自动合并回主分支（本流程不合并、不自动推主分支）。

## 开始前

1. 如果当前工具集中有 `openspec_delivery_config`，先调用它读取插件的有效配置；否则读取 `<skillDir>/config.json`。其中 `models.planner` / `developer` / `reviewer` 分别是三阶段模型，`git.*` 是远端、基准分支、分支前缀、worktree 根，`maxReviewRounds` 是最大返工轮数（默认 2，即最多 3 轮 review）。
   - 用户没有要求改模型就**使用当前配置，不要反复询问**。
   - 用户要求改模型：只改 `config.json` 的 `models.*`（provider/model），说明 `workflow` 只能指定 provider/model，不能单设思考强度。改完不需要重启 DSH。
2. 用户没给需求原文：先问。需求很短也可以直接用；不要替用户扩写需求。
3. 生成 `changeId`：用小写 kebab-case 的英文语义名（如 `se-case-confirm-overwrite`，2-60 字符，不要中文/下划线/空格）。用户已指定就用用户的。不要先查重复，`prepare` 会报 `STATE_EXISTS` / `BRANCH_EXISTS` / `CHANGE_EXISTS`。
4. 默认行为（用户已确认过）：
   - 从当前分支/HEAD 的提交创建独立 worktree 与新分支，**不碰主工作区**（即使主工作区有未提交改动）；不自动合并、不自动归档、不推主分支。
   - review 通过后由 workflow 自动 commit 到功能分支；**push 必须等用户明确确认**（见下文）。这是硬要求，不能跳过。
   - 每个阶段由 `phase()` 发 Windows Toast：`dsh-pharos` 已配置为只听 `workflow/phase`。

## 第 1 步：确定性准备（创建 worktree/分支，不调用模型）

插件模式优先调用 `openspec_delivery_prepare`，把**用户需求原文**作为 `requirement` 原样传入；工具会返回完整 `.workflowArgs`。如果插件工具不可用，才用下面的 CLI 兼容路径：

```powershell
$req = @'
<把用户需求原文放这里>
'@
node "<skillDir>\cli.mjs" prepare --change "<changeId>" --requirement $req
```

需要时可加 `--base "<分支或提交>"` 改基准（默认当前分支/HEAD）。`prepare` 会把运行状态写到 `$DSH_HOME\storages\openspec-delivery\runs\<changeId>.json`，并建好独立 worktree（通常位于 `$DSH_HOME\storages\openspec-delivery\worktrees\...`）与 `feat/<changeId>` 分支。

- 读 stdout 的 JSON。`ok:false` 时**停止**，把 `error.code` / `error.message` 告诉用户；不要自行绕过或创建目录。
- 成功时保留完整 `.workflowArgs`（后续就是 `workflow` 的 `args`），并记下 `worktreePath`、`branch`、`stateFile`、`linkedNodeModules`。插件工具返回的 `.workflowArgs` 优先于手工拼接配置。
- `prepare` 可能会给工作副本里的 `node_modules` 建目录符号链接（不是 junction；复用主仓库依赖，避免重新安装；没有权限时自动跳过）。不要运行 `pnpm install`。
- 把预计的 `changeId`、`branch`、`worktreePath`、三阶段模型告诉用户（一行摘要即可），然后直接进入第 2 步，无需再等确认。

## 第 2 步：调用 DSH 原生 `workflow` 工具

1. 用 `read` 工具读内置资源目录中的 `workflow.js` **全文**。插件模式下资源基准目录由 `<skill_resources>` 提供；独立 skill 模式下使用 `<skillDir>/workflow.js`。
2. 调用 `workflow` 工具：
   - `script`：`workflow.js` 的全文，**不要改写或节选**。
   - `args`：第 1 步返回的 `.workflowArgs`（原样传，不要漏 `requirement`、`today`、`models`、`cliPath`、`baseSha`）。
   - `meta`：`{ "name": "OpenSpec 交付 · <changeId>", "description": "OpenSpec 方案 → 开发 → 独立审查 → 提交（推送前确认）" }`。**不要传 `meta.phases`**（该流程的 review 轮次是动态的，阶段由脚本自行发出）。
   - 不要设置 `run_in_background: true`；使用默认前台调用等它结束。
3. 脚本会按顺序跑：
   - **planner**：读仓库规则与代码，产出 `openspec/changes/<changeId>/{.openspec.yaml,proposal.md,design.md,tasks.md,specs/**/spec.md}`；不写业务代码。
   - **developer**：按 tasks/design/specs 实现并跑验证，逐条把 tasks.md 改成 `[x]`；不得改无关范围。
   - **reviewer**：独立只读 Code Review（`syndra-code-review` 的 Standards + Spec/OpenSpec 双维度，实际跑测试/构建），返回结构化 verdict/issues/checks/tasksRemaining。
   - review 不通过（或有 critical/high、或 tasks 未勾完）→ 把问题交回 developer 修复 → 再 review；最多返工 `maxReviewRounds` 次，仍不过则停在 `needs-human`，**不提交、不推送**。
   - 通过后由 **release** 执行 `cli.mjs finalize`：校验产物与 tasks 全部勾选，单行提交，不 push。
4. 读取 `workflow` 的返回值后，**立即**运行一次只读状态确认：

```powershell
node "<skillDir>\cli.mjs" status --change "<changeId>"
```

- 如果工具返回值是 `ready-to-push`，但 `status` 的 `status` 不是 `committed`：以 CLI 状态为准，不要对用户说“已提交”。报告不一致与 `worktreePath` 让用户处理。
- 如果 `status` 是 `needs-human` / `failed` / `commit-failed`：把 `stage`、`review.issues`、`blockers` 或 `message` 用中文摘要告诉用户；**绝不能**自行 push 或绕过 review/门禁。可以提示用户：修改 worktree 后可让助手检查再手动 `finalize`，或换一个 `changeId` 重新跑。
- `ready-to-push` 时向用户汇报：`branch`、`commitHash`（可短写）、`commitSubject`、`reviewRounds`、`review.summary`、关键 `filesChanged`、`worktreePath`，以及 planner 的 `openQuestions` / `assumptions`（如果有）。然后**明确问用户**：“是否把这一个提交推送到 `<remote>/<branch>`？”
- **在用户明确回答“推送/可以/推”之前，不得执行 push，也不得调用 push workflow。** 用户说“不推/先这样”就停，功能分支与 worktree 保留。

## 第 3 步：用户确认推送之后

1. 插件模式优先调用 `openspec_delivery_push_args` 生成推送参数；独立 skill 模式运行：

```powershell
node "<skillDir>\cli.mjs" push-args --change "<changeId>"
```

   读 `.workflowArgs`。若返回 `ALREADY_PUSHED` / `NOT_COMMITTED` 等错误，按错误提示告诉用户，不要绕路。
2. 用 `read` 读内置资源目录中的 `push-workflow.js` 全文；调用 `workflow`：
   - `script`：`push-workflow.js` 全文；
   - `args`：`push-args` 返回的 `.workflowArgs`；
   - `meta`：与主流程相同的 `name`（`OpenSpec 交付 · <changeId>`），description 用「确认推送 → 推送功能分支」。
   - 这个 workflow 只让一个 operator 子 agent 调 `cli.mjs push --change <changeId> --confirmed`；不会改代码。
3. 再用 `node "<skillDir>\cli.mjs" status --change "<changeId>"` 确认 `status === "pushed"`，然后向用户报告：`branch`、`commitHash`、`remote`、`remoteUrl`、`worktreePath`，并说明**没有自动合并回基准分支**。
   - 如果 `push-failed` 或状态仍是 `committed`：如实转述错误（常见为认证/网络/远端拒绝/非 fast-forward），不要 force push，不要换分支重试；等用户决定。
   - 如果用户之后又说“推送”，从第 3 步重来；不要重复提交。

## 通知与排障

- 阶段 Toast 由 `dsh-pharos` 的 `workflowEvents` + 路由规则实现：只有 `openspec-delivery:` 开头的 agent label 会被 mute，因此用户只看到阶段推进（如「① 方案完成 → 开始编码实现」「② 开发完成 → 开始独立 Code Review」「③ Code Review 通过 → 开始提交代码」「④ 已提交 → 等待你确认是否推送」），不会看到每个 agent 启动/结束的噪音。推送阶段同样有「已确认推送」「已推送」两条。
- 如果用户说没看到弹窗：不要重跑工作流；先检查 `dsh-pharos` 是否启用、是否重启过 DSH（`workflowEvents` 订阅在启动时建立）、以及 `$DSH_HOME\profiles\<profile>\pharos.json` 里 `workflowEvents: true` 和路由规则是否仍在。Windows 通知权限/专注助手也可能静音。
- 阶段弹窗是 Windows 原生 Toast，不要求 DSH 在前台；切到浏览器、IDEA 等窗口也会显示（前提是 DSH 仍在运行、Windows 通知权限开启、未处于专注助手/勿扰）。不要为了等弹窗把 DSH 窗口一直放在最前面。
- `workflow` 工具不可用（工具列表里没有）：停下来告诉用户当前会话/预设需要包含 native `workflow` 工具，不要用普通 subagent 循环假装是同一流程，也不要修改 profile 来强行获取。

## 硬性约束

- 不直接编辑业务代码，不手工 `git commit` / `git push` / 切换或合并主分支；所有写操作都交给上面的 workflow 与 CLI。
- 不绕过 `cli.mjs` 的门禁：`UNCHECKED_TASKS`（tasks.md 还有未勾选）、`CONFIRMATION_REQUIRED`（未确认 push）、`WORKTREE_DIRTY`、`HEAD_MISMATCH`、`ARTIFACTS_INCOMPLETE` 都是阻塞条件。
- 不改主仓库当前工作区；不删用户的未提交改动；不改无关文件；不把密钥写进任何文件。
- push 只能发生在用户明确确认之后；push 目标是功能分支 `<branch>`，不是基准分支。不 force push、不 merge、不 delete branch、不 archive OpenSpec change。
- 单行 commit message（Conventional Commit，中文），不要 body、不要 Co-Authored-By。

## 插件工具的安全约束

- `openspec_delivery_prepare` 会创建 worktree、分支和状态文件，属于确定性写操作；调用前必须已经确认用户要求执行本流程。
- `openspec_delivery_finalize` 只允许在 review 通过且 tasks 全勾选后使用，不会 push 或 merge。
- `openspec_delivery_push` 的 `confirmed` 只有在用户明确说“推送/可以推/确认推送”后才能传 `true`；不能用模型自行推断或代替用户确认。
- 没有 `dsh-pharos` 时不要自行实现通知；继续执行流程并在最终报告中说明阶段 Toast 未启用即可。
