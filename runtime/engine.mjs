/** 阶段状态机。每个持久化的 stage 都是「下一项要做的工作」，不是最后一项成功的工作。 */
import { setTimeout as delay } from 'node:timers/promises'
import { blockingIssues, developerPrompt, plannerPrompt, reviewerPrompt, safeCommitSubject } from './prompts.mjs'
import { classifyFailure, normalizeRetry, retryDelayMs } from './retry.mjs'

export const DEFAULT_MAX_REVIEW_ROUNDS = 3
export const MAX_REVIEW_ROUNDS_LIMIT = 5
const roles = { planning: 'planner', development: 'developer', fix: 'developer', review: 'reviewer' }
const titles = { planning: '方案编写', development: '编码实现', fix: '返工修复', review: '独立审查', commit: '提交' }
const now = () => new Date().toISOString()
const text = (value, max = 2000) => typeof value === 'string' ? value.trim().slice(0, max) : ''
const entries = (value, max = 100) => Array.isArray(value) ? value.slice(0, max) : []
const strings = (value, max) => entries(value, max).map(item => text(item)).filter(Boolean)
const tests = value => entries(value, 50).map(item => ({
  command: text(item?.command, 500),
  exitCode: Number.isFinite(item?.exitCode) ? item.exitCode : null,
  summary: text(item?.summary, 500),
})).filter(item => item.command)

/** 最后一个代码块才是结论；损坏或截断时不能回退到之前的 pass 样例。 */
export function extractJsonObject(value) {
  if (typeof value !== 'string' || !value.trim()) return null
  const parts = value.split('```')
  if (parts.length % 2 === 0 || (parts.length > 1 && /[{}]/.test(parts.at(-1)))) return null
  const candidate = parts.length > 1 ? parts.at(-2).replace(/^\s*json\s*/i, '')
    : value.slice(value.indexOf('{'), value.lastIndexOf('}') + 1)
  try {
    const result = JSON.parse(candidate)
    return result && typeof result === 'object' && !Array.isArray(result) ? result : null
  } catch { return null }
}

export function parseStageResult(kind, value) {
  const raw = extractJsonObject(value)
  if (!raw) return { ok: false, error: '没有找到合法的 JSON 对象' }
  const summary = text(raw.summary)
  if (kind === 'planner') {
    if (!summary) return { ok: false, error: 'planner 结果缺少非空字符串 summary' }
    return { ok: true, value: {
      summary, commitSubject: text(raw.commitSubject, 121), artifacts: strings(raw.artifacts),
      assumptions: strings(raw.assumptions), openQuestions: strings(raw.openQuestions),
    } }
  }
  if (kind === 'developer') {
    const status = text(raw.status)
    if (!['implemented', 'blocked'].includes(status)) return { ok: false, error: 'developer 的 status 必须是 implemented 或 blocked' }
    return { ok: true, value: {
      status, summary, changedFiles: strings(raw.changedFiles, 200), tests: tests(raw.tests), blockers: strings(raw.blockers),
    } }
  }
  if (kind !== 'reviewer') return { ok: false, error: `未知阶段类型：${kind}` }
  const verdict = text(raw.verdict)
  if (!['pass', 'fail'].includes(verdict)) return { ok: false, error: 'reviewer 的 verdict 必须是 pass 或 fail' }
  if (!Number.isSafeInteger(raw.tasksRemaining) || raw.tasksRemaining < 0) return { ok: false, error: 'tasksRemaining 必须为非负整数' }
  // 不能因截断/丢弃不完整条目，把有阻塞项的结果错误归类为 pass。
  if (!Array.isArray(raw.issues) || raw.issues.length > 100) return { ok: false, error: '请提供最多 100 项的 issues 数组' }
  if (verdict === 'pass' && (!Array.isArray(raw.checks) || raw.checks.length > 100 || raw.checks.some(item =>
    !text(item?.name) || !['passed', 'skipped'].includes(text(item?.status).toLowerCase())))) {
    return { ok: false, error: '通过的审查不能包含失败或无效的验证项' }
  }
  const issues = []
  for (const item of raw.issues) {
    const description = text(item?.description)
    const severity = text(item?.severity).toLowerCase()
    if (!description) {
      if (verdict === 'pass' && (severity === 'critical' || severity === 'high')) return { ok: false, error: '阻塞问题缺少说明' }
      continue
    }
    const dimension = text(item.dimension).toLowerCase()
    issues.push({
      severity: ['critical', 'high', 'medium', 'low'].includes(severity) ? severity : 'low',
      dimension: ['spec', 'standards', 'verification'].includes(dimension) ? dimension : 'standards',
      file: text(item.file, 500), description, suggestion: text(item.suggestion),
    })
  }
  const checks = entries(raw.checks).map(item => {
    const status = text(item?.status).toLowerCase()
    return { name: text(item?.name, 500), status: ['passed', 'failed'].includes(status) ? status : 'skipped', evidence: text(item?.evidence) }
  }).filter(item => item.name)
  return { ok: true, value: { verdict, summary, issues, checks, tasksRemaining: raw.tasksRemaining } }
}

