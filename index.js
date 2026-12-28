/**
 * OpenSpec 交付插件 Host 入口。
 *
 * DSH 0.3.0-rc.3 起移除了原生 workflow 工具，插件改为自己实现阶段编排：
 * Host 端的 engine.mjs 通过 DSH `ctx.subagents.startActivation()` 按阶段启动
 * 子代理（每个阶段读取配置的 provider/model），完成后由 lib.mjs 做确定性
 * finalize；阶段提醒仍以 workflow/phase 事件交给 dsh-pharos，不重复实现通知。
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { runDelivery } from './skills/openspec-delivery/engine.mjs'
import { createPhaseNotifier } from './skills/openspec-delivery/notify.mjs'
import { createSubagentRunner } from './skills/openspec-delivery/runner.mjs'
import {
  finalizeRun,
  loadRun,
  prepareRun,
  pushArgsRun,
  pushRun,
  recordEngineState,
  statusRun,
} from './skills/openspec-delivery/lib.mjs'

/** 插件包根目录，用于定位内置 skill 和 CLI 资源。 */
const PACKAGE_DIR = path.dirname(fileURLToPath(import.meta.url))
/** 内置 skill 目录，作为 skill 资源基准路径暴露给模型。 */
const SKILL_DIR = path.join(PACKAGE_DIR, 'skills', 'openspec-delivery')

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

