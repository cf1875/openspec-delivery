/** 可选救援补丁。只写状态目录，既不动工作区/实际 index，也不把半成品提交进历史。 */
import { randomUUID } from 'node:crypto'
import { mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { reviewTree, runGit, validateChangeId } from './lib.mjs'

export function backupChanges(stateRoot, run) {
  const name = validateChangeId(run.changeId)
  const tree = reviewTree(run)
  const directory = path.join(stateRoot, 'backups', name)
  const file = path.join(directory, `${run.baseSha}-${tree}.patch`)
  const diff = runGit(run.worktreePath, [
    'diff', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', '--no-color',
    '--src-prefix=a/', '--dst-prefix=b/', run.baseSha, tree, '--',
  ], { binary: true, maxBuffer: 32 * 1024 * 1024, timeout: 60_000 })
  if (!diff.stdout.length) return null
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const real = realpathSync.native(directory)
  if (path.relative(realpathSync.native(stateRoot), real) !== path.join('backups', name)) throw new Error('备份目录指向状态目录外。')
  for (const root of [run.worktreePath, run.repoRoot]) {
    const relative = path.relative(realpathSync.native(root), real)
    if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`)) throw new Error('备份不能放入仓库。')
  }
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, diff.stdout, { flag: 'wx', mode: 0o600, flush: true })
    renameSync(temporary, file)
  } finally {
    rmSync(temporary, { force: true })
  }
  return { file, tree, baseSha: run.baseSha, bytes: diff.stdout.length }
}
