/**
 * 验证 DSH subagent 适配器与 dsh-pharos 阶段通知适配器：
 * 不需要真实 DSH 进程，用假的 ctx.subagents / ctx.emit 检查接口契约。
 */
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { test } from 'node:test';
import { buildWorkflowRunInfo, createPhaseNotifier, PHASE_EVENT } from '../notify.mjs';
import { createSubagentRunner, extractOutputText } from '../runner.mjs';
import { classifyFailure } from '../retry.mjs';

function fakeActivation({ output = [{ type: 'text', text: '{"ok":true}' }], stopReason = 'completed', diagnostic, disposeImpl } = {}) {
  const calls = { dispose: 0 };
  return {
    childId: 'child-session-1',
    name: 'agent-1',
    messageId: 'msg-1',
    result: Promise.resolve({ output, stopReason, ...(diagnostic ? { diagnostic } : {}) }),
    async dispose() {
      calls.dispose += 1;
      if (typeof disposeImpl === 'function') return disposeImpl();
      return undefined;
    },
    calls,
  };
}

test('extractOutputText 只拼接文本块并去除空白', () => {
  assert.equal(extractOutputText(undefined), '');
  assert.equal(extractOutputText([{ type: 'reasoning', text: 'ignore' }, { type: 'text', text: ' hello ' }, { type: 'text', text: '' }, { type: 'text', text: 'world' }]), 'hello\nworld');
});

test('runner 用 spawn 后端与阶段 provider/model 启动子代理并返回最终文本', async () => {
  const parent = { id: 'parent-session' };
  const specs = [];
  const activation = fakeActivation({ output: [{ type: 'text', text: '结果文本' }] });
  const ctx = {
    get(name) {
      if (name !== 'subagents') return undefined;
      return {
        getProvider: (name) => (name === 'spawn' ? { name: 'spawn' } : undefined),
        startActivation: async (spec) => { specs.push(spec); return activation; },
      };
    },
  };
  const spawnAgent = createSubagentRunner({ ctx, parent });
  const controller = new AbortController();
  const result = await spawnAgent({
    label: 'openspec-delivery:planner',
    prompt: '请写方案',
    provider: 'feishu',
    model: 'gpt-6.3-astra',
    signal: controller.signal,
  });
  assert.equal(specs.length, 1);
  const spec = specs[0];
  assert.equal(spec.provider, 'spawn');
  assert.equal(spec.label, 'openspec-delivery:planner');
  assert.deepEqual(spec.prompt, [{ type: 'text', text: '请写方案' }]);
  assert.equal(spec.parent, parent);
  assert.deepEqual(spec.agentOptions, { provider: 'feishu', model: 'gpt-6.3-astra', reasoningEffort: undefined });
  assert.equal(spec.delivery, 'caller');
  assert.equal(spec.signal, controller.signal);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  assert.deepEqual(result, { ok: true, stopReason: 'completed', text: '结果文本', diagnostic: '', childId: 'child-session-1', name: 'agent-1' });
  assert.equal(activation.calls.dispose, 1, '结果取得后应释放 activation');
});

test('runner 将非空推理级别原样传给 agentOptions，显式 off 不同于模型默认值', async () => {
  const routes = [];
  const spawnAgent = createSubagentRunner({
    ctx: { subagents: { startActivation: async ({ agentOptions }) => { routes.push(agentOptions); return fakeActivation(); } } },
    parent: { id: 'p' },
  });
  const route = { provider: 'custom', model: 'demo' };
  for (const reasoningEffort of ['max', 'off', '']) {
    await spawnAgent({ ...route, reasoningEffort, label: 'stage', prompt: 'task' });
  }
  const parent = { ...route, reasoningEffort: 'high' };
  assert.deepEqual(routes.map((child) => ({ ...parent, ...child }).reasoningEffort), ['max', 'off', undefined]);
});

test('runner 在子代理异常结束或释放失败时仍返回结构结果', async () => {
  const parent = { id: 'p1' };
  const logs = [];
  const ctx = {
    get: () => ({
      getProvider: () => ({ name: 'custom-backend' }),
      startActivation: async () => fakeActivation({
        output: [{ type: 'text', text: '' }],
        stopReason: 'error',
        diagnostic: '模型超时',
        disposeImpl: () => { throw new Error('dispose failed'); },
      }),
    }),
  };
  const spawnAgent = createSubagentRunner({ ctx, parent, backendName: 'custom-backend', log: (line) => logs.push(line) });
  const result = await spawnAgent({ label: 'l', prompt: 'p', provider: 'a', model: 'b' });
  assert.equal(result.ok, false);
  assert.equal(result.stopReason, 'error');
  assert.equal(result.diagnostic, '模型超时');
  assert.equal(logs.some((line) => /subagent dispose failed/.test(line)), true);
});

