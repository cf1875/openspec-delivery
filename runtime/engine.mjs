/**
 * OpenSpec 交付流水线的阶段编排引擎（插件自有实现，不依赖 DSH 原生 workflow）。
 *
 * 流程与旧 workflow.js 一致：
 *   planner（OpenSpec 方案）→ developer（编码实现）→ reviewer（独立审查，可返工 N 轮）
 *   → 确定性 finalize（提交到功能分支）→ 停在 ready-to-push，等待用户确认后由 push 工具推送。
 *
 * 引擎本身不导入任何 DSH 模块，所有外部能力通过依赖注入完成，便于单元测试：
 *   - spawnAgent({ stage, role, label, prompt, provider, model, reasoningEffort?, signal })
 *       由 runner.mjs 用 DSH `ctx.subagents.startActivation` 实现，返回最终文本；
 *   - notify(title)            由 notify.mjs 发送 dsh-pharos 订阅的 workflow/phase 事件；
 *   - finalize({ changeId, commitSubject })  由 Host 工具调用 lib.mjs 的 finalizeRun；
 *   - onProgress(patch)        把阶段进度写回运行状态，供 status 工具查询。
 *
 * 子代理的结构化结果通过 prompts.mjs 约定的 JSON 代码块协议传回，由本文件解析并校验。
 */

import {
  blockingIssues,
  developerPrompt,
  plannerPrompt,
  reviewerPrompt,
  safeCommitSubject,
} from './prompts.mjs'

/** 默认最大 review 返工轮数（与旧 workflow 一致：最多 1 + 2 = 3 轮 review）。 */
export const DEFAULT_MAX_REVIEW_ROUNDS = 2

/** 单次交付允许的最大 review 返工轮数上限。 */
export const MAX_REVIEW_ROUNDS_LIMIT = 5

/** 子代理输出中需要保留的最大 issue / check / 数组长度，避免状态文件无限增长。 */
const MAX_LIST_ITEMS = 100
const MAX_TEXT_ITEMS = 200

/** 阶段返回结果无法解析或子代理异常终止时抛出，由流程转换成 failed 状态。 */
export class StageFailure extends Error {
  constructor(stage, message, details = {}) {
    super(message)
    this.name = 'StageFailure'
    this.stage = stage
    this.details = details
  }
}

/** 用户中断/会话取消时抛出，由流程转换成 cancelled 状态，不当作普通失败。 */
export class FlowAbort extends Error {
  constructor(stage) {
    super('交付运行被中断')
    this.name = 'FlowAbort'
    this.stage = stage
  }
}

/** 去掉换行并截断一段文本，用于错误信息里的原始输出预览。 */
export function previewText(text, max = 280) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length > max ? flat.slice(0, max) + '…' : flat
}

/** 把任意输出归一化为字符串数组（去空、去非字符串并限长）。 */
function stringArray(value, max = MAX_LIST_ITEMS) {
  if (!Array.isArray(value)) return []
  return value
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter((item) => item !== '')
    .slice(0, max)
}

/** 归一化 tests 数组：每项保留 command / exitCode / summary。 */
function normalizeTests(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value.slice(0, 50)) {
    if (!item || typeof item !== 'object') continue
    const command = typeof item.command === 'string' ? item.command.trim() : ''
    if (command === '') continue
    const exitCode = typeof item.exitCode === 'number' && Number.isFinite(item.exitCode) ? item.exitCode : null
    out.push({
      command: command.slice(0, 500),
      exitCode,
      summary: typeof item.summary === 'string' ? item.summary.trim().slice(0, 500) : '',
    })
  }
  return out
}

const ISSUE_SEVERITIES = new Set(['critical', 'high', 'medium', 'low'])
const ISSUE_DIMENSIONS = new Set(['spec', 'standards', 'verification'])
const CHECK_STATUSES = new Set(['passed', 'failed', 'skipped'])

/** 归一化 review 的 issues 数组；缺 description 的条目不保留。 */
function normalizeIssues(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value.slice(0, MAX_LIST_ITEMS)) {
    if (!item || typeof item !== 'object') continue
    const description = typeof item.description === 'string' ? item.description.trim() : ''
    if (description === '') continue
    const severity = String(item.severity ?? '').toLowerCase()
    const dimension = String(item.dimension ?? '').toLowerCase()
    out.push({
      severity: ISSUE_SEVERITIES.has(severity) ? severity : 'low',
      dimension: ISSUE_DIMENSIONS.has(dimension) ? dimension : 'standards',
      file: typeof item.file === 'string' ? item.file.trim().slice(0, 500) : '',
      description: description.slice(0, 2000),
      suggestion: typeof item.suggestion === 'string' ? item.suggestion.trim().slice(0, 2000) : '',
    })
  }
  return out
}

