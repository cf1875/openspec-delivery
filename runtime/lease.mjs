/** A per-change lock shared by Host, CLI and other sessions. Never steal a live writer's worktree. */
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import path from 'node:path'

const HEARTBEAT_MS = 10_000
const ORPHAN_MS = 60_000

function lockPath(root, changeId) {
  if (!/^[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?$/.test(changeId)) throw new Error('无效的交付 ID')
  return path.join(root, 'runs', `${changeId}.lock`)
}

function lockError(code, message) {
  return Object.assign(new Error(`${code}：${message}`), { code })
}

// 旧进程退出后即使来不及清理也能恢复。Host 繁忙时计时器可能迟到，仅凭心跳超时不能抢锁。
function inspectLock(directory) {
  let files
  try { files = readdirSync(directory) } catch (error) {
    if (error.code === 'ENOENT') return { active: false }
    throw error
  }
  if (files.length === 0) {
    const age = Date.now() - statSync(directory).mtimeMs
    return { active: age < ORPHAN_MS, orphan: age >= ORPHAN_MS }
  }
  if (files.length !== 1 || !/^[a-f0-9-]{36}\.owner$/.test(files[0])) return { active: true }
  const marker = path.join(directory, files[0])
  try {
    const owner = JSON.parse(readFileSync(marker, 'utf8'))
    const heartbeatAt = statSync(marker).mtime.toISOString()
    if (owner.host === hostname() && Number.isSafeInteger(owner.pid) && owner.pid > 0) {
      try { process.kill(owner.pid, 0) } catch (error) {
        if (error.code === 'ESRCH') return { active: false, orphan: true, marker }
      }
    }
    return { active: true, heartbeatAt }
  } catch {
    // 并发初始化/清理或所有者不可判定：宁可稍后再试，也不删除不认识的内容。
    return { active: true }
  }
}

export function runLockStatus(root, changeId) {
  const { active, heartbeatAt } = inspectLock(lockPath(root, changeId))
  return { active, heartbeatAt: heartbeatAt ?? null }
}

/** fn 同步时保持同步返回给 CLI；异步时一直持锁到最后一个阶段和提交对账结束。 */
export function withRunLock(root, changeId, fn) {
  const directory = lockPath(root, changeId)
  mkdirSync(path.dirname(directory), { recursive: true })
  const busy = () => lockError('RUN_IN_PROGRESS', `${changeId} 正在执行，请先查询状态，不要并发恢复。`)
  const prior = inspectLock(directory)
  if (prior.active) throw busy()
  if (prior.orphan) {
    try {
      // 新锁总是非空，竞争者即使错过了一次交接，也不能 rmdir 新锁。
      if (prior.marker) unlinkSync(prior.marker)
      rmdirSync(directory)
    } catch { throw busy() }
  }
  const filename = `${randomUUID()}.owner`
  const marker = path.join(directory, filename)
  const owner = JSON.stringify({ pid: process.pid, host: hostname() })
  // 原子发布含唯一标记的非空目录，避免「抢锁后尚未写 owner」的空窗。
  const scratch = mkdtempSync(`${directory}.`)
  const tempMarker = path.join(scratch, filename)
  try {
    writeFileSync(tempMarker, owner, { flag: 'wx', mode: 0o600 })
    renameSync(scratch, directory)
  } catch (error) {
    try { unlinkSync(tempMarker) } catch { /* 创建失败时无标记 */ }
    rmdirSync(scratch)
    if (inspectLock(directory).active) throw busy()
    throw error
  }
  const controller = new AbortController()
  const lost = () => lockError('LOCK_LOST', `${changeId} 运行锁异常，已阻止后续阶段。`)
  const lease = {
    signal: controller.signal,
    assertOwned() {
      controller.signal.throwIfAborted()
      try { if (readFileSync(marker, 'utf8') === owner) return } catch { /* 失去锁即停止 */ }
      throw lost()
    },
  }
  const timer = setInterval(() => {
    try {
      lease.assertOwned()
      const time = new Date()
      utimesSync(marker, time, time)
    } catch { controller.abort(lost()) }
  }, HEARTBEAT_MS)
  timer.unref()
  function release() {
    clearInterval(timer)
    try {
      unlinkSync(marker)
      rmdirSync(directory)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  let result
  try { result = fn(lease) } catch (error) {
    release()
    throw error
  }
  if (result && typeof result.then === 'function') return Promise.resolve(result).finally(release)
  release()
  return result
}