export function isAbortError(error, signal) {
  return Boolean(signal?.aborted || error?.name === 'AbortError' || error?.stopReason === 'aborted' ||
    ['ABORT_ERR', 'ABORTED', 'CANCELLED'].includes(error?.code))
}

function required(value, name) {
  if (!text(value)) throw new Error('runDelivery 缺少必填参数：' + name)
  return value.trim()
}

function route(value, name) {
  if (!text(value?.provider) || !text(value?.model)) throw new Error(`${name} 必须包含非空的 provider 与 model。`)
  if (value.reasoningEffort != null && typeof value.reasoningEffort !== 'string') throw new Error(`${name}.reasoningEffort 必须是字符串。`)
  const effort = value.reasoningEffort?.trim()
  return { provider: value.provider.trim(), model: value.model.trim(), ...(effort ? { reasoningEffort: effort } : {}) }
}

const checkpointKey = (stage, round) => stage === 'review' || stage === 'fix' ? `${stage}:${round}` : stage
const passed = review => review?.verdict === 'pass' && review.tasksRemaining === 0 && !blockingIssues(review).length &&
  !review.checks?.some(item => item.status === 'failed')

/** 兼容 0.6 的中断记录。没有上游成功证据时，不能推测已完成，更不能静默回到方案阶段。 */
export function recoveryCursor(run) {
  const invalid = message => { throw Object.assign(new Error(`CHECKPOINT_INVALID：${message}`), { code: 'CHECKPOINT_INVALID' }) }
  if (run.status && run.status !== 'prepared') invalid(`交付状态 ${run.status} 不支持重复运行。`)
  const e = run.engine
  if (e == null) return { stage: 'planning', round: 0 }
  if (e.checkpointVersion != null && e.checkpointVersion !== 1) invalid('断点版本不受支持。')
  if (!['running', 'paused', 'failed', 'cancelled', 'needs-human', 'commit-failed'].includes(e.status)) invalid('运行状态不可恢复。')
  if (e.retryCount != null && (!Number.isInteger(e.retryCount) || e.retryCount < 0 || e.retryCount > 5)) invalid('重试次数无效。')
  if (e.nextRetryAt != null && (!Number.isFinite(Date.parse(e.nextRetryAt)) || Date.parse(e.nextRetryAt) > Date.now() + 1_000_000)) invalid('退避时间无效。')
  let stage = e.stage
  const round = e.reviewRound ?? 0
  if (!Object.hasOwn(titles, stage)) invalid('未知阶段。')
  if (stage === 'planning' && !e.checkpointVersion && text(e.planSummary) && text(e.commitSubject)) stage = 'development'
  if (stage !== 'planning' && !text(e.planSummary)) invalid('缺少已完成的方案。')
  const max = run.maxReviewRounds ?? DEFAULT_MAX_REVIEW_ROUNDS
  if (!Number.isInteger(round) || (['planning', 'development'].includes(stage) ? round !== 0 : round < 1 || round > max + 1)) {
    invalid('审查轮次与阶段不一致。')
  }
  if (round > 0 && (!e.lastDeveloper || (e.lastDeveloper.status && e.lastDeveloper.status !== 'implemented') ||
    !Array.isArray(e.lastDeveloper.changedFiles) || !Array.isArray(e.lastDeveloper.tests))) {
    invalid('缺少开发完成记录。')
  }
  if (stage === 'fix' && (round > max || !['pass', 'fail'].includes(e.review?.verdict) || !Array.isArray(e.review?.issues) || passed(e.review))) {
    invalid('缺少本轮未通过的审查意见或已耗尽返工次数。')
  }
  if (stage === 'commit' && (!e.reviewPassed || !passed(e.review) || !e.reviewTree)) stage = 'review'
  if (stage === 'review' && round > 1 && !e.previousReview && !e.review) invalid('缺少上一轮审查意见。')
  return { stage, round }
}

