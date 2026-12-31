/** 交付通知只走一个出口；不依赖模型或 Git 返回的文本来判定事件。 */
import { randomUUID } from 'node:crypto'

export const NOTIFICATION_MODES = ['builtin', 'pharos', 'off']
export const DEFAULT_NOTIFICATIONS = Object.freeze({
  mode: 'builtin', inAppOnly: true, plannerDone: true, developerDone: true, reviewerDone: true, deliveryDone: true,
  failure: true, paused: true, retry: false, start: false, progress: false, backgroundOnly: true,
})

export function normalizeNotifications(value) {
  const out = { ...DEFAULT_NOTIFICATIONS }
  if (value?.mode != null) out.mode = NOTIFICATION_MODES.includes(value.mode) ? value.mode : 'off'
  for (const key of Object.keys(out)) {
    if (key !== 'mode' && typeof value?.[key] === 'boolean') out[key] = value[key]
  }
  return out
}

/** dsh-pharos 订阅的阶段事件名。 */
export const PHASE_EVENT = 'workflow/phase'

/**
 * 构造 workflow/phase 事件的运行信息对象。
 * @param {{runId?: string, changeId: string, description?: string}} options
 */
export function buildWorkflowRunInfo({ runId, changeId, description }) {
  const id = typeof runId === 'string' && runId.trim() !== ''
    ? runId.trim()
    : `openspec-delivery:${changeId}`
  return {
    id,
    meta: {
      name: `OpenSpec 交付 · ${changeId}`,
      description: description || 'OpenSpec 方案 → 开发 → 独立审查 → 提交（推送前确认）',
    },
  }
}

/**
 * 创建阶段通知器。
 * @param {object} options
 * @param {object} options.ctx 插件 Host 上下文（需要 `ctx.emit`）
 * @param {string} [options.runId] 运行 ID
 * @param {string} options.changeId OpenSpec change id
 * @param {(message: string) => void} [options.log] 诊断日志
 * @returns {(title: string) => boolean} 返回是否已广播事件；无 dsh-pharos 时事件无监听者，静默降级
 */
export function createPhaseNotifier({ ctx, runId, changeId, log = () => {} }) {
  const info = buildWorkflowRunInfo({ runId, changeId })
  return function notifyPhase(title) {
    if (!ctx || typeof ctx.emit !== 'function') return false
    try {
      const result = ctx.emit(PHASE_EVENT, info, String(title ?? ''))
      if (result?.then) Promise.resolve(result).catch(() => { try { log('phase notification emit failed') } catch {} })
      return true
    } catch {
      try { log('phase notification emit failed') } catch {}
      return false
    }
  }
}

const stages = {
  planning: ['方案编写', 'Planning'], development: ['编码实现', 'Development'],
  fix: ['返工修复', 'Rework'], review: ['独立审查', 'Independent review'],
  commit: ['提交', 'Commit'], push: ['推送', 'Push'],
}
const count = n => Number.isSafeInteger(n) && n >= 0 ? n : 0

// 只把固定文案、轮次和计数送上桌面或 Webhook；不透传需求、路径、模型输出和异常正文。
function describe(event) {
  const [zh, en] = stages[event.stage] ?? ['交付', 'Delivery']
  const round = count(event.round)
  const prefix = round ? `第 ${round} 轮` : ''
  const suffix = round ? ` (round ${round})` : ''
  const http = count(event.httpStatus) ? ` · HTTP ${event.httpStatus}` : ''
  switch (event.kind) {
    case 'plannerDone': return ['方案已完成', 'Plan complete']
    case 'developerDone': return [`${prefix}${zh}已完成`, `${en} complete${suffix}`]
    case 'reviewerDone': return event.verdict === 'pass'
      ? [`${prefix}独立审查通过`, `Review passed${suffix}`]
      : [`${prefix}审查未通过，已退回修复`, `Review requested changes${suffix}`]
    case 'deliveryDone': return event.outcome === 'pushed'
      ? ['已推送功能分支，交付完成', 'Feature branch pushed. Delivery complete.']
      : ['已提交到功能分支，等待你确认推送', 'Committed locally. Confirm before pushing.']
    case 'failure': return [`${zh}失败${http}，请查看会话`, `${en} failed${http}. Check the session.`]
    case 'paused': return event.reason === 'cancelled'
      ? ['交付已中断，可手动恢复', 'Delivery interrupted. Resume manually.']
      : [`${zh}已暂停，需要你处理`, `${en} paused. Your attention is needed.`]
    case 'start': return [`开始${prefix}${zh}`, `Starting ${en.toLowerCase()}${suffix}`]
    case 'retry': {
      const attempt = count(event.limit) ? ` ${count(event.retryCount)}/${event.limit}` : ''
      const seconds = count(event.delaySeconds)
      return [`${zh}${http}，${seconds} 秒后重试${attempt}`, `${en}${http}: retry${attempt} in ${seconds}s`]
    }
    case 'progress': {
      const total = count(event.total), checked = count(event.checked)
      if (total && checked <= total) return [`已勾选 ${checked}/${total} 项任务`, `${checked}/${total} tasks checked`]
    }
  }
}

/** 每次 run/resume 各自去重。读取实时偏好，不让历史断点重启已关闭的通道。 */
export function createDeliveryNotifier({ ctx, runId, changeId, sessionId, preferences, publish, log }) {
  const pharos = createPhaseNotifier({ ctx, runId: sessionId || runId, changeId, log })
  const seen = new Set()
  return function notify(_legacyTitle, event) {
    try {
      const config = normalizeNotifications(preferences?.())
      if (config.mode === 'off' || config[event?.kind] !== true) return false
      const text = describe(event)
      if (!text) return false
      const key = [event.kind, event.stage, count(event.round), ...text].join(':')
      if (seen.has(key)) return false
      seen.add(key)
      if (seen.size > 128) seen.delete(seen.values().next().value)
      if (config.mode === 'pharos') return pharos(text[0])
      const completion = ['plannerDone', 'developerDone', 'reviewerDone', 'deliveryDone'].includes(event.kind)
      const warning = ['paused', 'failure'].includes(event.kind) || event.verdict === 'fail'
      const result = publish?.({
        id: randomUUID(), kind: event.kind, changeId, sessionId, zh: text[0], en: text[1], warning,
        // 事件可能先于设置表单的更新抵达另一个窗口，保留发送时的页内限制。
        inAppOnly: config.inAppOnly,
        backgroundOnly: completion && !warning && config.backgroundOnly,
        ...(event.childId ? { childId: event.childId } : {}),
      })
      if (result?.then) Promise.resolve(result).catch(() => {})
      return Boolean(result)
    } catch {
      try { log?.('delivery notification unavailable') } catch {}
      return false
    }
  }
}
