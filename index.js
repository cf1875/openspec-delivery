/**
 * OpenSpec 交付插件 Host 入口。
 *
 * DSH 0.3.0-rc.3 起移除了原生 workflow 工具，插件改为自己实现阶段编排：
 * Host 端的 engine.mjs 通过 DSH `ctx.subagents.startActivation()` 按阶段启动
 * 子代理（每个阶段读取配置的模型和推理级别），完成后由 lib.mjs 做确定性
 * finalize；阶段提醒仍以 workflow/phase 事件交给 dsh-pharos，不重复实现通知。
 */
import { randomUUID } from 'node:crypto'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { runDelivery } from './runtime/engine.mjs'
import { createPhaseNotifier } from './runtime/notify.mjs'
import { createSubagentRunner } from './runtime/runner.mjs'
import {
  finalizeRun,
  loadRun,
  prepareRun,
  pushArgsRun,
  pushRun,
  readConfig,
  recordEngineState,
  statusRun,
} from './runtime/lib.mjs'

/** 当前原型的默认三阶段模型。 */
const DEFAULT_MODELS = {
  planner: { provider: 'feishu', model: 'gpt-6-astra' },
  developer: { provider: 'feishu', model: 'deepseek-flash' },
  reviewer: { provider: 'feishu', model: 'gpt-6.3-astra' },
}

/** 当前原型的默认 Git 策略。 */
const DEFAULT_GIT = {
  remote: 'origin',
  baseBranch: '',
  branchPrefix: 'feat/',
  worktreeRoot: '',
}

function routeSchema(role, title) {
  const defaults = DEFAULT_MODELS[role]
  return z.object({
    provider: z.string().default(defaults.provider).description(`${title}的模型提供方。`),
    model: z.string().default(defaults.model).description(`${title}的模型 ID。`),
    reasoningEffort: z.string().default('').description('设置 → 模型中的推理档位 ID；留空使用模型默认值。'),
  }).default(defaults).description(`${title}的模型与推理级别。`)
}

/** DSH Loader 使用的插件配置 schema。 */
export const Config = z.object({
  models: z.object({
    planner: routeSchema('planner', '方案阶段'),
    developer: routeSchema('developer', '开发与返工阶段'),
    reviewer: routeSchema('reviewer', '独立审查阶段'),
  }).default(DEFAULT_MODELS).volatile().description('方案、开发和独立审查阶段的模型配置。'),
  subagentProvider: z.string().default('spawn').volatile().description('执行各阶段子代理的 DSH subagent 后端名称；默认 spawn（subagent-spawn-in-process）。'),
  git: z.object({
    remote: z.string().default(DEFAULT_GIT.remote).description('Git 远端名称；默认 origin。'),
    baseBranch: z.string().default(DEFAULT_GIT.baseBranch).description('基准分支或提交；留空时使用 prepare 时当前分支或 HEAD。'),
    branchPrefix: z.string().default(DEFAULT_GIT.branchPrefix).description('自动创建功能分支的前缀；默认 feat/。'),
    worktreeRoot: z.string().default(DEFAULT_GIT.worktreeRoot).description('worktree 根目录；留空时使用 DSH 状态目录下的隔离目录。'),
  }).default(DEFAULT_GIT).volatile().description('独立 worktree、功能分支与 Git 远端策略。'),
  maxReviewRounds: z.number().default(2).volatile().description('review 失败后的最大返工轮数，必须是 0 到 5 的整数。'),
  linkNodeModules: z.boolean().default(true).volatile().description('是否通过目录 symlink 复用主仓库 node_modules；失败时自动跳过，不降级为 junction。'),
  stateDir: z.string().default('').volatile().description('运行状态与 worktree 存储目录；留空时使用 $DSH_HOME/storages/openspec-delivery。'),
})

/** 从 DSH 配置中提取 CLI 所需的稳定运行配置，并对异常值做保守归一化。 */
function normalizeConfig(raw = {}) {
  const source = unwrapVolatile(raw)
  const models = source.models && typeof source.models === 'object' ? source.models : {}
  const route = (role) => ({
    provider: nonEmpty(models[role]?.provider, DEFAULT_MODELS[role].provider),
    model: nonEmpty(models[role]?.model, DEFAULT_MODELS[role].model),
    reasoningEffort: models[role]?.reasoningEffort,
  })
  return {
    ...readConfig({
      ...source,
      models: { planner: route('planner'), developer: route('developer'), reviewer: route('reviewer') },
    }),
    subagentProvider: nonEmpty(source.subagentProvider, 'spawn'),
  }
}

/** 读取 DSH Schemastery `.volatile()` 引用的普通值。 */
function unwrapVolatile(value) {
  if (value && typeof value === 'object' && typeof value.get === 'function') return unwrapVolatile(value.get())
  if (Array.isArray(value)) return value.map(unwrapVolatile)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, unwrapVolatile(child)]))
  return value
}

