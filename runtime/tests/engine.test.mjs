/**
 * 不调用真实模型，用模拟 spawnAgent 验证插件自有编排引擎的阶段顺序、模型路由、
 * review 返工循环、进度持久化、取消与失败分支。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractJsonObject, parseStageResult, recoveryCursor, runDelivery } from '../engine.mjs';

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
  const events = [];
  const progress = [];
  const finalized = [];
  const logs = [];
  const waits = [];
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
    notify(title, event) {
      if (hooks.notifyThrows) throw new Error('notify boom');
      phases.push(title);
      events.push(event);
      return hooks.onNotify?.(event);
    },
    async finalize(args) {
      finalized.push(args);
      if (hooks.finalizeError) throw hooks.finalizeError;
      return hooks.release || releaseOk;
    },
    async onProgress(patch) {
      if (hooks.progressThrows) throw new Error('progress boom');
      progress.push(patch);
      hooks.onProgress?.(patch);
    },
    sleep: async (ms) => { waits.push(ms); hooks.onWait?.(ms); },
    inspect: hooks.inspect,
    backup: hooks.backup,
    tree: hooks.tree,
    modelOverride: hooks.modelOverride,
    signal: hooks.signal,
    log: (message) => logs.push(message),
  };
  const result = await runDelivery(deps);
  return { result, calls, phases, events, progress, finalized, logs, run, waits, engine: progress.at(-1) };
}

test('主流程：方案 → 开发 → 独立 review → 确定性提交 → 停在待推送确认', async () => {
  const responses = {
    'openspec-delivery:planner': plannerOk,
    'openspec-delivery:developer': devOk,
    'openspec-delivery:reviewer-1': reviewPass,
  };
  const { result, calls, phases, events, finalized, progress } = await runWith(responses);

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
    '开始编码实现',
    '② 编码实现完成 → 开始独立 Code Review',
    '开始独立审查（第 1 轮）',
    '③ Code Review 通过 → 开始提交代码到 feat/demo-change',
    '开始提交（第 1 轮）',
    '④ 已提交 abcdef0123 → 等待你确认是否推送',
  ]);
  assert.deepEqual(events, [
    { kind: 'start', stage: 'planning', round: 0 },
    { kind: 'plannerDone', stage: 'planning', round: 0 },
    { kind: 'start', stage: 'development', round: 0 },
    { kind: 'developerDone', stage: 'development', round: 0 },
    { kind: 'start', stage: 'review', round: 1 },
    { kind: 'reviewerDone', stage: 'review', round: 1, verdict: 'pass' },
    { kind: 'start', stage: 'commit', round: 1 },
    { kind: 'deliveryDone', stage: 'commit', round: 1, outcome: 'committed' },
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
  const { result, phases, events, calls, finalized } = await runWith(responses, { models });
  assert.deepEqual(calls.map((call) => call.reasoningEffort), ['max', 'high', 'xhigh', 'high', 'xhigh']);
  assert.deepEqual(calls.map((call) => call.round), [0, 0, 1, 1, 2]);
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
  assert.match(phases[5], /第 1 轮未通过 → 退回修复/);
  assert.match(phases[7], /修复完成 → 开始第 2 轮独立 Code Review/);
  assert.deepEqual(events.slice(5), [
    { kind: 'reviewerDone', stage: 'review', round: 1, verdict: 'fail' },
    { kind: 'start', stage: 'fix', round: 1 },
    { kind: 'developerDone', stage: 'fix', round: 1 },
    { kind: 'start', stage: 'review', round: 2 },
    { kind: 'reviewerDone', stage: 'review', round: 2, verdict: 'pass' },
    { kind: 'start', stage: 'commit', round: 2 },
    { kind: 'deliveryDone', stage: 'commit', round: 2, outcome: 'committed' },
  ]);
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
  const { result, phases, events, finalized, progress } = await runWith(responses, { maxReviewRounds: 2 });
  assert.equal(result.status, 'needs-human');
  assert.equal(result.reviewRound, 3);
  assert.deepEqual(result.review.issues.map((issue) => issue.description), ['问题三']);
  assert.equal(finalized.length, 0, '未通过 review 不能调用提交');
  assert.match(phases[phases.length - 1], /连续 3 轮未通过/);
  assert.deepEqual(events.filter(event => event.round === 3), [
    { kind: 'start', stage: 'review', round: 3 },
    { kind: 'paused', stage: 'review', round: 3, reason: 'rounds' },
  ]);
  assert.equal(progress[progress.length - 1].status, 'needs-human');
});

test('未配置返工上限时允许 3 次返工，第 4 轮审查仍未通过即停止', async () => {
  const { calls, result, finalized } = await runWith(req => req.stage === 'review' ? reviewFail() : normal[req.stage]);
  assert.deepEqual(calls.filter(req => req.stage === 'fix').map(req => req.round), [1, 2, 3]);
  assert.equal(result.reviewRound, 4);
  assert.equal(result.status, 'needs-human');
  assert.equal(finalized.length, 0);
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
  const { result, calls, events } = await runWith(responses);
  assert.equal(result.status, 'ready-to-push');
  assert.equal(result.reviewRounds, 2);
  assert.match(calls[3].prompt, /仍未勾选 2 项/);
  assert.equal(events.find(event => event.kind === 'reviewerDone').verdict, 'fail');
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
  assert.deepEqual(blocked.events.filter(event => event.stage === 'development'), [
    { kind: 'start', stage: 'development', round: 0 },
    { kind: 'paused', stage: 'development', round: 0, reason: 'blocked' },
  ]);

  const noPlan = await runWith({ 'openspec-delivery:planner': '这不是 JSON' });
  assert.equal(noPlan.result.status, 'paused');
  assert.equal(noPlan.result.stage, 'planning');
  assert.equal(noPlan.calls.length, 2);
  assert.equal(noPlan.finalized.length, 0);
  assert.match(noPlan.phases.at(-1), /方案编写已暂停/);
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

test('子代理超时后只重试本轮审查，耗尽预算暂停并带上诊断', async () => {
  const responses = {
    'openspec-delivery:planner': plannerOk,
    'openspec-delivery:developer': devOk,
    'openspec-delivery:reviewer-1': { __stopReason: 'error', text: '', diagnostic: '模型请求超时' },
  };
  const { result, finalized, phases, events, waits, calls } = await runWith(responses);
  assert.equal(result.status, 'paused');
  assert.deepEqual(waits, [10000, 20000, 40000]);
  assert.deepEqual(calls.map(c => c.stage), ['planning', 'development', 'review', 'review', 'review', 'review']);
  assert.equal(result.stage, 'review');
  assert.match(result.message, /模型请求超时/);
  assert.equal(finalized.length, 0);
  assert.match(phases.at(-1), /独立审查已暂停/);
  assert.deepEqual(events.filter(event => event.stage === 'review'), [
    { kind: 'start', stage: 'review', round: 1 },
    { kind: 'retry', stage: 'review', round: 1, retryCount: 1, limit: 3, delaySeconds: 10 },
    { kind: 'retry', stage: 'review', round: 1, retryCount: 2, limit: 3, delaySeconds: 20 },
    { kind: 'retry', stage: 'review', round: 1, retryCount: 3, limit: 3, delaySeconds: 40 },
    { kind: 'failure', stage: 'review', round: 1 },
  ]);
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
  const { result, phases, events } = await runWith(responses, {}, { finalizeError: new Error('UNCHECKED_TASKS：tasks.md 还有 1 个未勾选任务') });
  assert.equal(result.status, 'commit-failed');
  assert.equal(result.stage, 'commit');
  assert.match(result.message, /UNCHECKED_TASKS/);
  assert.match(phases[phases.length - 1], /提交未成功/);
  assert.deepEqual(events.filter(event => event.stage === 'commit'), [
    { kind: 'start', stage: 'commit', round: 1 },
    { kind: 'failure', stage: 'commit', round: 1 },
  ]);
});

test('通知可降级；任一关键断点写入失败必须停止', async () => {
  const responses = {
    'openspec-delivery:planner': plannerOk,
    'openspec-delivery:developer': devOk,
    'openspec-delivery:reviewer-1': reviewPass,
  };
  const { result, logs } = await runWith(responses, {}, { notifyThrows: true });
  assert.equal(result.status, 'ready-to-push');
  assert.equal(logs.some((line) => /phase notification failed/.test(line)), true);
  const asyncFailure = await runWith(responses, {}, { async onNotify() { throw new Error('private-notify-error'); } });
  assert.equal(asyncFailure.result.status, 'ready-to-push');
  assert.ok(asyncFailure.logs.length > 0);
  assert.doesNotMatch(JSON.stringify(asyncFailure.logs), /private-notify-error/);
  await assert.rejects(runWith(responses, {}, { progressThrows: true }), /CHECKPOINT_WRITE_FAILED/);
  const seen = [];
  const events = [];
  await assert.rejects(runWith(responses, {}, {
    onProgress(p) { if (p.stage === 'development') throw new Error('No space'); },
    onSpawn(request) { seen.push(request.stage); },
    onNotify(event) { events.push(event); },
  }), /CHECKPOINT_WRITE_FAILED/);
  assert.deepEqual(seen, ['planning']);
  assert.deepEqual(events, [
    { kind: 'start', stage: 'planning', round: 0 },
    { kind: 'failure', stage: 'planning', round: 0 },
  ]);
});

test('子代理模型配置错误直接暂停，不泄漏诊断中的原始请求', async () => {
  const responses = {
    'openspec-delivery:planner': plannerOk,
    'openspec-delivery:developer': { __throw: new Error('MODEL_ROUTE_NOT_ALLOWED：route 不可用. private-payload') },
  };
  const { result, phases, waits, engine, events } = await runWith(responses);
  assert.equal(result.status, 'paused');
  assert.equal(result.stage, 'development');
  assert.equal(waits.length, 0);
  assert.doesNotMatch(JSON.stringify(engine), /private-payload/);
  assert.deepEqual(events.at(-1), { kind: 'failure', stage: 'development', round: 0 });
  assert.doesNotMatch(JSON.stringify(events), /private-payload/);
  assert.match(phases.at(-1), /编码实现已暂停/);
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
  assert.equal(parseStageResult('reviewer', JSON.stringify({ ...reviewPass, issues: [{ severity: 'high' }] })).ok, false);
  const valid = '```json\n' + JSON.stringify(reviewPass) + '\n```';
  assert.equal(parseStageResult('reviewer', valid + '\n```json\n{"verdict":"fail"').ok, false);
  assert.equal(parseStageResult('reviewer', valid + '\n```json\nnot json\n```').ok, false);
  assert.equal(parseStageResult('reviewer', JSON.stringify({ ...reviewPass, checks: [{ name: 'unit', status: 'failed' }] })).ok, false);
});

const invalidRequest = { __stopReason: 'error', diagnostic: 'Subagent failure (code: INVALID_REQUEST; HTTP status: 400)' };
const normal = { planning: plannerOk, development: devOk, review: reviewPass, fix: devOk };

test('退避期间 Host 退出，恢复需遵守剩余等待时间和已经消耗的重试次数', async () => {
  const response = { __stopReason: 'error', diagnostic: 'HTTP 429 Retry-After: 30' };
  const initial = await runWith(() => response, { retry: { maxRetries: 1 } });
  const engine = initial.progress.find(p => p.nextRetryAt);
  assert.equal(engine.retryCount, 1);
  const resumed = await runWith(() => response, { engine, retry: { maxRetries: 1 } });
  assert.equal(resumed.waits.length, 1);
  assert.ok(resumed.waits[0] > 0 && resumed.waits[0] <= 30000);
  assert.equal(resumed.calls.length, 1);
  assert.equal(resumed.result.status, 'paused');
  assert.deepEqual(resumed.events, [
    { kind: 'start', stage: 'planning', round: 0 },
    { kind: 'retry', stage: 'planning', round: 0, retryCount: 1, limit: 1, delaySeconds: Math.ceil(resumed.waits[0] / 1000), httpStatus: 429 },
    { kind: 'failure', stage: 'planning', round: 0, httpStatus: 429 },
  ]);
});

test('接管时只在尝试断点保存后报告任务计数，不复制原始工作现场', async () => {
  const engine = { status: 'paused', stage: 'development', reviewRound: 0, planSummary: '已有方案' };
  const inspect = () => ({ tasks: { checked: 3, unchecked: 2, details: 'private-task' }, changes: ['private-file'] });
  const respond = () => ({ status: 'blocked', summary: 'private-blocker' });
  const resumed = await runWith(respond, { engine }, { inspect });
  assert.deepEqual(resumed.events, [
    { kind: 'start', stage: 'development', round: 0 },
    { kind: 'progress', stage: 'development', round: 0, checked: 3, total: 5 },
    { kind: 'paused', stage: 'development', round: 0, reason: 'blocked' },
  ]);
  const events = [];
  await assert.rejects(runWith(respond, { engine }, {
    inspect,
    onProgress(p) { if (p.checkpoints.development) throw new Error('No space'); },
    onNotify(event) { events.push(event); },
  }), /CHECKPOINT_WRITE_FAILED/);
  assert.deepEqual(events, [
    { kind: 'start', stage: 'development', round: 0 },
    { kind: 'failure', stage: 'development', round: 0 },
  ]);
});

test('额外备份失败只保留 backupWarning；技术失败不再发第二个错误或暂停', async () => {
  const failed = await runWith(req => req.stage === 'development'
    ? { __stopReason: 'error', diagnostic: 'HTTP 401 private-request', text: 'private-response' } : normal[req.stage],
  { retry: { backupOnInterrupt: true } }, { backup() { throw new Error('private-backup'); } });
  assert.equal(failed.result.status, 'paused');
  assert.equal(failed.result.lastError.httpStatus, 401);
  assert.equal(failed.result.backup, null);
  assert.equal(failed.result.backupWarning, '无法另存补丁；请保留原工作副本。');
  assert.equal(failed.engine.backupWarning, failed.result.backupWarning);
  assert.deepEqual(failed.events.filter(event => event.stage === 'development'), [
    { kind: 'start', stage: 'development', round: 0 },
    { kind: 'failure', stage: 'development', round: 0, httpStatus: 401 },
  ]);
  assert.doesNotMatch(JSON.stringify(failed.events), /private-/);
});

test('关键状态写入失败仅发 failure，不误报重试、暂停或交付完成', async () => {
  const cases = [
    { respond: () => invalidRequest, fail: p => p.nextRetryAt, stage: 'planning', round: 0 },
    { respond: () => invalidRequest, fail: p => p.status === 'paused', stage: 'planning', round: 0 },
    { respond: req => normal[req.stage], fail: p => p.status === 'ready-to-push', stage: 'commit', round: 1 },
  ];
  for (const { respond, fail, stage, round } of cases) {
    const events = [];
    await assert.rejects(runWith(respond, {}, {
      onProgress(p) { if (fail(p)) throw new Error('No space'); },
      onNotify(event) { events.push(event); if (event.kind === 'failure') throw new Error('notify failed'); },
    }), { code: 'CHECKPOINT_WRITE_FAILED' });
    assert.deepEqual(events.filter(event => ['failure', 'paused', 'deliveryDone'].includes(event.kind)), [
      { kind: 'failure', stage, round },
    ]);
    if (fail({ nextRetryAt: 'pending' })) assert.equal(events.some(event => event.kind === 'retry'), false);
  }
});

test('方案门禁暂停只报告 guard，未被引擎处理的现场检查异常仍向调用方抛出', async () => {
  const guarded = await runWith(() => plannerOk, {}, {
    inspect({ artifacts }) { if (artifacts) throw new Error('private-path'); },
  });
  assert.deepEqual(guarded.events, [
    { kind: 'start', stage: 'planning', round: 0 },
    { kind: 'paused', stage: 'planning', round: 0, reason: 'guard' },
  ]);
  await assert.rejects(runWith({}, {}, { inspect() { throw new Error('CORE_INSPECT_FAILED'); } }), /CORE_INSPECT_FAILED/);
});

test('最后一轮未通过或返工被阻塞，人工处理后的复核必须拿到最新证据', async () => {
  const respond = req => req.stage === 'review' ? reviewFail(req.label.endsWith('-1') ? '初次意见' : '最后一次意见') : normal[req.stage];
  const exhausted = await runWith(respond, { maxReviewRounds: 1 });
  const reviewAgain = await runWith(() => reviewPass, { engine: exhausted.engine, maxReviewRounds: 1 });
  assert.match(reviewAgain.calls[0].prompt, /最后一次意见/);
  assert.equal(reviewAgain.result.reviewRounds, 2);
  const blocked = await runWith(req => req.stage === 'fix'
    ? { status: 'blocked', blockers: ['本轮缺少依赖'], tests: [{ command: 'npm run check-fix', exitCode: 1 }] } : respond(req));
  const fixAgain = await runWith(req => normal[req.stage], { engine: blocked.engine });
  assert.match(fixAgain.calls[0].prompt, /本轮缺少依赖/);
  assert.match(fixAgain.calls[0].prompt, /npm run check-fix/);
});

for (const point of ['planner', 'developer', 'reviewer-1', 'developer-fix-1', 'reviewer-2']) {
  test(`恢复 ${point}：400 最多一次，重启后从原阶段继续且只提交一次`, async () => {
    const needsFix = point.includes('fix') || point === 'reviewer-2';
    const deliver = ({ label, stage }) => needsFix && label.endsWith(':reviewer-1') ? reviewFail('缺少唯一性校验') : normal[stage];
    const failed = await runWith(req => req.label.endsWith(':' + point) ? invalidRequest : deliver(req));
    assert.deepEqual(failed.waits, [10000]);
    assert.equal(failed.result.status, 'paused');
    assert.equal(failed.result.lastError.httpStatus, 400);
    assert.equal(failed.finalized.length, 0);
    assert.equal(failed.calls.at(-2).label, failed.calls.at(-1).label);
    const { stage, round } = failed.calls.at(-1);
    assert.deepEqual(failed.events.slice(-2), [
      { kind: 'retry', stage, round, retryCount: 1, limit: 1, delaySeconds: 10, httpStatus: 400 },
      { kind: 'failure', stage, round, httpStatus: 400 },
    ]);
    const engine = JSON.parse(JSON.stringify(failed.engine));
    const resumed = await runWith(deliver, { engine }, { modelOverride: { provider: 'alternative', model: 'test', reasoningEffort: 'max' } });
    assert.equal(resumed.calls[0].label, `openspec-delivery:${point}`);
    assert.deepEqual(resumed.events[0], { kind: 'start', stage, round });
    assert.equal(resumed.events.filter(event => event.kind === 'start' && event.stage === stage && event.round === round).length, 1);
    assert.equal(resumed.calls[0].provider, 'alternative');
    assert.ok(resumed.calls.slice(1).every(call => call.provider !== 'alternative'));
    if (needsFix) assert.match(resumed.calls[0].prompt, /缺少唯一性校验/);
    assert.equal(resumed.result.reviewRounds, needsFix ? 2 : 1);
    assert.equal(resumed.result.status, 'ready-to-push');
    assert.equal(resumed.finalized.length, 1);
    assert.equal(resumed.result.commitSubject, plannerOk.commitSubject);
    assert.ok(Object.values(resumed.engine.checkpoints).some(e => e.attempts === 3));
    assert.equal(resumed.engine.checkpoints.commit.attempts, 1);
  });
}

test('每阶段/每轮技术预算独立，单次异常不增加业务返工次数', async () => {
  const seen = new Set();
  const delivered = await runWith(req => {
    if (!seen.has(req.label)) { seen.add(req.label); return invalidRequest; }
    return req.label.endsWith('reviewer-1') ? reviewFail() : normal[req.stage];
  }, { maxReviewRounds: 1 });
  assert.equal(delivered.result.status, 'ready-to-push');
  assert.equal(delivered.calls.length, 10);
  assert.equal(delivered.waits.length, 5);
  assert.equal(delivered.result.reviewRounds, 2);
  assert.equal(delivered.finalized.length, 1);
});

test('退避期间用户取消不再启动子代理，关闭自动重试仍保留断点', async () => {
  const controller = new AbortController();
  const failDev = req => req.stage === 'development' ? invalidRequest : normal[req.stage];
  const stopped = await runWith(failDev, {}, { signal: controller.signal, onWait() { controller.abort(); } });
  assert.equal(stopped.result.status, 'cancelled');
  assert.equal(stopped.calls.length, 2);
  assert.equal(stopped.result.resume.stage, 'development');
  assert.deepEqual(stopped.events.slice(-2), [
    { kind: 'retry', stage: 'development', round: 0, retryCount: 1, limit: 1, delaySeconds: 10, httpStatus: 400 },
    { kind: 'paused', stage: 'development', round: 0, reason: 'cancelled' },
  ]);
  const off = await runWith(failDev, { retry: { enabled: false } });
  assert.deepEqual(off.waits, []);
  assert.equal(off.result.resume.stage, 'development');
  assert.deepEqual(off.events.at(-1), { kind: 'failure', stage: 'development', round: 0, httpStatus: 400 });
  const aborted = await runWith(() => ({ __stopReason: 'aborted' }));
  assert.equal(aborted.result.status, 'cancelled');
  assert.equal(aborted.calls.length, 1);
});

test('提交失败只重试提交；已审树变化时必须重审；审查中发生变化则不提交', async () => {
  const respond = req => normal[req.stage];
  const failed = await runWith(respond, {}, { tree: () => 'tree-a', finalizeError: new Error('Git failed') });
  const same = await runWith(respond, { engine: failed.engine }, { tree: () => 'tree-a' });
  assert.equal(same.calls.length, 0);
  assert.equal(same.result.status, 'ready-to-push');
  assert.deepEqual(same.events, [
    { kind: 'start', stage: 'commit', round: 1 },
    { kind: 'deliveryDone', stage: 'commit', round: 1, outcome: 'committed' },
  ]);
  const changed = await runWith(respond, { engine: failed.engine }, { tree: () => 'tree-b' });
  assert.deepEqual(changed.calls.map(c => c.stage), ['review']);
  assert.equal(changed.engine.reviewTree, 'tree-b');
  let tree = 0;
  const mismatch = await runWith(respond, {}, { tree: () => `tree-${++tree}` });
  assert.equal(mismatch.result.status, 'paused');
  assert.equal(mismatch.engine.reviewPassed, false);
  assert.equal(mismatch.finalized.length, 0);
  assert.deepEqual(mismatch.events.at(-1), { kind: 'paused', stage: 'review', round: 1, reason: 'guard' });
});

test('0.6 已有阶段仅在有完成证据时恢复；不接受凭空跳到审查/返工', async () => {
  const legacy = { status: 'failed', stage: 'review', reviewRound: 1, planSummary: '已有方案', lastDeveloper: devOk };
  const result = await runWith(() => reviewPass, { engine: legacy });
  assert.deepEqual(result.calls.map(c => c.stage), ['review']);
  for (const patch of [{ planSummary: null }, { lastDeveloper: null }, { stage: 'fix' }, { reviewRound: 7 }, { stage: 'other' }]) {
    assert.throws(() => recoveryCursor(baseRun({ engine: { ...legacy, ...patch } })), /CHECKPOINT_INVALID/);
  }
  const unchecked = await runWith(req => normal[req.stage], { maxReviewRounds: 0 }, { inspect: () => ({ tasks: { checked: 2, unchecked: 1 } }) });
  assert.equal(unchecked.result.status, 'needs-human');
  assert.equal(unchecked.finalized.length, 0);
});
