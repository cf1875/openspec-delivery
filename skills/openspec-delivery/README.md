# OpenSpec 交付流水线（openspec-delivery）

把一个大需求变成一段**经独立审查、已提交到功能分支**的代码，并在每个阶段结束时复用可选的 Windows 通知。

> 方案（一个模型）→ 实现（另一个模型）→ 独立 Code Review（第三个模型，可返工）→ 提交到独立分支 → **你确认后**再推送。

## 运行形态

这套流程既可以作为**用户级（全局）DSH skill + DSH 原生 workflow 脚本 + 本地 Node CLI**运行，也可以作为 `dsh-openspec-delivery` 插件内置 skill 运行。插件模式把三阶段模型放进 DSH Config，并提供确定性 CLI 的 Host 工具入口；Git 门禁和 workflow 脚本仍然复用本目录实现：

| 组成 | 作用 |
|---|---|
| `SKILL.md` | `/openspec-delivery` 的入口，告诉 assistant 怎样一步步调用 |
| `workflow.js` | 交给 DSH 原生 `workflow` 工具编排的脚本正文：planner → developer → reviewer（可返工）→ release |
| `push-workflow.js` | 你确认推送后的收尾 workflow：只做推送与通知 |
| `cli.mjs` / `lib.mjs` | 确定性的 Git 与门禁：建 worktree/分支、校验 OpenSpec 产物、提交、确认后推送 |
| `config.json` | 三阶段模型与 Git 偏好 |
| `tests/` | 不调用模型的编排测试 + 临时 git 仓库的 CLI 集成测试 |
| `dsh-pharos`（现成插件） | 订阅原生 `workflow/phase`，发 Windows 原生 Toast；本流程不复制通知实现 |

没有自建进程、没有自建 UI；`workflow` 工具本身不持久化脚本，所以由 skill 负责读脚本并原样传给 `workflow`。插件模式下 Host 工具只负责读取 Config、准备 worktree、执行确定性 Git 门禁，不替代原生 workflow 的阶段编排。

## 安装位置（全局，不在任何仓库内）

- Skill 本体：`%USERPROFILE%\.dsh\skills\openspec-delivery\`（本机 `C:\Users\Administrator\.dsh\skills\openspec-delivery`，下称 `<skillDir>`）。
- DSH 会自动发现用户级 skill；**所有项目、新模块都能直接用 `/openspec-delivery`**，不需要在业务仓库里放 `.dsh/`，也不会出现在 `git status` 里，更不会被提交。
- 运行状态与 worktree 都在 `%USERPROFILE%\.dsh\storages\openspec-delivery\`，按仓库路径生成的 repoKey 分开；不会把测试状态或 worktree 写进业务仓库。
- 要给同事用：把这一个 `openspec-delivery` 目录复制到对方的 `%USERPROFILE%\.dsh\skills\` 即可，不依赖本机仓库路径。
- 目标仓库基准提交里需要有 `openspec/` 目录；`openspec/config.yaml` 可选（存在时 planner 会读；DataSphere 目前没有该文件也可以跑）。完全没初始化 OpenSpec 的仓库会被 `OPENSPEC_NOT_INITIALIZED` 拦住。

## 当前配置（2026-12-23）

`config.json`：

| 阶段 | provider | model |
|---|---|---|
| 方案（planner） | `feishu` | `gpt-6-astra` |
| 开发（developer） | `feishu` | `deepseek-flash` |
| Code Review（reviewer） | `feishu` | `gpt-6.3-astra` |

- 要换模型：直接改 `config.json` 的 `models.<role>.provider` / `model`，不用重启 DSH。
- 原生 workflow 的 `agent()` 只支持 `provider` / `model`（以及 label、phase、schema），**不能按角色单独设 reasoning effort**；想控制思考强度只能选对应模型/供应商的默认设置。
- 默认行为：`branchPrefix: "feat/"`、`remote: "origin"`、`baseBranch: ""`（自动取 `prepare` 时主仓库当前分支或 HEAD）、`maxReviewRounds: 2`（最多 3 轮 review，最多返工 2 次）、`linkNodeModules: true`（复用主仓库的 `node_modules`，见下文）。

> **模型换型记录（2026-12-23）**：原定的 `iflytek/claude-opus-5-6`（planner）在本机真实调用中先等待约 11 分钟返回 `400 invalid position for a system message`，下一步又报 `tools.0 ... Input tag 'function'`；随后改用 `iflytek/claude-fable-5-2`，planner 请求 10 分钟仍无响应，已取消。按用户确认，planner 换成 `feishu/gpt-6-astra`，developer 与 reviewer 保持 `feishu/deepseek-flash` / `feishu/gpt-6.3-astra`。换型后再做了一次完整端到端验证（见「验证」）。如果 iflytek 的 Claude 端点之后恢复，只需改回 `config.json`，不需要改流程。

## 怎么用

在 DSH 会话里直接说：

```text
/openspec-delivery 给角色管理增加批量导入，支持 CSV 预览、校验、确认后导入。
```

或在自然语言里说「用 openspec-delivery 按 OpenSpec 流程做这个需求」。assistant 会加载本 skill 并：

1. 在 `$DSH_HOME\storages\openspec-delivery\runs\<changeId>.json` 记状态，建**独立 worktree + 新分支**（默认 `feat/<changeId>`），不碰主工作区；
2. 用 planner 模型读代码/规则，写 OpenSpec 文档（不写业务代码）；
3. 用 developer 模型按文档实现、跑测试、逐条勾选 `tasks.md`；
4. 用 reviewer 模型独立只读审查并实际跑验证；失败时带着问题清单退回 developer 修复，再复审；
5. review 通过后由 release 步骤提交到功能分支（**不会 push**），然后在会话里告诉你分支、提交、审查结果；
6. **你明确同意推送**之后，才用 `push-workflow.js` 推远端。之后会再次确认 `status: pushed`。

默认会**问到用户**的地方只有：推送确认。需求不明确时，流程会让 planner 把假设写进 `design.md`，并把需要确认的问题放在返回值 `openQuestions` 里，不会在无人值守的 workflow 里停下来等。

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
   └─ finalize：校验产物 + tasks 全部 [x] + 单行 Conventional Commit
⑤ 用户确认 → 推送 → 完成
```

