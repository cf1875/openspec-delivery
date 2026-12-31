import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EventEmitter } from 'node:events'
import { readConfig } from '../lib.mjs'
import { createDeliveryNotifier, DEFAULT_NOTIFICATIONS, normalizeNotifications } from '../notify.mjs'
import { createNotificationStream, NOTICE_PATH } from '../notification-stream.mjs'

const cases = [
  { kind: 'start', stage: 'planning' },
  { kind: 'plannerDone', stage: 'planning' },
  { kind: 'progress', stage: 'development', checked: 2, total: 8 },
  { kind: 'retry', stage: 'development', retryCount: 1, limit: 2, delaySeconds: 10, httpStatus: 429 },
  { kind: 'developerDone', stage: 'development' },
  { kind: 'reviewerDone', stage: 'review', round: 1, verdict: 'fail' },
  { kind: 'developerDone', stage: 'fix', round: 1 },
  { kind: 'reviewerDone', stage: 'review', round: 2, verdict: 'pass' },
  { kind: 'deliveryDone', stage: 'commit', outcome: 'committed' },
  { kind: 'deliveryDone', stage: 'push', outcome: 'pushed' },
  { kind: 'failure', stage: 'push' },
  { kind: 'paused', stage: 'planning', reason: 'cancelled' },
]

function router(prefs) {
  const builtin = [], pharos = []
  const notify = createDeliveryNotifier({
    changeId: 'test-flow', runId: 'run-id', sessionId: 'parent-session', preferences: () => prefs,
    ctx: { emit: (...args) => pharos.push(args) }, publish: n => builtin.push(n),
  })
  return { builtin, pharos, notify }
}

test('未配置默认使用内置模式，完成仅后台，失败和暂停不受限制，推送与提交分开', () => {
  assert.deepEqual(readConfig().notifications, DEFAULT_NOTIFICATIONS)
  assert.deepEqual(normalizeNotifications(undefined), DEFAULT_NOTIFICATIONS)
  const { builtin, pharos, notify } = router()
  for (const event of cases) {
    notify('private-output', { ...event, message: 'private-error', secret: 'private-token' })
    notify('另一个标题', event)
  }
  assert.equal(pharos.length, 0)
  assert.deepEqual(builtin.map(n => n.kind), ['plannerDone', 'developerDone', 'reviewerDone', 'developerDone',
    'reviewerDone', 'deliveryDone', 'deliveryDone', 'failure', 'paused'])
  assert.deepEqual(builtin.map(n => n.backgroundOnly), [true, true, false, true, true, true, true, false, false])
  assert.ok(builtin.every(n => n.inAppOnly === true))
  assert.equal(new Set(builtin.map(n => n.id)).size, builtin.length)
  assert.ok(builtin.every(n => n.zh && n.en && n.sessionId === 'parent-session'))
  assert.match(builtin[5].zh, /等待.*确认推送/)
  assert.match(builtin[6].zh, /已推送/)
  assert.doesNotMatch(JSON.stringify(builtin), /private-/)
})

test('仅页内限制随实时偏好传递，不改变后台筛选和 Pharos 通道', () => {
  const prefs = { mode: 'builtin' }
  const { builtin, pharos, notify } = router(prefs)
  notify(null, { kind: 'plannerDone' })
  prefs.inAppOnly = false
  notify(null, { kind: 'developerDone', stage: 'development' })
  notify(null, { kind: 'failure', stage: 'commit' })
  assert.deepEqual(builtin.map(n => [n.inAppOnly, n.backgroundOnly]), [[true, true], [false, true], [false, false]])
  prefs.mode = 'pharos'
  notify(null, { kind: 'paused' })
  assert.equal(pharos.length, 1)
  assert.equal(builtin.length, 3)
})

test('切换只使用一个出口，已发过的事件不因切换重发，每项开关可独立关闭', () => {
  const prefs = { mode: 'builtin', start: true, progress: true, retry: true, backgroundOnly: false }
  const { builtin, pharos, notify } = router(prefs)
  notify(null, cases[1])
  prefs.mode = 'pharos'
  for (const event of cases) notify('private-output', event)
  assert.equal(builtin.length, 1)
  assert.equal(builtin[0].backgroundOnly, false)
  assert.equal(pharos.length, cases.length - 1)
  assert.ok(pharos.every(([key, info]) => key === 'workflow/phase' && info.id === 'parent-session'))
  assert.doesNotMatch(JSON.stringify(pharos), /private-output/)
  for (const mode of ['off', 'typo', 'builtin', 'pharos']) {
    for (const event of cases) {
      const r = router({ mode, [event.kind]: !['builtin', 'pharos'].includes(mode) })
      r.notify('title', event)
      assert.deepEqual([r.builtin, r.pharos], [[], []])
    }
  }
})

