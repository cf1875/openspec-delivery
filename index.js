/**
 * OpenSpec 交付插件 Host 入口。
 *
 * DSH 0.3.0-rc.3 起移除了原生 workflow 工具，插件改为自己实现阶段编排：
 * Host 端的 engine.mjs 通过 DSH `ctx.subagents.startActivation()` 按阶段启动
 * 子代理（每个阶段读取配置的模型和推理级别），完成后由 lib.mjs 做确定性
 * finalize；默认向本插件的 Client 发通知，也可以交给 dsh-pharos 或关闭。
 */
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import manifest from './package.json' with { type: 'json' }
import { getDeliveryStatus, runStoredDelivery } from './runtime/delivery.mjs'
import { DEFAULT_MAX_REVIEW_ROUNDS } from './runtime/engine.mjs'
import { createDeliveryNotifier, DEFAULT_NOTIFICATIONS, NOTIFICATION_MODES } from './runtime/notify.mjs'
import { createNotificationStream } from './runtime/notification-stream.mjs'
import { normalizeRetry } from './runtime/retry.mjs'
import {
  finalizeRun,
  loadRun,
  prepareRun,
  pushArgsRun,
  pushRun,
  readConfig,
  validateChangeId,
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
const DEFAULT_RETRY = normalizeRetry()

const notificationFields = {
  inAppOnly: '仅使用 DSH 页内提醒，不发送系统通知（内置通知）',
  plannerDone: '方案完成', developerDone: '开发或返工完成', reviewerDone: '独立审查完成',
  deliveryDone: '本地提交或推送成功', failure: '执行失败', paused: '交付暂停或需人工处理',
  retry: '自动重试', start: '阶段开始', progress: '子任务进度', backgroundOnly: '仅在后台提示成功（内置通知）',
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
  maxReviewRounds: z.number().default(DEFAULT_MAX_REVIEW_ROUNDS).volatile().description('review 失败后的最大返工轮数，必须是 0 到 5 的整数。'),
  retry: z.object({
    enabled: z.boolean().default(DEFAULT_RETRY.enabled).description('自动重试可恢复的阶段技术故障。'),
    maxRetries: z.natural().max(5).default(DEFAULT_RETRY.maxRetries).description('最多自动重试次数（0–5），不含首次执行。'),
    initialDelaySeconds: z.number().min(1).max(60).step(1).default(DEFAULT_RETRY.initialDelaySeconds).description('首次自动重试等待秒数（1–60）。'),
    backupOnInterrupt: z.boolean().default(DEFAULT_RETRY.backupOnInterrupt).description('中断时额外备份工作副本改动。'),
  }).default(DEFAULT_RETRY).volatile().description('阶段技术重试和中断备份，独立于审查返工次数。'),
  notifications: z.object({
    mode: z.union(NOTIFICATION_MODES).default(DEFAULT_NOTIFICATIONS.mode).description('内置通知、dsh-pharos 或关闭。'),
    ...Object.fromEntries(Object.entries(notificationFields).map(([key, label]) =>
      [key, z.boolean().default(DEFAULT_NOTIFICATIONS[key]).description(label)])),
  }).default({ ...DEFAULT_NOTIFICATIONS }).volatile().description('OpenSpec 交付通知，保存后按最新偏好发送。'),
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
  return readConfig({
    ...source,
    models: { planner: route('planner'), developer: route('developer'), reviewer: route('reviewer') },
  })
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

/** Git 在本机执行。不能拿 Host 进程的 cwd 代替会话目录，或把远程路径当作本地路径。 */
function sessionDirectory(ctx, agent) {
  if (!agent?.session) return undefined
  const directory = getService(ctx, 'workingDirectory')
  if (directory?.host?.(agent.session)) throw new Error('HOST_UNSUPPORTED：请在本地仓库会话中使用 OpenSpec 交付。')
  return directory?.get?.(agent.session)
}

function requireRepo(repo) {
  if (!repo || !path.isAbsolute(repo) || (process.platform === 'win32' && path.parse(repo).root.length === 1)) {
    throw new Error('REPO_REQUIRED：请通过 repo 指定当前 Git 仓库的绝对路径。')
  }
  return repo
}

/** defineTool 的顶层参数是开放对象。拒绝拼错的 changeId，避免误选仓库内的另一项交付。 */
function deliveryTarget(ctx, agent, { changeId, repo, ...extra }) {
  const unknown = Object.keys(extra)
  if (unknown.length) throw new Error(`INVALID_ARGS：不支持的参数 ${unknown.join(', ')}。`)
  if (changeId !== undefined) validateChangeId(changeId)
  if (changeId === undefined && repo === undefined) repo = sessionDirectory(ctx, agent)
  if (changeId === undefined || repo !== undefined) requireRepo(repo)
  return { changeId, repo }
}

function validateModelOverride({ provider, model, reasoningEffort }) {
  const validId = (id) => typeof id === 'string' && /^(?!-)[^\s"'`\x00-\x1f\x7f]+$/u.test(id)
  if (!validId(provider) || !validId(model) || (reasoningEffort !== undefined && !validId(reasoningEffort))) {
    throw new Error('INVALID_MODEL_OVERRIDE：换模型请同时指定 provider 和 model，可选 reasoningEffort，均须为非空 ID。')
  }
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
function createTools(ctx, rawConfig, stream) {
  const { publish } = stream
  // volatile 字段会原地更新：每次调用读取一次，不能在 apply 时永久缓存。
  const currentConfig = () => normalizeConfig(rawConfig)
  const preferences = () => unwrapVolatile(rawConfig?.notifications)
  const log = (message) => {
    try { ctx?.logger?.warn?.(`[dsh-openspec-delivery] ${message}`) } catch { /* 日志不可用时忽略 */ }
  }
  const notifier = (changeId, exec) => createDeliveryNotifier({
    ctx, changeId, sessionId: exec?.agent?.session?.id, preferences, publish, log,
  })

  return [
    defineTool({
      name: 'openspec_delivery_config',
      description: 'Read the OpenSpec delivery version, models, reasoning efforts, retry, notification and Git settings.',
      parameters: {},
      output: jsonOutput,
      async execute() {
        const runtimeConfig = currentConfig()
        return {
          version: manifest.version,
          models: runtimeConfig.models,
          git: runtimeConfig.git,
          maxReviewRounds: runtimeConfig.maxReviewRounds,
          retry: runtimeConfig.retry,
          notifications: runtimeConfig.notifications,
          builtinClientConnected: stream.connected(),
          builtinStreamStatus: stream.status(),
          linkNodeModules: runtimeConfig.linkNodeModules,
          subagentProvider: runtimeConfig.subagentProvider,
          orchestration: 'plugin-subagent',
        }
      },
    }),
    defineTool({
      name: 'openspec_delivery_prepare',
      description: 'Only for a new OpenSpec delivery: create an isolated worktree and feature branch, then call openspec_delivery_run once with the same changeId. Never repeat prepare to recover.',
      parameters: {
        changeId: { type: 'string', required: true, description: 'Lowercase kebab-case OpenSpec change id.' },
        requirement: { type: 'string', required: true, description: 'The original user requirement text.' },
        repo: { type: 'string', description: 'Absolute Git repository path; defaults to the local DSH session directory.' },
        base: { type: 'string', description: 'Optional base branch or commit.' },
        branch: { type: 'string', description: 'Optional complete feature branch name.' },
        worktree: { type: 'string', description: 'Optional absolute worktree path.' },
        remote: { type: 'string', description: 'Optional Git remote override.' },
        linkNodeModules: { type: 'boolean', description: 'Whether to reuse repository node_modules through a directory symlink.' },
      },
      output: jsonOutput,
      async execute(args, exec) {
        return prepareRun({
          change: args.changeId,
          requirement: args.requirement,
          repo: requireRepo(args.repo ?? sessionDirectory(ctx, exec?.agent)),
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
      description: 'Run a prepared OpenSpec delivery through review and feature-branch commit. Verify success with openspec_delivery_status. On pause or failure, report and stop; never loop or substitute manual work. Push needs separate confirmation and approval.',
      parameters: {
        changeId: { type: 'string', description: 'Prepared ID. Omit only with resume=true for the sole resumable run in this repo.' },
        repo: { type: 'string', description: 'Absolute repo for ID-less resume; defaults to the local DSH session directory.' },
        resume: { type: 'boolean', description: 'True only on explicit user request to continue a paused run.' },
        modelOverride: {
          type: 'object', additionalProperties: false,
          description: 'Explicitly requested switch for the current stage with resume=true only. If just a model is named, verify a unique provider or ask.',
          properties: {
            provider: { type: 'string', required: true },
            model: { type: 'string', required: true },
            reasoningEffort: { type: 'string', description: 'Effort ID; omit for the new model default.' },
          },
        },
      },
      output: jsonOutput,
      async execute({ resume = false, modelOverride, ...target }, exec) {
        if (!exec || !exec.agent) {
          throw new Error('openspec_delivery_run 必须由 DSH Agent 会话调用（缺少 exec.agent）。')
        }
        if (!resume && target.changeId === undefined) {
          throw new Error('CHANGE_ID_REQUIRED：新运行必须指定已准备的 changeId。')
        }
        if (modelOverride !== undefined) {
          if (!resume) throw new Error('INVALID_MODEL_OVERRIDE：只有明确要求手动续跑时才能传入 modelOverride（resume=true）。')
          validateModelOverride(modelOverride)
        }
        return runStoredDelivery({
          ...deliveryTarget(ctx, exec.agent, target), resume, modelOverride,
          config: currentConfig(), ctx, parent: exec.agent, signal: exec.signal, log, preferences, publish,
        })
      },
    }),
    defineTool({
      name: 'openspec_delivery_status',
      description: 'Read OpenSpec delivery progress and recovery options. A query never authorizes resume, commit or push.',
      parameters: {
        changeId: { type: 'string', description: 'Omit to list interrupted runs in this repository.' },
        repo: { type: 'string', description: 'Absolute repo for listing; defaults to the local DSH session directory.' },
      },
      output: jsonOutput,
      async execute(args, exec) {
        return getDeliveryStatus({ ...deliveryTarget(ctx, exec?.agent, args), config: currentConfig() })
      },
    }),
    defineTool({
      name: 'openspec_delivery_finalize',
      description: 'Check OpenSpec review, artifact and task gates, then commit the isolated worktree. Never use as a fallback for a paused or failed run.',
      parameters: {
        changeId: { type: 'string', required: true, description: 'OpenSpec change id.' },
        commitSubject: { type: 'string', description: 'Optional one-line Conventional Commit subject.' },
      },
      output: jsonOutput,
      async execute(args, exec) {
        const notify = notifier(validateChangeId(args.changeId), exec)
        try {
          const result = finalizeRun({
            change: args.changeId,
            ...(args.commitSubject ? { 'commit-subject': args.commitSubject } : {}),
          }, currentConfig())
          if (!result.alreadyCommitted) notify(null, { kind: 'deliveryDone', stage: 'commit', outcome: 'committed' })
          return result
        } catch (error) {
          notify(null, { kind: 'failure', stage: 'commit' })
          throw error
        }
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
        const notify = notifier(state.changeId, exec)
        if (state.status !== 'pushed') notify(null, { kind: 'start', stage: 'push' })
        try {
          const result = pushRun({ ...options, confirmed: args.confirmed }, runtimeConfig)
          if (!result.alreadyPushed) notify(null, { kind: 'deliveryDone', stage: 'push', outcome: 'pushed' })
          return result
        } catch (error) {
          notify(null, { kind: 'failure', stage: 'push' })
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

const COMMAND_HINT = '<需求> | status [changeId] | resume [changeId] [--provider <id> --model <id> [--effort <id>]]'
const RUN_GUIDE = [
  '成功后用同一 changeId 调用 openspec_delivery_status 核实结果。工具不可用、暂停或失败时停止并报告原因和下一步，不要自行循环续跑、重复 prepare 或手动替代。',
  '提交后列出远端、分支和提交，等待我另行确认推送并通过 DSH 一次性审批。',
].join('\n')

/** 保留 status / resume 两个子命令；解析失败不能降级为创建新需求。 */
function commandRequest(ctx, agent, input) {
  const [verb, ...tokens] = input.split(/\s+/)
  const action = verb.toLowerCase()
  if (action !== 'status' && action !== 'resume') {
    if (verb.startsWith('--') || /^(?:status|resume)(?:[=:：/?]|--)/i.test(verb)) throw new Error('子命令或选项格式错误。')
    return {
      label: '交付需求',
      text: [
        '请用 OpenSpec 交付插件完成以下新需求。先读取 openspec_delivery_config，再将需求原文和目标仓库绝对路径传给 openspec_delivery_prepare 一次，成功后用同一 changeId 调用 openspec_delivery_run 一次。',
        RUN_GUIDE, '', input,
      ].join('\n'),
    }
  }

  const args = {}
  if (tokens.length && !tokens[0].startsWith('-')) args.changeId = validateChangeId(tokens.shift())
  if (tokens.length) {
    if (action === 'status') throw new Error('status 只接受一个可选的 changeId。')
    const fields = new Map([['--provider', 'provider'], ['--model', 'model'], ['--effort', 'reasoningEffort']])
    const override = {}
    for (let i = 0; i < tokens.length; i += 2) {
      const field = fields.get(tokens[i])
      if (!field || Object.hasOwn(override, field) || !tokens[i + 1]) throw new Error('resume 选项未知、重复或缺少值。')
      override[field] = tokens[i + 1]
    }
    validateModelOverride(override)
    args.modelOverride = override
  }

  // 排队前固定本地会话目录；没有目录服务时，仍可由 Agent 补齐明确的绝对路径。
  let repoGuide = ''
  if (!args.changeId) {
    const repo = sessionDirectory(ctx, agent)
    if (repo !== undefined) args.repo = requireRepo(repo)
    else repoGuide = '调用时须补充当前仓库的绝对路径 repo；不确定时先问我。'
  }
  if (action === 'status') {
    return {
      label: '状态查询',
      text: `请只调用一次 openspec_delivery_status，参数：${JSON.stringify(args)}。${repoGuide}报告进度和可恢复项。只读查询不授权创建交付、续跑、提交或推送。工具不可用或失败时停止并报告，不要手动替代。`,
    }
  }
  args.resume = true
  return {
    label: '续跑请求',
    text: [
      `请从已有断点续跑 OpenSpec 交付，不要重新 prepare。只调用一次 openspec_delivery_run，参数：${JSON.stringify(args)}。${repoGuide}`,
      args.modelOverride ? '指定模型仅用于当前中断阶段，不修改默认设置。' : '沿用存档模型，不自行换模型。',
      '没有可恢复项时报告并停止；有多个候选时列出 changeId，等我选择，不要自行挑选。',
      RUN_GUIDE,
    ].join('\n'),
  }
}

/** Cordis 会将可构造的函数按类实例化；使用箭头函数让返回的清理回调在卸载时执行。 */
export const apply = (ctx, rawConfig = {}) => {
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
        description: 'OpenSpec 交付：输入新需求、用 status 查进度或用 resume 从断点续跑。推送需另行确认。',
        input: { hint: COMMAND_HINT },
        recordInput: false,
        handler({ agent, rawInput, signal }) {
          const input = rawInput.trim()
          if (!input) return { kind: 'error', text: `用法：/openspec-delivery ${COMMAND_HINT}` }
          signal.throwIfAborted()
          let request
          try {
            request = commandRequest(commandCtx, agent, input)
          } catch (error) {
            return { kind: 'error', text: `${error.message}\n用法：/openspec-delivery ${COMMAND_HINT}` }
          }
          agent.followup({
            id: randomUUID(),
            role: 'user',
            source: { kind: 'user' },
            content: [{ type: 'text', text: request.text }],
          })
          return { kind: 'success', text: `OpenSpec ${request.label}已加入当前会话。` }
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

  const stream = createNotificationStream()
  const mountStream = webCtx => {
    const server = webCtx.webServer ?? getService(webCtx, 'webServer')
    let timer, off, remaining = 3
    function attach() {
      try {
        off = stream.register(server)
      } catch {
        // 热替换期间新旧实例可能短暂重叠。只等待旧实例自行卸载，不抢占同名路由。
        if (stream.status() === 'duplicate-route' && remaining-- > 0) {
          timer = setTimeout(attach, 500)
          timer.unref?.()
        } else log('built-in notification stream unavailable; delivery remains enabled')
      }
    }
    attach()
    return () => { clearTimeout(timer); off?.() }
  }
  // 由可选注入的子上下文拥有路由，同步释放连接，避免重组时残留旧 handler。
  if (typeof ctx.inject === 'function') ctx.inject(['webServer'], mountStream)
  else if (getService(ctx, 'webServer')) {
    const dispose = mountStream(ctx)
    if (dispose) disposers.push(dispose)
  }

  registerWhenAvailable(ctx, 'tools', (toolCtx) => {
    const tools = getService(toolCtx, 'tools')
    if (!tools || typeof tools.register !== 'function') {
      log('tools service unavailable; delivery tools are not registered')
      return
    }
    try {
      for (const tool of createTools(ctx, rawConfig, stream)) {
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
