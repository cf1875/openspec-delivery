/** 使用宿主提供的两个真实 peer 依赖，不依赖正在运行的用户会话。 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { Config, apply } from '../../index.js'
import manifest from '../../package.json' with { type: 'json' }
import { loadState, saveState } from '../lib.mjs'

function mount(config, extraServices = {}) {
  const tools = new Map()
  const commands = new Map()
  const registry = (map) => ({ register(item) { map.set(item.name, item); return () => map.delete(item.name) } })
  const services = { tools: registry(tools), commands: registry(commands), ...extraServices }
  const requested = new Set()
  const dispose = apply({ get(name) { requested.add(name); return services[name] } }, config)
  assert.equal(requested.has('skills'), false)
  assert.deepEqual([...tools.keys()].sort(), ['config', 'finalize', 'prepare', 'push', 'push_args', 'run', 'status'].map(key => `openspec_delivery_${key}`))
  return { tools, commands, dispose }
}

test('Host 使用真实 Config 和 defineTool；同一工具每次读取 volatile 字段', async () => {
  const config = Config({ models: { planner: { provider: 'a', model: 'b', reasoningEffort: 'high' } } })
  let live = config.models.get()
  let retry = config.retry.get()
  const { tools, dispose } = mount({ ...config, models: { get: () => live }, retry: { get: () => retry } })
  const tool = tools.get('openspec_delivery_config')
  const original = await tool.execute({})
  assert.equal(original.version, manifest.version)
  assert.deepEqual(original.retry, { enabled: true, maxRetries: 2, initialDelaySeconds: 5, backupOnInterrupt: false })
  assert.equal(original.models.planner.reasoningEffort, 'high')
  assert.ok(!Object.hasOwn(original.models.developer, 'reasoningEffort'))
  live = { ...live, planner: { ...live.planner, reasoningEffort: 'max' } }
  retry = { enabled: false, maxRetries: 0, initialDelaySeconds: 60, backupOnInterrupt: true }
  const updated = await tool.execute({})
  assert.deepEqual(updated.retry, retry)
  assert.equal(updated.models.planner.reasoningEffort, 'max')
  assert.equal(original.retry.enabled, true)
  assert.equal(original.models.planner.reasoningEffort, 'high')
  retry = { maxRetries: 6 }
  await assert.rejects(tool.execute({}), /maxRetries/)
  dispose()
  assert.equal(tools.size, 0)
})

test('retry 字段补全默认值，次数与秒数仅接受范围内整数', () => {
  for (const [maxRetries, initialDelaySeconds] of [[0, 1], [5, 60]]) {
    const { retry } = Config({ retry: { maxRetries, initialDelaySeconds } })
    assert.deepEqual(retry.get(), { enabled: true, maxRetries, initialDelaySeconds, backupOnInterrupt: false })
  }
  for (const retry of [
    { maxRetries: -1 }, { maxRetries: 6 }, { maxRetries: 1.5 }, { maxRetries: '2' },
    { initialDelaySeconds: 0 }, { initialDelaySeconds: 61 }, { initialDelaySeconds: 3.5 },
    { enabled: 'false' }, { backupOnInterrupt: 1 },
  ]) assert.throws(() => Config({ retry }), JSON.stringify(retry))
})

test('原生命令只转交需求；空输入和已取消的请求不入队，卸载时清理', () => {
  const { commands, dispose } = mount(Config({}))
  const command = commands.get('openspec-delivery')
  const messages = []
  const agent = { followup: (message) => messages.push(message) }
  const controller = new AbortController()
  const run = (rawInput) => command.handler({ agent, rawInput, signal: controller.signal })
  assert.equal(run('  ').kind, 'error')
  assert.equal(messages.length, 0)
  assert.equal(run('  添加导出\n保留列顺序  ').kind, 'success')
  assert.equal(messages[0].role, 'user')
  assert.ok(messages[0].id)
  assert.equal(messages[0].source.kind, 'user')
  const text = messages[0].content[0].text
  assert.match(text, /openspec_delivery_prepare.*openspec_delivery_run/)
  assert.match(text, /不要自行循环续跑/)
  assert.match(text, /另行确认推送/)
  assert.ok(text.endsWith('添加导出\n保留列顺序'))
  assert.equal(run('另一项独立需求').kind, 'success')
  assert.notEqual(messages[0].id, messages[1].id)
  controller.abort()
  assert.throws(() => run('不要执行'), { name: 'AbortError' })
  assert.equal(messages.length, 2)
  dispose()
  assert.equal(commands.size, 0)
})

test('status 与 resume 各自只入队一次，不走新需求；可只为本阶段换模型', t => {
  const repo = path.join(tmpdir(), 'delivery project')
  const session = {}
  const { commands, dispose } = mount(Config({}), {
    workingDirectory: { get(current) { assert.equal(current, session); return repo } },
  })
  t.after(dispose)
  const command = commands.get('openspec-delivery')
  assert.match(command.input.hint, /status .*resume .*--effort/)
  const messages = []
  const agent = { session, followup: message => messages.push(message) }
  const send = rawInput => {
    const result = command.handler({ agent, rawInput, signal: new AbortController().signal })
    assert.equal(result.kind, 'success', result.text)
    assert.equal(messages.length, 1)
    const text = messages.pop().content[0].text
    assert.doesNotMatch(text, /openspec_delivery_prepare/)
    assert.match(text, /手动替代/)
    return { text, args: JSON.parse(text.match(/参数：(\{.*\})。/)[1]) }
  }
  const status = send('status')
  assert.deepEqual(status.args, { repo })
  assert.match(status.text, /openspec_delivery_status.*只读查询不授权/)
  assert.doesNotMatch(status.text, /openspec_delivery_(run|push)/)
  assert.deepEqual(send('status my-change').args, { changeId: 'my-change' })
  const resume = send('resume')
  assert.deepEqual(resume.args, { repo, resume: true })
  assert.match(resume.text, /只调用一次 openspec_delivery_run/)
  assert.match(resume.text, /等我选择/)
  assert.match(resume.text, /另行确认推送.*审批/)
  assert.deepEqual(send('resume my-change').args, { changeId: 'my-change', resume: true })
  const modelOverride = { provider: 'local', model: 'org/test:1' }
  assert.deepEqual(send('resume --provider local --model org/test:1').args, { repo, resume: true, modelOverride })
  const switched = send('resume my-change --provider local --model org/test:1 --effort high')
  assert.deepEqual(switched.args, { changeId: 'my-change', resume: true, modelOverride: { ...modelOverride, reasoningEffort: 'high' } })
  assert.match(switched.text, /仅用于当前中断阶段/)
})

test('格式错误的查询和续跑命令直接拒绝，绝不当新需求入队', t => {
  const { commands, dispose } = mount(Config({}))
  t.after(dispose)
  const command = commands.get('openspec-delivery')
  const messages = []
  const agent = { followup: message => messages.push(message) }
  const send = rawInput => command.handler({ agent, rawInput, signal: new AbortController().signal })
  for (const input of [
    'status ../other', 'status a b', 'status --model foo', 'status=demo', 'resume BadId', 'resume one two',
    'status/demo', 'resume--provider p --model m',
    'resume --provider p', 'resume --model m', 'resume --effort high', 'resume --provider p --model',
    'resume --provider --model m', 'resume --provider p --model m --model m2', 'resume --unknown option',
    'resume --provider p --model m --effort', 'resume --provider p --model ""', '--model m',
  ]) {
    const result = send(input)
    assert.equal(result.kind, 'error', input)
    assert.match(result.text, /用法/)
  }
  assert.equal(messages.length, 0)
  assert.equal(send('resume').kind, 'success')
  assert.match(messages[0].content[0].text, /绝对路径 repo/)
})

test('Host 工具拒绝隐式续跑、误选仓库、未配对或越界的模型覆盖', async t => {
  const { tools, dispose } = mount(Config({}))
  t.after(dispose)
  const status = tools.get('openspec_delivery_status')
  const run = tools.get('openspec_delivery_run')
  const exec = { agent: { session: {} }, signal: new AbortController().signal }
  const changeId = 'my-change'
  await assert.rejects(tools.get('openspec_delivery_prepare').execute({ changeId, requirement: '示例' }, exec), /REPO_REQUIRED/)
  await assert.rejects(run.execute({ changeId }), /exec.agent/)
  await assert.rejects(run.execute({}, exec), /CHANGE_ID_REQUIRED/)
  await assert.rejects(status.execute({}, exec), /REPO_REQUIRED/)
  await assert.rejects(status.execute({ changeId: '' }, exec), { code: 'INVALID_CHANGE_ID' })
  await assert.rejects(status.execute({ repo: '.' }, exec), /REPO_REQUIRED/)
  await assert.rejects(run.execute({ resume: true }, exec), /REPO_REQUIRED/)
  await assert.rejects(run.execute({ resume: true, repo: '../repo' }, exec), /REPO_REQUIRED/)
  await assert.rejects(run.execute({ resume: true, changeID: changeId }, exec), /INVALID_ARGS/)
  await assert.rejects(run.execute({ changeId, modelOverride: { provider: 'p', model: 'm' } }, exec), /resume=true/)
  for (const modelOverride of [
    { provider: 'p' }, { model: 'm' }, { provider: 'p', model: ' ' },
    { provider: 'p', model: 'm', reasoningEffort: '' }, { provider: 'p', model: 'm', stage: 'all' },
  ]) await assert.rejects(run.execute({ changeId, resume: true, modelOverride }, exec), /modelOverride|INVALID_MODEL_OVERRIDE/)
  const remote = mount(Config({}), { workingDirectory: { host: () => ({ id: 'remote', cwd: '/repo' }) } })
  t.after(remote.dispose)
  await assert.rejects(remote.tools.get('openspec_delivery_status').execute({}, exec), /HOST_UNSUPPORTED/)
})

test('Host 按会话目录或显式 repo 查状态和恢复；普通 run 不重启失败的交付', async t => {
  const temp = mkdtempSync(path.join(tmpdir(), 'openspec-host-'))
  t.after(() => rmSync(temp, { recursive: true, force: true, maxRetries: 3 }))
  const repo = path.join(temp, 'empty repo')
  execFileSync('git', ['init', '--quiet', repo], { windowsHide: true, timeout: 10_000 })
  const repoRoot = realpathSync.native(repo)
  const stateDir = path.join(temp, 'state')
  const session = { header: { cwd: 'obsolete' } }
  const { tools, dispose } = mount(Config({ stateDir }), {
    workingDirectory: { get(current) { assert.equal(current, session); return repo } },
  })
  t.after(dispose)
  const exec = { agent: { session }, signal: new AbortController().signal }
  const status = tools.get('openspec_delivery_status')
  const run = tools.get('openspec_delivery_run')
  const listed = await status.execute({}, exec)
  assert.deepEqual(listed.runs, [])
  assert.equal(listed.repoRoot, repoRoot)
  assert.deepEqual(await status.execute({ repo }), listed)
  assert.equal((await run.execute({ resume: true }, exec)).status, 'no-resumable-run')
  const modelOverride = { provider: 'p', model: 'm' }
  assert.equal((await run.execute({ resume: true, repo, modelOverride }, { agent: {} })).status, 'no-resumable-run')

  const changeId = 'failed-delivery'
  const state = {
    changeId, repoRoot, runId: 'run-1', status: 'prepared', worktreePath: path.join(temp, 'worktree'),
    engine: { status: 'failed', stage: 'development', planSummary: '已有方案' },
  }
  saveState(stateDir, state)
  const result = await run.execute({ changeId }, exec)
  assert.equal(result.status, 'resume-required')
  assert.equal(result.stage, 'development')
  assert.deepEqual(loadState(stateDir, changeId), state)
})