function stageRequest(run, engine, recovery) {
  const { stage, reviewRound: round, review } = engine
  const role = roles[stage]
  let prompt, label = role
  if (stage === 'planning') prompt = plannerPrompt(run, recovery)
  if (stage === 'development') prompt = developerPrompt(run, null, 0, recovery)
  if (stage === 'fix') {
    const feedback = review.tasksRemaining > 0
      ? { ...review, summary: `${review.summary}（tasks.md 仍未勾选 ${review.tasksRemaining} 项）` } : review
    prompt = developerPrompt(run, feedback, round, recovery)
    label = `developer-fix-${round}`
  }
  if (stage === 'review') {
    const previous = review && !passed(review) ? review : engine.previousReview
    prompt = reviewerPrompt(run, round, previous, recovery)
    label = `reviewer-${round}`
  }
  return { stage, round, role, cwd: run.worktreePath, label: 'openspec-delivery:' + label, prompt }
}

async function executeAgent(spawnAgent, request) {
  const raw = await spawnAgent(request)
  if (raw?.ok === false || (raw?.stopReason && raw.stopReason !== 'completed')) throw raw
  const output = typeof raw === 'string' ? raw : raw?.text
  const parsed = parseStageResult(request.role, output)
  if (!parsed.ok) throw Object.assign(new Error(`返回的结果不符合 JSON 协议：${parsed.error}`), {
    code: text(output) ? 'INVALID_OUTPUT' : 'NO_RESULT',
  })
  return parsed.value
}

/** 不把代理原始输出或上游错误响应写入检查点。 */
function failureMessage(failure, error) {
  const status = failure.httpStatus ? `HTTP ${failure.httpStatus} · ` : ''
  const hint = {
    INVALID_OUTPUT: '返回结果不符合 JSON 协议', NO_RESULT: '子代理没有返回结果',
    TIMEOUT: '模型请求超时', AUTH_ERROR: '请检查模型认证与权限', MODEL_ROUTE_ERROR: '模型路由不可用',
    INVALID_PARAMETER: '请检查模型参数与推理级别', REFUSAL: '模型拒绝了本次请求',
    CONTEXT_LENGTH_EXCEEDED: '请求上下文过长', NETWORK_ERROR: '网络连接失败',
  }[failure.code]
  const code = error?.code === 'MODEL_ROUTE_NOT_ALLOWED' ? error.code : failure.code
  return `${status}${code}：${hint || '子代理未正常完成，请核对该阶段的模型和子代理记录'}`
}

/**
 * 测试可注入 spawnAgent、sleep、inspect、tree、backup、finalize 与 onProgress。
 * Host 通过 delivery.mjs 在同一独占锁下实现这些回调；通知降级，关键状态落盘则必须成功。
 */
