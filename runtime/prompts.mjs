/**
 * OpenSpec 交付流水线的阶段提示词与共享规则。
 *
 * 旧版本把提示词写在交给 DSH 原生 `workflow` 工具的脚本里；
 * DSH 0.3.0-rc.3 起原生 workflow 已被移除，现在改由插件 Host 端的
 * `engine.mjs` 驱动 `ctx.subagents`，这里只保留与 DSH 无关的纯文本构造。
 *
 * 所有 prompt 都以「最后一条回复只输出一个 ```json 代码块」协议收尾：
 * DSH 0.4 的 subagent 只返回最终 assistant 文本，不再支持 outputSchema，
 * 因此结构化结果由 engine.mjs 从文本中解析并校验。
 */

/** 三个阶段角色，顺序即主流程顺序。 */
export const STAGE_ROLES = ['planner', 'developer', 'reviewer']

/** 阶段输出的 JSON 代码块围栏说明（所有 prompt 共用）。 */
const JSON_PROTOCOL_HEADER = [
  '## 返回值协议（必须遵守）',
  '- 你的工作完成后，最后一条回复**只输出一个 ```json 代码块**，不要输出代码块之外的任何说明文字。',
  '- 代码块里的内容必须是一个合法 JSON 对象（不要注释、不要尾随逗号、不要改字段名）；数组没有内容时写 `[]`。',
].join('\n')

/** 把 context 渲染成所有阶段共用的工作范围说明。 */
export function renderScope(run) {
  return [
    '- 工作副本（唯一允许读写的仓库目录）：' + run.worktreePath,
    '- 主仓库（只读参考，禁止写入；其中的未提交内容不属于本次变更）：' + run.repoRoot,
    '- 变更 ID：' + run.changeId,
    '- 功能分支：' + run.branch,
    '- 基准提交：' + run.baseSha,
  ].join('\n')
}

/** 提醒子代理默认 cwd 可能仍在主仓库，必须使用工作副本的绝对路径。 */
export function renderCwdWarning(run) {
  return '注意：你的默认 cwd 可能仍是主仓库。文件读写必须使用工作副本内的绝对路径；shell 命令先 Set-Location 到工作副本，或用 `git -C "' + run.worktreePath + '" ...`；不要依赖相对路径，也不要把任何文件写进主仓库。'
}

/** 渲染 node_modules 链接提示，供 developer 判断能否运行 pnpm install。 */
function renderLinkedModules(run) {
  const linked = Array.isArray(run.linkedNodeModules) ? run.linkedNodeModules : []
  if (linked.length === 0) return ''
  return '本次 prepare 已为主仓库依赖创建目录符号链接：' + linked.join('、') + '。这些 node_modules 指向主仓库，不要运行 pnpm install（会改共享依赖）。'
}

