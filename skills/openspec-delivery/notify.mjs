/**
 * 阶段通知适配器：复用 dsh-pharos 的 `workflowEvents` 订阅，不自行实现 Toast/Webhook。
 *
 * 背景：DSH 0.3.0-rc.3 起移除了原生 workflow 工具，`workflow/phase` 等事件
 * 不再由 DSH 核心发出；但 dsh-pharos 仍然通过 `ctx.on('workflow/phase', ...)`
 * 订阅同名 Cordis 事件，并按其 `workflowEvents`、路由规则、静默时段等配置
 * 做统一提醒。因此插件在 Host 端广播同名事件即可无缝复用现成的阶段通知。
 *
 * 事件载荷与旧 DSH workflow 工具保持一致，dsh-pharos 会把：
 *   - `info.id` 作为 sessionId；
 *   - `info.meta.name` 作为通知标题（如「OpenSpec 交付 · <changeId>」）；
 *   - 第二个参数 `title` 渲染为「进入阶段：<title>」。
 */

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
      ctx.emit(PHASE_EVENT, info, String(title ?? ''))
      return true
    } catch (error) {
      log(`phase notification emit failed: ${String(error)}`)
      return false
    }
  }
}
