/**
 * OpenSpec 交付流水线 —— 交给 DSH 原生 `workflow` 工具的脚本正文。
 *
 * 阶段：OpenSpec 方案 → 编码实现 → 独立 Code Review（可返工）→ 提交到功能分支 → 等待用户确认推送。
 * 提交后立即结束，不 push；用户在会话中确认后，由 push-workflow.js 完成推送。
 *
 * 约定：本脚本只编排与校验，不读文件、不跑 shell；所有文件/命令工作交给子 agent。
 * 阶段标题即 Windows Toast 文案（dsh-pharos 订阅 workflow/phase）：
 * 例如「① 方案完成 → 开始编码实现」。agent label 统一带 `openspec-delivery:` 前缀，
 * 便于 dsh-pharos 路由规则只静默 agent 事件、保留阶段事件。
 */

const input = args || {};
const value = (raw, name) => {
  if (typeof raw !== 'string' || raw.trim() === '') throw new Error('workflow 缺少参数：' + name);
  return raw.trim();
};

const changeId = value(input.changeId, 'changeId');
const requirement = value(input.requirement, 'requirement');
const worktreePath = value(input.worktreePath, 'worktreePath');
const repoRoot = value(input.repoRoot, 'repoRoot');
const branch = value(input.branch, 'branch');
const baseSha = value(input.baseSha, 'baseSha');
const today = value(input.today, 'today');
const cliPath = value(input.cliPath, 'cliPath');
const models = input.models || {};
for (const role of ['planner', 'developer', 'reviewer']) {
  const route = models[role];
  if (!route || typeof route.provider !== 'string' || !route.provider || typeof route.model !== 'string' || !route.model) {
    throw new Error('workflow.models.' + role + ' 必须包含 provider 与 model');
  }
}
const maxReviewRounds = Number.isInteger(input.maxReviewRounds) ? input.maxReviewRounds : 2;
// prepare 会把运行状态目录与配置路径一起带进来；CLI 的后续命令要指向同一份状态。
const stateFlags = (typeof input.stateDir === 'string' && input.stateDir ? ' --state-dir ' + JSON.stringify(input.stateDir) : '')
  + (typeof input.configPath === 'string' && input.configPath ? ' --config ' + JSON.stringify(input.configPath) : '');

const scope = [
  '- 工作副本（唯一允许读写的仓库目录）：' + worktreePath,
  '- 主仓库（只读参考，禁止写入；其中的未提交内容不属于本次变更）：' + repoRoot,
  '- 变更 ID：' + changeId,
  '- 功能分支：' + branch,
  '- 基准提交：' + baseSha,
].join('\n');

const cwdWarning = '注意：你的默认 cwd 可能仍是主仓库。文件读写必须使用工作副本内的绝对路径；shell 命令先 Set-Location 到工作副本，或用 `git -C "' + worktreePath + '" ...`；不要依赖相对路径，也不要把任何文件写进主仓库。';

const plannerSchema = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    commitSubject: { type: 'string' },
    artifacts: { type: 'array', items: { type: 'string' } },
    assumptions: { type: 'array', items: { type: 'string' } },
    openQuestions: { type: 'array', items: { type: 'string' } },
  },
  required: ['summary', 'commitSubject', 'artifacts'],
  additionalProperties: false,
};

const devSchema = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['implemented', 'blocked'] },
    summary: { type: 'string' },
    changedFiles: { type: 'array', items: { type: 'string' } },
    tests: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          command: { type: 'string' },
          exitCode: { type: 'number' },
          summary: { type: 'string' },
        },
        required: ['command', 'exitCode', 'summary'],
        additionalProperties: false,
      },
    },
    blockers: { type: 'array', items: { type: 'string' } },
  },
  required: ['status', 'summary', 'changedFiles', 'tests'],
  additionalProperties: false,
};

const reviewSchema = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['pass', 'fail'] },
    summary: { type: 'string' },
    issues: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low'] },
          dimension: { type: 'string', enum: ['spec', 'standards', 'verification'] },
          file: { type: 'string' },
          description: { type: 'string' },
          suggestion: { type: 'string' },
        },
        required: ['severity', 'dimension', 'description'],
        additionalProperties: false,
      },
    },
    checks: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          status: { type: 'string', enum: ['passed', 'failed', 'skipped'] },
          evidence: { type: 'string' },
        },
        required: ['name', 'status', 'evidence'],
        additionalProperties: false,
      },
    },
    tasksRemaining: { type: 'number' },
  },
  required: ['verdict', 'summary', 'issues', 'checks', 'tasksRemaining'],
  additionalProperties: false,
};

