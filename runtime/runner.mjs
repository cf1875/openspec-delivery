/**
 * DSH subagent 运行器：把插件编排引擎的 `spawnAgent` 回调接到 DSH 0.4 的
 * `ctx.subagents.startActivation()` 上。
 *
 * 为什么是 subagent 而不是 workflow：
 * DSH 0.3.0-rc.3 起移除了原生 `workflow`/`ralph` 工具及其执行引擎，
 * 插件改为自己驱动阶段状态机；每个阶段用 Host 的 `subagents` 服务启动一个
 * 独立子代理会话，并通过 `agentOptions` 指定该阶段配置的 provider/model。
 *
 * 子代理以 `delivery: 'caller'` 启动：不向父 Agent 的会话注入完成通知，
 * 结果直接由本模块 await `activation.result` 取得，再由 `engine.mjs` 解析。
 */

/** 默认使用的 DSH subagent 后端名称（`subagent-spawn-in-process` 注册的 provider）。 */
export const DEFAULT_SUBAGENT_BACKEND = 'spawn'

/** 读取可选的 DSH Cordis Service；缺失或已停用时返回 undefined。 */
function getService(ctx, name) {
  try {
    if (ctx && typeof ctx.get === 'function') return ctx.get(name, false)
  } catch {
    // 可选服务不可用时走降级错误提示，不影响插件其它能力。
  }
  return ctx ? ctx[name] : undefined
}

/**
 * 把 `SubagentResult.output` 中的文本块拼接成最终文本。
 * 非文本块（推理、图片等）与空块会被忽略。
 * @param {unknown} output
 * @returns {string}
 */
export function extractOutputText(output) {
  if (!Array.isArray(output)) return ''
  return output
    .map((block) => (block && block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .map((text) => text.trim())
    .filter((text) => text !== '')
    .join('\n')
    .trim()
}

/**
 * 创建一个用于 engine 的子代理运行器。
 * @param {object} options
 * @param {object} options.ctx 插件 Host 上下文（用于取得 `subagents` 服务）
 * @param {object} options.parent 调用工具的 DSH Agent（`exec.agent`），作为子代理的父级
 * @param {string} [options.backendName] DSH subagent 后端名称，默认 `spawn`
 * @param {(message: string) => void} [options.log] 诊断日志
 * @returns {(request: {label: string, prompt: string, provider: string, model: string, reasoningEffort?: string, signal?: AbortSignal}) => Promise<{ok: boolean, stopReason: string, text: string, diagnostic: string, childId: string|null, name: string|null}>}
 */
export function createSubagentRunner({ ctx, parent, backendName = DEFAULT_SUBAGENT_BACKEND, log = () => {} }) {
  if (!parent || typeof parent !== 'object') {
    throw new Error('openspec_delivery_run 需要由 DSH Agent 会话调用：缺少调用方 Agent（exec.agent）。')
  }
  const backend = typeof backendName === 'string' && backendName.trim() !== '' ? backendName.trim() : DEFAULT_SUBAGENT_BACKEND

  return async function spawnAgent({ label, prompt, provider, model, reasoningEffort, signal }) {
    const subagents = getService(ctx, 'subagents')
    if (!subagents || typeof subagents.startActivation !== 'function') {
      throw new Error('当前 DSH 没有提供 subagents 服务（需要 DSH >= 0.4.0-rc.1 且 profile 启用了 subagent 支持）。无法启动阶段子代理。')
    }
    if (typeof subagents.getProvider === 'function' && subagents.getProvider(backend) === undefined) {
      throw new Error(`当前 DSH 没有名为 "${backend}" 的 subagent 后端；请检查插件配置 subagentProvider 或 DSH 的 subagent 组成。`)
    }
    const activation = await subagents.startActivation({
      provider: backend,
      label,
      prompt: [{ type: 'text', text: prompt }],
      parent,
      // DSH 会先展开父会话选项；同模型必须显式覆盖为 undefined，才能使用模型默认档位。
      agentOptions: { provider, model, reasoningEffort: reasoningEffort || undefined },
      signal: signal ?? new AbortController().signal,
      delivery: 'caller',
    })
    try {
      const result = await activation.result
      const stopReason = typeof result?.stopReason === 'string' ? result.stopReason : 'error'
      return {
        ok: stopReason === 'completed',
        stopReason,
        text: extractOutputText(result?.output),
        diagnostic: typeof result?.diagnostic === 'string' ? result.diagnostic : '',
        childId: activation.childId ?? null,
        name: activation.name ?? null,
      }
    } finally {
      // activation.result 结算后资源通常已释放；这里再调用一次幂等的 dispose，
      // 确保容量名额与子会话句柄释放，且释放失败不覆盖已取得的结果。
      try {
        if (activation && typeof activation.dispose === 'function') await activation.dispose()
      } catch (error) {
        log(`subagent dispose failed: ${String(error)}`)
      }
    }
  }
}
