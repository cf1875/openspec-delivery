/** 模拟的只有模型和 Host 事件；工作区、状态、审查前后快照和最终提交都走真实 Git。 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { getDeliveryStatus, runStoredDelivery } from '../delivery.mjs'
import { loadState, prepareRun, readConfig, recordEngineState, runGit, saveState } from '../lib.mjs'

const plan = { summary: '接入小写转换', commitSubject: 'feat: 增加转换接口' }
const dev = { status: 'implemented', summary: '已完成', tests: [{ command: 'node --check api.js', exitCode: 0 }], changedFiles: ['api.js'] }
const pass = { verdict: 'pass', summary: '已验证', issues: [], checks: [], tasksRemaining: 0 }
const http400 = { stopReason: 'error', diagnostic: 'Subagent failure (code: INVALID_REQUEST; HTTP status: 400)' }
const git = (cwd, ...args) => runGit(cwd, args).stdout.trim()
function write(root, file, data) {
  const target = path.join(root, file)
  mkdirSync(path.dirname(target), { recursive: true })
  writeFileSync(target, data)
}

function fixture(t, retry = {}) {
  const temp = mkdtempSync(path.join(tmpdir(), 'delivery-end-to-end-'))
  t.after(() => rmSync(temp, { recursive: true, force: true, maxRetries: 5 }))
  const repo = path.join(temp, 'demo repo')
  mkdirSync(repo)
  git(repo, 'init', '-b', 'main')
  git(repo, 'config', 'user.name', 'Delivery Test')
  git(repo, 'config', 'user.email', 'delivery@example.test')
  git(repo, 'config', 'commit.gpgsign', 'false')
  git(repo, 'config', 'core.hooksPath', path.join(temp, 'no-hooks'))
  write(repo, 'openspec/.gitkeep', '')
  write(repo, '.gitignore', 'ignored.txt\n')
  write(repo, 'service.js', 'export const ready = false\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-m', 'chore: initial')
  git(repo, 'remote', 'add', 'origin', path.join(temp, 'unreachable.git'))
  const config = { ...readConfig(), stateDir: path.join(temp, 'runs-root'), retry: { initialDelaySeconds: 1, ...retry } }
  const prepare = (change = 'test-recovery') => prepareRun({ repo, change, requirement: '验证断点接管' }, config)
  const { worktreePath: tree, changeId, stateFile } = prepare()
  const tasks = `openspec/changes/${changeId}/tasks.md`
  function artifacts() {
    for (const f of ['proposal.md', 'design.md', '.openspec.yaml', 'specs/api/spec.md']) write(tree, `openspec/changes/${changeId}/${f}`, 'demo\n')
    write(tree, tasks, '- [ ] 1.1 service\n- [ ] 1.2 api\n')
  }
  const calls = [], notifications = []
  let respond
  const ctx = {
    emit(name, info, title) { notifications.push({ name, info, title }) },
    subagents: { async startActivation(spec) {
      calls.push(spec)
      const result = Promise.resolve().then(() => respond(spec)).then(output => output.stopReason ? output
        : { stopReason: 'completed', output: [{ type: 'text', text: JSON.stringify(output) }] })
      return { childId: `test-${calls.length}`, result, async dispose() {} }
    } },
  }
  const run = (callback, overrides = {}) => {
    respond = callback
    return runStoredDelivery({ changeId, config, ctx, parent: { id: 'test-parent' }, ...overrides })
  }
  const status = () => getDeliveryStatus({ changeId, config })
  return { config, repo, tree, prepare, stateFile, tasks, artifacts, changeId, run, status, calls, notifications }
}

test('开发一半 400 → 新代理接管原现场 → 重试耗尽 → 跨会话换模型续跑、独立审查、只提交一次', async t => {
  const f = fixture(t, { backupOnInterrupt: true })
  const { repo, tree, config, changeId, calls, notifications } = f
  config.notifications = { mode: 'pharos', retry: true, progress: true }
  const partial = 'export function api(value) {\n'
  const first = await f.run(spec => {
    if (spec.label.endsWith(':planner')) { f.artifacts(); return plan }
    if (calls.length === 2) {
      write(tree, 'service.js', 'export const ready = true\n')
      git(tree, 'add', 'service.js')
      write(tree, 'service.js', 'export const ready = true\n// local\n')
      write(tree, 'api.js', partial)
      write(tree, 'binary.bin', Buffer.from([0, 1, 3, 7, 255]))
      write(tree, 'ignored.txt', 'not part of delivery')
      write(tree, f.tasks, '- [x] 1.1 service\n- [ ] 1.2 api\n')
    }
    return http400
  })
  assert.equal(first.status, 'paused')
  assert.deepEqual(JSON.parse(JSON.stringify(first)), first)
  assert.equal(first.lastError.httpStatus, 400)
  assert.deepEqual(first.liveTasks, { checked: 1, unchecked: 1 })
  assert.deepEqual(calls.map(c => c.label.split(':')[1]), ['planner', 'developer', 'developer'])
  for (const c of calls) assert.equal(c.cwd, tree)
  assert.match(calls[2].prompt[0].text, /api\.js/)
  assert.match(calls[2].prompt[0].text, /service\.js/)
  assert.match(calls[2].prompt[0].text, /验证断点接管/)
  assert.ok(notifications.some(n => n.name === 'workflow/phase' && /400/.test(n.title) && /1\/1/.test(n.title)))
  assert.equal(notifications.filter(n => /已勾选 1\/2/.test(n.title)).length, 1)
  const paused = f.status()
  assert.equal(paused.resume.stage, 'development')
  assert.equal(paused.lock.active, false)
  assert.deepEqual(paused.liveTasks, { checked: 1, unchecked: 1 })
  assert.equal(paused.checkpoints.development.attempts, 2)
  assert.equal(paused.checkpoints.planning.status, 'completed')
  assert.equal(paused.stateFile, f.stateFile)
  assert.equal(Object.hasOwn(paused, 'engine'), false)
  assert.deepEqual(JSON.parse(JSON.stringify(paused)), paused)
  assert.equal(git(tree, 'diff', '--cached', '--name-only'), 'service.js')
  assert.equal(git(tree, 'diff', '--name-only'), 'service.js')
  const patch = readFileSync(first.backup.file, 'utf8')
  assert.match(patch, /api\.js/)
  assert.match(patch, /GIT binary patch/)
  assert.doesNotMatch(patch, /ignored\.txt/)
  git(repo, 'apply', '--check', first.backup.file)
  assert.equal((await f.run(() => assert.fail())).status, 'resume-required')
  const override = { provider: 'other', model: 'replacement', reasoningEffort: 'max' }
  config.models.reviewer.model = 'changed-after-prepare'
  const phasesBeforeResume = notifications.length, builtin = []
  config.notifications = { mode: 'builtin' }
  const done = await f.run(spec => {
    if (spec.label.endsWith(':developer')) {
      assert.equal(readFileSync(path.join(tree, 'api.js'), 'utf8'), partial)
      write(tree, 'api.js', partial + '  return value.toLowerCase()\n}\n')
      write(tree, f.tasks, '- [x] 1.1 service\n- [x] 1.2 api\n')
      return dev
    }
    return pass
  }, { changeId: undefined, repo, resume: true, modelOverride: override, parent: { session: { id: 'new-session' } }, publish: n => builtin.push(n) })
  assert.equal(done.status, 'ready-to-push', JSON.stringify(done))
  assert.deepEqual(builtin.map(n => n.kind), ['developerDone', 'reviewerDone', 'deliveryDone'])
  assert.deepEqual(builtin.map(n => n.childId), ['test-4', 'test-5', undefined])
  assert.ok(builtin.every(n => n.sessionId === 'new-session' && n.backgroundOnly))
  assert.equal(notifications.length, phasesBeforeResume)
  assert.deepEqual(calls.slice(3).map(c => c.label.split(':')[1]), ['developer', 'reviewer-1'])
  assert.deepEqual(calls[3].agentOptions, override)
  assert.equal(calls[4].agentOptions.model, paused.models.reviewer.model)
  assert.equal(f.status().status, 'committed')
  assert.equal(git(tree, 'rev-list', '--count', `${paused.baseSha}..HEAD`), '1')
  assert.equal(git(repo, 'status', '--porcelain'), '')
  assert.equal(git(repo, 'rev-parse', 'HEAD'), paused.baseSha)
  await assert.rejects(f.run(() => assert.fail(), { resume: true }), { code: 'INVALID_STATE' })
  assert.equal(changeId, done.changeId)
})

test('多个断点不得误选；工作树缺失、分支不符和其他仓库都不接管', async t => {
  const f = fixture(t, { enabled: false })
  const { config, changeId, repo } = f
  const other = f.prepare('other-change')
  for (const id of [changeId, other.changeId]) recordEngineState({ change: id }, config, { status: 'failed', stage: 'planning', reviewRound: 0 })
  const list = getDeliveryStatus({ repo, config })
  assert.deepEqual(JSON.parse(JSON.stringify(list)), list)
  assert.equal(list.runs.length, 2)
  assert.ok(list.runs.every(r => r.resume.available))
  assert.equal((await f.run(() => assert.fail(), { resume: true, repo, changeId: undefined })).status, 'selection-required')
  assert.equal(f.calls.length, 0)
  const wrong = path.join(config.stateDir, 'different-repo')
  mkdirSync(wrong)
  git(wrong, 'init', '-b', 'main')
  assert.equal(getDeliveryStatus({ repo: wrong, config }).runs.length, 0)
  await assert.rejects(f.run(() => assert.fail(), { repo: wrong, resume: true }), { code: 'WRONG_REPO' })
  git(f.tree, 'switch', '-c', 'wrong-branch')
  assert.equal(f.status().resume.reason, 'WRONG_BRANCH')
  const state = loadState(config.stateDir, other.changeId)
  saveState(config.stateDir, { ...state, worktreePath: path.join(config.stateDir, 'missing') })
  assert.equal((await f.run(() => assert.fail(), { resume: true, repo, changeId: undefined })).status, 'no-resumable-run')
  assert.equal(f.calls.length, 0)
})

test('状态查询只发摘要，保留尾部阻塞问题和完整记录位置，不更改磁盘', t => {
  const f = fixture(t)
  const issues = Array.from({ length: 15 }, (_, n) => ({ file: `file-${n}`, severity: n === 14 ? 'high' : 'low', description: 'issue' }))
  recordEngineState({ change: f.changeId }, f.config, {
    stage: 'planning', status: 'paused', lastDeveloper: { changedFiles: Array(150).fill('not-sent') },
    review: { verdict: 'fail', issues, tasksRemaining: 1 },
  })
  const before = readFileSync(f.stateFile, 'utf8')
  const status = f.status()
  assert.equal(status.review.issues[0].file, 'file-14')
  assert.equal(status.omitted.issues, 10)
  assert.equal(status.lastDeveloperFileCount, 150)
  assert.doesNotMatch(JSON.stringify(status), /not-sent/)
  assert.equal(readFileSync(status.stateFile, 'utf8'), before)
})

test('同一交付拒绝并发，审查 400 后重启只审查；审查过程中改动需再次审查', async t => {
  const f = fixture(t, { enabled: false })
  const { tree, config, changeId } = f
  const notices = []
  const publish = n => notices.push(n)
  let blockedByLock
  const stopped = await f.run(async spec => {
    if (spec.label.endsWith(':planner')) {
      f.artifacts()
      try { await runStoredDelivery({ changeId, config, parent: {}, resume: true }) } catch (error) { blockedByLock = error.code }
      return plan
    }
    if (spec.label.endsWith(':developer')) {
      write(tree, f.tasks, '- [x] 1.1 service\n- [x] 1.2 api\n')
      return dev
    }
    return http400
  }, { publish })
  assert.deepEqual(notices.map(n => n.kind), ['plannerDone', 'developerDone', 'failure'])
  assert.equal(notices.at(-1).backgroundOnly, false)
  assert.equal(f.notifications.length, 0)
  assert.equal(blockedByLock, 'RUN_IN_PROGRESS')
  assert.equal(stopped.stage, 'review')
  const state = loadState(config.stateDir, changeId)
  assert.equal(state.engine.reviewPassed, false)
  recordEngineState({ change: changeId }, config, { status: 'running' }) // 模拟 Host 突然退出，已无运行锁。
  assert.equal(f.status().engineStatus, 'interrupted')
  const drift = await f.run(() => { write(tree, 'surprise.js', 'const value = 2\n'); return pass }, { resume: true })
  assert.equal(drift.status, 'paused')
  assert.equal(git(tree, 'rev-parse', 'HEAD'), state.baseSha)
  const done = await f.run(() => pass, { resume: true })
  assert.equal(done.status, 'ready-to-push', JSON.stringify(done))
  assert.deepEqual(f.calls.map(c => c.label.split(':')[1]), ['planner', 'developer', 'reviewer-1', 'reviewer-1', 'reviewer-1'])
  const committed = loadState(config.stateDir, changeId)
  // 模拟 git commit 成功后、状态回写之前 Host 退出，恢复不得再建一次提交。
  saveState(config.stateDir, { ...state, engine: { ...committed.engine, status: 'running', commitHash: null } })
  const before = readFileSync(f.stateFile, 'utf8')
  assert.equal(f.status().resume.available, true)
  assert.equal(readFileSync(f.stateFile, 'utf8'), before)
  const recovered = await f.run(() => assert.fail(), { resume: true, publish })
  assert.equal(notices.at(-1).kind, 'deliveryDone')
  assert.match(notices.at(-1).zh, /等待.*确认推送/)
  assert.equal(recovered.reconciled, true)
  assert.equal(recovered.commitHash, done.commitHash)
  assert.equal(f.calls.length, 5)
  assert.equal(f.status().status, 'committed')
})

test('交付中途关闭提醒立即停止分发，不影响子代理、提交或门禁', async t => {
  const f = fixture(t)
  const sent = []
  const result = await f.run(spec => {
    if (spec.label.endsWith(':planner')) { f.artifacts(); return plan }
    if (spec.label.endsWith(':developer')) {
      f.config.notifications = { mode: 'off' }
      write(f.tree, f.tasks, '- [x] completed\n')
      return dev
    }
    return pass
  }, { publish: item => sent.push(item) })
  assert.equal(result.status, 'ready-to-push')
  assert.deepEqual(sent.map(n => n.kind), ['plannerDone'])
  assert.deepEqual(f.notifications, [])
  assert.equal(f.status().status, 'committed')
})
