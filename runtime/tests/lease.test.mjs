import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { tmpdir, hostname } from 'node:os'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { runLockStatus, withRunLock } from '../lease.mjs'

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'delivery-lease-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  return { root, lock: path.join(root, 'runs', 'demo.lock') }
}

test('长期运行即使心跳很旧也不能被抢占，异常退出释放锁', async t => {
  const { root, lock } = fixture(t)
  assert.equal(runLockStatus(root, 'demo').active, false)
  await assert.rejects(withRunLock(root, 'demo', async lease => {
    const owner = path.join(lock, readdirSync(lock)[0])
    utimesSync(owner, new Date(0), new Date(0))
    lease.assertOwned()
    assert.equal(runLockStatus(root, 'demo').active, true)
    assert.throws(() => withRunLock(root, 'demo', () => 1), /RUN_IN_PROGRESS/)
    throw new Error('test failure')
  }), /test failure/)
  assert.equal(withRunLock(root, 'demo', () => 42), 42)
  assert.equal(runLockStatus(root, 'demo').active, false)
})

test('确认旧 Host 已退出可接管；丢失所有权立即拒绝写状态', t => {
  const { root, lock } = fixture(t)
  const dead = spawnSync(process.execPath, ['-e', ''], { timeout: 10_000 })
  assert.equal(dead.status, 0)
  mkdirSync(lock, { recursive: true })
  writeFileSync(path.join(lock, `${randomUUID()}.owner`), JSON.stringify({ host: hostname(), pid: dead.pid }))
  assert.equal(runLockStatus(root, 'demo').active, false)
  withRunLock(root, 'demo', lease => {
    lease.assertOwned()
    rmSync(path.join(lock, readdirSync(lock)[0]))
    assert.throws(() => lease.assertOwned(), /LOCK_LOST/)
  })
})