/** DSH Loader 使用的插件配置 schema。 */
export const Config = z.object({
  models: z.object({
    planner: z.object({
      provider: z.string().default(DEFAULT_MODELS.planner.provider).description('方案阶段使用的模型 provider，例如 feishu。'),
      model: z.string().default(DEFAULT_MODELS.planner.model).description('方案阶段使用的模型 ID，例如 gpt-6-astra。'),
    }).default(DEFAULT_MODELS.planner).description('OpenSpec 方案阶段的模型路由。'),
    developer: z.object({
      provider: z.string().default(DEFAULT_MODELS.developer.provider).description('开发阶段使用的模型 provider，例如 feishu。'),
      model: z.string().default(DEFAULT_MODELS.developer.model).description('开发阶段使用的模型 ID，例如 deepseek-flash。'),
    }).default(DEFAULT_MODELS.developer).description('OpenSpec 开发与 review 返工阶段的模型路由。'),
    reviewer: z.object({
      provider: z.string().default(DEFAULT_MODELS.reviewer.provider).description('独立 Code Review 阶段使用的模型 provider，例如 feishu。'),
      model: z.string().default(DEFAULT_MODELS.reviewer.model).description('独立 Code Review 阶段使用的模型 ID，例如 gpt-6.3-astra。'),
    }).default(DEFAULT_MODELS.reviewer).description('独立 Code Review 阶段的模型路由。'),
  }).default(DEFAULT_MODELS).volatile().description('方案、开发、独立审查三个阶段的模型配置；每个阶段通过 DSH subagent 的 provider/model 路由执行。'),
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
  const git = source.git && typeof source.git === 'object' ? source.git : {}
  const route = (role) => ({
    provider: nonEmpty(models[role]?.provider, DEFAULT_MODELS[role].provider),
    model: nonEmpty(models[role]?.model, DEFAULT_MODELS[role].model),
  })
  const maxReviewRounds = source.maxReviewRounds === undefined ? 2 : source.maxReviewRounds
  if (!Number.isInteger(maxReviewRounds) || maxReviewRounds < 0 || maxReviewRounds > 5) {
    throw new Error('maxReviewRounds 必须是 0-5 的整数。')
  }
  return {
    configPath: null,
    stateDir: nonEmpty(git.stateDir ?? raw.stateDir, ''),
    subagentProvider: nonEmpty(source.subagentProvider, 'spawn'),
    models: {
      planner: route('planner'),
      developer: route('developer'),
      reviewer: route('reviewer'),
    },
    git: {
      remote: nonEmpty(git.remote, DEFAULT_GIT.remote),
      baseBranch: stringValue(git.baseBranch),
      branchPrefix: stringValue(git.branchPrefix, DEFAULT_GIT.branchPrefix),
      worktreeRoot: stringValue(git.worktreeRoot),
    },
    maxReviewRounds,
    linkNodeModules: source.linkNodeModules !== false,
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

/** 读取字符串配置；允许空字符串表示自动选择。 */
function stringValue(value, fallback = '') {
  return typeof value === 'string' ? value.trim() : fallback
}

/** 从内置 SKILL.md 中去掉 frontmatter，保留模型实际需要的说明正文。 */
function readSkillContent() {
  const source = readFileSync(path.join(SKILL_DIR, 'SKILL.md'), 'utf8')
  return source.replace(/^---\s*[\s\S]*?\s*---\s*/, '').trim()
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
function createTools(ctx, runtimeConfig) {
  const withConfig = (options = {}) => ({
    ...options,
    ...(runtimeConfig.stateDir ? { 'state-dir': runtimeConfig.stateDir } : {}),
  })
  const log = (message) => {
    try { ctx?.logger?.warn?.(`[dsh-openspec-delivery] ${message}`) } catch { /* 日志不可用时忽略 */ }
  }

  return [
    defineTool({
      name: 'openspec_delivery_config',
      description: 'Read the effective OpenSpec delivery model and Git configuration. This is read-only.',
      parameters: {},
      output: jsonOutput,
      async execute() {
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
      description: 'Create an isolated Git worktree and feature branch for an OpenSpec delivery run. This writes only the DSH delivery state and the new worktree; it does not modify the main worktree, call models, commit, or push.',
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
        return prepareRun(withConfig({
          change: args.changeId,
          requirement: args.requirement,
          ...(args.repo ? { repo: args.repo } : {}),
          ...(args.base ? { base: args.base } : {}),
          ...(args.branch ? { branch: args.branch } : {}),
          ...(args.worktree ? { worktree: args.worktree } : {}),
          ...(args.remote ? { remote: args.remote } : {}),
          ...(args.linkNodeModules !== undefined ? { linkNodeModules: args.linkNodeModules } : {}),
        }), runtimeConfig)
      },
    }),
    defineTool({
      name: 'openspec_delivery_run',
      description: 'Run the complete OpenSpec delivery pipeline for a prepared change using DSH subagents: planner → developer → independent reviewer (with fix rounds) → deterministic commit. Each stage uses its configured provider/model and stage notifications reuse dsh-pharos. This call waits for the whole pipeline and may take several minutes. Stops before push; never merges or archives.',
      parameters: {
        changeId: { type: 'string', required: true, description: 'OpenSpec change id previously created by openspec_delivery_prepare.' },
      },
      output: jsonOutput,
      async execute(args, exec) {
        if (!exec || !exec.agent) {
          throw new Error('openspec_delivery_run 必须由 DSH Agent 会话调用（缺少 exec.agent）。')
        }
        const options = withConfig({ change: args.changeId })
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
        const finalize = async ({ changeId, commitSubject }) => finalizeRun(withConfig({
          change: changeId,
          ...(commitSubject ? { 'commit-subject': commitSubject } : {}),
        }), runtimeConfig)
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
        return statusRun(withConfig({ change: args.changeId }), runtimeConfig)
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
        return finalizeRun(withConfig({
          change: args.changeId,
          ...(args.commitSubject ? { 'commit-subject': args.commitSubject } : {}),
        }), runtimeConfig)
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
        return pushArgsRun(withConfig({ change: args.changeId }), runtimeConfig)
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
        const options = withConfig({ change: args.changeId })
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
          const result = pushRun(withConfig({ change: args.changeId, confirmed: args.confirmed }), runtimeConfig)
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
      // 例如 profile 没有 skills/tools 时，仅跳过对应能力。
    }
  }
}

/** Host loader entry。 */
export function apply(ctx, rawConfig = {}) {
  const runtimeConfig = normalizeConfig(rawConfig)
  const disposers = []
  const log = (message) => {
    try { ctx?.logger?.warn?.(`[dsh-openspec-delivery] ${message}`) } catch { /* 日志不可用时忽略 */ }
  }

  registerWhenAvailable(ctx, 'skills', (skillCtx) => {
    const skills = getService(skillCtx, 'skills')
    if (!skills || typeof skills.register !== 'function') {
      log('skills service unavailable; bundled skill is not registered')
      return
    }
    try {
      const dispose = skills.register({
        name: 'openspec-delivery',
        description: '用插件自有的 DSH subagent 编排完成 OpenSpec 方案、开发、独立审查、提交与人工确认推送，并通过 dsh-pharos 发阶段通知。',
        whenToUse: '用户要求按 OpenSpec 交付流水线完成一个需求，或明确提到 openspec-delivery。',
        source: 'bundled',
        content: readSkillContent(),
        resourceBase: { kind: 'directory', path: SKILL_DIR },
      })
      if (typeof dispose === 'function') disposers.push(dispose)
    } catch (error) {
      log(`skill registration failed: ${String(error)}`)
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
      for (const tool of createTools(ctx, runtimeConfig)) {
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