/** 读取非空字符串配置，空值回退默认值。 */
function nonEmpty(value, fallback) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback
}

/** 获取可选的 Cordis Service，缺失时返回 undefined，避免插件硬依赖额外能力。 */
function getService(context, name) {
  try {
    if (context && typeof context.get === 'function') return context.get(name, false)
  } catch {
    // 可选服务不存在时，插件继续以降级模式运行。
  }
  return context?.[name]
}

/**
 * 统一生成 bounded JSON 工具输出，避免把大段日志直接塞进会话。
 */
const jsonOutput = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
}

/**
 * 通过 DSH Approval service 绑定真实用户的一次性推送授权。
 * @param {object} context 插件 Host 上下文
 * @param {object} exec 当前 Host 工具执行上下文
 * @param {object} target 推送目标摘要
 * @returns {Promise<void>} 仅在用户审批结果为 allowed-once 时返回
 * @throws {Error} 审批服务缺失、审批失败或用户拒绝时抛出门禁错误
 */
async function requirePushApproval(context, exec, target) {
  const approval = getService(context, 'approval')
  if (!approval || typeof approval.request !== 'function') {
    throw new Error('APPROVAL_UNAVAILABLE：当前 DSH 未提供用户审批服务，拒绝执行 git push。')
  }
  if (!exec || !exec.agent) {
    throw new Error('APPROVAL_UNAVAILABLE：推送必须由带有 DSH Agent 会话的工具调用发起。')
  }
  let outcome
  try {
    outcome = await approval.request({
      agent: exec.agent,
      toolName: 'openspec_delivery_push',
      ...(exec.callId ? { callId: exec.callId } : {}),
      reason: `推送 ${target.remote}/${target.branch} 的提交 ${String(target.commitHash || '').slice(0, 10)}`,
      displayReason: {
        en: `Push ${target.remote}/${target.branch} commit ${String(target.commitHash || '').slice(0, 10)}`,
        zh: `推送 ${target.remote}/${target.branch} 的提交 ${String(target.commitHash || '').slice(0, 10)}`,
      },
      ...(exec.signal ? { signal: exec.signal } : {}),
    })
  } catch (error) {
    throw new Error(`APPROVAL_FAILED：${error && error.message ? error.message : String(error)}`)
  }
  if (outcome !== 'allowed-once') {
    throw new Error(`APPROVAL_REQUIRED：DSH 用户审批结果为 ${String(outcome || 'unavailable')}，拒绝执行 git push。`)
  }
}

