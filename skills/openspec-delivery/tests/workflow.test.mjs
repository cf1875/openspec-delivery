/**
 * 不调用真实模型，用模拟 agent 验证 workflow 的编排、返工与阶段顺序。
 * workflow 脚本在本机由 AsyncFunction 承载，模拟 DSH workflow 工具提供的全局钩子。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SKILL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

function baseArgs(overrides = {}) {
  return {
    runId: 'demo-change-20261223-160000',
    changeId: 'demo-change',
    requirement: '给演示应用增加一个开关。',
    today: '2026-12-23',
    repoRoot: 'C:\\repo\\demo',
    worktreePath: 'C:\\dsh\\worktrees\\demo\\demo-change',
    branch: 'feat/demo-change',
    baseBranch: 'main',
    baseSha: '0123456789abcdef0123456789abcdef01234567',
    remote: 'origin',
    cliPath: 'C:\\dsh\\skills\\openspec-delivery\\cli.mjs',
    skillDir: 'C:\\dsh\\skills\\openspec-delivery',
    models: {
      planner: { provider: 'iflytek', model: 'claude-opus-5-6' },
      developer: { provider: 'feishu', model: 'deepseek-flash' },
      reviewer: { provider: 'feishu', model: 'gpt-6.3-astra' },
    },
    maxReviewRounds: 2,
    ...overrides,
  };
}

const plannerOk = {
  summary: '增加演示开关。',
  commitSubject: 'feat: 增加演示开关',
  artifacts: ['openspec/changes/demo-change/proposal.md'],
  assumptions: [],
  openQuestions: [],
};

const devOk = {
  status: 'implemented',
  summary: '实现开关与测试。',
  changedFiles: ['src/demo.js'],
  tests: [{ command: 'node --test tests/demo.test.js', exitCode: 0, summary: '1 passed' }],
  blockers: [],
};

const reviewPass = {
  verdict: 'pass',
  summary: '实现符合规格，验证通过。',
  issues: [],
  checks: [{ name: 'node --test tests/demo.test.js', status: 'passed', evidence: 'exit 0 · 1 passed' }],
  tasksRemaining: 0,
};

function reviewFail(description = '缺少边界场景的测试。') {
  return {
    verdict: 'fail',
    summary: '发现阻塞问题。',
    issues: [{ severity: 'high', dimension: 'verification', file: 'tests/demo.test.js', description, suggestion: '补充断言。' }],
    checks: [{ name: 'node --test tests/demo.test.js', status: 'failed', evidence: '缺少断言' }],
    tasksRemaining: 0,
  };
}

const releaseOk = {
  ok: true,
  commitHash: 'abcdef0123456789abcdef0123456789abcdef01',
  commitSubject: 'feat: 增加演示开关',
  filesChanged: ['src/demo.js', 'openspec/changes/demo-change/proposal.md'],
};

async function runScript(scriptFile, args, respond) {
  const source = readFileSync(path.join(SKILL_DIR, scriptFile), 'utf8');
  const phases = [];
  const calls = [];
  const logs = [];
  const fn = new AsyncFunction('args', 'agent', 'parallel', 'pipeline', 'phase', 'log', source);
  const agent = async (prompt, options = {}) => {
    calls.push({ prompt, options });
    return await respond(options.label, prompt, calls.length);
  };
  const runner = async () => {};
  const result = await fn(args, agent, runner, runner, (title) => phases.push(title), (message) => logs.push(message));
  return { result, phases, calls, logs };
}

test('主流程：方案 → 开发 → 独立 review → 提交 → 停在待推送确认', async () => {
  const responses = {
    'openspec-delivery:planner': plannerOk,
    'openspec-delivery:developer': devOk,
    'openspec-delivery:reviewer-1': reviewPass,
    'openspec-delivery:release': releaseOk,
  };
  const { result, phases, calls } = await runScript('workflow.js', baseArgs(), (label) => responses[label]);

  assert.equal(result.status, 'ready-to-push');
  assert.equal(result.changeId, 'demo-change');
  assert.equal(result.branch, 'feat/demo-change');
  assert.equal(result.commitHash, releaseOk.commitHash);
  assert.equal(result.reviewRounds, 1);
  assert.deepEqual(calls.map((call) => call.options.label), [
    'openspec-delivery:planner',
    'openspec-delivery:developer',
    'openspec-delivery:reviewer-1',
    'openspec-delivery:release',
  ]);
  assert.equal(calls[0].options.provider, 'iflytek');
  assert.equal(calls[0].options.model, 'claude-opus-5-6');
  assert.equal(calls[1].options.provider, 'feishu');
  assert.equal(calls[1].options.model, 'deepseek-flash');
  assert.equal(calls[2].options.provider, 'feishu');
  assert.equal(calls[2].options.model, 'gpt-6.3-astra');
  assert.match(phases[0], /开始编写 OpenSpec 方案/);
  assert.match(phases[1], /方案完成 → 开始编码实现/);
  assert.match(phases[2], /编码实现完成 → 开始独立 Code Review/);
  assert.match(phases[3], /Code Review 通过 → 开始提交代码/);
  assert.match(phases[4], /已提交 .* → 等待你确认是否推送/);
  assert.equal(phases.some((title) => /推送/.test(title) && !/等待你确认是否推送/.test(title)), false, '主流程不应真正推送');
  assert.match(calls[3].prompt, /finalize --change "demo-change"/);
  assert.match(calls[3].prompt, /feat: 增加演示开关/);
  assert.equal(result.review.verdict, 'pass');
  assert.equal(result.next.includes('确认'), true);
});

test('review 首轮失败后退回开发修复，再复审通过', async () => {
  const responses = {
    'openspec-delivery:planner': plannerOk,
    'openspec-delivery:developer': devOk,
    'openspec-delivery:reviewer-1': reviewFail(),
    'openspec-delivery:developer-fix-1': devOk,
    'openspec-delivery:reviewer-2': reviewPass,
    'openspec-delivery:release': releaseOk,
  };
  const { result, phases, calls } = await runScript('workflow.js', baseArgs(), (label) => responses[label]);
  assert.equal(result.status, 'ready-to-push');
  assert.equal(result.reviewRounds, 2);
  assert.deepEqual(calls.map((call) => call.options.label), [
    'openspec-delivery:planner',
    'openspec-delivery:developer',
    'openspec-delivery:reviewer-1',
    'openspec-delivery:developer-fix-1',
    'openspec-delivery:reviewer-2',
    'openspec-delivery:release',
  ]);
  assert.match(phases[3], /第 1 轮未通过 → 退回修复/);
  assert.match(phases[4], /修复完成 → 开始第 2 轮独立 Code Review/);
  assert.match(calls[3].prompt, /缺少边界场景的测试/);
  assert.match(calls[4].prompt, /上一轮审查结果/);
});

test('返工达到上限：给出 needs-human，不提交也不推送', async () => {
  const responses = {
    'openspec-delivery:planner': plannerOk,
    'openspec-delivery:developer': devOk,
    'openspec-delivery:reviewer-1': reviewFail('问题一'),
    'openspec-delivery:developer-fix-1': devOk,
    'openspec-delivery:reviewer-2': reviewFail('问题二'),
    'openspec-delivery:developer-fix-2': devOk,
    'openspec-delivery:reviewer-3': reviewFail('问题三'),
  };
  const { result, phases, calls } = await runScript('workflow.js', baseArgs({ maxReviewRounds: 2 }), (label) => responses[label]);
  assert.equal(result.status, 'needs-human');
  assert.equal(result.reviewRound, 3);
  assert.deepEqual(result.review.issues.map((issue) => issue.description), ['问题三']);
  assert.equal(calls.some((call) => call.options.label === 'openspec-delivery:release'), false, '未通过 review 不能调用提交');
  assert.match(phases[phases.length - 1], /连续 3 轮未通过/);
});

test('review 通过但 tasks 未勾选完，也按未通过处理', async () => {
  const responses = {
    'openspec-delivery:planner': plannerOk,
    'openspec-delivery:developer': devOk,
    'openspec-delivery:reviewer-1': { ...reviewPass, verdict: 'pass', tasksRemaining: 2 },
    'openspec-delivery:developer-fix-1': devOk,
    'openspec-delivery:reviewer-2': reviewPass,
    'openspec-delivery:release': releaseOk,
  };
  const { result, calls } = await runScript('workflow.js', baseArgs(), (label) => responses[label]);
  assert.equal(result.status, 'ready-to-push');
  assert.equal(result.reviewRounds, 2);
  assert.match(calls[3].prompt, /仍未勾选 2 项/);
});

test('开发 blocked 或 planner 无返回时安全停止', async () => {
  const blocked = await runScript('workflow.js', baseArgs(), (label) => {
    if (label === 'openspec-delivery:planner') return plannerOk;
    if (label === 'openspec-delivery:developer') {
      return { status: 'blocked', summary: '缺少依赖', changedFiles: [], tests: [], blockers: ['需要审批'] };
    }
    throw new Error('不应继续到 review');
  });
  assert.equal(blocked.result.status, 'needs-human');
  assert.equal(blocked.result.stage, 'development');
  assert.deepEqual(blocked.result.blockers, ['需要审批']);

  const noPlan = await runScript('workflow.js', baseArgs(), () => null);
  assert.equal(noPlan.result.status, 'failed');
  assert.equal(noPlan.result.stage, 'planning');
  assert.equal(noPlan.calls.length, 1);
  assert.match(noPlan.phases[noPlan.phases.length - 1], /方案编写失败/);
});

test('丢弃不安全的 commitSubject，回退到安全默认值', async () => {
  const responses = {
    'openspec-delivery:planner': { ...plannerOk, commitSubject: 'feat: 好\n"坏" `x` $y' },
    'openspec-delivery:developer': devOk,
    'openspec-delivery:reviewer-1': reviewPass,
    'openspec-delivery:release': releaseOk,
  };
  const { calls } = await runScript('workflow.js', baseArgs(), (label) => responses[label]);
  const releasePrompt = calls[calls.length - 1].prompt;
  assert.match(releasePrompt, /--commit-subject "feat: 实现 demo-change"/);
  assert.equal(releasePrompt.includes('坏'), false);
});

test('workflow schema 遵守 DSH 支持的 JSON Schema 子集（enum 必须带 type）', () => {
  for (const file of ['workflow.js', 'push-workflow.js']) {
    const source = readFileSync(path.join(SKILL_DIR, file), 'utf8');
    // 这是真实 E2E 踩过的坑：`{ enum: [...] }` 没有 type 会被 workflow 引擎拒绝。
    assert.equal(/\{\s*enum\s*:/.test(source), false, `${file} 中存在缺少 type 的 enum schema`);
  }
  const main = readFileSync(path.join(SKILL_DIR, 'workflow.js'), 'utf8');
  assert.match(main, /新增行为用 feat/);
});

test('push workflow：成功、失败与阶段标题', async () => {
  const pushArgs = {
    action: 'push',
    changeId: 'demo-change',
    branch: 'feat/demo-change',
    commitHash: releaseOk.commitHash,
    worktreePath: 'C:\\dsh\\worktrees\\demo\\demo-change',
    cliPath: 'C:\\dsh\\skills\\openspec-delivery\\cli.mjs',
    operator: { provider: 'feishu', model: 'deepseek-flash' },
  };
  const ok = await runScript('push-workflow.js', pushArgs, () => ({ ok: true, branch: 'feat/demo-change', commitHash: releaseOk.commitHash }));
  assert.equal(ok.result.status, 'pushed');
  assert.equal(ok.calls.length, 1);
  assert.match(ok.calls[0].prompt, /push --change "demo-change" --confirmed/);
  assert.match(ok.phases[0], /正在推送分支/);
  assert.match(ok.phases[1], /已推送 → OpenSpec 交付全部完成/);

  const failed = await runScript('push-workflow.js', pushArgs, () => ({ ok: false, message: '远端拒绝' }));
  assert.equal(failed.result.status, 'push-failed');
  assert.equal(failed.result.message, '远端拒绝');
  assert.match(failed.phases[1], /推送未成功/);
});
