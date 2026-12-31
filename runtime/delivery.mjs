/** Host/CLI 状态与编排之间的边界。按仓库发现断点，按 changeId 独占执行。 */
import { lstatSync, readdirSync, realpathSync, watch } from 'node:fs'
import path from 'node:path'
import { backupChanges } from './backup.mjs'
import { recoveryCursor, runDelivery } from './engine.mjs'
import { runLockStatus, withRunLock } from './lease.mjs'
import {
  CliError, finalizeRun, inspectWorktree, loadState, reconcileCommit, recordEngineState,
  resolveRepoRoot, resolveStateRoot, reviewTree, statePath, statusRun, taskCounts, validateChangeId,
} from './lib.mjs'
import { createDeliveryNotifier, normalizeNotifications } from './notify.mjs'
import { createSubagentRunner } from './runner.mjs'

function checkedRepo(repo) {
  if (typeof repo !== 'string' || !path.isAbsolute(repo)) {
    throw new CliError('REPO_REQUIRED', '未指定变更 ID 时，需要当前 Git 仓库的绝对路径。')
  }
  return resolveRepoRoot(repo)
}

function assertRun(state, changeId, repoRoot) {
  if (state?.changeId !== changeId || !state.runId || typeof state.repoRoot !== 'string' || typeof state.worktreePath !== 'string' ||
    !path.isAbsolute(state.repoRoot) || !path.isAbsolute(state.worktreePath)) {
    throw new CliError('STATE_CORRUPT', '运行记录与请求不匹配或路径不完整。')
  }
  if (repoRoot && path.relative(repoRoot, state.repoRoot)) throw new CliError('WRONG_REPO', '交付记录不属于指定仓库。')
}

function verifyCursor(state) {
  const cursor = recoveryCursor(state)
  // 0.6 没有写进程锁，无法区分长时间运行和已退出。近期活跃的旧调用保守拒绝接管。
  const e = state.engine
  if (!e?.checkpointVersion && e?.status === 'running' && Date.now() - Date.parse(e.updatedAt) < 15 * 60_000) {
    throw new CliError('RUN_IN_PROGRESS', '旧版交付近期仍有进度，请确认其已停止后再恢复。')
  }
  return cursor
}

// 工作副本才是接管依据；不要把完整历史测试日志、长文件清单和多轮审查意见再注入主会话。
function compactReport(value, stateFile) {
  const report = { ...value, stateFile }
  const omitted = {}
  function limit(field, count) {
    const list = report[field]
    if (!Array.isArray(list) || list.length <= count) return
    report[field] = list.slice(0, count)
    omitted[field] = list.length - count
  }
  for (const key of ['filesChanged', 'changes']) limit(key, 12)
  for (const key of ['assumptions', 'openQuestions', 'blockers', 'tests']) limit(key, 5)
  if (report.review) {
    const { verdict, summary, tasksRemaining } = report.review
    const issues = Array.isArray(report.review.issues) ? report.review.issues.filter(i => i && typeof i === 'object') : []
    const blocking = issues.filter(i => i.severity === 'critical' || i.severity === 'high')
    report.review = {
      verdict: verdict ?? null, summary: summary ?? '', tasksRemaining: tasksRemaining ?? null, issueCount: issues.length, blockingCount: blocking.length,
      issues: [...blocking, ...issues.filter(i => !blocking.includes(i))].slice(0, 5).map(i => ({
        severity: i.severity ?? 'unknown', file: i.file ?? '', description: String(i.description ?? '').slice(0, 300),
      })),
    }
    if (issues.length > 5) omitted.issues = issues.length - 5
  }
  if (Object.keys(omitted).length) report.omitted = omitted
  return report
}