/** 创建插件工具集合；每个工具都复用同一份 lib.mjs 确定性实现与 DSH subagent 编排。 */
function createTools(ctx, rawConfig) {
  // volatile 字段会原地更新：每次调用读取一次，不能在 apply 时永久缓存。
  const currentConfig = () => normalizeConfig(rawConfig)
  const log = (message) => {
    try { ctx?.logger?.warn?.(`[dsh-openspec-delivery] ${message}`) } catch { /* 日志不可用时忽略 */ }
  }

  return [
    defineTool({
      name: 'openspec_delivery_config',
      description: 'Read the current OpenSpec delivery models, reasoning efforts and Git configuration. This is read-only.',
      parameters: {},
      output: jsonOutput,
      async execute() {
        const runtimeConfig = currentConfig()
        return {
          models: runtimeConfig.models,
          git: runtimeConfig.git,
          maxReviewRounds: runtimeConfig.maxReviewRounds,
          linkNodeModules: runtimeConfig.linkNodeModules,
          subagentProvider: runtimeConfig.subagentProvider,
          orchestration: 'plugin-subagent',
        }
      },
    }),
    defineTool({
      name: 'openspec_delivery_prepare',
      description: 'Only when the user requests OpenSpec delivery, create an isolated worktree and feature branch for their requirement. On success call openspec_delivery_run with the same changeId. Does not modify the main worktree, commit or push.',
      parameters: {
        changeId: { type: 'string', required: true, description: 'Lowercase kebab-case OpenSpec change id.' },
        requirement: { type: 'string', required: true, description: 'The original user requirement text.' },
        repo: { type: 'string', description: 'Optional absolute Git repository path; defaults to the current process directory.' },
        base: { type: 'string', description: 'Optional base branch or commit.' },
        branch: { type: 'string', description: 'Optional complete feature branch name.' },
        worktree: { type: 'string', description: 'Optional absolute worktree path.' },
        remote: { type: 'string', description: 'Optional Git remote override.' },
        linkNodeModules: { type: 'boolean', description: 'Whether to reuse repository node_modules through a directory symlink.' },
      },
      output: jsonOutput,
      async execute(args) {
        return prepareRun({
          change: args.changeId,
          requirement: args.requirement,
          ...(args.repo ? { repo: args.repo } : {}),
          ...(args.base ? { base: args.base } : {}),
          ...(args.branch ? { branch: args.branch } : {}),
          ...(args.worktree ? { worktree: args.worktree } : {}),
          ...(args.remote ? { remote: args.remote } : {}),
          ...(args.linkNodeModules !== undefined ? { linkNodeModules: args.linkNodeModules } : {}),
        }, currentConfig())
      },
    }),
    defineTool({
      name: 'openspec_delivery_run',
      description: 'Run a prepared OpenSpec delivery: planning, development, independent review with fixes, then commit on the feature branch. Wait for the result, check openspec_delivery_status and report any blockers. After commit, show the target and commit and ask before pushing. Never merges or archives.',
      parameters: {
        changeId: { type: 'string', required: true, description: 'OpenSpec change id previously created by openspec_delivery_prepare.' },
      },
      output: jsonOutput,
      async execute(args, exec) {
        if (!exec || !exec.agent) {
          throw new Error('openspec_delivery_run 必须由 DSH Agent 会话调用（缺少 exec.agent）。')
        }
        const runtimeConfig = currentConfig()
        const options = { change: args.changeId }
        const { state } = loadRun(options, runtimeConfig)
        if (state.status === 'committed' || state.status === 'pushed') {
          throw new Error(`INVALID_STATE：${state.changeId} 已处于 ${state.status} 状态，不能重复执行主流程；如需推送请使用 openspec_delivery_push。`)
        }
        const updatedAt = state.engine && typeof state.engine.updatedAt === 'string' ? Date.parse(state.engine.updatedAt) : NaN
        if (state.engine && state.engine.status === 'running' && Number.isFinite(updatedAt) && Date.now() - updatedAt < 15 * 60 * 1000) {
          throw new Error(`RUN_IN_PROGRESS：${state.changeId} 的交付流程仍在运行中，请等待当前工具调用结束。`)
        }
        const spawnAgent = createSubagentRunner({
          ctx,
          parent: exec.agent,
          backendName: runtimeConfig.subagentProvider,
          log,
        })
        const notify = createPhaseNotifier({ ctx, runId: state.runId, changeId: state.changeId, log })
        const finalize = async ({ changeId, commitSubject }) => finalizeRun({
          change: changeId,
          ...(commitSubject ? { 'commit-subject': commitSubject } : {}),
        }, runtimeConfig)
        const onProgress = async (patch) => { recordEngineState(options, runtimeConfig, patch) }
        return runDelivery({ run: state, spawnAgent, notify, finalize, onProgress, signal: exec.signal, log })
      },
    }),
    defineTool({
      name: 'openspec_delivery_status',
      description: 'Read one OpenSpec delivery run status, including worktree, branch, commit, dirty state, and task counts. This is read-only.',
      parameters: {
        changeId: { type: 'string', required: true, description: 'OpenSpec change id.' },
      },
      output: jsonOutput,
      async execute(args) {
        return statusRun({ change: args.changeId }, currentConfig())
      },
    }),
    defineTool({
      name: 'openspec_delivery_finalize',
      description: 'Run the deterministic OpenSpec artifact and task gates, then commit the isolated feature worktree. This never pushes or merges.',
      parameters: {
        changeId: { type: 'string', required: true, description: 'OpenSpec change id.' },
        commitSubject: { type: 'string', description: 'Optional one-line Conventional Commit subject.' },
      },
      output: jsonOutput,
      async execute(args) {
        return finalizeRun({
          change: args.changeId,
          ...(args.commitSubject ? { 'commit-subject': args.commitSubject } : {}),
        }, currentConfig())
      },
    }),
    defineTool({
      name: 'openspec_delivery_push_args',
      description: 'Read the push parameters (remote, branch, commit) for a committed OpenSpec delivery. This is read-only and does not push.',
      parameters: {
        changeId: { type: 'string', required: true, description: 'OpenSpec change id.' },
      },
      output: jsonOutput,
      async execute(args) {
        return pushArgsRun({ change: args.changeId }, currentConfig())
      },
    }),
    defineTool({
      name: 'openspec_delivery_push',
      description: 'Push one already committed OpenSpec feature branch only when the user has explicitly confirmed. The call is rejected unless confirmed is true; it never merges or force-pushes.',
      parameters: {
        changeId: { type: 'string', required: true, description: 'OpenSpec change id.' },
        confirmed: { type: 'boolean', required: true, description: 'Must be true only after an explicit user confirmation in the conversation.' },
      },
      output: jsonOutput,
      async execute(args, exec) {
        const runtimeConfig = currentConfig()
        const options = { change: args.changeId }
        const preview = pushArgsRun(options, runtimeConfig)
        if (args.confirmed !== true) {
          const target = preview.workflowArgs
          const shortHash = typeof target.commitHash === 'string'
            ? target.commitHash.slice(0, 10)
            : String(target.commitHash ?? '')
          throw new Error(`CONFIRMATION_REQUIRED：目标为 ${target.remote}/${target.branch}，提交 ${shortHash}；请先向用户展示该摘要并取得明确推送确认，再传 confirmed=true。`)
        }
        await requirePushApproval(ctx, exec, preview.workflowArgs)
        const { state } = loadRun(options, runtimeConfig)
        const notify = createPhaseNotifier({ ctx, runId: state.runId, changeId: state.changeId, log })
        if (state.status !== 'pushed') notify('已确认推送 → 正在推送分支 ' + state.branch)
        try {
          const result = pushRun({ ...options, confirmed: args.confirmed }, runtimeConfig)
          notify('分支 ' + state.branch + ' 已推送 → OpenSpec 交付全部完成')
          return result
        } catch (error) {
          notify('推送未成功 → 请查看会话中的原因')
          throw error
        }
      },
    }),
  ]
}

