/**
 * 不调用真实模型，用模拟 spawnAgent 验证插件自有编排引擎的阶段顺序、模型路由、
 * review 返工循环、进度持久化、取消与失败分支。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractJsonObject, parseStageResult, runDelivery } from '../engine.mjs';

function baseRun(overrides = {}) {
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
    models: {
      planner: { provider: 'iflytek', model: 'claude-opus-5-6' },
      developer: { provider: 'feishu', model: 'deepseek-flash' },
      reviewer: { provider: 'feishu', model: 'gpt-6.3-astra' },
    },
    maxReviewRounds: 2,
    linkedNodeModules: ['node_modules'],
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

async function runWith(responses, overrides = {}, hooks = {}) {
  const calls = [];
  const phases = [];
  const progress = [];
  const finalized = [];
  const logs = [];
  const run = baseRun(overrides);
  const deps = {
    run,
    async spawnAgent(request) {
      calls.push(request);
      if (typeof hooks.onSpawn === 'function') {
        const custom = hooks.onSpawn(request);
        if (custom !== undefined) return custom;
      }
      const entry = typeof responses === 'function' ? responses(request) : responses[request.label];
      if (entry === undefined) throw new Error('unexpected stage label ' + request.label);
      if (entry && entry.__throw) throw entry.__throw;
      if (entry && typeof entry === 'object' && entry.__stopReason) {
        return {
          ok: entry.__stopReason === 'completed',
          stopReason: entry.__stopReason,
          text: typeof entry.text === 'string' ? entry.text : JSON.stringify(entry.value ?? {}),
          diagnostic: entry.diagnostic || '',
        };
      }
      return { ok: true, stopReason: 'completed', text: typeof entry === 'string' ? entry : JSON.stringify(entry) };
    },
    notify(title) {
      if (hooks.notifyThrows) throw new Error('notify boom');
      phases.push(title);
    },
    async finalize(args) {
      finalized.push(args);
      if (hooks.finalizeError) throw hooks.finalizeError;
      return hooks.release || releaseOk;
    },
    async onProgress(patch) {
      if (hooks.progressThrows) throw new Error('progress boom');
      progress.push(patch);
    },
    signal: hooks.signal,
    log: (message) => logs.push(message),
  };
  const result = await runDelivery(deps);
  return { result, calls, phases, progress, finalized, logs, run };
}

test('主流程：方案 → 开发 → 独立 review → 确定性提交 → 停在待推送确认', async () => {
  const responses = {
    'openspec-delivery:planner': plannerOk,
    'openspec-delivery:developer': devOk,
    'openspec-delivery:reviewer-1': reviewPass,
  };
  const { result, calls, phases, finalized, progress } = await runWith(responses);

  assert.equal(result.status, 'ready-to-push');
  assert.equal(result.changeId, 'demo-change');
  assert.equal(result.branch, 'feat/demo-change');
  assert.equal(result.commitHash, releaseOk.commitHash);
  assert.equal(result.reviewRounds, 1);
  assert.equal(result.runId, 'demo-change-20261223-160000');
  assert.deepEqual(calls.map((call) => call.label), [
    'openspec-delivery:planner',
    'openspec-delivery:developer',
    'openspec-delivery:reviewer-1',
  ]);
  assert.equal(calls[0].provider, 'iflytek');
  assert.equal(calls[0].model, 'claude-opus-5-6');
  assert.equal(calls[1].provider, 'feishu');
  assert.equal(calls[1].model, 'deepseek-flash');
  assert.equal(calls[2].provider, 'feishu');
  assert.equal(calls[2].model, 'gpt-6.3-astra');
  assert.ok(calls.every((call) => !Object.hasOwn(call, 'reasoningEffort')), '旧状态不覆盖模型默认值');
  assert.match(calls[0].prompt, /<requirement>/);
  assert.equal(calls.every((call) => call.signal === undefined), true, '未提供 signal 时原样传 undefined');
  assert.deepEqual(phases, [
    '① 需求已确认 → 开始编写 OpenSpec 方案',
    '① OpenSpec 方案完成 → 开始编码实现',
    '② 编码实现完成 → 开始独立 Code Review',
    '③ Code Review 通过 → 开始提交代码到 feat/demo-change',
    '④ 已提交 abcdef0123 → 等待你确认是否推送',
  ]);
  assert.equal(phases.some((title) => /正在推送|已推送/.test(title)), false, '主流程不应真正推送');
  assert.deepEqual(finalized, [{ changeId: 'demo-change', commitSubject: 'feat: 增加演示开关' }]);
  assert.equal(result.review.verdict, 'pass');
  assert.equal(result.next.includes('确认'), true);
  assert.equal(progress[0].status, 'running');
  assert.equal(progress[0].stage, 'planning');
  const last = progress[progress.length - 1];
  assert.equal(last.status, 'ready-to-push');
  assert.equal(last.commitHash, releaseOk.commitHash);
  assert.equal(last.reviewRounds, 1);
  assert.equal(typeof last.completedAt, 'string');
});

test('review 首轮失败后退回开发修复，再复审通过', async () => {
  const responses = {
    'openspec-delivery:planner': plannerOk,
    'openspec-delivery:developer': devOk,
    'openspec-delivery:reviewer-1': reviewFail(),
    'openspec-delivery:developer-fix-1': devOk,
    'openspec-delivery:reviewer-2': reviewPass,
  };
  const models = baseRun().models;
  models.planner.reasoningEffort = 'max';
  models.developer.reasoningEffort = 'high';
  models.reviewer.reasoningEffort = 'xhigh';
  const { result, phases, calls, finalized } = await runWith(responses, { models });
  assert.deepEqual(calls.map((call) => call.reasoningEffort), ['max', 'high', 'xhigh', 'high', 'xhigh']);
  assert.equal(result.status, 'ready-to-push');
  assert.equal(result.reviewRounds, 2);
  assert.deepEqual(calls.map((call) => call.label), [
    'openspec-delivery:planner',
    'openspec-delivery:developer',
    'openspec-delivery:reviewer-1',
    'openspec-delivery:developer-fix-1',
    'openspec-delivery:reviewer-2',
  ]);
  assert.equal(calls[3].provider, 'feishu');
  assert.equal(calls[3].model, 'deepseek-flash');
  assert.match(phases[3], /第 1 轮未通过 → 退回修复/);
  assert.match(phases[4], /修复完成 → 开始第 2 轮独立 Code Review/);
  assert.match(calls[3].prompt, /缺少边界场景的测试/);
  assert.match(calls[4].prompt, /上一轮审查结果/);
  assert.equal(finalized.length, 1);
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
  const { result, phases, finalized, progress } = await runWith(responses, { maxReviewRounds: 2 });
  assert.equal(result.status, 'needs-human');
  assert.equal(result.reviewRound, 3);
  assert.deepEqual(result.review.issues.map((issue) => issue.description), ['问题三']);
  assert.equal(finalized.length, 0, '未通过 review 不能调用提交');
  assert.match(phases[phases.length - 1], /连续 3 轮未通过/);
  assert.equal(progress[progress.length - 1].status, 'needs-human');
});

test('maxReviewRounds=0 时首轮 review 失败即停止', async () => {
  const responses = {
    'openspec-delivery:planner': plannerOk,
    'openspec-delivery:developer': devOk,
    'openspec-delivery:reviewer-1': reviewFail(),
  };
  const { result, calls } = await runWith(responses, { maxReviewRounds: 0 });
  assert.equal(result.status, 'needs-human');
  assert.equal(result.reviewRound, 1);
  assert.equal(calls.some((call) => call.label.startsWith('openspec-delivery:developer-fix')), false);
});

test('review 通过但 tasks 未勾选完，也按未通过处理', async () => {
  const responses = {
    'openspec-delivery:planner': plannerOk,
    'openspec-delivery:developer': devOk,
    'openspec-delivery:reviewer-1': { ...reviewPass, verdict: 'pass', tasksRemaining: 2 },
    'openspec-delivery:developer-fix-1': devOk,
    'openspec-delivery:reviewer-2': reviewPass,
  };
  const { result, calls } = await runWith(responses);
  assert.equal(result.status, 'ready-to-push');
  assert.equal(result.reviewRounds, 2);
  assert.match(calls[3].prompt, /仍未勾选 2 项/);
});

test('开发 blocked 或 planner 无有效返回时安全停止', async () => {
  const blocked = await runWith({
    'openspec-delivery:planner': plannerOk,
    'openspec-delivery:developer': {
      status: 'blocked', summary: '缺少依赖', changedFiles: [], tests: [], blockers: ['需要审批'],
    },
  });
  assert.equal(blocked.result.status, 'needs-human');
  assert.equal(blocked.result.stage, 'development');
  assert.deepEqual(blocked.result.blockers, ['需要审批']);
  assert.equal(blocked.finalized.length, 0);
  assert.match(blocked.phases[blocked.phases.length - 1], /编码实现被阻塞/);

  const noPlan = await runWith({ 'openspec-delivery:planner': '这不是 JSON' });
  assert.equal(noPlan.result.status, 'failed');
  assert.equal(noPlan.result.stage, 'planning');
  assert.equal(noPlan.calls.length, 1);
  assert.equal(noPlan.finalized.length, 0);
  assert.match(noPlan.phases[noPlan.phases.length - 1], /方案编写失败/);
  assert.match(noPlan.result.message, /不符合 JSON 协议/);
});

test('丢弃不安全的 commitSubject，回退到安全默认值', async () => {
  const responses = {
    'openspec-delivery:planner': { ...plannerOk, commitSubject: 'feat: 好\n"坏" `x` $y' },
    'openspec-delivery:developer': devOk,
    'openspec-delivery:reviewer-1': reviewPass,
  };
  const { finalized } = await runWith(responses);
  assert.equal(finalized[0].commitSubject, 'feat: 实现 demo-change');
  assert.equal(JSON.stringify(finalized).includes('坏'), false);
});

test('允许子代理文本在 JSON 代码块前后带说明文字', async () => {
  const responses = {
    'openspec-delivery:planner': '方案已写完。\n```json\n' + JSON.stringify(plannerOk, null, 2) + '\n```\n请查收。',
    'openspec-delivery:developer': devOk,
    'openspec-delivery:reviewer-1': reviewPass,
  };
  const { result } = await runWith(responses);
  assert.equal(result.status, 'ready-to-push');
  assert.equal(result.planSummary, plannerOk.summary);
});

test('子代理未正常完成时按 failed 停止并带上诊断', async () => {
  const responses = {
    'openspec-delivery:planner': plannerOk,
    'openspec-delivery:developer': devOk,
    'openspec-delivery:reviewer-1': { __stopReason: 'error', text: '', diagnostic: '模型请求超时' },
  };
  const { result, finalized, phases } = await runWith(responses);
  assert.equal(result.status, 'failed');
  assert.equal(result.stage, 'review');
  assert.match(result.message, /模型请求超时/);
  assert.equal(finalized.length, 0);
  assert.match(phases[phases.length - 1], /Code Review 未返回结果/);
});

test('用户取消（AbortSignal）时返回 cancelled 且不提交', async () => {
  const controller = new AbortController();
  controller.abort();
  const { result, calls, finalized, phases } = await runWith({}, {}, { signal: controller.signal });
  assert.equal(result.status, 'cancelled');
  assert.equal(result.stage, 'planning');
  assert.equal(calls.length, 0);
  assert.equal(finalized.length, 0);
  assert.match(phases[phases.length - 1], /交付运行被中断/);

  const mid = new AbortController();
  const responses = {
    'openspec-delivery:planner': plannerOk,
    'openspec-delivery:developer': devOk,
  };
  const res = await runWith(responses, {}, {
    signal: mid.signal,
    onSpawn(request) {
      if (request.label === 'openspec-delivery:reviewer-1') {
        mid.abort();
        const error = new Error('aborted');
        error.name = 'AbortError';
        throw error;
      }
      return undefined;
    },
  });
  assert.equal(res.result.status, 'cancelled');
  assert.equal(res.result.stage, 'review');
  assert.equal(res.finalized.length, 0);
});

test('finalize 失败时返回 commit-failed 且不抛穿工具调用', async () => {
  const responses = {
    'openspec-delivery:planner': plannerOk,
    'openspec-delivery:developer': devOk,
    'openspec-delivery:reviewer-1': reviewPass,
  };
  const { result, phases } = await runWith(responses, {}, { finalizeError: new Error('UNCHECKED_TASKS：tasks.md 还有 1 个未勾选任务') });
  assert.equal(result.status, 'commit-failed');
  assert.equal(result.stage, 'commit');
  assert.match(result.message, /UNCHECKED_TASKS/);
  assert.match(phases[phases.length - 1], /提交未成功/);
});

test('通知或进度写入抛错不影响交付结果', async () => {
  const responses = {
    'openspec-delivery:planner': plannerOk,
    'openspec-delivery:developer': devOk,
    'openspec-delivery:reviewer-1': reviewPass,
  };
  const { result, logs } = await runWith(responses, {}, { notifyThrows: true, progressThrows: true });
  assert.equal(result.status, 'ready-to-push');
  assert.equal(logs.some((line) => /phase notification failed/.test(line)), true);
  assert.equal(logs.some((line) => /progress persistence failed/.test(line)), true);
});

test('子代理启动抛错时按阶段 failed 返回', async () => {
  const responses = {
    'openspec-delivery:planner': plannerOk,
    'openspec-delivery:developer': { __throw: new Error('MODEL_ROUTE_NOT_ALLOWED：route 不可用') },
  };
  const { result, phases } = await runWith(responses);
  assert.equal(result.status, 'failed');
  assert.equal(result.stage, 'development');
  assert.match(result.message, /route 不可用/);
  assert.match(phases[phases.length - 1], /编码实现失败/);
});

test('缺少必填运行参数或模型路由时直接抛错', async () => {
  const models = baseRun().models;
  models.reviewer.reasoningEffort = { high: 'high' };
  await assert.rejects(() => runWith({}, { models }), /models\.reviewer\.reasoningEffort/);
  await assert.rejects(() => runDelivery({ run: baseRun({ worktreePath: '' }), spawnAgent: async () => ({}), finalize: async () => ({ ok: true }) }), /worktreePath/);
  await assert.rejects(() => runDelivery({
    run: baseRun({ models: { planner: { provider: 'feishu' }, developer: { provider: 'a', model: 'b' }, reviewer: { provider: 'a', model: 'b' } } }),
    spawnAgent: async () => ({}),
    finalize: async () => ({ ok: true }),
  }), /models\.planner/);
  await assert.rejects(() => runDelivery({ run: baseRun({ maxReviewRounds: 9 }), spawnAgent: async () => ({}), finalize: async () => ({ ok: true }) }), /maxReviewRounds/);
});

test('extractJsonObject 与 parseStageResult 的解析和归一化', () => {
  assert.deepEqual(extractJsonObject('说明\n```json\n{"a":1}\n```\n尾部'), { a: 1 });
  assert.deepEqual(extractJsonObject('```\n{"a":1}\n```\n```json\n{"a":2}\n```'), { a: 2 }, '多个代码块时取最后一个');
  assert.deepEqual(extractJsonObject('前缀 {"a":3} 后缀'), { a: 3 });
  assert.equal(extractJsonObject('没有对象'), null);

  assert.equal(parseStageResult('planner', '{"summary":""}').ok, false);
  assert.equal(parseStageResult('planner', 'not json').ok, false);
  const planner = parseStageResult('planner', JSON.stringify({ summary: ' s ', commitSubject: 'feat: x', artifacts: ['a', 3, ''], assumptions: ['x'], openQuestions: [] }));
  assert.equal(planner.ok, true);
  assert.deepEqual(planner.value, { summary: 's', commitSubject: 'feat: x', artifacts: ['a'], assumptions: ['x'], openQuestions: [] });

  assert.equal(parseStageResult('developer', JSON.stringify({ status: 'done' })).ok, false);
  const dev = parseStageResult('developer', JSON.stringify({ status: 'implemented', summary: 'ok', changedFiles: ['a'], tests: [{ command: 'node --test', exitCode: 0, summary: 'pass' }, { command: '' }], blockers: [] }));
  assert.equal(dev.ok, true);
  assert.equal(dev.value.tests.length, 1);

  assert.equal(parseStageResult('reviewer', JSON.stringify({ verdict: 'pass', tasksRemaining: '0' })).ok, false);
  assert.equal(parseStageResult('reviewer', JSON.stringify({ verdict: 'maybe', tasksRemaining: 0 })).ok, false);
  const review = parseStageResult('reviewer', JSON.stringify({
    verdict: 'fail',
    summary: 'x',
    issues: [{ severity: 'CRITICAL', dimension: 'spec', description: 'd' }, { severity: 'weird', description: 'd2' }, { severity: 'high', description: '' }],
    checks: [{ name: 'c', status: 'weird', evidence: 'e' }],
    tasksRemaining: 1,
  }));
  assert.equal(review.ok, true);
  assert.deepEqual(review.value.issues.map((issue) => issue.severity), ['critical', 'low']);
  assert.equal(review.value.issues[1].dimension, 'standards');
  assert.equal(review.value.checks[0].status, 'skipped');
  assert.equal(review.value.tasksRemaining, 1);
});