/** 归一化 review 的 checks 数组；未知 status 按 skipped 记录。 */
function normalizeChecks(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value.slice(0, MAX_LIST_ITEMS)) {
    if (!item || typeof item !== 'object') continue
    const name = typeof item.name === 'string' ? item.name.trim() : ''
    if (name === '') continue
    const status = String(item.status ?? '').toLowerCase()
    out.push({
      name: name.slice(0, 500),
      status: CHECK_STATUSES.has(status) ? status : 'skipped',
      evidence: typeof item.evidence === 'string' ? item.evidence.trim().slice(0, 2000) : '',
    })
  }
  return out
}

/**
 * 从模型文本里提取 JSON 对象。
 * 优先取最后一个 ```json 代码块；其次整段文本；最后尝试首尾花括号之间的内容。
 * @param {string} text 子代理最终输出
 * @returns {object|null} 解析出的对象；失败返回 null
 */
export function extractJsonObject(text) {
  if (typeof text !== 'string' || text.trim() === '') return null
  const candidates = []
  const fenceRe = /```(?:json|JSON)?\s*\r?\n?([\s\S]*?)```/g
  let match
  while ((match = fenceRe.exec(text)) !== null) candidates.push(match[1].trim())
  candidates.reverse()
  candidates.push(text.trim())
  const first = text.indexOf('{')
  const last = text.lastIndexOf('}')
  if (first >= 0 && last > first) candidates.push(text.slice(first, last + 1))
  for (const candidate of candidates) {
    if (candidate === '') continue
    try {
      const value = JSON.parse(candidate)
      if (value && typeof value === 'object' && !Array.isArray(value)) return value
    } catch {
      // 尝试下一个候选
    }
  }
  return null
}

/**
 * 解析并校验某个阶段的结构化返回结果。
 * @param {'planner'|'developer'|'reviewer'} kind 阶段类型
 * @param {string} text 子代理最终输出文本
 * @returns {{ok: true, value: object} | {ok: false, error: string}}
 */
export function parseStageResult(kind, text) {
  const raw = extractJsonObject(text)
  if (!raw) return { ok: false, error: '没有找到合法的 JSON 对象' }
  if (kind === 'planner') {
    const summary = typeof raw.summary === 'string' ? raw.summary.trim() : ''
    if (summary === '') return { ok: false, error: 'planner 结果缺少非空字符串 summary' }
    return {
      ok: true,
      value: {
        summary: summary.slice(0, 2000),
        commitSubject: typeof raw.commitSubject === 'string' ? raw.commitSubject.trim() : '',
        artifacts: stringArray(raw.artifacts),
        assumptions: stringArray(raw.assumptions),
        openQuestions: stringArray(raw.openQuestions),
      },
    }
  }
  if (kind === 'developer') {
    const status = typeof raw.status === 'string' ? raw.status.trim() : ''
    if (status !== 'implemented' && status !== 'blocked') {
      return { ok: false, error: 'developer 结果的 status 必须是 implemented 或 blocked' }
    }
    return {
      ok: true,
      value: {
        status,
        summary: typeof raw.summary === 'string' ? raw.summary.trim().slice(0, 2000) : '',
        changedFiles: stringArray(raw.changedFiles, MAX_TEXT_ITEMS),
        tests: normalizeTests(raw.tests),
        blockers: stringArray(raw.blockers),
      },
    }
  }
  if (kind === 'reviewer') {
    const verdict = typeof raw.verdict === 'string' ? raw.verdict.trim() : ''
    if (verdict !== 'pass' && verdict !== 'fail') {
      return { ok: false, error: 'reviewer 结果的 verdict 必须是 pass 或 fail' }
    }
    const tasksRemaining = typeof raw.tasksRemaining === 'number' && Number.isFinite(raw.tasksRemaining)
      ? raw.tasksRemaining
      : null
    if (tasksRemaining === null || tasksRemaining < 0 || !Number.isInteger(tasksRemaining)) {
      return { ok: false, error: 'reviewer 结果的 tasksRemaining 必须是非负整数' }
    }
    return {
      ok: true,
      value: {
        verdict,
        summary: typeof raw.summary === 'string' ? raw.summary.trim().slice(0, 2000) : '',
        issues: normalizeIssues(raw.issues),
        checks: normalizeChecks(raw.checks),
        tasksRemaining,
      },
    }
  }
  return { ok: false, error: `未知阶段类型：${String(kind)}` }
}