`cli.mjs finalize` 的确定性检查（不通过就不提交）：

- `openspec/changes/<changeId>/` 下必须有 `.openspec.yaml`、`proposal.md`、`design.md`、`tasks.md`、至少一份 `specs/**/spec.md`；
- `tasks.md` 里不能有未勾选的 `- [ ]` 任务，复选框格式必须是 `- [x] …`（不是 `- [X]` 等）；
- 本次必须有实际改动；commit message 必须是单行 Conventional Commit、不能带正文/引号/反引号/`$`；本仓库记忆要求禁止 Co-Authored-By。
- `push` 必须带 `--confirmed`；只能推功能分支，不 force push、不合并基准分支、不推主分支、不归档 OpenSpec change。

Review 门禁：reviewer 返回 `verdict`、`issues`、`checks`、`tasksRemaining`；workflow 只有当 `verdict=pass`、没有 critical/high、`tasksRemaining=0` 时才允许进入提交。达到返工上限后停在 `needs-human`，不提交、不推送，把问题与 worktree 交给人处理。

## 阶段 Windows 弹窗

- 插件：**`dsh-pharos@0.7.0`**（从 GitHub 固定提交 `ccd4bb90725d8ae3758b1d50c57a7f493e1f6762` 安装到 `desktop` profile，`fiberPhase: active`）。
  - 必须 ≥ 0.7.0 才支持 `routingRules`。npm 上最新的 0.6.5 没有这个能力，开启 `workflowEvents` 会把每次 agent-start/end 都一起弹出（很吵）；本机因此在后端不需要重启的情况下从 git 安装了 0.7.0 并保留配置。后续更新建议仍固定 git commit。
- **这是 Windows 全局的系统 Toast，不是 DSH 页面内提示**：dsh-pharos 通过 WinRT `ToastNotificationManager`（AUMID `LeoCjw.DshPharos`）发通知。你切到浏览器、IDEA 等其它窗口，只要 DSH 仍在后台运行（可以最小化），阶段弹窗照样会出现在 Windows 右下角并留在通知中心。
  - 只有完全退出 DSH 才会中断运行与通知；`workflow/phase` 通知不要求 DSH 在前台（`pageFocused` 只影响标题闪烁兜底）。
  - 唯一可能「看不到」的是 Windows 侧拦截：通知权限关闭、专注助手/勿扰、或在系统里把 DSH 通知静音；这些情况下可到 Windows 通知中心查看，或到 Windows 设置里放行。
