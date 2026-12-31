/** 只测试槽位数据接口和通知渠道，不挂载 React，不接触用户的 profile 或系统通知。 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { createDeliveryNotifier, DEFAULT_NOTIFICATIONS } from '../notify.mjs'
import { NOTICE_PATH } from '../notification-stream.mjs'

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

function fixture({ models, groups, config = {}, locale, accept = true, uiWorkspace } = {}) {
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
    locale, uiWorkspace,
    slots: {
      inject: (_slot, register) => register(),
      register(entry) { slots.set(entry.name, entry); return () => slots.delete(entry.name) },
    },
    configForms: { get: (id) => ({ 'llm-pi-ai': catalog, 'dsh-openspec-delivery': form })[id] },
    modelDirectories: groups && { catalogState },
  }
  const dispose = client.apply({ get: (name) => services[name] })
  const { editor, notices } = slots.get('settings.section').inject()
  assert.equal(slots.get('settings.section.icon').id, 'openspec-delivery')
  assert.equal(slots.get('shell.overlay').inject().notices, notices)
  return { editor, notices, slots, dispose, writes, catalog, catalogState, form }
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
  assert.deepEqual(first.value.retry, { enabled: true, maxRetries: 3, initialDelaySeconds: 10, backupOnInterrupt: false })
  assert.equal(first.value.maxReviewRounds, 3)
  assert.deepEqual(first.value.git, { remote: 'origin', baseBranch: '', branchPrefix: 'feat/', worktreeRoot: '' })
  assert.equal(await first.save(first.value, first.revision), false)
  form.publish({ ...form.getSnapshot(), value: { retry: { enabled: false, maxRetries: 0 } }, revision: 8 })
  const updated = editor.getSnapshot()
  assert.deepEqual(updated.value.retry, { enabled: false, maxRetries: 0, initialDelaySeconds: 10, backupOnInterrupt: false })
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
  assert.equal(editor.getSnapshot().value.retry.maxRetries, 3)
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

test('通知默认值与 Host 对齐；旧配置只写修改过的通知叶子，拒绝冲突及无效模式', async t => {
  const { form, editor, writes, dispose } = fixture({ config: { notifications: { future: 'keep' } } })
  t.after(dispose)
  const base = editor.getSnapshot()
  assert.deepEqual(base.value.notifications, DEFAULT_NOTIFICATIONS)
  assert.equal(base.value.notifications.inAppOnly, true)
  const draft = { ...base.value, notifications: { ...base.value.notifications, mode: 'pharos', start: true, paused: false } }
  assert.equal(await base.save(draft, 7), true)
  assert.deepEqual(writes[0].ops.map(op => op.path.join('.')), ['notifications.mode', 'notifications.paused', 'notifications.start'])
  assert.equal(form.getSnapshot().value.notifications.future, 'keep')
  const next = editor.getSnapshot()
  assert.deepEqual(next.value.notifications, draft.notifications)
  await assert.rejects(base.save(draft, 7), /未保存/)
  for (const patch of [{ mode: 'all' }, { failure: 'false' }, { inAppOnly: 'true' }]) {
    await assert.rejects(next.save({ ...draft, notifications: { ...draft.notifications, ...patch } }, 8), /通知方式/)
  }
  assert.equal(writes.length, 1)
})

// 仅替换浏览器通道接口，检查真实 Client apply 注册、订阅、过滤与释放，不生成 UI 快照。
function channels(t, { permission = 'granted', config, focused = true, storage = new Map(), pharos,
  baseURI = 'https://example.test/prefix/', platform, fetch } = {}) {
  const streams = [], sent = [], opened = [], locale = store({ active: 'zh' })
  const source = class extends EventTarget {
    constructor(url) { super(); this.url = url; streams.push(this) }
    close() { this.closed = true }
    emit(data) {
      const message = new MessageEvent(data.inAppOnly ? 'in-app' : 'message', { data: JSON.stringify(data) })
      if (data.inAppOnly) this.dispatchEvent(message)
      else this.onmessage(message)
    }
  }
  const native = class {
    static permission = permission
    static requests = 0
    static async requestPermission() { this.requests++; this.permission = 'granted' }
    constructor(title, options) { this.title = title; this.options = options; sent.push(this) }
    close() { this.closed = true; this.onclose?.() }
  }
  const env = {
    EventSource: source, Notification: native,
    document: { baseURI, hasFocus: () => focused }, navigator: { platform }, fetch,
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    __dshPharos: pharos,
  }
  globalThis.window = env
  let view
  try { view = fixture({ locale, config, uiWorkspace: { openSession: id => opened.push(id) } }) }
  finally { delete globalThis.window }
  t.after(view.dispose)
  return { ...view, streams, sent, opened, locale, native, env }
}

// 只有显式关闭「仅使用 DSH 页内提醒」的场景才走系统渠道。
const systemChannels = (t, options) => channels(t, { config: { notifications: { inAppOnly: false } }, ...options })

const frame = patch => ({ id: randomUUID(), changeId: 'demo', sessionId: 'parent', zh: '方案已完成', en: 'Plan complete',
  kind: 'plannerDone', backgroundOnly: true, ...patch })

test('前台不弹成功，失败照常提醒；通知点击使用父会话，多次投递、模式切换和卸载均清理', async t => {
  const { streams, sent, opened, notices, form, locale, dispose, slots } = systemChannels(t)
  const [s] = streams
  assert.equal(s.url, `/prefix${NOTICE_PATH}`)
  s.onopen()
  assert.equal(notices.getSnapshot().connection, 'online')
  s.emit(frame())
  s.onmessage({ data: 'not-json' })
  assert.equal(sent.length, 0)
  const error = frame({ kind: 'failure', backgroundOnly: false, warning: true, zh: '执行失败', en: 'Failed' })
  s.emit(error); s.emit(error)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].options.body, '执行失败')
  sent[0].onclick()
  assert.deepEqual(opened, ['parent'])
  locale.publish({ active: 'en' })
  s.emit(frame({ backgroundOnly: false }))
  assert.equal(sent[1].options.body, 'Plan complete')
  const set = mode => form.publish({ ...form.getSnapshot(), value: { notifications: { mode } } })
  set('off')
  assert.ok(s.closed && sent[1].closed)
  s.emit(frame({ backgroundOnly: false }))
  set('pharos')
  assert.equal(streams.length, 1)
  assert.equal(sent.length, 2)
  set('builtin')
  assert.equal(streams.length, 2)
  dispose()
  assert.ok(streams[1].closed)
  assert.equal(slots.size, 0)
})

test('多个窗口在后台只投递一次，同一子代理已显示的 Pharos 结果不再弹，其他会话不受影响', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const storage = new Map()
  const pharos = { debug: () => ({ recentNotifications: [{ sessionId: 'child', kind: 'done', result: 'shown', ts: Date.now() }] }) }
  const a = systemChannels(t, { focused: false, storage, pharos })
  const b = systemChannels(t, { focused: false, storage, pharos })
  for (const event of [frame({ childId: 'child' }), frame({ childId: 'other-child' })]) {
    a.streams[0].emit(event); b.streams[0].emit(event)
  }
  t.mock.timers.tick(200)
  assert.equal(a.sent.length + b.sent.length, 1)
  assert.doesNotMatch([...storage.values()].join(''), /demo|parent|child|Plan complete/)
  const c = systemChannels(t, { focused: true, storage })
  const event = frame()
  b.streams[0].emit(event); c.streams[0].emit(event)
  t.mock.timers.tick(200)
  assert.equal(a.sent.length + b.sent.length + c.sent.length, 1)
})

test('不擅自请求系统权限，只有用户测试才请求；测试结果只归当前设置页', async t => {
  const { streams, native, sent, notices } = systemChannels(t, { permission: 'default' })
  streams[0].emit(frame({ backgroundOnly: false }))
  assert.equal(native.requests, 0)
  assert.equal(notices.getSnapshot().items.length, 1)
  notices.dismiss(notices.getSnapshot().items[0].id)
  const result = notices.test(true)
  await Promise.resolve()
  assert.equal(native.requests, 1)
  sent[0].onerror()
  assert.equal(await result, 'failed')
  assert.deepEqual(notices.getSnapshot().items, [])
  native.permission = 'denied'
  assert.equal(await notices.test(true), 'unavailable')
  assert.equal(native.requests, 1)
})

test('Windows 已开启且已授权：默认仅页内，显式关闭后走系统，重新开启立即生效', async t => {
  let probes = 0
  const { editor, notices, streams, sent, writes, native } = channels(t, {
    platform: 'Win32', baseURI: 'dsh-app://app/',
    fetch: async () => { probes++; return Response.json({ windowsToastEnabled: true }) },
  })
  const save = async inAppOnly => {
    const { value, save, revision } = editor.getSnapshot()
    await save({ ...value, notifications: { ...value.notifications, inAppOnly } }, revision)
    assert.deepEqual(writes.at(-1).ops, [{ op: 'set', path: ['notifications', 'inAppOnly'], value: inAppOnly }])
    assert.equal(editor.getSnapshot().value.notifications.inAppOnly, inAppOnly)
  }
  assert.equal(editor.getSnapshot().value.notifications.inAppOnly, true)
  const [s] = streams
  s.emit(frame()) // 成功仅后台仍生效
  const failure = frame({ kind: 'failure', warning: true, backgroundOnly: false })
  s.emit(failure); s.emit(failure)
  assert.deepEqual(notices.getSnapshot().items.map(n => n.id), [failure.id])
  assert.equal(notices.checkWindows(), null)
  native.permission = 'default'
  assert.equal(await notices.test(true), 'in-app')
  assert.equal(native.requests, 0)
  assert.equal(sent.length, 0)
  assert.equal(probes, 0)
  assert.equal(writes.length, 0)
  native.permission = 'granted'
  await save(false)
  assert.equal(streams.length, 1)
  s.emit(frame({ backgroundOnly: false }))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(probes, 1)
  assert.equal(sent.length, 1)
  sent[0].onshow()
  assert.deepEqual(notices.getSnapshot().items.map(n => n.id), [failure.id])
  await save(true)
  const next = frame({ backgroundOnly: false })
  s.emit(next)
  assert.deepEqual(notices.getSnapshot().items.map(n => n.id), [failure.id, next.id])
  assert.equal(probes, 1)
  assert.equal(sent.length, 1)
})

test('三种页内预览独立于系统权限和真实队列，均明确标注测试，支持中英文', t => {
  const { notices, native, streams, sent, writes } = channels(t, { permission: 'default' })
  streams[0].emit(frame({ kind: 'failure', warning: true, backgroundOnly: false }))
  const before = notices.getSnapshot()
  const samples = notices.previews(true)
  assert.deepEqual(samples.map(n => [n.tone, n.label]), [['info', '普通通知'], ['error', '失败通知'], ['warning', '中断通知']])
  assert.ok(samples.every(n => n.heading.includes('测试') && n.detail && !n.sessionId))
  assert.ok(notices.previews(false).every(n => n.heading.includes('Test') && n.detail))
  assert.equal(notices.getSnapshot(), before)
  assert.equal(native.requests, 0)
  assert.equal(sent.length, 0)
  assert.equal(writes.length, 0)
})

test('Host 页内标记先到、探测 Windows 时切换开关：均不发系统通知', async t => {
  let probeSignal
  const { streams, notices, sent, form } = systemChannels(t, {
    platform: 'Win32', baseURI: 'dsh-app://app/',
    fetch: (_, { signal }) => new Promise((resolve, reject) => {
      probeSignal = signal
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    }),
  })
  const early = frame({ inAppOnly: true, backgroundOnly: false })
  streams[0].emit(early)
  assert.deepEqual(notices.getSnapshot().items.map(n => n.id), [early.id])
  assert.equal(probeSignal, undefined)
  const next = frame({ kind: 'paused', warning: true, backgroundOnly: false })
  streams[0].emit(next)
  await Promise.resolve()
  form.publish({ ...form.getSnapshot(), value: { notifications: { inAppOnly: true } } })
  assert.ok(probeSignal.aborted)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(notices.getSnapshot().items.map(n => n.id), [early.id, next.id])
  assert.equal(sent.length, 0)
})

test('配置同步较慢的前台窗口不抢占刚开启的页内重试提醒', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const storage = new Map()
  const old = channels(t, { storage })
  const next = channels(t, { storage, focused: false, config: { notifications: { retry: true, inAppOnly: true } } })
  const retry = frame({ kind: 'retry', inAppOnly: true, backgroundOnly: false })
  old.streams[0].emit(retry)
  next.streams[0].emit(retry)
  t.mock.timers.tick(200)
  assert.deepEqual(old.notices.getSnapshot().items, [])
  assert.deepEqual(next.notices.getSnapshot().items.map(n => n.id), [retry.id])
  assert.equal(old.sent.length + next.sent.length, 0)
})

test('开启仅页内时只转投尚未收到显示回执的通知，迟到的错误不重复提醒', async t => {
  const { notices, streams, sent, form } = systemChannels(t)
  streams[0].emit(frame({ backgroundOnly: false }))
  sent[0].onshow()
  const pending = frame({ kind: 'failure', backgroundOnly: false, warning: true })
  streams[0].emit(pending)
  const lateError = sent[1].onerror
  form.publish({ ...form.getSnapshot(), value: { notifications: { inAppOnly: true } } })
  assert.ok(sent[1].closed)
  lateError()
  await Promise.resolve()
  assert.deepEqual(notices.getSnapshot().items.map(n => n.id), [pending.id])
})

test('页内卡片区分普通、失败和需处理事件；保留重要提醒并支持关闭和返回会话', t => {
  const notifications = { backgroundOnly: false, retry: true }
  const { streams, notices, sent, opened } = channels(t, { permission: 'denied', config: { notifications } })
  const notify = createDeliveryNotifier({
    changeId: 'demo', sessionId: 'parent', preferences: () => notifications,
    publish(event) { streams[0].emit(event); return true },
  })
  const tones = () => notices.getSnapshot().items.map(({ kind, tone }) => [kind, tone])
  notify(null, { kind: 'reviewerDone', verdict: 'pass' })
  notify(null, { kind: 'failure', stage: 'push' })
  notify(null, { kind: 'paused', reason: 'cancelled' })
  assert.deepEqual(tones(), [['reviewerDone', 'info'], ['failure', 'error'], ['paused', 'warning']])
  notify(null, { kind: 'reviewerDone', verdict: 'fail' })
  assert.deepEqual(tones(), [['failure', 'error'], ['paused', 'warning'], ['reviewerDone', 'warning']])
  const [failure, paused] = notices.getSnapshot().items
  notices.dismiss(paused.id)
  assert.deepEqual(opened, [])
  notices.open(failure)
  assert.deepEqual(opened, ['parent'])
  notify(null, { kind: 'retry', stage: 'planning', httpStatus: 429, delaySeconds: 10 })
  assert.deepEqual(tones(), [['reviewerDone', 'warning'], ['retry', 'info']])
  assert.equal(sent.length, 0)
})

test('真实交付：拒绝、构造失败和异步错误只后备一次，晚到的失败不覆盖已显示的结果', async t => {
  const { streams, native, sent, notices, env } = systemChannels(t, { permission: 'default' })
  const [s] = streams
  native.permission = 'granted'
  s.emit(frame({ backgroundOnly: false }))
  const error = sent[0].onerror
  error(); error()
  await Promise.resolve()
  assert.equal(notices.getSnapshot().items.length, 1)
  s.emit(frame({ backgroundOnly: false }))
  sent[1].onshow(); sent[1].onerror()
  await Promise.resolve()
  assert.equal(notices.getSnapshot().items.length, 1)
  native.permission = 'denied'
  s.emit(frame({ backgroundOnly: false }))
  assert.equal(native.requests, 0)
  env.Notification = class { static permission = 'granted'; constructor() { throw Error('unavailable') } }
  s.emit(frame({ backgroundOnly: false }))
  await Promise.resolve()
  assert.equal(notices.getSnapshot().items.length, 3)
  assert.equal(sent.length, 2)
})

test('Windows 总开关关闭优先于 granted：测试直接返回页内结果，真实失败保留且不触发系统渠道', async t => {
  let enabled = false
  const requests = []
  const { streams, notices, sent, native } = systemChannels(t, {
    platform: 'Win32', baseURI: 'dsh-app://app/',
    fetch: async (url, init) => { requests.push({ url, init }); return Response.json({ windowsToastEnabled: enabled }) },
  })
  assert.equal(await notices.checkWindows(), false)
  assert.equal(notices.getSnapshot().windowsToastEnabled, false)
  assert.equal(await notices.test(true), 'windows-off')
  assert.deepEqual(notices.getSnapshot().items, [])
  assert.equal(requests[0].url, NOTICE_PATH)
  assert.equal(requests[0].init.headers.Accept, 'application/json')
  assert.equal(requests[0].init.cache, 'no-store')
  const failure = frame({ kind: 'failure', warning: true, backgroundOnly: false })
  streams[0].emit(failure); streams[0].emit(failure)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(notices.getSnapshot().items.map(n => n.id), [failure.id])
  assert.equal(sent.length, 0)
  native.permission = 'default'
  assert.equal(await notices.test(true), 'windows-off')
  assert.equal(native.requests, 0)
  enabled = true
  native.permission = 'granted'
  const outcome = notices.test(false)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(notices.getSnapshot().windowsToastEnabled, true)
  assert.equal(sent.length, 1)
  sent[0].onshow()
  assert.equal(await outcome, 'reported')
})

test('系统静默吞掉请求：无 show/error 在 2 秒后只后备一次；有回执、点击和卸载不补弹', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { notices, streams, sent, dispose } = systemChannels(t)
  const result = notices.test(true)
  const event = frame({ backgroundOnly: false })
  streams[0].emit(event)
  streams[0].emit(frame({ backgroundOnly: false }))
  sent[2].onshow()
  streams[0].emit(frame({ backgroundOnly: false }))
  sent[3].onclick()
  const lateError = sent[1].onerror
  t.mock.timers.tick(1999)
  assert.equal(notices.getSnapshot().items.length, 0)
  t.mock.timers.tick(1)
  assert.equal(await result, 'unconfirmed')
  assert.ok(sent[0].closed && sent[1].closed)
  lateError()
  assert.deepEqual(notices.getSnapshot().items.map(n => n.id), [event.id])
  const pending = notices.test(false)
  dispose()
  assert.equal(await pending, 'cancelled')
  t.mock.timers.tick(3000)
  assert.equal(notices.getSnapshot().items.length, 1)
})

test('远程浏览器不读 Host 开关；本机探测不可用时仍以显示回执判定，切换模式取消等待', async t => {
  let probes = 0
  const fetch = async () => { probes++; throw new Error('offline') }
  const remote = systemChannels(t, { platform: 'Win32', fetch })
  assert.equal(remote.notices.checkWindows(), null)
  assert.equal(probes, 0)
  const local = systemChannels(t, { platform: 'Win32', baseURI: 'http://127.0.0.1:1234/', fetch })
  const testing = local.notices.test(true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(probes, 1)
  local.sent[0].onshow()
  assert.equal(await testing, 'reported-unknown')
  local.streams[0].emit(frame({ backgroundOnly: false }))
  await new Promise(resolve => setImmediate(resolve))
  local.sent[1].onshow()
  await Promise.resolve()
  assert.deepEqual(local.notices.getSnapshot().items, [])
  local.streams[0].emit(frame({ backgroundOnly: false }))
  local.form.publish({ ...local.form.getSnapshot(), value: { notifications: { mode: 'off' } } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(local.sent.length, 2)
  assert.deepEqual(local.notices.getSnapshot().items, [])
})

test('模拟热重载时流被永久关闭后会重连，切换到关闭或卸载取消重连', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { streams, notices, form, dispose } = channels(t)
  const terminate = source => { source.readyState = 2; source.onerror() }
  terminate(streams[0])
  assert.equal(notices.getSnapshot().connection, 'offline')
  t.mock.timers.tick(1000)
  assert.equal(streams.length, 2)
  streams[1].onopen()
  assert.equal(notices.getSnapshot().connection, 'online')
  terminate(streams[1])
  const choose = mode => form.publish({ ...form.getSnapshot(), value: { notifications: { mode } } })
  choose('off')
  t.mock.timers.tick(60_000)
  assert.equal(streams.length, 2)
  choose('builtin')
  terminate(streams[2])
  dispose()
  t.mock.timers.tick(60_000)
  assert.equal(streams.length, 3)
})

test('连续测试不挤掉真正的失败通知，也不会重复堆叠同一测试示例', async t => {
  const { streams, notices } = systemChannels(t, { permission: 'denied' })
  const fail = frame({ kind: 'failure', warning: true, backgroundOnly: false })
  streams[0].emit(fail)
  for (let i = 0; i < 5; i++) {
    streams[0].emit(frame({ backgroundOnly: false }))
    assert.equal(await notices.test(true), 'unavailable')
  }
  const { items } = notices.getSnapshot()
  assert.equal(items.filter(item => item.test).length, 0)
  assert.ok(items.some(item => item.id === fail.id))
  assert.equal(items.length, 3)
})
