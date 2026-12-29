/** 只测试设置槽位注入的数据接口，不挂载 React，也不接触用户的 profile。 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

let client
globalThis.window = { __ModuleLoader__: { load: ({ factory }) => { client = factory(() => ({})) } } }
try {
  await import('../../client.js')
} finally {
  delete globalThis.window
}

function store(initial) {
  const listeners = new Set()
  let snapshot = initial
  return {
    getSnapshot: () => snapshot,
    publish(value) { snapshot = value; listeners.forEach((listener) => listener()) },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
  }
}

function fixture({ models, groups, accept = true } = {}) {
  const writes = []
  const form = store({ status: 'ready', writable: true, revision: 7, value: { models } })
  form.mutate = async (ops, revision) => { writes.push({ ops, revision }); return accept }
  const catalog = store({ value: { providers: {
    feishu: { displayName: 'RDG', models: [
      { id: 'deepseek-flash', reasoningEfforts: { off: null, high: 'strong', xhigh: 'higher', max: 'ultra' } },
      { id: 'plain', reasoningEfforts: false },
    ] },
    other: { models: [{ id: 'deepseek-flash', reasoningEfforts: { low: 'high' } }] },
  } } })
  const catalogState = store({ status: 'ready', value: { groups } })
  const slots = new Map()
  const services = {
    slots: {
      inject: (_slot, register) => register(),
      register(entry) { slots.set(entry.name, entry); return () => slots.delete(entry.name) },
    },
    configForms: { get: (id) => ({ 'llm-pi-ai': catalog, 'dsh-openspec-delivery': form })[id] },
    modelDirectories: groups && { catalogState },
  }
  const dispose = client.apply({ get: (name) => services[name] })
  const { editor } = slots.get('settings.section').inject()
  assert.equal(slots.get('settings.section.icon').id, 'openspec-delivery')
  return { editor, slots, dispose, writes, catalog, catalogState, form }
}

test('从模型设置读取档位键而非 API 值；切换提供方或模型会清空当前档位', () => {
  const { editor } = fixture()
  const { options, change, value } = editor.getSnapshot()
  const route = value.models.developer
  assert.equal(route.reasoningEffort, '')
  assert.deepEqual(options(route).efforts, ['off', 'high', 'xhigh', 'max'])
  const chosen = change(route, 'reasoningEffort', 'max')
  const other = change(chosen, 'provider', 'other')
  assert.deepEqual(other, { provider: 'other', model: 'deepseek-flash', reasoningEffort: '' })
  assert.deepEqual(options(other).efforts, ['low'])
  const plain = change(chosen, 'model', 'plain')
  assert.equal(plain.reasoningEffort, '')
  assert.deepEqual(options(plain).efforts, [])
  assert.equal(route.reasoningEffort, '')
})

test('DSH 目录提供继承档位，变更后不静默覆盖失效的已选值，取消订阅时释放资源', async () => {
  const route = { provider: 'official', model: 'auto', reasoningEffort: 'high' }
  const group = { id: 'official', models: [{ id: 'auto', reasoning: { efforts: [{ id: 'high' }] } }] }
  const { editor, catalogState, writes, dispose, slots } = fixture({ models: { planner: route }, groups: [group] })
  const initial = editor.getSnapshot()
  assert.equal(initial, editor.getSnapshot())
  assert.deepEqual(initial.options(route).efforts, ['high'])
  let calls = 0
  const unsubscribe = editor.subscribe(() => { calls++ })
  catalogState.publish({ status: 'ready', value: { groups: [{ id: 'official', models: [{ id: 'auto' }] }] } })
  const updated = editor.getSnapshot()
  assert.equal(calls, 1)
  assert.equal(updated.value.models.planner.reasoningEffort, 'high')
  assert.ok(updated.options(route).missingEffort)
  await assert.rejects(updated.save(updated.value, 7), /方案阶段.*重新选择推理级别/)
  assert.equal(writes.length, 0)
  unsubscribe()
  catalogState.publish({ status: 'loading', value: null })
  assert.equal(editor.getSnapshot().loading, true)
  assert.equal(editor.getSnapshot().writable, false)
  assert.equal(calls, 1)
  dispose()
  assert.equal(slots.size, 0)
})

test('三阶段独立保存，含显式 off 和恢复默认，一次原子写入且携带初始版本', async () => {
  const base = { provider: 'feishu', model: 'deepseek-flash', reasoningEffort: 'high' }
  const models = { planner: base, developer: base, reviewer: base }
  const { editor, writes } = fixture({ models })
  const { value, change, save, revision } = editor.getSnapshot()
  value.models.planner = change(base, 'reasoningEffort', 'max')
  value.models.developer = change(base, 'reasoningEffort', 'off')
  value.models.reviewer = change(base, 'reasoningEffort', '')
  await save(value, revision)
  assert.equal(writes.length, 1)
  assert.equal(writes[0].revision, 7)
  assert.deepEqual(writes[0].ops.filter((op) => op.path.at(-1) === 'reasoningEffort'), [
    { op: 'set', path: ['models', 'planner', 'reasoningEffort'], value: 'max' },
    { op: 'set', path: ['models', 'developer', 'reasoningEffort'], value: 'off' },
    { op: 'set', path: ['models', 'reviewer', 'reasoningEffort'], value: '' },
  ])
})

test('目录暂不可用时保留已有推理级别，宿主拒绝写入不会误报已保存', async () => {
  const route = { provider: 'custom', model: 'missing', reasoningEffort: 'max' }
  const { editor, writes } = fixture({ models: { reviewer: route }, accept: false })
  const snapshot = editor.getSnapshot()
  assert.ok(snapshot.options(route).missingModel)
  assert.deepEqual(snapshot.value.models.reviewer, route)
  await assert.rejects(snapshot.save(snapshot.value, 7), /未保存/)
  assert.equal(writes[0].ops.find((op) => op.path.join('.') === 'models.reviewer.reasoningEffort').value, 'max')
})