- 配置：`$DSH_HOME\profiles\desktop\pharos.json`：
  - `workflowEvents: true`，`workflowLog: false`；
  - 一条 `routingRules`：`keyword: "openspec-delivery:"` 的 `workflow` 事件 `mute`。agent label 统一是 `openspec-delivery:planner` / `developer` / `reviewer-N` / `release` / `push`，所以**只静默子 agent 的启动/结束**，保留 `phase` 通知。
- 你会看到类似（Windows 原生 Toast，点击凭据只按 dsh-pharos 自身逻辑跳转）：
  - `工作流「OpenSpec 交付 · xxx」进入阶段：① 需求已确认 → 开始编写 OpenSpec 方案`
  - `…进入阶段：① OpenSpec 方案完成 → 开始编码实现`
  - `…进入阶段：② 编码实现完成 → 开始独立 Code Review`
  - （返工）`…进入阶段：Code Review 第 1 轮未通过 → 退回修复（阻塞问题 N 个）`
  - `…进入阶段：③ Code Review 通过 → 开始提交代码到 feat/xxx`
  - `…进入阶段：④ 已提交 abcdef1234 → 等待你确认是否推送`
  - （确认后）`…进入阶段：已确认推送 → 正在推送分支 feat/xxx` → `…进入阶段：分支 feat/xxx 已推送 → OpenSpec 交付全部完成`
- **生效条件**：`workflowEvents` 的订阅是在 dsh-pharos 加载（启动）时建立的。刚安装/刚改配置后，若当前 DSH 还没加载过插件，请重启一次 DeepSeek Harness 再跑。没看到 Toast 时，先检查 DSH 的 Windows 通知权限、专注助手/勿扰，以及 `pharos.json` 是否被设置页改回；并确认安装了 ≥0.7.0（0.6.5 不认 `routingRules`）。**不要用重跑 workflow 来排障**。
- 只静默本流程的 agent 通知，不影响 dsh-pharos 的其它提醒（任务完成、审批、提问、错误等）。
- 原生阶段通知的正文由 dsh-pharos 的 `workflowEvents` 渲染；不额外安装通知插件或脚本。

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
  - 如果链接没有建立且需要前端验证，developer 可在 `frontend/spark-test` 运行 `pnpm install --offline --frozen-lockfile`（本机实测能用，但约 6 分钟）。
- worktree 与运行状态默认保留，方便你回看；目前**不自动清理**。需要清理时先确认分支已推送/不再需要，再用 `git worktree remove` 等手工处理（注意上面 symlink 的说明）。

## 运行状态与手工命令

状态目录：`$DSH_HOME\storages\openspec-delivery\`

- `runs/<changeId>.json`：需求、模型、worktreePath、branch、baseSha、state、commitHash 等；
- `worktrees/...`：隔离工作副本；
- `backups/<timestamp>/`：安装 dsh-pharos 前备份的 profile 文件（`package.json`、`cordis.patch.yml` 等）。

```powershell
$cli = "$env:USERPROFILE\.dsh\skills\openspec-delivery\cli.mjs"

# 只看状态（不调用模型）
node $cli status --change <changeId>

# 手工重新生成推送阶段 workflow 参数（仅 committed 状态有效）
node $cli push-args --change <changeId>

# 用户明确确认后推送（不要绕过本命令）
node $cli push --change <changeId> --confirmed