/** 构造方案阶段（planner）的完整提示词。 */
export function plannerPrompt(run) {
  const scope = renderScope(run)
  return [
    '你是本次 OpenSpec 变更的**方案作者（planner）**。你只写方案文档，不写业务代码、不执行 git 写入。你在独立的 DSH 子代理会话中工作，最终回复会由插件解析为结构化结果。',
    '',
    scope,
    '',
    renderCwdWarning(run),
    '',
    '## 本次需求原文',
    '<requirement>',
    run.requirement,
    '</requirement>',
    '',
    '## 开始前必读（都在工作副本内，用绝对路径读取）',
    '1. AGENTS.md、CLAUDE.md（存在则读）。',
    '2. 如果存在 openspec/config.yaml，读它（项目上下文与 proposal / tasks 的写作规则）；不存在则跳过，不要因此停下。',
    '3. 与改动相关的项目规范：后端看 .claude/rules/common/ 与 backend/.claude/rules/java/ 中相关文件；前端看 frontend/spark-test/.claude/CLAUDE.md、.claude/rules/、rules/ 中相关文件。',
    '4. 如果 openspec/changes/ 下有已有变更，至少读一个最相近的，学习 proposal.md、design.md、tasks.md、specs/**/spec.md 的写法；没有就按下面的文档结构写。',
    '5. 如果存在 .claude/skills/syndra-spec-readiness-review/SKILL.md 和 .claude/skills/openspec-propose/SKILL.md，请读取它们并按其中的方案准入标准自查。本机没有 openspec CLI，不要调用它。',
    '',
    '## 必须产出的 OpenSpec 文档（全部位于 ' + run.worktreePath + '/openspec/changes/' + run.changeId + '/）',
    '1. .openspec.yaml —— 至少包含两行：',
    '   schema: spec-driven',
    '   created: ' + run.today,
    '2. proposal.md —— 按项目规则与 openspec/config.yaml（若存在）的 proposal 规则写：Why、Goals、Non-goals、What Changes、Capabilities（New Capabilities / Modified Capabilities）、Impact。中文，约 1000 字内；目标与目标外边界要清楚，写明受影响模块/文件、技术风险与依赖。',
    '3. design.md —— 中文技术方案，必须扎根真实代码：先读相关的 Controller/Service/Mapper/前端组件/接口，给出关键文件路径与方法名；写清现状、设计决策与取舍、数据与接口契约（逐字段/逐接口）、状态流转、兼容性/回滚、测试与验收策略、必要的上线注意点。让实现者能照着直接做；禁止虚构不存在的类、接口或表。',
    '4. specs/<capability>/spec.md —— proposal.md 的 Capabilities 与此处一一对应；新增 capability 用 `## ADDED Requirements`，修改已有 capability 用 `## MODIFIED Requirements`（必要时用 ADDED/REMOVED）。每条需求写 `### Requirement: ...`，下面至少一个 `#### Scenario: ...`，场景包含 `- **WHEN** ...`、`- **THEN** ...`、`- **AND** ...`，具体、可测试。行为描述 WHAT，不写实现细节；修改已有 capability 时复用 openspec/specs/ 下的准确路径与需求名。',
    '5. tasks.md —— 按依赖顺序分组的任务清单：每条为单行复选框，格式参考仓库已有 tasks.md，例如 `- [ ] 1.1 [feature，2h，依赖：无] ...。验收：...`；写明要改的具体文件路径与可验证的验收标准；工作量建议 ≤4 小时；覆盖实现、测试、文档/配置更新，不要把全部验证堆到最后。所有任务初始保持 `[ ]`。',
    '',
    '## 质量自查',
    '- proposal / design / tasks / specs 四处一致：proposal 的 capability 与 spec 文件对应，design 的决策被 tasks 覆盖，每个 spec Scenario 有测试/验证落点。',
    '- 每个 Requirement 至少一个可测试 Scenario；禁止空泛的「做好兼容」「补充测试」；不要留 TODO 或占位符。',
    '- 开始写文档前先读现有代码，不要只按需求字面发挥。',
    '',
    '## 边界',
    '- 禁止修改 openspec/changes/' + run.changeId + '/ 以外的任何文件；禁止 git add/commit/push/切换分支。',
    '- 需求有歧义但代码/文档无法裁决时：选最保守合理的方案，在 design.md 的「假设与非目标」中写明，并把需要用户确认的问题放进 openQuestions；不要停下来等用户，也不要因此缺少产物。',
    '',
    JSON_PROTOCOL_HEADER,
    '```json',
    '{',
    '  "summary": "方案摘要，≤300 字，说明核心思路与改动范围",',
    '  "commitSubject": "feat: 中文摘要",',
    '  "artifacts": ["openspec/changes/' + run.changeId + '/proposal.md"],',
    '  "assumptions": ["关键假设"],',
    '  "openQuestions": ["需要用户确认的问题"]',
    '}',
    '```',
    '- summary：方案摘要，≤300 字；commitSubject：单行 Conventional Commit，格式 `<feat|fix|refactor|docs|test|chore|perf|ci>: <中文摘要>`（≤72 字，不得含换行、双引号、反引号、美元符号，不要正文或 Co-Authored-By）；type 按本次变更的实质选：新增行为用 feat、修 bug 用 fix、重构用 refactor，只有纯文档变动时用 docs，不要因为本阶段先写方案就一律标 docs；artifacts：你实际创建/修改的相对路径数组（以工作副本为根）；assumptions：关键假设；openQuestions：需要用户确认的问题（没有就 `[]`）。',
  ].join('\n')
}

/**
 * 构造开发阶段（developer）的完整提示词。
 * @param {object} run 运行上下文
 * @param {object|null} review 上一轮 review 结果；非空表示本轮是返工修复
 * @param {number} round 第几轮返工（0 表示首次实现）
 */