/** 去掉 checks 中的冗长证据，保留可用于状态查询的 review 摘要。 */
function summarizeReview(review) {
  return {
    verdict: review.verdict,
    summary: review.summary,
    issues: review.issues,
    checks: review.checks,
    tasksRemaining: review.tasksRemaining,
  }
}

/** 截短提交哈希用于阶段标题。 */
function shortHash(hash) {
  return typeof hash === 'string' && hash.length > 10 ? hash.slice(0, 10) : String(hash || '')
}

/** 判断异常是否来自用户取消/会话中止。 */
export function isAbortError(error, signal) {
  if (signal && signal.aborted) return true
  if (!error) return false
  const name = String(error.name || '')
  const code = String(error.code || '')
  return name === 'AbortError' || code === 'ABORT_ERR' || code === 'ABORTED' || code === 'CANCELLED'
}

/** 校验运行上下文中的必填字段。 */
function requireText(value, field) {
  if (typeof value !== 'string' || value.trim() === '') throw new Error('runDelivery 缺少必填参数：' + field)
  return value.trim()
}

/** 校验三阶段模型路由。 */
function requireRoute(route, field) {
  if (!route || typeof route.provider !== 'string' || route.provider.trim() === '' || typeof route.model !== 'string' || route.model.trim() === '') {
    throw new Error('runDelivery.' + field + ' 必须包含非空的 provider 与 model。')
  }
  if (route.reasoningEffort != null && typeof route.reasoningEffort !== 'string') {
    throw new Error('runDelivery.' + field + '.reasoningEffort 必须是字符串。')
  }
  const reasoningEffort = route.reasoningEffort?.trim()
  return { provider: route.provider.trim(), model: route.model.trim(), ...(reasoningEffort ? { reasoningEffort } : {}) }
}

/**
 * 执行一次完整的 OpenSpec 交付主流程。
 * @param {object} deps
 * @param {object} deps.run prepare 写入的运行状态（changeId、requirement、worktreePath、models 等）
 * @param {Function} deps.spawnAgent 启动一个阶段子代理并返回其最终文本
 * @param {Function} [deps.notify] 发送阶段通知（dsh-pharos workflow/phase）
 * @param {Function} deps.finalize 确定性提交回调
 * @param {Function} [deps.onProgress] 进度持久化回调
 * @param {AbortSignal} [deps.signal] 取消信号
 * @param {Function} [deps.log] 诊断日志
 * @returns {Promise<object>} 与旧 workflow 返回值结构兼容的交付结果
 */