function statusFor(changeId, config, repoRoot) {
  const root = resolveStateRoot({}, config)
  const options = { change: changeId }
  const state = loadState(root, changeId)
  assertRun(state, changeId, repoRoot)
  const status = statusRun(options, config)
  const lock = runLockStatus(root, changeId)
  const e = state.engine || {}
  const info = {
    ok: true, changeId, runId: state.runId, status: state.status, stage: status.stage, engineStatus: status.engineStatus,
    repoRoot: state.repoRoot, worktreePath: state.worktreePath, branch: state.branch ?? null, remote: state.remote ?? null,
    baseBranch: state.baseBranch ?? null, baseSha: state.baseSha ?? null,
    updatedAt: state.updatedAt ?? null, currentHead: status.currentHead ?? null, dirty: status.dirty ?? null,
    liveTasks: status.liveTasks ?? null, models: state.models ?? null, retry: state.retry ?? null,
    maxReviewRounds: state.maxReviewRounds ?? null, commitHash: state.commitHash ?? null, commitSubject: state.commitSubject ?? null,
    lock, reviewRound: e.reviewRound ?? 0, retryCount: e.retryCount ?? 0,
    nextRetryAt: e.nextRetryAt ?? null, lastError: e.lastError ?? null, message: e.message?.slice(0, 500) ?? null,
    backup: e.backup ?? null, backupWarning: e.backupWarning ?? null, blockers: e.blockers ?? [], review: e.review ?? null,
    filesChanged: state.filesChanged ?? [], lastDeveloperFileCount: e.lastDeveloper?.changedFiles?.length ?? 0,
    checkpoints: e.checkpoints || {}, resume: { available: false },
  }
  if (state.status !== 'prepared' || !state.engine) return info
  if (lock.active) {
    info.resume.reason = 'RUN_IN_PROGRESS'
    return info
  }
  try {
    const { stage } = verifyCursor(state)
    if (stage === 'commit' && status.currentHead && status.currentHead !== state.baseSha) {
      reconcileCommit(state, options, config, { dryRun: true })
    } else {
      const evidence = inspectWorktree(state, { artifacts: stage !== 'planning', changes: true })
      info.changes = evidence.changes
      info.liveTasks = evidence.tasks ?? status.liveTasks ?? null
      info.changesTruncated = evidence.truncated ?? false
    }
    info.resume = { available: true, stage, command: `/openspec-delivery resume ${changeId}` }
    if (e.status === 'running') info.engineStatus = 'interrupted'
  } catch (error) {
    info.resume = { available: false, reason: error.code || 'CHECK_FAILED', message: error.message }
  }
  return info
}

function discover(repo, config) {
  const repoRoot = checkedRepo(repo)
  const root = resolveStateRoot({}, config)
  const runs = []
  let files
  try { files = readdirSync(path.join(root, 'runs'), { withFileTypes: true }) } catch (error) {
    if (error.code === 'ENOENT') return { ok: true, repoRoot, runs }
    throw error
  }
  for (const file of files) {
    if (!file.isFile() || !file.name.endsWith('.json')) continue
    const changeId = file.name.slice(0, -5)
    let state
    try { state = loadState(root, changeId) } catch { continue }
    if (typeof state?.repoRoot !== 'string' || path.relative(repoRoot, state.repoRoot) || state.status !== 'prepared' || !state.engine) continue
    try {
      const info = statusFor(changeId, config, repoRoot)
      const { stage, engineStatus, reviewRound, liveTasks, resume, updatedAt } = info
      runs.push({ changeId, stage, engineStatus, reviewRound, liveTasks: liveTasks ?? null, resume, updatedAt: updatedAt ?? null })
    } catch (error) {
      runs.push({ changeId, resume: { available: false, reason: error.code || 'CHECK_FAILED',
        message: `请使用 /openspec-delivery status ${changeId} 核对工作副本与断点。` } })
    }
  }
  return { ok: true, repoRoot, runs: runs.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))) }
}

export function getDeliveryStatus({ changeId, repo, config }) {
  if (!changeId) return discover(repo, config)
  const info = statusFor(validateChangeId(changeId), config, repo ? checkedRepo(repo) : undefined)
  return compactReport(info, statePath(resolveStateRoot({}, config), changeId))
}

// 只在用户开启进度提醒时观察开发阶段的任务文件。合并连续写入，从不展示任务正文。
function watchProgress(state, request, preferences, notify) {
  if (request.role !== 'developer') return
  let watcher, timer, previous, closed = false
  const file = path.join(state.worktreePath, 'openspec', 'changes', state.changeId, 'tasks.md')
  function sample() {
    if (closed) return
    try {
      const stat = lstatSync(file)
      if (!stat.isFile() || stat.size > 1024 * 1024 || path.relative(file, realpathSync.native(file))) return
      const { checked, unchecked } = taskCounts(file)
      const total = checked + unchecked
      if (!total) return
      if (previous !== undefined && checked > previous) {
        notify(null, { kind: 'progress', stage: request.stage, round: request.round, checked, total })
      }
      previous = checked
    } catch { /* 写入中的临时缺失不改变交付状态 */ }
  }
  function close() {
    if (closed) return
    closed = true
    clearTimeout(timer)
    try { watcher?.close() } catch { /* 已关闭 */ }
    request.signal?.removeEventListener('abort', close)
  }
  try {
    const options = normalizeNotifications(preferences())
    if (options.mode === 'off' || !options.progress || request.signal?.aborted) return
    sample()
    if (previous === undefined) return
    watcher = watch(path.dirname(file), { persistent: false }, (_, name) => {
      if (closed || (name && name !== 'tasks.md')) return
      clearTimeout(timer)
      timer = setTimeout(sample, 350)
      timer.unref?.()
    })
    watcher.on('error', close)
    request.signal?.addEventListener('abort', close, { once: true })
    return () => { sample(); close() }
  } catch { close() }
}