export async function runDelivery(deps) {
  const run = { ...deps?.run }
  for (const field of ['changeId', 'requirement', 'worktreePath', 'repoRoot', 'branch', 'baseSha', 'today']) run[field] = required(run[field], field)
  const { changeId, worktreePath, branch } = run
  const models = {}
  for (const role of ['planner', 'developer', 'reviewer']) models[role] = route(run.models?.[role], `models.${role}`)
  run.maxReviewRounds ??= DEFAULT_MAX_REVIEW_ROUNDS
  if (!Number.isInteger(run.maxReviewRounds) || run.maxReviewRounds < 0 || run.maxReviewRounds > MAX_REVIEW_ROUNDS_LIMIT) {
    throw new Error(`maxReviewRounds 必须是 0-${MAX_REVIEW_ROUNDS_LIMIT} 的整数。`)
  }
  for (const name of ['spawnAgent', 'finalize']) if (typeof deps[name] !== 'function') throw new Error(`runDelivery 缺少 ${name} 回调。`)
  const retry = normalizeRetry(run.retry)
  const signal = deps.signal
  const cursor = recoveryCursor(run)
  const original = run.engine
  if (cursor.stage === 'commit' && (!deps.tree || await deps.tree() !== original.reviewTree)) cursor.stage = 'review'
  let override = deps.modelOverride ? route(deps.modelOverride, 'modelOverride') : null
  if (override && (!original || cursor.stage === 'commit')) throw new Error('只能在手动恢复子代理阶段时更换模型。')
  let engine = {
    ...original, checkpointVersion: 1, stage: cursor.stage, reviewRound: cursor.round,
    startedAt: original?.startedAt || now(), checkpoints: original?.checkpoints ?? {},
    reviewPassed: cursor.stage === 'commit', reviewTree: cursor.stage === 'commit' ? original.reviewTree : null,
    commitSubject: safeCommitSubject(original?.commitSubject, changeId),
  }
  const key = () => checkpointKey(engine.stage, engine.reviewRound)
  const current = () => engine.checkpoints[key()] || {}
  const attempts = () => current().attempts || 0
  // 首参兼容旧通知器。推进断点后，完成事件显式携带推进前的阶段和轮次。
  const notify = (title, event) => {
    const warn = async () => {
      try { await deps.log?.('phase notification failed') } catch { /* 通知日志不能遮蔽交付错误 */ }
    }
    try {
      Promise.resolve(deps.notify?.(title, { stage: engine.stage, round: engine.reviewRound, ...event })).catch(warn)
    } catch { warn() }
  }
  const http = status => Number.isInteger(status) && status >= 400 && status < 600 ? { httpStatus: status } : {}
  const start = () => {
    const { stage, reviewRound: round } = engine
    notify(`开始${titles[stage]}${round ? `（第 ${round} 轮）` : ''}`, { kind: 'start' })
  }
  async function save(patch, checkpoint) {
    const next = { ...engine, ...patch }
    if (checkpoint) next.checkpoints = {
      ...engine.checkpoints, [key()]: { ...current(), ...checkpoint, updatedAt: now() },
    }
    try { await deps.onProgress?.(next) } catch (error) {
      notify('断点保存失败 → 已停止，不再启动下一阶段，请先检查交付状态', { kind: 'failure' })
      throw Object.assign(new Error(`CHECKPOINT_WRITE_FAILED：${error.message}`, { cause: error }), { code: 'CHECKPOINT_WRITE_FAILED' })
    }
    engine = next
  }
  async function stop(status, message, event, patch = {}, title) {
    const { stage, reviewRound } = engine
    const resume = { available: true, stage, command: `/openspec-delivery resume ${changeId}` }
    const liveTasks = patch.liveTasks ?? engine.liveTasks ?? null
    await save({ ...patch, status, message, completedAt: now(), nextRetryAt: null, resume }, { status, tasks: liveTasks })
    notify(title || `${titles[stage]}已暂停 → ${message}；可用 ${resume.command} 继续`, event)
    return {
      status, stage, changeId, branch, worktreePath, reviewRound, message, resume,
      planSummary: engine.planSummary ?? null, blockers: engine.blockers ?? [], tests: engine.tests ?? [], liveTasks,
      review: engine.review ?? null, lastError: engine.lastError ?? null, backup: engine.backup ?? null, backupWarning: engine.backupWarning ?? null,
    }
  }
  async function capture() {
    if (!['development', 'fix'].includes(engine.stage)) return {}
    const patch = {}
    try { patch.liveTasks = (await inspect(true, false)).tasks ?? null } catch { /* 保留先前的计数，不替换原始错误 */ }
    if (!retry.backupOnInterrupt || !deps.backup) return patch
    try { return { ...patch, backup: await deps.backup(), backupWarning: null } } catch {
      return { ...patch, backup: null, backupWarning: '无法另存补丁；请保留原工作副本。' }
    }
  }
  async function cancel() {
    return stop('cancelled', '用户取消或会话中断，未自动重试。', { kind: 'paused', reason: 'cancelled' },
      await capture(), '交付运行被中断 → 已保留当前阶段，等待手动恢复')
  }
  const active = { status: 'running', completedAt: null, message: null, resume: null, nextRetryAt: null }
  // 写入上一阶段成功证据和下一阶段游标，不留「完成但尚未推进」的中间状态。
  async function advance(stage, round, data) {
    await save({ ...active, ...data, stage, reviewRound: round, lastError: null, blockers: [], retryCount: 0 }, { status: 'completed' })
    override = null
  }
  const inspect = (artifacts, changes) => deps.inspect?.({ artifacts, changes }) ?? {}
  let recovering = Boolean(original)
  let compact = Boolean(original?.lastError?.compact)
  // 用户手动恢复已暂停阶段会重新给一份预算；崩溃时仍在执行/退避的阶段沿用原预算和等待截止时间。
  const interrupted = original?.status === 'running' && original.stage === cursor.stage
  let retryCount = interrupted ? original.retryCount ?? 0 : 0
  const nextRetryAt = interrupted ? original.nextRetryAt ?? null : null
  const retryLimit = failure => Number.isInteger(failure?.maxRetries) && failure.maxRetries >= 0
    ? Math.min(retry.maxRetries, failure.maxRetries) : retry.maxRetries
  const retryEvent = (ms, failure) => ({
    kind: 'retry', retryCount, limit: retryLimit(failure), delaySeconds: Math.ceil(ms / 1000), ...http(failure?.httpStatus),
  })
  const wait = async ms => {
    try { await (deps.sleep ?? delay)(ms, undefined, { signal }) } catch (error) {
      if (isAbortError(error, signal)) return false
      throw error
    }
    return !signal?.aborted
  }
  const firstTitle = recovering ? `恢复${titles[engine.stage]}${cursor.round ? `（第 ${cursor.round} 轮）` : ''} → 沿用原工作副本` : '① 需求已确认 → 开始编写 OpenSpec 方案'
  await save({ ...active, retryCount, nextRetryAt, ...(recovering ? { resumedAt: now() } : {}) })
  notify(firstTitle, { kind: 'start' })
  const remaining = Date.parse(nextRetryAt) - Date.now()
  if (remaining > 0) {
    notify(`延续中断前的退避 → 约 ${Math.ceil(remaining / 1000)} 秒后再试`, retryEvent(remaining, engine.lastError))
    if (!await wait(remaining)) return cancel()
  }
  while (engine.stage !== 'commit') {
    if (signal?.aborted) return cancel()
    const { stage, reviewRound: round } = engine
    const evidence = await inspect(stage !== 'planning', recovering)
    const recovery = recovering ? {
      attempt: attempts() + 1, compact, tasks: evidence.tasks ?? null, changes: evidence.summary ?? evidence.changes ?? [],
      requirement: run.requirement,
      tests: engine.tests ?? engine.lastDeveloper?.tests ?? [], blockers: engine.blockers ?? [], planSummary: engine.planSummary || '',
      reason: engine.lastError?.code || 'RESUME',
    } : undefined
    const request = stageRequest(run, engine, recovery)
    const selection = override || models[request.role]
    const priorTree = stage === 'review' ? await deps.tree?.() : null
    await save({ ...active, retryCount, liveTasks: evidence.tasks ?? null }, {
      status: 'running', attempts: attempts() + 1, retryCount, model: selection,
    })
    if (signal?.aborted) return cancel()
    // 初次方案和手动恢复已由 firstTitle 通知；自动重试只报告退避，不重复发开始。
    if (!recovering && stage !== 'planning') start()
    if (recovery?.tasks && roles[stage] === 'developer') {
      const { checked, unchecked } = recovery.tasks
      if (Number.isSafeInteger(checked) && checked >= 0 && Number.isSafeInteger(unchecked) && unchecked >= 0 &&
        Number.isSafeInteger(checked + unchecked)) {
        const total = checked + unchecked
        notify(`正在恢复开发现场 → 已勾选 ${checked}/${total} 项，核对已有代码并补全剩余工作`, { kind: 'progress', checked, total })
      }
    }
    let result
    try {
      result = await executeAgent(deps.spawnAgent, { ...request, ...selection, signal })
    } catch (error) {
      if (isAbortError(error, signal)) return cancel()
      const failure = classifyFailure(error)
      if (failure.code === 'ABORTED') return cancel()
      const message = failureMessage(failure, error)
      const limit = retryLimit(failure)
      const patch = { lastError: { ...failure, at: now() }, ...(await capture()) }
      if (!retry.enabled || !failure.retryable || retryCount >= limit) {
        return stop('paused', message, { kind: 'failure', ...http(failure.httpStatus) }, patch)
      }
      retryCount++
      const ms = retryDelayMs(retry, failure, retryCount)
      const nextRetryAt = new Date(Date.now() + ms).toISOString()
      await save({ ...patch, message, retryCount, nextRetryAt }, { status: 'retrying', retryCount })
      notify(`${titles[stage]}异常：${message} → ${Math.ceil(ms / 1000)} 秒后重试 ${retryCount}/${limit}`, retryEvent(ms, failure))
      if (!await wait(ms)) return cancel()
      recovering = true
      compact ||= failure.compact
      continue
    }
    if (signal?.aborted) return cancel()
    retryCount = 0
    recovering = false
    compact = false
    if (stage === 'planning') {
      try { await inspect(true, false) } catch (error) { return stop('paused', error.message, { kind: 'paused', reason: 'guard' }) }
      await advance('development', 0, {
        planSummary: result.summary, assumptions: result.assumptions, openQuestions: result.openQuestions,
        commitSubject: safeCommitSubject(result.commitSubject, changeId),
      })
      notify('① OpenSpec 方案完成 → 开始编码实现', { kind: 'plannerDone', stage, round })
      continue
    }
    if (stage === 'development' || stage === 'fix') {
      if (result.status === 'blocked') {
        return stop('needs-human', result.summary || '需要人工处理', { kind: 'paused', reason: 'blocked' },
          { blockers: result.blockers, tests: result.tests, lastError: null, ...(await capture()) },
          `${titles[stage]}被阻塞 → 流程已停止，等待你处理`)
      }
      await advance('review', round + 1, { lastDeveloper: result, tests: result.tests, previousReview: stage === 'fix' ? engine.review : null })
      notify(round ? `修复完成 → 开始第 ${round + 1} 轮独立 Code Review` : '② 编码实现完成 → 开始独立 Code Review',
        { kind: 'developerDone', stage, round })
      continue
    }
    // 不能把审查期间被替换的内容或伪报的剩余任务数交给 finalize。
    const after = await inspect(true, false)
    if (deps.tree && await deps.tree() !== priorTree) {
      return stop('paused', '审查期间工作副本内容发生变化，请核对后重新进行本轮审查。', { kind: 'paused', reason: 'guard' },
        { reviewPassed: false, reviewTree: null })
    }
    if (after.tasks) result.tasksRemaining = Math.max(result.tasksRemaining, after.tasks.unchecked)
    if (passed(result)) {
      await advance('commit', round, { review: result, reviewPassed: true, reviewTree: priorTree })
      notify(`③ Code Review 通过 → 开始提交代码到 ${branch}`, { kind: 'reviewerDone', stage, round, verdict: 'pass' })
    } else if (round > run.maxReviewRounds) {
      const message = `Code Review 连续 ${round} 轮未通过`
      return stop('needs-human', message, { kind: 'paused', reason: 'rounds' }, { review: result, lastError: null },
        `${message} → 流程已停止，等待你处理`)
    } else {
      await advance('fix', round, { review: result })
      notify(`Code Review 第 ${round} 轮未通过 → 退回修复（阻塞问题 ${blockingIssues(result).length} 个）`,
        { kind: 'reviewerDone', stage, round, verdict: 'fail' })
    }
  }
  if (signal?.aborted) return cancel()
  await save(active, { status: 'running', attempts: attempts() + 1 })
  if (signal?.aborted) return cancel()
  if (cursor.stage !== 'commit') start()
  let release
  try {
    release = await deps.finalize({ changeId, commitSubject: engine.commitSubject })
    if (release?.ok !== true) throw new Error(release?.message || release?.error?.message || 'finalize 没有返回成功结果。')
  } catch (error) {
    return stop('commit-failed', error.message || String(error), { kind: 'failure' }, {}, '提交未成功 → 请核对工作副本和 Git 状态后恢复')
  }
  const { review, reviewRound, planSummary, assumptions = [], openQuestions = [] } = engine
  const commitHash = release.commitHash
  const commitSubject = release.commitSubject || engine.commitSubject
  const filesChanged = release.filesChanged || []
  await save({ status: 'ready-to-push', reviewRounds: reviewRound, commitHash, commitSubject, filesChanged, completedAt: now(), lastError: null }, { status: 'completed' })
  notify(`④ 已提交 ${String(commitHash).slice(0, 10)} → 等待你确认是否推送`, { kind: 'deliveryDone', outcome: 'committed' })
  return {
    status: 'ready-to-push', changeId, runId: run.runId || null, branch, worktreePath, remote: run.remote,
    commitHash, commitSubject, filesChanged, planSummary, assumptions, openQuestions, reviewRounds: reviewRound,
    review: { verdict: review.verdict, summary: review.summary, issues: review.issues, tasksRemaining: review.tasksRemaining },
    next: '请询问用户是否推送到远端；只有用户确认后才能调用 openspec_delivery_push。',
  }
}
