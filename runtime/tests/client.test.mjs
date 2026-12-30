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

function fixture({ models, groups, config = {}, locale, accept = true } = {}) {
  const writes = []
  const form = store({ status: 'ready', writable: true, revision: 7, value: { models, ...config } })
  form.mutate = async (ops, revision) => {
    writes.push({ ops, revision })
    const before = form.getSnapshot()
    if (!accept || revision !== before.revision) return false
    // 只向内存中的配置镜像发布宿主接受的叶子操作，验证下一次读取而不改真实 profile。
    const value = structuredClone(before.value)
    for (const op of ops) {
      assert.equal(op.op, 'set')
      const parent = op.path.slice(0, -1).reduce((node, key) => node[key] ??= {}, value)
      parent[op.path.at(-1)] = op.value
    }
    form.publish({ ...before, value, revision: revision + 1 })
    return true
  }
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
    locale,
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
  const draft = { ...snapshot.value, retry: { ...snapshot.value.retry, enabled: false } }
  await assert.rejects(snapshot.save(draft, 7), /未保存.*放弃修改/)
  assert.deepEqual(writes[0].ops, [{ op: 'set', path: ['retry', 'enabled'], value: false }])
  assert.equal(editor.getSnapshot().value.models.reviewer.reasoningEffort, 'max')
  assert.equal(editor.getSnapshot().value.retry.enabled, true)
  assert.equal(draft.retry.enabled, false)
})

test('旧配置按字段补上异常恢复默认值，保留显式关闭和 0 次重试，未修改时不写入', async () => {
  const { editor, form, writes } = fixture()
  const first = editor.getSnapshot()
  assert.deepEqual(first.value.retry, { enabled: true, maxRetries: 2, initialDelaySeconds: 5, backupOnInterrupt: false })
  assert.equal(await first.save(first.value, first.revision), false)
  form.publish({ ...form.getSnapshot(), value: { retry: { enabled: false, maxRetries: 0 } }, revision: 8 })
  const updated = editor.getSnapshot()
  assert.deepEqual(updated.value.retry, { enabled: false, maxRetries: 0, initialDelaySeconds: 5, backupOnInterrupt: false })
  assert.equal(await updated.save(updated.value, updated.revision), false)
  assert.equal(writes.length, 0)
})

test('重试和备份独立保存，按叶子原子写入和回读，不覆盖继承项或未知字段', async () => {
  const config = {
    retry: { futureOption: 'keep' },
    git: { worktreeRoot: 'custom', remote: 'origin' },
    subagentProvider: 'custom', stateDir: 'state', linkNodeModules: false, maxReviewRounds: 4,
  }
  const { editor, form, writes } = fixture({ config })
  const initial = editor.getSnapshot()
  const retry = { enabled: false, maxRetries: 0, initialDelaySeconds: 60, backupOnInterrupt: true }
  assert.equal(await initial.save({ ...initial.value, retry }, initial.revision), true)
  assert.deepEqual(writes, [{ revision: 7, ops: [
    { op: 'set', path: ['retry', 'enabled'], value: false },
    { op: 'set', path: ['retry', 'maxRetries'], value: 0 },
    { op: 'set', path: ['retry', 'initialDelaySeconds'], value: 60 },
    { op: 'set', path: ['retry', 'backupOnInterrupt'], value: true },
  ] }])
  const updated = editor.getSnapshot()
  assert.equal(updated.revision, 8)
  assert.deepEqual(updated.value.retry, retry)
  assert.deepEqual(form.getSnapshot().value, { models: undefined, ...config, retry: { ...config.retry, ...retry } })
  const draft = { ...updated.value, git: { ...updated.value.git, remote: 'upstream' } }
  await updated.save(draft, updated.revision)
  assert.deepEqual(writes[1], { revision: 8, ops: [{ op: 'set', path: ['git', 'remote'], value: 'upstream' }] })
  assert.deepEqual(editor.getSnapshot().value.retry, retry)
  const next = editor.getSnapshot()
  await next.save({ ...next.value, retry: { ...retry, backupOnInterrupt: false } }, next.revision)
  assert.deepEqual(writes[2].ops, [{ op: 'set', path: ['retry', 'backupOnInterrupt'], value: false }])
  assert.equal(editor.getSnapshot().value.retry.enabled, false)
})

test('重试次数和初始等待拒绝空值、小数及越界值，合法边界正常回读', async () => {
  const { editor, writes } = fixture()
  const { value, revision, save } = editor.getSnapshot()
  for (const [field, invalid, error] of [
    ['maxRetries', ['', null, '2', -1, 6, 0.5, NaN, Infinity], /最大重试次数.*0 到 5 的整数/],
    ['initialDelaySeconds', ['', null, '5', 0, 61, 2.5, NaN, Infinity], /初始等待秒数.*1 到 60 的整数/],
  ]) {
    for (const input of invalid) {
      const draft = { ...value, retry: { ...value.retry, [field]: input } }
      await assert.rejects(save(draft, revision), error)
    }
  }
  assert.equal(writes.length, 0)
  const retry = { ...value.retry, maxRetries: 5, initialDelaySeconds: 1 }
  await save({ ...value, retry }, revision)
  assert.deepEqual(editor.getSnapshot().value.retry, retry)
})

test('旧草稿不能覆盖外部更新，已切换为只读时禁止写入，传输失败不伪造成功', async () => {
  const { editor, form, writes } = fixture()
  const initial = editor.getSnapshot()
  const draft = { ...initial.value, retry: { ...initial.value.retry, maxRetries: 4 } }
  form.publish({ ...form.getSnapshot(), value: { retry: { initialDelaySeconds: 15 } }, revision: 8 })
  const updated = editor.getSnapshot()
  await assert.rejects(updated.save(draft, initial.revision), /未保存.*放弃修改/)
  assert.equal(updated.value.retry.initialDelaySeconds, 15)
  assert.equal(draft.retry.maxRetries, 4)
  form.publish({ ...form.getSnapshot(), writable: false })
  assert.equal(editor.getSnapshot().writable, false)
  await assert.rejects(updated.save(draft, updated.revision), /只读/)
  assert.equal(writes.length, 0)
  form.publish({ ...form.getSnapshot(), writable: true })
  form.mutate = async () => { throw new Error('connection lost') }
  await assert.rejects(editor.getSnapshot().save(draft, updated.revision), /connection lost/)
  assert.equal(editor.getSnapshot().value.retry.maxRetries, 2)
})

test('导航和异常恢复校验提示跟随 DSH 当前语言', async () => {
  const locale = store({ active: 'en' })
  const { editor, slots } = fixture({ locale })
  const english = editor.getSnapshot()
  assert.equal(slots.get('settings.section').label(), 'OpenSpec delivery')
  const draft = { ...english.value, retry: { ...english.value.retry, maxRetries: '' } }
  await assert.rejects(english.save(draft, english.revision), /Maximum retries.*0 to 5/)
  locale.publish({ active: 'zh-CN' })
  const chinese = editor.getSnapshot()
  assert.equal(slots.get('settings.section').label(), 'OpenSpec 交付')
  await assert.rejects(chinese.save(draft, chinese.revision), /最大重试次数/)
})