test('runner 在缺少 subagents 服务或未知后端时给出明确错误', async () => {
  const parent = { id: 'p1' };
  const noService = createSubagentRunner({ ctx: { get: () => undefined }, parent });
  await assert.rejects(() => noService({ label: 'l', prompt: 'p', provider: 'a', model: 'b' }), /没有提供 subagents 服务/);

  const unknownBackend = createSubagentRunner({
    ctx: { get: () => ({ getProvider: () => undefined, startActivation: async () => { throw new Error('should not start'); } }) },
    parent,
    backendName: 'nope',
  });
  await assert.rejects(() => unknownBackend({ label: 'l', prompt: 'p', provider: 'a', model: 'b' }), /没有名为 "nope" 的 subagent 后端/);

  assert.throws(() => createSubagentRunner({ ctx: {}, parent: undefined }), /缺少调用方 Agent/);
});

test('runner 未传 signal 时自动补一个未取消的 AbortSignal', async () => {
  const specs = [];
  const ctx = {
    get: () => ({
      getProvider: () => ({}),
      startActivation: async (spec) => { specs.push(spec); return fakeActivation(); },
    }),
  };
  const spawnAgent = createSubagentRunner({ ctx, parent: { id: 'p' } });
  await spawnAgent({ label: 'l', prompt: 'p', provider: 'a', model: 'b' });
  assert.equal(typeof specs[0].signal, 'object');
  assert.equal(typeof specs[0].signal.aborted, 'boolean');
  assert.equal(specs[0].signal.aborted, false);
  assert.equal(Object.hasOwn(specs[0], 'cwd'), false);
});

test('重试时传入工作副本 cwd 并新建 activation；只传递安全诊断、不带出失败输出', async () => {
  const specs = [];
  const children = [];
  const logs = [];
  const spawnAgent = createSubagentRunner({
    parent: { id: 'parent' }, log: line => logs.push(line),
    ctx: { subagents: { async startActivation(spec) {
      specs.push(spec);
      const child = fakeActivation(specs.length === 1 ? {
        stopReason: 'error', diagnostic: 'Subagent failure (code: INVALID_REQUEST; HTTP status: 400) secret-body',
        output: [{ type: 'text', text: 'secret-output' }], disposeImpl: () => { throw new Error('secret-dispose'); },
      } : { diagnostic: 'secret-success' });
      child.childId = 'child-' + specs.length;
      children.push(child);
      return child;
    } } },
  });
  const request = { label: 'same-stage', cwd: 'E:\\isolated worktree', prompt: 'task', provider: 'a', model: 'b' };
  const first = await spawnAgent(request);
  const second = await spawnAgent({ ...request, prompt: '接管' });
  assert.deepEqual(specs.map(s => [s.cwd, Object.hasOwn(s, 'childId')]), [[request.cwd, false], [request.cwd, false]]);
  assert.deepEqual(children.map(c => c.calls.dispose), [1, 1]);
  assert.notEqual(first.childId, second.childId);
  assert.equal(first.ok, false);
  assert.equal(first.text, '');
  assert.equal(second.ok, true);
  assert.deepEqual(classifyFailure(first), { code: 'INVALID_REQUEST', httpStatus: 400, compact: true, retryable: true, maxRetries: 1 });
  assert.doesNotMatch(JSON.stringify([first, second, logs]), /secret-/);
});

test('startActivation 和 result 抛错也要脱敏；释放已取得的句柄，保留限流与取消信号', async () => {
  const activation = fakeActivation();
  let calls = 0;
  const spawnAgent = createSubagentRunner({
    parent: { id: 'p' }, ctx: { subagents: { async startActivation() {
      if (calls++ === 0) throw Object.assign(new Error('private-start'), { status: 429, providerRetryAfterMs: 12500 });
      activation.result = Promise.reject(new DOMException('private-result', 'AbortError'));
      return activation;
    } } },
  });
  await assert.rejects(spawnAgent({}), error => {
    assert.doesNotMatch(error.message, /private-/);
    assert.deepEqual(classifyFailure(error), { code: 'RATE_LIMITED', httpStatus: 429, retryable: true, compact: false, retryAfterMs: 12500 });
    return true;
  });
  await assert.rejects(spawnAgent({}), error => error.code === 'ABORTED' && !error.message.includes('private-'));
  assert.equal(activation.calls.dispose, 1);
});

