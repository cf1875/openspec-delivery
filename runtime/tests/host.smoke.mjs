/** 使用宿主提供的两个真实 peer 依赖，不依赖正在运行的用户会话。 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Config, apply } from '../../index.js'

function mount(config) {
  const tools = new Map()
  const commands = new Map()
  const registry = (map) => ({ register(item) { map.set(item.name, item); return () => map.delete(item.name) } })
  const services = { tools: registry(tools), commands: registry(commands) }
  const requested = new Set()
  const dispose = apply({ get(name) { requested.add(name); return services[name] } }, config)
  assert.equal(requested.has('skills'), false)
  assert.equal(tools.size, 7)
  return { tools, commands, dispose }
}

test('Host 使用真实 Config 和 defineTool；同一工具每次读取 volatile 字段', async () => {
  const config = Config({ models: { planner: { provider: 'a', model: 'b', reasoningEffort: 'high' } } })
  let live = config.models.get()
  const { tools, dispose } = mount({ ...config, models: { get: () => live } })
  const tool = tools.get('openspec_delivery_config')
  const original = await tool.execute({})
  assert.equal(original.models.planner.reasoningEffort, 'high')
  assert.ok(!Object.hasOwn(original.models.developer, 'reasoningEffort'))
  live = { ...live, planner: { ...live.planner, reasoningEffort: 'max' } }
  assert.equal((await tool.execute({})).models.planner.reasoningEffort, 'max')
  assert.equal(original.models.planner.reasoningEffort, 'high')
  dispose()
  assert.equal(tools.size, 0)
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