const releaseSchema = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    commitHash: { type: 'string' },
    commitSubject: { type: 'string' },
    message: { type: 'string' },
    filesChanged: { type: 'array', items: { type: 'string' } },
  },
  required: ['ok'],
  additionalProperties: false,
};

const shortHash = (hash) => (typeof hash === 'string' && hash.length > 10 ? hash.slice(0, 10) : String(hash || ''));

function safeCommitSubject(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  const conventional = /^(feat|fix|refactor|docs|test|chore|perf|ci)(\([a-z0-9][a-z0-9._/-]*\))?: \S/.test(text);
  if (text.length > 0 && text.length <= 120 && conventional && !/[\r\n"`$]/.test(text)) return text;
  return 'feat: 实现 ' + changeId;
}

function issueLines(review) {
  const issues = review && Array.isArray(review.issues) ? review.issues : [];
  if (issues.length === 0) return '（无）';
  return issues.map((issue, index) => {
    const file = issue && typeof issue.file === 'string' && issue.file ? issue.file + '：' : '';
    const suggestion = issue && typeof issue.suggestion === 'string' && issue.suggestion ? '；建议：' + issue.suggestion : '';
    return (index + 1) + '. [' + (issue.severity || 'low') + '/' + (issue.dimension || 'standards') + '] ' + file + (issue.description || '') + suggestion;
  }).join('\n');
}

function blockingIssues(review) {
  const issues = review && Array.isArray(review.issues) ? review.issues : [];
  return issues.filter((issue) => issue && (issue.severity === 'critical' || issue.severity === 'high'));
}

function plannerPrompt() {
  return [
    '你是本次 OpenSpec 变更的**方案作者（planner）**。你只写方案文档，不写业务代码、不执行 git 写入。',
    '',
    scope,
    '',
    cwdWarning,
    '',
    '## 本次需求原文',
    '<requirement>',
    requirement,
    '</requirement>',
    '',
    '## 开始前必读（都在工作副本内，用绝对路径读取）',
    '1. AGENTS.md、CLAUDE.md（存在则读）。',
    '2. 如果存在 openspec/config.yaml，读它（项目上下文与 proposal / tasks 的写作规则）；不存在则跳过，不要因此停下。',
    '3. 与改动相关的项目规范：后端看 .claude/rules/common/ 与 backend/.claude/rules/java/ 中相关文件；前端看 frontend/spark-test/.claude/CLAUDE.md、.claude/rules/、rules/ 中相关文件。',
    '4. 如果 openspec/changes/ 下有已有变更，至少读一个最相近的，学习 proposal.md、design.md、tasks.md、specs/**/spec.md 的写法；没有就按下面的文档结构写。',
    '5. 如果存在 .claude/skills/syndra-spec-readiness-review/SKILL.md 和 .claude/skills/openspec-propose/SKILL.md，请读取它们并按其中的方案准入标准自查。本机没有 openspec CLI，不要调用它。',
    '',
    '## 必须产出的 OpenSpec 文档（全部位于 ' + worktreePath + '/openspec/changes/' + changeId + '/）',
    '1. .openspec.yaml —— 至少包含两行：',
    '   schema: spec-driven',
    '   created: ' + today,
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
    '- 禁止修改 openspec/changes/' + changeId + '/ 以外的任何文件；禁止 git add/commit/push/切换分支。',
    '- 需求有歧义但代码/文档无法裁决时：选最保守合理的方案，在 design.md 的「假设与非目标」中写明，并把需要用户确认的问题放进 openQuestions；不要停下来等用户，也不要因此缺少产物。',
    '',
    '## 返回值',
    '- summary：方案摘要，≤300 字，说明核心思路与改动范围。',
    '- commitSubject：单行 Conventional Commit，格式 `<feat|fix|refactor|docs|test|chore|perf|ci>: <中文摘要>`（≤72 字，不得含换行、双引号、反引号、美元符号，不要正文或 Co-Authored-By）。type 按本次变更的实质选：新增行为用 feat、修 bug 用 fix、重构用 refactor，只有纯文档变动时用 docs；不要因为本阶段先写方案就一律标 docs。',
    '- artifacts：你实际创建/修改的相对路径数组（以工作副本为根）。',
    '- assumptions：关键假设；openQuestions：需要用户确认的问题（没有就空数组）。',
  ].join('\n');
}

function developerPrompt(review, round) {
  const fixMode = Boolean(review);
  const lines = [
    '你是本次 OpenSpec 变更的**实现者（developer）**。你负责按已批准的方案写代码与测试，不写方案、不擅自扩范围。',
    '',
    scope,
    '',
    cwdWarning,
    '',
    '## 必读（绝对路径）',
    '1. AGENTS.md、CLAUDE.md（存在则读）。',
    '2. 如果存在 openspec/config.yaml，读它；不存在则跳过。',
    '3. openspec/changes/' + changeId + '/ 下全部文档：proposal.md、design.md、specs/**/spec.md、tasks.md。',
    '4. 相关项目规范：后端 .claude/rules/common/ 与 backend/.claude/rules/java/；前端 frontend/spark-test/.claude/CLAUDE.md、.claude/rules/、rules/。',
    '5. 相关代码、相邻实现、现有测试；动手前先看清调用链与约定。',
    '',
    '## 工作方式',
    '- 严格按 tasks.md 与 design.md/specs 实现；不得擅自改契约或扩展无关范围；优先复用现有写法，不做无关重构。',
    '- 每完成一条任务且验证通过，就把 tasks.md 中对应的 `- [ ]` 改成 `- [x]`；未实现或未验证的保持 `[ ]`，不得伪造勾选。',
    '- 遵守仓库编码规范：新增/修改业务代码要有中文注释；测试、API 响应、数据库、命名等按项目规则。需要 SQL 时按 openspec 的 SQL 管理规则写。',
    '- 运行与改动相关的最小充分验证（例如后端定向 Maven 测试、前端 pnpm type-check 与定向 vitest；以仓库实际命令和 AGENTS 说明为准）。失败要修到通过；不得编造结果。无法完成时 status 填 blocked，说明 blockers。',
    '- 若可见的 node_modules 是指向主仓库的目录符号链接（prepare 输出有 linkedNodeModules），不要运行 pnpm install（会改共享依赖）；需要新增依赖时写进 blockers 并停止。若没有 node_modules 且本次改动需要前端验证，可在 frontend/spark-test 运行 `pnpm install --offline --frozen-lockfile`（可能较慢）；无法完成时写入 blockers。',
    '- 不要 git add/commit/push/切换分支；不要改工作副本之外的任何路径（包括主仓库）。',
    '- 结束时用 `git -C "' + worktreePath + '" status --short` 核对改动范围。',
  ];
  if (fixMode) {
    lines.push(
      '',
      '## 本轮是 Review 返工（第 ' + round + ' 轮）',
      '上轮 review 摘要：' + (review.summary || '（无）'),
      '上轮问题清单：',
      issueLines(review),
      'tasks.md 仍未勾选的数量：' + (typeof review.tasksRemaining === 'number' ? review.tasksRemaining : '未知'),
      '请逐条修复上述阻塞问题并重新验证；只改与问题相关的最小范围；已修复且验证过的任务在 tasks.md 中勾选 `[x]`。如果某条意见不成立，不要改代码，在 blockers 中写明理由和证据。不要改动无关文件。',
    );
  }
  lines.push(
    '',
    '## 返回值（结构化）',
    '- status：`implemented`（已完成并验证）或 `blocked`（无法继续，需要人处理）。',
    '- summary：改了什么，≤300 字。',
    '- changedFiles：相对工作副本的改动路径数组（包含 tasks.md 的勾选更新）。',
    '- tests：实际执行过的验证任务，每项 `{ command, exitCode, summary }`；不要编造。',
    '- blockers：阻塞项数组；没有则 `[]`。',
  );
  return lines.join('\n');
}

function reviewerPrompt(round, previousReview) {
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
    : [];
  return [
    '你是**独立 Code Reviewer（reviewer）**，只读审查，只对当前工作副本负责。这是第 ' + round + ' 轮审查（最多允许 ' + maxReviewRounds + ' 次返工）。',
    '',
    scope,
    '',
    cwdWarning,
    '',
    '## 只读纪律（必须遵守）',
    '- 不得修改、创建或删除任何被审查仓库文件；不得执行 git add/commit/push/checkout/reset/clean/stash 等写操作；不得运行自动修复/格式化工具。',
    '- 可以运行只读验证命令和测试/构建/类型检查（不要用会自动改源码的命令；如不可用就记为 skipped 并说明）。',
    '',
    '## 必读与取证',
    '1. 如果存在 .claude/skills/syndra-code-review/SKILL.md，先读它，按 Standards 与 Spec/OpenSpec 两个维度审查；优先高置信度发现，少而准。',
    '2. AGENTS.md、CLAUDE.md 以及与改动相关的项目规范；如果存在 openspec/config.yaml 也读它。',
    '3. openspec/changes/' + changeId + '/proposal.md、design.md、specs/**/spec.md、tasks.md。',
    '4. 取证：先运行 `git -C "' + worktreePath + '" status --short`；用 `git -C "' + worktreePath + '" diff ' + baseSha + '` 看已跟踪改动，`git -C "' + worktreePath + '" diff --stat ' + baseSha + '` 看范围；新增的未跟踪文件直接读取全文。',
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
    '## 返回值（结构化）',
    '- verdict：`pass` 或 `fail`。',
    '- summary：≤300 字，给出结论与主要依据。',
    '- issues：数组 `{ severity, dimension, file, description, suggestion }`（可为空数组）。',
    '- checks：数组 `{ name, status, evidence }`，status 只能是 passed / failed / skipped。',
    '- tasksRemaining：tasks.md 中实际仍未勾选的任务数量（读文件计数，不要照抄上轮）。',
  ].join('\n');
}

function releasePrompt(commitSubject) {
  const command = 'node ' + JSON.stringify(cliPath) + ' finalize --change ' + JSON.stringify(changeId) + ' --commit-subject ' + JSON.stringify(commitSubject) + stateFlags;
  return [
    '你是**提交执行者（release）**。你不改方案与代码，只负责执行一次已经通过 review 的提交命令。',
    '',
    scope,
    '',
    '只运行以下这一条命令（工作目录任意；直接复制到 pwsh 执行；不要追加其它 git 命令，不要修改任何文件）：',
    '',
    '    ' + command,
    '',
    '命令会向 stdout 输出 JSON（包含 ok、commitHash、commitSubject、filesChanged、error 等）。请解析它，并把结果按 schema 返回；如果 ok=false，不要重试，也不要改用 git commit 绕过，只把 ok 和 message（或 error.message）返回。',
    '不要 push，不要 merge，不要切换到其它分支，不要自行改写提交信息。',
  ].join('\n');
}

phase('① 需求已确认 → 开始编写 OpenSpec 方案');
const plan = await agent(plannerPrompt(), {
  label: 'openspec-delivery:planner',
  provider: models.planner.provider,
  model: models.planner.model,
  schema: plannerSchema,
});
if (!plan) {
  phase('方案编写失败 → 流程已停止');
  return { status: 'failed', stage: 'planning', changeId, message: 'planner 没有返回结果；请查看会话中的子 agent 记录。' };
}
const commitSubject = safeCommitSubject(plan.commitSubject);
log('OpenSpec 方案已完成：' + (plan.summary || '').slice(0, 160));

phase('① OpenSpec 方案完成 → 开始编码实现');
const dev = await agent(developerPrompt(null, 0), {
  label: 'openspec-delivery:developer',
  provider: models.developer.provider,
  model: models.developer.model,
  schema: devSchema,
});
if (!dev) {
  phase('编码实现失败 → 流程已停止');
  return { status: 'failed', stage: 'development', changeId, planSummary: plan.summary, message: 'developer 没有返回结果；请查看会话中的子 agent 记录。' };
}
if (dev.status !== 'implemented') {
  phase('编码实现被阻塞 → 流程已停止，等待你处理');
  return {
    status: 'needs-human',
    stage: 'development',
    changeId,
    branch,
    worktreePath,
    planSummary: plan.summary,
    summary: dev.summary,
    blockers: dev.blockers || [],
    tests: dev.tests || [],
  };
}

let reviewRound = 1;
let review = null;
let previousReview = null;
let fix = null;
let passes = false;

while (true) {
  phase(reviewRound === 1
    ? '② 编码实现完成 → 开始独立 Code Review'
    : '修复完成 → 开始第 ' + reviewRound + ' 轮独立 Code Review');
  review = await agent(reviewerPrompt(reviewRound, previousReview), {
    label: 'openspec-delivery:reviewer-' + reviewRound,
    provider: models.reviewer.provider,
    model: models.reviewer.model,
    schema: reviewSchema,
  });
  if (!review) {
    phase('Code Review 未返回结果 → 流程已停止');
    return {
      status: 'failed',
      stage: 'review',
      changeId,
      branch,
      worktreePath,
      planSummary: plan.summary,
      reviewRound,
      message: 'reviewer 没有返回结果；请查看会话中的子 agent 记录。',
    };
  }
  const blocking = blockingIssues(review);
  const tasksRemaining = typeof review.tasksRemaining === 'number' ? review.tasksRemaining : 0;
  passes = review.verdict === 'pass' && blocking.length === 0 && tasksRemaining === 0;
  if (passes) break;

  if (reviewRound > maxReviewRounds) {
    phase('Code Review 连续 ' + reviewRound + ' 轮未通过 → 流程已停止，等待你处理');
    return {
      status: 'needs-human',
      stage: 'review',
      changeId,
      branch,
      worktreePath,
      planSummary: plan.summary,
      reviewRound,
      review,
    };
  }

  const fixPrompt = developerPrompt(
    review.verdict === 'pass' && tasksRemaining > 0
      ? { ...review, summary: review.summary + '（tasks.md 仍未勾选 ' + tasksRemaining + ' 项）' }
      : review,
    reviewRound,
  );
  phase('Code Review 第 ' + reviewRound + ' 轮未通过 → 退回修复（阻塞问题 ' + blocking.length + ' 个）');
  fix = await agent(fixPrompt, {
    label: 'openspec-delivery:developer-fix-' + reviewRound,
    provider: models.developer.provider,
    model: models.developer.model,
    schema: devSchema,
  });
  if (!fix) {
    phase('返工修复未返回结果 → 流程已停止');
    return {
      status: 'failed',
      stage: 'fix',
      changeId,
      branch,
      worktreePath,
      planSummary: plan.summary,
      reviewRound,
      review,
      message: '返工 developer 没有返回结果；请查看会话中的子 agent 记录。',
    };
  }
  if (fix.status !== 'implemented') {
    phase('返工修复被阻塞 → 流程已停止，等待你处理');
    return {
      status: 'needs-human',
      stage: 'fix',
      changeId,
      branch,
      worktreePath,
      planSummary: plan.summary,
      reviewRound,
      review,
      summary: fix.summary,
      blockers: fix.blockers || [],
      tests: fix.tests || [],
    };
  }
  previousReview = review;
  reviewRound += 1;
}

phase('③ Code Review 通过 → 开始提交代码到 ' + branch);
const release = await agent(releasePrompt(commitSubject), {
  label: 'openspec-delivery:release',
  provider: models.developer.provider,
  model: models.developer.model,
  schema: releaseSchema,
});
if (!release || release.ok !== true) {
  phase('提交未成功 → 流程已停止，等待你处理');
  return {
    status: 'commit-failed',
    stage: 'commit',
    changeId,
    branch,
    worktreePath,
    planSummary: plan.summary,
    reviewRound,
    review,
    message: (release && (release.message || release.commitSubject)) || 'release 没有返回成功结果；请查看会话中的子 agent 记录。',
  };
}

phase('④ 已提交 ' + shortHash(release.commitHash || '') + ' → 等待你确认是否推送');
return {
  status: 'ready-to-push',
  changeId,
  runId: input.runId || null,
  branch,
  worktreePath,
  commitHash: release.commitHash || null,
  commitSubject: release.commitSubject || commitSubject,
  filesChanged: release.filesChanged || [],
  planSummary: plan.summary,
  assumptions: plan.assumptions || [],
  openQuestions: plan.openQuestions || [],
  reviewRounds: reviewRound,
  review: {
    verdict: review.verdict,
    summary: review.summary,
    issues: review.issues || [],
    tasksRemaining: review.tasksRemaining,
  },
  next: '请询问用户是否推送到远端；只有用户确认后才能执行 push-workflow。',
};