# 手工重跑提交检查（worktree 已改好且 tasks 全勾选时）
node $cli finalize --change <changeId> --commit-subject "feat: 中文一行"
```

状态机的 `status`：`prepared → committed → pushed`；workflow 的 `status`：`ready-to-push` / `needs-human` / `failed` / `commit-failed` / `push-failed` / `pushed`。

常见错误码：
`INVALID_CHANGE_ID` / `STATE_EXISTS` / `BRANCH_EXISTS` / `CHANGE_EXISTS` / `ARTIFACTS_INCOMPLETE` / `UNCHECKED_TASKS` / `EMPTY_CHANGE` / `CONFIRMATION_REQUIRED` / `WORKTREE_DIRTY` / `HEAD_MISMATCH` / `PUSH_FAILED` / `ALREADY_PUSHED`。错误都在 stdout JSON 的 `error.code` / `error.message`。

## 限制与验收边界（请先读）

- **不是完全无人值守**：review 通过后会自动 commit，但 push 永远要你确认；review 多轮仍不过会停在 `needs-human`。这是有意的。
- **不能自动合并、归档、建 PR**。它交付的是已审查并推送的功能分支，合入由你决定。
- **无自动断点恢复**：DSH 原生 workflow 不支持保存脚本或运行中恢复；中断后可以用 `status` 的 state 和 worktree 人工续作，目前没有一键自动续跑。
- **review 是“模型只读”而不是沙箱**：reviewer 可能被 prompt 禁止改文件，但它运行在完整工具面下；确定性门禁（产物存在、tasks 勾选、commit 格式、push 确认）在 CLI 里，review 本身的质量取决于模型与它真正跑了哪些检查。
- **依赖环境**：需要包含 `workflow` native 工具的 Standard/Web 预设；本机是 DSH 0.3.0-rc.4，已验证 `workflow` 的 provider/model 路由可指向 `iflytek`（不受子代理可选模型列表限制）。Node >= 20（实测 Node 24.15）；Git 需要本地 `user.name`/`user.email` 和可推送的 `origin`。
- **本流程不初始化 OpenSpec**：目标仓库基准提交里至少要已有 `openspec/` 目录；`openspec/config.yaml` 可选（有就按其中规则写，没有就按已有 `openspec/changes/` 的写法及 `proposal.md` / `design.md` / `tasks.md` / `specs/**/spec.md` 的结构写）。完全未初始化的仓库会被明确拦住。
- **shell 引号**：commit subject 不能包含双引号、反引号或 `$`；planner 生成的非法 subject 会回退为 `feat: 实现 <changeId>`，并由 CLI 再校验一次。
- **阶段通知的点击**：dsh-pharos 的 workflow 帧以 runId 作为 sessionId，点击大概率不会像普通会话通知那样精确跳回；不要依赖通知点击导航。

## 验证

不调用真实模型、只用临时 Git 仓库的自动化测试：

```powershell
node --test "$env:USERPROFILE\.dsh\skills\openspec-delivery\tests\cli.test.mjs" "$env:USERPROFILE\.dsh\skills\openspec-delivery\tests\workflow.test.mjs"
```

当前 15 项全部通过。覆盖：独立 worktree/主工作区隔离、未勾选 tasks 拒绝提交、finalize 不推送、无 `--confirmed` 拒绝推送、远端 bare 仓库真实 push、幂等重复调用、状态迁移、review 返工/上限/blocked/planner 无结果、阶段顺序、不安全 commitSubject 回退、无 `openspec/config.yaml` 的兼容与未初始化拒绝、workflow schema 子集检查、push workflow 成功/失败。

### 2026-12-23 端到端验证（临时 demo 仓库 + 临时 bare remote，不触碰主仓库）

- 需求：给小工具库增加 `slugify(text)`、单元测试与 README 用法，保持 `normalizeSpaces` 不变。
- 模型：planner `feishu/gpt-6-astra` → developer `feishu/deepseek-flash` → reviewer `feishu/gpt-6.3-astra`；最终一次完整运行启动 4 个 workflow 子 agent（planner / developer / reviewer / release）。
- 结果：1 轮 review 通过，`issues=[]`；`checks` 实际运行 `node --test test/*.test.mjs`，10/10 通过；`tasks.md` 3/3 `[x]`。
- workflow 返回 `ready-to-push` → `cli.mjs status` 确认 `status=committed`、`commitHash=6f11143b0858b870ed6cc4b6a47e358299e98667`、`dirty=false`；此时远端还没有 `feat/add-slugify-helper`。
- 模拟用户确认后跑 `push-workflow.js`：返回 `pushed`，`status` 为 `pushed`；远端 `refs/heads/feat/add-slugify-helper` 指向同一 commit，主分支仍是 `4b646df`。
- 备注：planner 选的 commit subject 是 `docs: 新增 slugify 工具 OpenSpec 方案`（提交包含 `src/slugify.mjs` 与测试）；已把“按实质变更选 type”的提示补进 planner prompt，下次执行会要求新增行为用 `feat:`。
