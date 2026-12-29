/**
 * 验证 DSH subagent 适配器与 dsh-pharos 阶段通知适配器：
 * 不需要真实 DSH 进程，用假的 ctx.subagents / ctx.emit 检查接口契约。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildWorkflowRunInfo, createPhaseNotifier, PHASE_EVENT } from '../notify.mjs';
import { createSubagentRunner, extractOutputText } from '../runner.mjs';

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
});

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