test('没有 Pharos、无 Client、分发或日志失败均不回退到双发，不影响流程', async () => {
  for (const options of [
    {}, { preferences: () => ({ mode: 'pharos' }) }, { preferences: () => { throw Error('bad config') } },
    { publish: () => { throw Error('closed') } }, { publish: async () => { throw Error('async') } },
    { preferences: () => ({ mode: 'pharos' }), ctx: { emit: async () => { throw Error('down') } } },
  ]) {
    const notify = createDeliveryNotifier({ changeId: 'safe', log() { throw Error('log') }, ...options })
    assert.doesNotThrow(() => notify('private-error', cases[10]))
  }
  await new Promise(resolve => setImmediate(resolve))
})

test('Windows 开关只读探测仅服务本地已认证的 GET，不订阅 SSE、不泄漏原始信息', async t => {
  let reads = 0, route
  const stream = createNotificationStream(async () => ++reads > 1)
  t.after(stream.register({ register(r) { route = r } }))
  async function request(address, method = 'GET', kind = 'owner') {
    const req = { method, headers: { accept: 'application/json' }, socket: { remoteAddress: address } }
    const response = { writeHead(code, headers) { this.status = code; this.headers = headers; return this }, end(body) { this.body = body } }
    await route.handler(req, response, { principal: { kind } })
    return response
  }
  assert.equal((await request('127.0.0.1', 'GET', 'guest')).status, 403)
  assert.equal((await request('127.0.0.1', 'POST')).status, 405)
  assert.deepEqual(JSON.parse((await request('192.0.2.10')).body), { windowsToastEnabled: null })
  assert.equal(reads, 0)
  const results = await Promise.all(['127.0.0.1', '::1', '::ffff:127.0.0.1'].map(ip => request(ip)))
  assert.equal(reads, 1)
  for (const result of results) {
    assert.equal(result.status, 200)
    assert.equal(result.headers['Cache-Control'], 'no-store')
    assert.deepEqual(JSON.parse(result.body), { windowsToastEnabled: false })
  }
  assert.deepEqual(JSON.parse((await request('127.0.0.1')).body), { windowsToastEnabled: true })
  assert.equal(reads, 2, '再次测试必须读取新值')
  assert.equal(stream.connected(), false)
})

test('SSE 只对已认证 owner 开放，无历史补发；断连、慢客户端、退出和卸载均释放', () => {
  const stream = createNotificationStream()
  let route
  const dispose = stream.register({ register(value) { route = value; return () => { route = null } } })
  assert.deepEqual([route.kind, route.path, route.auth], ['exact', NOTICE_PATH, 'required'])
  const controller = new AbortController()
  const owner = { principal: { kind: 'owner' }, signal: controller.signal }
  const connect = (method, peer) => {
    const res = Object.assign(new EventEmitter(), {
      data: [], writeHead(code, headers) { this.status = code; this.headers = headers; return this },
      write(str) { this.data.push(str); return !this.blocked }, end() { this.ended = true },
    })
    route.handler({ method }, res, peer)
    return res
  }
  assert.equal(connect('GET').status, 403)
  assert.equal(connect('GET', { principal: { kind: 'guest' } }).status, 403)
  assert.equal(connect('POST', owner).status, 405)
  assert.equal(stream.publish({ id: 'old' }), false)
  assert.equal(stream.connected(), false)
  const first = connect('GET', owner), second = connect('GET', owner)
  assert.equal(stream.connected(), true)
  assert.equal(first.status, 200)
  assert.match(first.headers['Content-Type'], /event-stream/)
  assert.equal(first.data.length, 1)
  assert.equal(stream.publish({ id: 'new' }), true)
  assert.deepEqual(first.data, second.data)
  assert.equal(first.data.at(-1), 'data: {"id":"new"}\n\n')
  assert.equal(stream.publish({ id: 'local', inAppOnly: true }), true)
  assert.equal(first.data.at(-1), 'event: in-app\ndata: {"id":"local","inAppOnly":true}\n\n')
  second.blocked = true
  stream.publish({ id: 'last' })
  assert.ok(second.ended)
  first.emit('close')
  assert.equal(stream.publish({}), false)
  const active = connect('GET', owner)
  controller.abort()
  assert.ok(active.ended)
  const after = connect('GET', { principal: owner.principal, signal: new AbortController().signal })
  dispose()
  assert.equal(route, null)
  assert.ok(after.ended)
  assert.equal(stream.connected(), false)
  assert.equal(stream.publish({}), false)
})