test('completed 但没有最终文本按无结果处理；refusal 和 aborted 不自动重试', async () => {
  for (const [stopReason, code] of [['completed', 'NO_RESULT'], ['aborted', 'ABORTED'], ['refusal', 'REFUSAL']]) {
    const activation = fakeActivation({ stopReason, output: [{ type: 'reasoning', text: 'not a result' }] });
    const spawnAgent = createSubagentRunner({ parent: {}, ctx: { subagents: { startActivation: async () => activation } } });
    const result = await spawnAgent({});
    assert.equal(result.ok, false);
    assert.equal(result.code, code);
    assert.equal(classifyFailure(result).retryable, code === 'NO_RESULT');
    assert.equal(activation.calls.dispose, 1);
  }
});

test('调用前已取消则绝不发布新子代理，也不透传用户的原始 reason', async () => {
  let starts = 0;
  const spawnAgent = createSubagentRunner({
    parent: {}, ctx: { subagents: { async startActivation() { starts++; return fakeActivation(); } } },
  });
  await assert.rejects(spawnAgent({ signal: AbortSignal.abort('secret-reason') }), error => {
    assert.doesNotMatch(error.message, /secret-reason/);
    return error.code === 'ABORTED' && error.name === 'AbortError';
  });
  assert.equal(starts, 0);
});

for (const duringStart of [false, true]) {
  test(`发布${duringStart ? '与返回之间' : '后'}取消：只调用一次 dispose，等待资源释放，失败也不覆盖取消`, { timeout: 3000 }, async () => {
    const controller = new AbortController();
    const published = Promise.withResolvers();
    const disposed = Promise.withResolvers();
    const result = Promise.withResolvers();
    const cleanup = Promise.withResolvers();
    const logs = [];
    const order = [];
    const activation = {
      get result() { published.resolve(); return result.promise; },
      async dispose() {
        order.push('dispose');
        // 发布后仅 dispose 能结算 result；不能等 result 完成后才申请取消。
        result.resolve({ stopReason: 'aborted', output: [] });
        disposed.resolve();
        await cleanup.promise;
        order.push('cleaned');
        if (duringStart) throw new Error('secret-cleanup');
      },
    };
    const spawnAgent = createSubagentRunner({
      parent: {}, log: line => logs.push(line),
      ctx: { subagents: { async startActivation() {
        if (duringStart) controller.abort();
        return activation;
      } } },
    });
    const run = spawnAgent({ signal: controller.signal }).finally(() => order.push('returned'));
    await published.promise;
    if (!duringStart) controller.abort();
    await disposed.promise;
    assert.deepEqual(order, ['dispose']);
    cleanup.resolve();
    await assert.rejects(run, { name: 'AbortError', code: 'ABORTED' });
    assert.deepEqual(order, ['dispose', 'cleaned', 'returned']);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    assert.equal(logs.length, duringStart ? 1 : 0);
    assert.doesNotMatch(logs.join('\n'), /secret-/);
  });
}

test('phase notifier 广播与旧 workflow 相同结构的 workflow/phase 事件', () => {
  const emitted = [];
  const ctx = { emit: (...args) => emitted.push(args) };
  const notify = createPhaseNotifier({ ctx, runId: 'run-1', changeId: 'demo-change' });
  assert.equal(notify('① 需求已确认 → 开始编写 OpenSpec 方案'), true);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0][0], PHASE_EVENT);
  assert.equal(PHASE_EVENT, 'workflow/phase');
  const info = emitted[0][1];
  assert.equal(info.id, 'run-1');
  assert.equal(info.meta.name, 'OpenSpec 交付 · demo-change');
  assert.equal(typeof info.meta.description, 'string');
  assert.equal(emitted[0][2], '① 需求已确认 → 开始编写 OpenSpec 方案');
  assert.deepEqual(buildWorkflowRunInfo({ changeId: 'x' }).id, 'openspec-delivery:x');
});

test('phase notifier 在无 dsh-pharos/无 emit 或 emit 抛错时不抛穿', () => {
  assert.equal(createPhaseNotifier({ ctx: null, changeId: 'c' })('x'), false);
  const logs = [];
  const throwing = createPhaseNotifier({
    ctx: { emit() { throw new Error('boom'); } },
    changeId: 'c',
    log: (line) => logs.push(line),
  });
  assert.equal(throwing('标题'), false);
  assert.equal(logs.some((line) => /phase notification emit failed/.test(line)), true);
});