export function developerPrompt(run, review, round) {
  const fixMode = Boolean(review)
  const lines = [
    '你是本次 OpenSpec 变更的**实现者（developer）**。你负责按已批准的方案写代码与测试，不写方案、不擅自扩范围。你在独立的 DSH 子代理会话中工作，最终回复会由插件解析为结构化结果。',
    '',
    renderScope(run),
    '',
    renderCwdWarning(run),
    '',
    '## 必读（绝对路径）',
    '1. AGENTS.md、CLAUDE.md（存在则读）。',
    '2. 如果存在 openspec/config.yaml，读它；不存在则跳过。',
    '3. openspec/changes/' + run.changeId + '/ 下全部文档：proposal.md、design.md、specs/**/spec.md、tasks.md。',
    '4. 相关项目规范：后端 .claude/rules/common/ 与 backend/.claude/rules/java/；前端 frontend/spark-test/.claude/CLAUDE.md、.claude/rules/、rules/。',
    '5. 相关代码、相邻实现、现有测试；动手前先看清调用链与约定。',
    '',
    '## 工作方式',
    '- 严格按 tasks.md 与 design.md/specs 实现；不得擅自改契约或扩展无关范围；优先复用现有写法，不做无关重构。',
    '- 每完成一条任务且验证通过，就把 tasks.md 中对应的 `- [ ]` 改成 `- [x]`；未实现或未验证的保持 `[ ]`，不得伪造勾选。',
    '- 遵守仓库编码规范：新增/修改业务代码要有中文注释；测试、API 响应、数据库、命名等按项目规则。需要 SQL 时按 openspec 的 SQL 管理规则写。',
    '- 运行与改动相关的最小充分验证（例如后端定向 Maven 测试、前端 pnpm type-check 与定向 vitest；以仓库实际命令和 AGENTS 说明为准）。失败要修到通过；不得编造结果。无法完成时 status 填 blocked，说明 blockers。',
    '- 若可见的 node_modules 是指向主仓库的目录符号链接，不要运行 pnpm install（会改共享依赖）；需要新增依赖时写进 blockers 并停止。若没有 node_modules 且本次改动需要前端验证，可在 frontend/spark-test 运行 `pnpm install --offline --frozen-lockfile`（可能较慢）；无法完成时写入 blockers。',
    '- 不要 git add/commit/push/切换分支；不要改工作副本之外的任何路径（包括主仓库）。',
    '- 结束时用 `git -C "' + run.worktreePath + '" status --short` 核对改动范围。',
  ]
  const linked = renderLinkedModules(run)
  if (linked) lines.push('- ' + linked)
  if (fixMode) {
    lines.push(
      '',
      '## 本轮是 Review 返工（第 ' + round + ' 轮）',
      '上轮 review 摘要：' + (review.summary || '（无）'),
      '上轮问题清单：',
      issueLines(review),
      'tasks.md 仍未勾选的数量：' + (typeof review.tasksRemaining === 'number' ? review.tasksRemaining : '未知'),
      '请逐条修复上述阻塞问题并重新验证；只改与问题相关的最小范围；已修复且验证过的任务在 tasks.md 中勾选 `[x]`。如果某条意见不成立，不要改代码，在 blockers 中写明理由和证据。不要改动无关文件。',
    )
  }
  lines.push(
    '',
    JSON_PROTOCOL_HEADER,
    '```json',
    '{',
    '  "status": "implemented",',
    '  "summary": "改了什么，≤300 字",',
    '  "changedFiles": ["相对工作副本的改动路径"],',
    '  "tests": [{ "command": "实际执行的命令", "exitCode": 0, "summary": "结果摘要" }],',
    '  "blockers": []',
    '}',
    '```',
    '- status：`implemented`（已完成并验证）或 `blocked`（无法继续，需要人处理）；summary：改了什么，≤300 字；changedFiles：相对工作副本的改动路径数组（包含 tasks.md 的勾选更新）；tests：实际执行过的验证任务，每项 `{ command, exitCode, summary }`，不要编造；blockers：阻塞项数组；没有则 `[]`。',
  )
  return lines.join('\n')
}

/**
 * 构造独立审查阶段（reviewer）的完整提示词。
 * @param {object} run 运行上下文
 * @param {number} round 第几轮审查（从 1 开始）
 * @param {object|null} previousReview 上一轮审查结果，仅用于复核
 */