export async function runDelivery(deps) {
  const run = deps && deps.run ? deps.run : {}
  const changeId = requireText(run.changeId, 'changeId')
  const requirement = requireText(run.requirement, 'requirement')
  const worktreePath = requireText(run.worktreePath, 'worktreePath')
  const repoRoot = requireText(run.repoRoot, 'repoRoot')
  const branch = requireText(run.branch, 'branch')
  const baseSha = requireText(run.baseSha, 'baseSha')
  const today = requireText(run.today, 'today')
  const models = {}
  for (const role of ['planner', 'developer', 'reviewer']) models[role] = requireRoute(run.models?.[role], 'models.' + role)
  const maxReviewRounds = run.maxReviewRounds === undefined ? DEFAULT_MAX_REVIEW_ROUNDS : run.maxReviewRounds
  if (!Number.isInteger(maxReviewRounds) || maxReviewRounds < 0 || maxReviewRounds > MAX_REVIEW_ROUNDS_LIMIT) {
    throw new Error('maxReviewRounds 必须是 0-' + MAX_REVIEW_ROUNDS_LIMIT + ' 的整数。')
  }
  if (typeof deps.spawnAgent !== 'function') throw new Error('runDelivery 缺少 spawnAgent 回调。')
  if (typeof deps.finalize !== 'function') throw new Error('runDelivery 缺少 finalize 回调。')

  const context = { ...run, changeId, requirement, worktreePath, repoRoot, branch, baseSha, today, maxReviewRounds }
  const log = typeof deps.log === 'function' ? deps.log : () => {}
  const signal = deps.signal
  const now = () => new Date().toISOString()
  const isAborted = () => Boolean(signal && signal.aborted)

  /** 发送阶段通知；通知失败不能影响交付流程。 */
  const notify = (title) => {
    try {
      const result = deps.notify && deps.notify(title)
      if (result && typeof result.catch === 'function') result.catch((error) => log(`phase notification failed: ${String(error)}`))
    } catch (error) {
      log(`phase notification failed: ${String(error)}`)
    }
  }

  /** 保存阶段进度；状态写入失败只记录日志，不掩盖主流程结果。 */
  const progress = async (patch) => {
    try {
      if (typeof deps.onProgress === 'function') await deps.onProgress(patch)
    } catch (error) {
      log(`progress persistence failed: ${String(error)}`)
    }
  }

  /** 生成失败/取消结果，并在返回前发出最后一条阶段通知和进度记录。 */
  const finish = async (phaseTitle, patch, result) => {
    if (phaseTitle) notify(phaseTitle)
    await progress({ ...patch, completedAt: now() })
    return result
  }

  /** 调用一个阶段的子代理，并把其最终文本解析为结构化结果。 */
  const callStage = async ({ stage, role, label, prompt, kind }) => {
    if (isAborted()) throw new FlowAbort(stage)
    const route = models[role]
    let raw
    try {
      raw = await deps.spawnAgent({
        stage,
        role,
        label,
        prompt,
        ...route,
        signal,
      })
    } catch (error) {
      if (isAbortError(error, signal)) throw new FlowAbort(stage)
      throw new StageFailure(stage, `无法完成 ${role} 子代理（${label}）：${error && error.message ? error.message : String(error)}`)
    }
    if (isAborted()) throw new FlowAbort(stage)
    const normalized = typeof raw === 'string' ? { ok: true, text: raw } : raw
    if (!normalized || typeof normalized !== 'object') {
      throw new StageFailure(stage, `${role} 子代理没有返回结果；请查看会话中的子代理记录。`)
    }
    if (normalized.stopReason === 'aborted' && isAborted()) throw new FlowAbort(stage)
    if (normalized.ok === false) {
      const detail = normalized.diagnostic || normalized.message || normalized.stopReason || '未知原因'
      throw new StageFailure(stage, `${role} 子代理未正常完成（${normalized.stopReason || 'failed'}）：${detail}`)
    }
    const parsed = parseStageResult(kind, normalized.text)
    if (!parsed.ok) {
      const preview = previewText(normalized.text)
      throw new StageFailure(
        stage,
        `${role} 返回的结果不符合 JSON 协议：${parsed.error}${preview ? '；原始输出末尾：' + preview : ''}`,
        { rawPreview: preview },
      )
    }
    return parsed.value
  }

  const failed = (stage, message, extra = {}) => ({ status: 'failed', stage, changeId, message, ...extra })
  const cancelled = (stage, extra = {}) => ({
    status: 'cancelled',
    stage,
    changeId,
    branch,
    worktreePath,
    message: '交付运行被中断（用户取消或会话中止）；工作副本与分支保留，可重新调用 openspec_delivery_run 从方案阶段重跑。',
    ...extra,
  })

  // 每次运行开始时清掉上一轮的 engine 字段，避免旧 commitHash / 阻塞项误导状态查询。
  await progress({
    status: 'running',
    stage: 'planning',
    reviewRound: 0,
    startedAt: now(),
    completedAt: null,
    message: null,
    blockers: [],
    tests: [],
    review: null,
    planSummary: null,
    assumptions: [],
    openQuestions: [],
    commitHash: null,
    commitSubject: null,
    filesChanged: [],
  })

  // ---------- ① 方案（planner） ----------
  notify('① 需求已确认 → 开始编写 OpenSpec 方案')
  let plan
  try {
    plan = await callStage({
      stage: 'planning',
      role: 'planner',
      label: 'openspec-delivery:planner',
      prompt: plannerPrompt(context),
      kind: 'planner',
    })
  } catch (error) {
    if (error instanceof FlowAbort) {
      return finish('交付运行被中断 → 已停止，等待你处理', { status: 'cancelled', stage: 'planning' }, cancelled('planning'))
    }
    if (error instanceof StageFailure) {
      return finish('方案编写失败 → 流程已停止', { status: 'failed', stage: 'planning', message: error.message }, failed('planning', error.message))
    }
    throw error
  }
  const commitSubject = safeCommitSubject(plan.commitSubject, changeId)
  log('OpenSpec 方案已完成：' + String(plan.summary || '').slice(0, 160))
  await progress({
    stage: 'planning',
    planSummary: plan.summary,
    assumptions: plan.assumptions,
    openQuestions: plan.openQuestions,
    commitSubject,
  })

  // ---------- ② 开发（developer） ----------
  notify('① OpenSpec 方案完成 → 开始编码实现')
  await progress({ stage: 'development' })
  let dev
  try {
    dev = await callStage({
      stage: 'development',
      role: 'developer',
      label: 'openspec-delivery:developer',
      prompt: developerPrompt(context, null, 0),
      kind: 'developer',
    })
  } catch (error) {
    if (error instanceof FlowAbort) {
      return finish('交付运行被中断 → 已停止，等待你处理', { status: 'cancelled', stage: 'development' }, cancelled('development'))
    }
    if (error instanceof StageFailure) {
      return finish(
        '编码实现失败 → 流程已停止',
        { status: 'failed', stage: 'development', message: error.message },
        failed('development', error.message, { planSummary: plan.summary }),
      )
    }
    throw error
  }
  if (dev.status !== 'implemented') {
    return finish(
      '编码实现被阻塞 → 流程已停止，等待你处理',
      { status: 'needs-human', stage: 'development', message: dev.summary, blockers: dev.blockers, tests: dev.tests },
      {
        status: 'needs-human',
        stage: 'development',
        changeId,
        branch,
        worktreePath,
        planSummary: plan.summary,
        summary: dev.summary,
        blockers: dev.blockers,
        tests: dev.tests,
      },
    )
  }
  await progress({
    stage: 'review',
    reviewRound: 1,
    lastDeveloper: { summary: dev.summary, changedFiles: dev.changedFiles, tests: dev.tests, blockers: dev.blockers },
  })

  // ---------- ③ 独立 Code Review（失败则返工，最多 maxReviewRounds 轮） ----------
  let reviewRound = 1
  let review = null
  let previousReview = null
  let passes = false
  while (true) {
    notify(reviewRound === 1
      ? '② 编码实现完成 → 开始独立 Code Review'
      : '修复完成 → 开始第 ' + reviewRound + ' 轮独立 Code Review')
    await progress({ stage: 'review', reviewRound })
    try {
      review = await callStage({
        stage: 'review',
        role: 'reviewer',
        label: 'openspec-delivery:reviewer-' + reviewRound,
        prompt: reviewerPrompt(context, reviewRound, previousReview),
        kind: 'reviewer',
      })
    } catch (error) {
      if (error instanceof FlowAbort) {
        return finish(
          '交付运行被中断 → 已停止，等待你处理',
          { status: 'cancelled', stage: 'review', reviewRound },
          cancelled('review', { reviewRound }),
        )
      }
      if (error instanceof StageFailure) {
        return finish(
          'Code Review 未返回结果 → 流程已停止',
          { status: 'failed', stage: 'review', reviewRound, message: error.message },
          {
            status: 'failed',
            stage: 'review',
            changeId,
            branch,
            worktreePath,
            planSummary: plan.summary,
            reviewRound,
            message: error.message,
          },
        )
      }
      throw error
    }

    const blocking = blockingIssues(review)
    const tasksRemaining = review.tasksRemaining
    passes = review.verdict === 'pass' && blocking.length === 0 && tasksRemaining === 0
    await progress({ stage: 'review', reviewRound, review: summarizeReview(review) })
    if (passes) break

    if (reviewRound > maxReviewRounds) {
      return finish(
        'Code Review 连续 ' + reviewRound + ' 轮未通过 → 流程已停止，等待你处理',
        { status: 'needs-human', stage: 'review', reviewRound, review: summarizeReview(review), message: 'Code Review 连续 ' + reviewRound + ' 轮未通过' },
        {
          status: 'needs-human',
          stage: 'review',
          changeId,
          branch,
          worktreePath,
          planSummary: plan.summary,
          reviewRound,
          review,
        },
      )
    }

    const fixReview = review.verdict === 'pass' && tasksRemaining > 0
      ? { ...review, summary: review.summary + '（tasks.md 仍未勾选 ' + tasksRemaining + ' 项）' }
      : review
    notify('Code Review 第 ' + reviewRound + ' 轮未通过 → 退回修复（阻塞问题 ' + blocking.length + ' 个）')
    await progress({ stage: 'fix', reviewRound })
    let fix
    try {
      fix = await callStage({
        stage: 'fix',
        role: 'developer',
        label: 'openspec-delivery:developer-fix-' + reviewRound,
        prompt: developerPrompt(context, fixReview, reviewRound),
        kind: 'developer',
      })
    } catch (error) {
      if (error instanceof FlowAbort) {
        return finish(
          '交付运行被中断 → 已停止，等待你处理',
          { status: 'cancelled', stage: 'fix', reviewRound },
          cancelled('fix', { reviewRound, review }),
        )
      }
      if (error instanceof StageFailure) {
        return finish(
          '返工修复未返回结果 → 流程已停止',
          { status: 'failed', stage: 'fix', reviewRound, review: summarizeReview(review), message: error.message },
          {
            status: 'failed',
            stage: 'fix',
            changeId,
            branch,
            worktreePath,
            planSummary: plan.summary,
            reviewRound,
            review,
            message: error.message,
          },
        )
      }
      throw error
    }
    if (fix.status !== 'implemented') {
      return finish(
        '返工修复被阻塞 → 流程已停止，等待你处理',
        {
          status: 'needs-human',
          stage: 'fix',
          reviewRound,
          review: summarizeReview(review),
          message: fix.summary,
          blockers: fix.blockers,
          tests: fix.tests,
        },
        {
          status: 'needs-human',
          stage: 'fix',
          changeId,
          branch,
          worktreePath,
          planSummary: plan.summary,
          reviewRound,
          review,
          summary: fix.summary,
          blockers: fix.blockers,
          tests: fix.tests,
        },
      )
    }
    previousReview = review
    reviewRound += 1
  }

  // ---------- ④ 提交（release，确定性执行，不再启动子代理） ----------
  notify('③ Code Review 通过 → 开始提交代码到 ' + branch)
  await progress({
    stage: 'commit',
    reviewRound,
    review: summarizeReview(review),
    // finalize 只接受经过本引擎独立审查通过的运行状态，防止手工工具调用绕过 review。
    reviewPassed: true,
  })
  let release
  try {
    release = await deps.finalize({ changeId, commitSubject })
  } catch (error) {
    const message = error && error.message ? error.message : String(error)
    return finish(
      '提交未成功 → 流程已停止，等待你处理',
      { status: 'commit-failed', stage: 'commit', reviewRound, review: summarizeReview(review), message },
      {
        status: 'commit-failed',
        stage: 'commit',
        changeId,
        branch,
        worktreePath,
        planSummary: plan.summary,
        reviewRound,
        review,
        message,
      },
    )
  }
  if (!release || release.ok !== true) {
    const message = (release && (release.message || (release.error && release.error.message))) || 'finalize 没有返回成功结果。'
    return finish(
      '提交未成功 → 流程已停止，等待你处理',
      { status: 'commit-failed', stage: 'commit', reviewRound, review: summarizeReview(review), message },
      {
        status: 'commit-failed',
        stage: 'commit',
        changeId,
        branch,
        worktreePath,
        planSummary: plan.summary,
        reviewRound,
        review,
        message,
      },
    )
  }
  const commitHash = release.commitHash || null
  const finalSubject = release.commitSubject || commitSubject
  notify('④ 已提交 ' + shortHash(commitHash || '') + ' → 等待你确认是否推送')
  await progress({
    status: 'ready-to-push',
    stage: 'commit',
    reviewRound,
    reviewRounds: reviewRound,
    review: summarizeReview(review),
    commitHash,
    commitSubject: finalSubject,
    filesChanged: Array.isArray(release.filesChanged) ? release.filesChanged : [],
    completedAt: now(),
  })
  return {
    status: 'ready-to-push',
    changeId,
    runId: run.runId || null,
    branch,
    worktreePath,
    commitHash,
    commitSubject: finalSubject,
    filesChanged: Array.isArray(release.filesChanged) ? release.filesChanged : [],
    planSummary: plan.summary,
    assumptions: plan.assumptions || [],
    openQuestions: plan.openQuestions || [],
    reviewRounds: reviewRound,
    review: {
      verdict: review.verdict,
      summary: review.summary,
      issues: review.issues || [],
      tasksRemaining: review.tasksRemaining,
    },
    next: '请询问用户是否推送到远端；只有用户确认后才能调用 openspec_delivery_push。',
  }
}