/** 在可选 Service 到位后注册资源；服务缺失时保持插件可加载。 */
function registerWhenAvailable(ctx, serviceName, register) {
  const service = getService(ctx, serviceName)
  if (service !== undefined) {
    register(ctx)
    return
  }
  if (ctx && typeof ctx.inject === 'function') {
    try {
      ctx.inject([serviceName], register)
    } catch {
      // 缺少可选服务时，仅跳过对应能力。
    }
  }
}

/** Host loader entry。 */
export function apply(ctx, rawConfig = {}) {
  normalizeConfig(rawConfig) // 在装载时也校验初始配置。
  const disposers = []
  const log = (message) => {
    try { ctx?.logger?.warn?.(`[dsh-openspec-delivery] ${message}`) } catch { /* 日志不可用时忽略 */ }
  }

  // 斜杠命令只把明确的交付请求送入当前会话；与自然语言请求共用工具和审批门禁。
  registerWhenAvailable(ctx, 'commands', (commandCtx) => {
    try {
      const dispose = getService(commandCtx, 'commands').register({
        name: 'openspec-delivery',
        description: 'OpenSpec 交付：方案、开发、独立审查并提交到功能分支，推送前确认。',
        input: { hint: '<需求>' },
        recordInput: false,
        handler({ agent, rawInput, signal }) {
          const requirement = rawInput.trim()
          if (!requirement) return { kind: 'error', text: '请在 /openspec-delivery 后输入需求。' }
          signal.throwIfAborted()
          agent.followup({
            id: randomUUID(),
            role: 'user',
            source: { kind: 'user' },
            content: [{ type: 'text', text: [
              '请用 OpenSpec 交付插件完成以下需求。先读取 openspec_delivery_config，再将需求原文和目标仓库绝对路径传给 openspec_delivery_prepare，成功后调用 openspec_delivery_run。',
              '请用 openspec_delivery_status 核实结果。工具不可用或流程失败时停止并报告，不要手动替代。提交后列出远端、分支和提交，等待我另行确认推送。',
              '', requirement,
            ].join('\n') }],
          })
          return { kind: 'success', text: 'OpenSpec 交付需求已加入当前会话。' }
        },
      })
      if (typeof dispose === 'function') disposers.push(dispose)
    } catch (error) {
      log(`command registration failed: ${String(error)}`)
    }
  })

  // 自有 Settings 页面负责编辑这些 volatile fields，关闭 Host 的自动配置表单，避免重复入口。
  if (ctx && typeof ctx.inject === 'function') {
    try {
      ctx.inject(['settings'], (settingsCtx) => {
        const settings = getService(settingsCtx, 'settings')
        if (!settings || typeof settings.configure !== 'function') return
        const dispose = settings.configure({ auto: false }, ctx.fiber)
        if (typeof dispose === 'function') disposers.push(dispose)
      })
    } catch (error) {
      log(`settings presentation registration failed: ${String(error)}`)
    }
  }

  registerWhenAvailable(ctx, 'tools', (toolCtx) => {
    const tools = getService(toolCtx, 'tools')
    if (!tools || typeof tools.register !== 'function') {
      log('tools service unavailable; delivery tools are not registered')
      return
    }
    try {
      for (const tool of createTools(ctx, rawConfig)) {
        const dispose = tools.register(tool)
        if (typeof dispose === 'function') disposers.push(dispose)
      }
    } catch (error) {
      log(`tool registration failed: ${String(error)}`)
    }
  })

  return () => {
    for (const dispose of [...disposers].reverse()) {
      try { dispose() } catch { /* 资源可能已由注入上下文清理 */ }
    }
  }
}