export async function runStoredDelivery({ changeId, repo, resume = false, modelOverride, config, ctx, parent, signal, log,
  preferences = () => config.notifications, publish }) {
  if (!parent) throw new CliError('AGENT_REQUIRED', '交付需要 DSH Agent 会话。')
  if (modelOverride && !resume) throw new CliError('RESUME_REQUIRED', '只有显式恢复才可切换当前阶段模型。')
  if (!changeId) {
    if (!resume) throw new CliError('CHANGE_REQUIRED', '启动交付必须提供 prepare 返回的变更 ID。')
    const { runs } = discover(repo, config)
    const candidates = runs.filter(item => item.resume.available)
    if (candidates.length !== 1) return {
      ok: false, runs, status: candidates.length ? 'selection-required' : 'no-resumable-run',
      message: candidates.length ? '当前仓库有多个可恢复的交付，请指定变更 ID。' : '当前仓库没有可安全恢复的交付，请查看状态和工作副本。',
    }
    changeId = candidates[0].changeId
  }
  validateChangeId(changeId)
  const root = resolveStateRoot({}, config)
  const repoRoot = repo ? checkedRepo(repo) : undefined
  const options = { change: changeId }
  const result = await withRunLock(root, changeId, async lease => {
    const state = loadState(root, changeId)
    assertRun(state, changeId, repoRoot)
    if (state.status !== 'prepared') throw new CliError('INVALID_STATE', `交付已处于 ${state.status}，请查询状态，不能重复执行。`)
    const cursor = verifyCursor(state)
    if (resume && !state.engine) throw new CliError('NO_CHECKPOINT', '尚未启动交付，请先执行 run。')
    if (!resume && state.engine) {
      return { ok: false, status: 'resume-required', stage: cursor.stage, changeId,
        message: `已有交付断点，等待用户明确继续：/openspec-delivery resume ${changeId}。不要重建方案或重复 prepare。` }
    }
    const combined = signal ? AbortSignal.any([signal, lease.signal]) : lease.signal
    combined.throwIfAborted()
    const send = createDeliveryNotifier({ ctx, runId: state.runId, changeId, sessionId: parent.session?.id, preferences, publish, log })
    const inspect = options => { lease.assertOwned(); return inspectWorktree(state, options) }
    let stage = cursor.stage, childId
    try {
      if (stage === 'commit') {
        const existing = reconcileCommit(state, options, config, { lease })
        if (existing) {
          send(null, { kind: 'deliveryDone', stage, outcome: 'committed' })
          return { ...existing, status: 'ready-to-push', next: '已有提交，需用户另行确认推送。' }
        }
      }
      inspect({ artifacts: stage !== 'planning' })
      const runAgent = createSubagentRunner({ ctx, parent, backendName: state.subagentProvider ?? config.subagentProvider, log })
      return await runDelivery({
        run: state, modelOverride, signal: combined, log, inspect,
        async spawnAgent(request) {
          childId = undefined
          const stop = watchProgress(state, request, preferences, send)
          try {
            const outcome = await runAgent(request)
            childId = outcome.childId
            return outcome
          } finally { stop?.() }
        },
        notify(title, event) {
          const childResult = ['plannerDone', 'developerDone', 'reviewerDone', 'failure'].includes(event.kind)
          return send(title, childResult && event.stage !== 'commit' ? { ...event, childId } : event)
        },
        tree() { lease.assertOwned(); return reviewTree(state) },
        backup() { inspect({}); return backupChanges(root, state) },
        onProgress(engine) {
          lease.assertOwned()
          recordEngineState(options, config, engine)
          stage = engine.stage
        },
        finalize({ commitSubject }) {
          lease.assertOwned()
          return finalizeRun({ ...options, 'commit-subject': commitSubject }, config, lease)
        },
      })
    } catch (error) {
      // 写断点故障已在引擎报告。独立的 Git/工作树检查异常仍应上抛，不能伪造成功。
      if (error?.code !== 'CHECKPOINT_WRITE_FAILED') send(null, { kind: 'failure', stage })
      throw error
    }
  })
  return compactReport(result, statePath(root, changeId))
}
