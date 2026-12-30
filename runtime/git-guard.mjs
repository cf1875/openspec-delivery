/** 断点恢复的 Git 边界：核对真实工作树、预演完整暂存，并验证实际生成的提交。 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export class CliError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'CliError';
    this.code = code;
    this.details = details;
  }
}

export const trimForError = (value, max = 3000) => String(value || '').trim().slice(-max);

/**
 * 不经 shell，也不继承调用方（例如 Git hook）指定的仓库、工作树或索引。
 * @param {{allowFailure?: boolean, timeout?: number, maxBuffer?: number, binary?: boolean, indexFile?: string}} opts
 * binary 仅影响 stdout（原始补丁字节）；错误信息始终使用 UTF-8 文本。
 */
export function runGit(cwd, args, opts = {}) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1' };
  for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_PREFIX']) {
    delete env[key];
  }
  if (opts.indexFile) env.GIT_INDEX_FILE = opts.indexFile;
  const result = spawnSync('git', args, {
    cwd, env, encoding: opts.binary ? 'buffer' : 'utf8', windowsHide: true,
    timeout: opts.timeout ?? 180000,
    maxBuffer: opts.maxBuffer ?? 64 * 1024 * 1024,
  });
  if (result.error) {
    throw new CliError('GIT_EXECUTION_FAILED', `无法执行 git：${result.error.message}`);
  }
  const stdout = result.stdout ?? (opts.binary ? Buffer.alloc(0) : '');
  const stderr = result.stderr?.toString('utf8') ?? '';
  if (result.status !== 0 && !opts.allowFailure) {
    throw new CliError(
      'GIT_FAILED',
      `git ${args.join(' ')} 执行失败（exit ${result.status}）：${trimForError(stderr || stdout)}`,
      { args, status: result.status, stderr: trimForError(stderr), stdout: trimForError(stdout) },
    );
  }
  return { status: result.status ?? 1, stdout, stderr };
}

const samePath = (a, b) => path.relative(a, b) === '';

function repository(cwd) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || !existsSync(cwd)) {
    throw new CliError('WORKTREE_MISSING', `仓库或 worktree 不存在：${cwd}`);
  }
  const result = runGit(cwd, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--absolute-git-dir']);
  const [root, commonDir, gitDir] = result.stdout.trimEnd().split(/\r?\n/).map((value) => realpathSync.native(value));
  if (!samePath(root, realpathSync.native(cwd))) {
    throw new CliError('WORKTREE_MISMATCH', `记录路径并非 Git 工作区根目录：${cwd}`);
  }
  return { root, commonDir, gitDir };
}

/** 检查独立工作树身份；不要求 HEAD 仍在 base（提交对账和幂等调用另行验证）。 */
export function assertWorktreeState(state, expectedStatuses) {
  if (!expectedStatuses.includes(state.status)) {
    throw new CliError('INVALID_STATE', `当前状态为 ${state.status}，不能执行该操作（期望：${expectedStatuses.join('/')}）。`);
  }
  const repo = repository(state.repoRoot);
  const { root, commonDir, gitDir } = repository(state.worktreePath);
  if (samePath(root, repo.root) || samePath(gitDir, commonDir) || samePath(gitDir, repo.gitDir)
    || !samePath(commonDir, repo.commonDir)) {
    throw new CliError('WORKTREE_MISMATCH', '必须使用原仓库中独立的 linked worktree；不能使用主工作区或另一份克隆。');
  }
  // 验证 Git 的反向登记，防止复制出来的 .git 文件把别的目录指向此工作树的索引。
  const backlink = readFileSync(path.join(gitDir, 'gitdir'), 'utf8').trimEnd();
  if (!samePath(realpathSync.native(path.resolve(gitDir, backlink)), path.join(root, '.git'))) {
    throw new CliError('WORKTREE_MISMATCH', '当前 worktree 与原仓库登记的路径不一致。');
  }

  const ref = runGit(root, ['symbolic-ref', '-q', 'HEAD'], { allowFailure: true }).stdout.trim();
  if (!state.branch || ref !== `refs/heads/${state.branch}`) {
    throw new CliError('WRONG_BRANCH', `worktree 当前分支 ${ref || '(detached HEAD)'} 不是记录的 ${state.branch}。`);
  }
  const head = runGit(root, ['rev-parse', '--verify', 'HEAD^{commit}']).stdout.trim();
  const operation = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer']
    .find((name) => existsSync(path.join(gitDir, name)));
  if (operation) throw new CliError('GIT_IN_PROGRESS', `worktree 有未完成的 Git 操作（${operation}），请先人工处理。`);

  // -z 保留中文、空白和换行；禁用 rename 检测，保证每一项都对应单个路径。
  const status = runGit(root, ['status', '--porcelain=v1', '-z', '-uall', '--no-renames', '--ignore-submodules=none']);
  const entries = status.stdout.split('\0').filter(Boolean);
  if (entries.some((item) => /^(?:DD|AU|UD|UA|DU|AA|UU) /.test(item))) {
    throw new CliError('WORKTREE_CONFLICT', 'worktree 有未解决的 Git 冲突，请先人工处理。');
  }
  return {
    gitDir, head, dirty: entries.length > 0, unstaged: entries.some((item) => item[1] !== ' '),
    // 只限制送给模型的摘要，不能截断上面的安全检查或下面的树比较。
    summary: entries.slice(0, 200).map((item) => item.slice(0, 503)),
    truncated: entries.length > 200 || entries.some((item) => item.length > 503),
  };
}

/** 预演真实的 git add -A；保留已强制暂存的 ignored 文件，也不改动原索引。 */
export function candidateTree(worktreePath, gitDir) {
  const scratch = mkdtempSync(path.join(os.tmpdir(), 'openspec-review-'));
  try {
    const indexFile = path.join(scratch, 'index');
    const source = path.join(gitDir, 'index');
    if (existsSync(source)) copyFileSync(source, indexFile);
    // 只在预演时关掉 post-index-change；真正暂存、提交仍执行仓库配置的 hooks。
    const git = (...args) => runGit(worktreePath, ['-c', `core.hooksPath=${scratch}`, ...args], { indexFile });
    git('add', '-A');
    return git('write-tree').stdout.trim(); // Git 自己选择仓库对象格式（SHA-1 / SHA-256）。
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** 对实际提交本身核对父提交、整棵树和完整的单行消息（不能只看暂存区或 subject 预览）。 */
export function checkCommit(state, head, subject) {
  const { stdout } = runGit(state.worktreePath, ['show', '-s', '--no-show-signature', '--format=%P%x00%T%x00%B', head]);
  const [parents, tree, message] = stdout.trimEnd().split('\0');
  if (!state.baseSha || parents !== state.baseSha) {
    throw new CliError('HEAD_MISMATCH', 'HEAD 并非以 baseSha 为唯一父提交的直接子提交，拒绝自动认领或推送。');
  }
  if (tree !== state.engine.reviewTree) {
    throw new CliError('REVIEW_TREE_MISMATCH', '实际提交内容与独立审查的 Git 树不一致，拒绝自动认领或推送。');
  }
  if (message !== subject) {
    throw new CliError('COMMIT_SUBJECT_MISMATCH', '实际提交消息与本次交付的单行提交主题不一致，拒绝自动认领或推送。');
  }
}