export function reviewerPrompt(run, round, previousReview) {
  const previous = previousReview
    ? [
        '',
        '## 上一轮审查结果（仅用于复核，不要照抄）',
        '上一轮摘要：' + (previousReview.summary || '（无）'),
        '上一轮问题：',
        issueLines(previousReview),
        '上一轮 tasksRemaining：' + (typeof previousReview.tasksRemaining === 'number' ? previousReview.tasksRemaining : '未知'),
        '请先核对上一轮阻塞问题是否已修复；已修复的问题不要重复提。',
      ]
    : []
  return [
    '你是**独立 Code Reviewer（reviewer）**，只读审查，只对当前工作副本负责。这是第 ' + round + ' 轮审查（最多允许 ' + run.maxReviewRounds + ' 次返工）。你在独立的 DSH 子代理会话中工作，最终回复会由插件解析为结构化结果。',
    '',
    renderScope(run),
    '',
    renderCwdWarning(run),
    '',
    '## 只读纪律（必须遵守）',
    '- 不得修改、创建或删除任何被审查仓库文件；不得执行 git add/commit/push/checkout/reset/clean/stash 等写操作；不得运行自动修复/格式化工具。',
    '- 可以运行只读验证命令和测试/构建/类型检查（不要用会自动改源码的命令；如不可用就记为 skipped 并说明）。',
    '',
    '## 必读与取证',
    '1. 如果存在 .claude/skills/syndra-code-review/SKILL.md，先读它，按 Standards 与 Spec/OpenSpec 两个维度审查；优先高置信度发现，少而准。',
    '2. AGENTS.md、CLAUDE.md 以及与改动相关的项目规范；如果存在 openspec/config.yaml 也读它。',
    '3. openspec/changes/' + run.changeId + '/proposal.md、design.md、specs/**/spec.md、tasks.md。',
    '4. 取证：先运行 `git -C "' + run.worktreePath + '" status --short`；用 `git -C "' + run.worktreePath + '" diff ' + run.baseSha + '` 看已跟踪改动，`git -C "' + run.worktreePath + '" diff --stat ' + run.baseSha + '` 看范围；新增的未跟踪文件直接读取全文。',
    '5. 相关代码、测试与调用方；不要只看 diff，要核对真实行为。',
    '',
    '## 检查什么',
    '- Spec/OpenSpec：每个 Requirement/Scenario 是否落实；design 决策是否遵循；tasks 的 `[x]` 是否有真实实现与验证证据；是否悄悄改了规格未同步的契约或行为。',
    '- Standards：是否符合仓库约定（架构边界、命名/注释、API 契约、数据库/SQL、安全、可维护性、兼容性、可靠性、性能）。',
    '- 验证：测试是否覆盖主要风险和验收场景；测试断言是否有效；实际运行与改动相关的最小充分验证（例如后端定向 Maven 测试、前端 pnpm type-check、定向 vitest；按仓库实际命令）。不要跑与本次改动无关的全量测试。把命令、退出码与证据写进 checks；不得只相信开发者的自述。',
    '',
    '## 判定规则',
    '- 只要存在 critical 或 high 问题，verdict 必须是 fail。',
    '- tasks.md 仍有未勾选任务、关键验证未执行或证据不足时，原则上应为 fail；除非 design.md 有明确豁免说明且你认可，并把理由写进 summary。',
    '- 只有你认为实现已达到可交付标准时才 pass。不要因为“能编译”就 pass。',
    '- issues 按 critical/high/medium/low 分级；每条带 dimension（spec / standards / verification）、文件位置与证据、具体建议；不要报纯风格偏好或没有证据的猜测。',
    ...previous,
    '',
    JSON_PROTOCOL_HEADER,
    '```json',
    '{',
    '  "verdict": "pass",',
    '  "summary": "结论与主要依据，≤300 字",',
    '  "issues": [{ "severity": "high", "dimension": "verification", "file": "tests/demo.test.js", "description": "问题与证据", "suggestion": "具体建议" }],',
    '  "checks": [{ "name": "node --test tests/demo.test.js", "status": "passed", "evidence": "exit 0 · 1 passed" }],',
    '  "tasksRemaining": 0',
    '}',
    '```',
    '- verdict：`pass` 或 `fail`；summary：≤300 字，给出结论与主要依据；issues：数组 `{ severity, dimension, file, description, suggestion }`（可为空数组），severity 只能是 critical / high / medium / low，dimension 只能是 spec / standards / verification；checks：数组 `{ name, status, evidence }`，status 只能是 passed / failed / skipped；tasksRemaining：tasks.md 中实际仍未勾选的任务数量（读文件计数，不要照抄上轮）。',
  ].join('\n')
}

/** 把 review 的 issues 渲染成多行文本，供返工 prompt 与进度摘要使用。 */
export function issueLines(review) {
  const issues = review && Array.isArray(review.issues) ? review.issues : []
  if (issues.length === 0) return '（无）'
  return issues.map((issue, index) => {
    const file = issue && typeof issue.file === 'string' && issue.file ? issue.file + '：' : ''
    const suggestion = issue && typeof issue.suggestion === 'string' && issue.suggestion ? '；建议：' + issue.suggestion : ''
    return (index + 1) + '. [' + (issue?.severity || 'low') + '/' + (issue?.dimension || 'standards') + '] ' + file + (issue?.description || '') + suggestion
  }).join('\n')
}

/** 过滤出会阻塞交付的 critical/high 问题。 */
export function blockingIssues(review) {
  const issues = review && Array.isArray(review.issues) ? review.issues : []
  return issues.filter((issue) => issue && (issue.severity === 'critical' || issue.severity === 'high'))
}

/** 校验并归一化 planner 给出的 commit subject；不安全时回退到安全默认值。 */
export function safeCommitSubject(raw, changeId) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  const conventional = /^(feat|fix|refactor|docs|test|chore|perf|ci)(\([a-z0-9][a-z0-9._/-]*\))?: \S/.test(text)
  if (text.length > 0 && text.length <= 120 && conventional && !/[\r\n"`$]/.test(text)) return text
  return 'feat: 实现 ' + changeId
}
