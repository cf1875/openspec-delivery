/** 只在 mkdtemp 的仓库、linked worktree 和本地 bare remote 验证恢复路径。 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  finalizeRun, inspectWorktree, loadState, prepareRun, pushRun, readConfig, reconcileCommit,
  recordEngineState, reviewTree, runGit, saveState,
} from '../lib.mjs';
import { withRunLock } from '../lease.mjs';

const subject = 'feat: 验证提交恢复';
const git = (cwd, ...args) => runGit(cwd, args).stdout.trim();

function fixture(t, format = 'sha1') {
  const root = mkdtempSync(path.join(os.tmpdir(), 'openspec-git-guard-'));
  t.after(() => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('openspec-git-guard-'));
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const repo = path.join(root, 'source');
  const remote = path.join(root, 'local.git');
  const hooks = path.join(root, 'test hooks');
  const stateDir = path.join(root, 'state');
  const config = { ...readConfig(), stateDir, linkNodeModules: false };
  const options = { change: 'guard-test', requirement: '测试恢复', repo };
  mkdirSync(hooks);
  git(root, 'init', '-b', 'main', `--object-format=${format}`, repo);
  git(root, 'init', '--bare', '-b', 'main', `--object-format=${format}`, remote);
  git(repo, 'config', 'core.hooksPath', hooks);
  git(repo, 'config', 'core.autocrlf', 'false');
  git(repo, 'config', 'user.name', 'Temporary Test');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'remote', 'add', 'origin', remote);
  mkdirSync(path.join(repo, 'openspec'));
  writeFileSync(path.join(repo, 'openspec', 'config.yaml'), 'schema: spec-driven\n');
  writeFileSync(path.join(repo, '.gitignore'), '*.ignored\n');
  writeFileSync(path.join(repo, 'tracked.txt'), 'initial\n');
  writeFileSync(path.join(repo, 'deleted.txt'), 'initial\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-m', 'chore: init');

  const { worktreePath: wt, stateFile } = prepareRun(options, config);
  const current = () => loadState(stateDir, options.change);
  const locked = (fn) => withRunLock(stateDir, options.change, fn);
  const write = (name, text) => {
    const target = path.join(wt, name);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, text);
  };
  const approve = () => {
    const dir = `openspec/changes/${options.change}/`;
    for (const name of ['proposal.md', 'design.md', '.openspec.yaml', 'specs/demo/spec.md']) write(dir + name, 'demo\n');
    write(dir + 'tasks.md', '- [x] done\n');
    locked(() => recordEngineState(options, config, {
      status: 'running', stage: 'commit', reviewPassed: true, reviewRound: 1, checkpointVersion: 1,
      checkpoints: { commit: { status: 'running', attempts: 1 } },
      review: { verdict: 'pass', tasksRemaining: 0, issues: [] }, reviewTree: reviewTree(current()), commitSubject: subject,
    }));
    return current();
  };
  return { root, repo, remote, hooks, stateDir, options, config, wt, stateFile, current, locked, write, approve };
}

test('恢复验证真实工作树、共同 Git 目录、基准、分支、合并操作与产物', (t) => {
  const { root, repo, wt, current, approve } = fixture(t);
  const state = current();
  const check = (patch, code) => assert.throws(() => inspectWorktree({ ...state, ...patch }), { code });
  check({ status: 'committed' }, 'INVALID_STATE');
  check({ worktreePath: path.join(root, 'missing') }, 'WORKTREE_MISSING');
  check({ worktreePath: repo, branch: 'main' }, 'WORKTREE_MISMATCH');
  check({ worktreePath: path.join(wt, 'openspec') }, 'WORKTREE_MISMATCH');
  const clone = path.join(root, 'another');
  git(root, 'clone', '--local', repo, clone);
  check({ repoRoot: clone }, 'WORKTREE_MISMATCH');
  check({ branch: 'other' }, 'WRONG_BRANCH');
  check({ baseSha: '0'.repeat(40) }, 'HEAD_MISMATCH');
  assert.throws(() => inspectWorktree(state, { artifacts: true }), { code: 'ARTIFACTS_INCOMPLETE' });
  assert.deepEqual(inspectWorktree(approve(), { artifacts: true }).tasks, { checked: 1, unchecked: 0 });
  git(wt, 'switch', '--detach');
  check({}, 'WRONG_BRANCH');
  git(wt, 'switch', state.branch);
  const gitDir = git(wt, 'rev-parse', '--absolute-git-dir');
  writeFileSync(path.join(gitDir, 'MERGE_HEAD'), state.baseSha + '\n');
  check({}, 'GIT_IN_PROGRESS');
});

test('没有合并标记但索引有未合并项时也要拒绝接管', (t) => {
  const { repo, wt, current } = fixture(t);
  const state = current();
  const sides = ['ours', 'theirs'].map((side) => {
    writeFileSync(path.join(repo, 'tracked.txt'), side + '\n');
    git(repo, 'commit', '-am', `test: ${side}`);
    return git(repo, 'rev-parse', 'HEAD');
  });
  // 三方 read-tree 要求起始索引对应 ours；只改这个临时 worktree 的 index，不移动其 HEAD。
  git(wt, 'read-tree', sides[0]);
  git(wt, 'read-tree', '-m', '-i', state.baseSha, ...sides);
  assert.match(git(wt, 'ls-files', '-u'), /tracked\.txt/);
  assert.throws(() => inspectWorktree(state), { code: 'WORKTREE_CONFLICT' });
});

test('临时索引绑定完整 SHA-256 树，保留已暂存、删除和强制加入的文件，不改真实索引', (t) => {
  const { wt, current, write, approve, options, config, locked } = fixture(t, 'sha256');
  write('tracked.txt', 'staged revision\n');
  write('extra.ignored', 'forced\n');
  git(wt, 'add', '-f', 'extra.ignored', 'tracked.txt');
  git(wt, 'rm', 'deleted.txt');
  write('tracked.txt', 'worktree revision\n');
  write('目录/空 格.js', 'new\n');
  write('raw.bin', Buffer.from([0, 128, 255, 1]));
  write('skip.ignored', 'ignored\n');
  const index = path.join(git(wt, 'rev-parse', '--absolute-git-dir'), 'index');
  const before = readFileSync(index);
  const { changes } = inspectWorktree(current(), { changes: true });
  assert.deepEqual(changes.sort(), ['deleted.txt', 'extra.ignored', 'raw.bin', 'tracked.txt', '目录/空 格.js']);
  const state = approve();
  assert.match(state.engine.reviewTree, /^[a-f\d]{64}$/);
  assert.deepEqual(readFileSync(index), before);
  assert.equal(git(wt, 'show', ':tracked.txt'), 'staged revision');
  assert.equal(git(wt, 'show', `${state.engine.reviewTree}:tracked.txt`), 'worktree revision');
  assert.equal(git(wt, 'show', `${state.engine.reviewTree}:extra.ignored`), 'forced');
  const raw = runGit(wt, ['show', `${state.engine.reviewTree}:raw.bin`], { binary: true, maxBuffer: 4096 });
  assert.deepEqual(raw.stdout, Buffer.from([0, 128, 255, 1]));
  assert.equal(raw.stderr, '');
  const result = locked((lease) => finalizeRun(options, config, lease));
  assert.equal(result.commitHash.length, 64);
  assert.equal(git(wt, 'rev-parse', 'HEAD^{tree}'), state.engine.reviewTree);
  assert.equal(result.commitSubject, subject);
  assert.ok(result.filesChanged.includes('deleted.txt'));
});

test('文件清单有界，但超出清单的新增内容同样使审查失效并阻止真实暂存', (t) => {
  const { wt, write, approve, options, config } = fixture(t);
  for (let n = 0; n < 205; n++) write(`many/${n}.txt`, 'a\n');
  write('zzz.txt', 'first\n');
  const state = approve();
  const { changes, truncated } = inspectWorktree(state, { changes: true });
  assert.equal(truncated, true);
  assert.equal(changes.length, 200);
  assert.ok(!changes.includes('zzz.txt'));
  write('zzz.txt', 'not reviewed\n');
  assert.throws(() => finalizeRun(options, config), { code: 'REVIEW_TREE_MISMATCH' });
  assert.equal(git(wt, 'diff', '--cached', '--name-only'), '');
  assert.equal(git(wt, 'rev-parse', 'HEAD'), state.baseSha);
});

test('中断对账只读预检不写状态，实际认领唯一直接子提交，不重复 commit；兼容旧 committed', (t) => {
  const { wt, approve, current, stateFile, stateDir, options, config, locked } = fixture(t);
  const state = approve();
  const before = readFileSync(stateFile, 'utf8');
  assert.equal(locked(() => reconcileCommit(state, options, config)), null);
  git(wt, 'add', '-A');
  git(wt, 'commit', '-m', subject);
  const head = git(wt, 'rev-parse', 'HEAD');
  assert.throws(() => inspectWorktree(state), { code: 'HEAD_MISMATCH' });
  const preview = reconcileCommit(state, options, config, { dryRun: true });
  assert.equal(preview.commitHash, head);
  assert.equal(state.status, 'prepared');
  assert.equal(readFileSync(stateFile, 'utf8'), before);
  assert.deepEqual(locked((lease) => reconcileCommit(current(), options, config, { lease })), preview);
  const committed = current();
  assert.equal(committed.status, 'committed');
  assert.equal(committed.engine.commitHash, head);
  assert.equal(committed.engine.checkpoints.commit.status, 'completed');
  assert.equal(committed.engine.checkpoints.commit.attempts, 1);
  assert.equal(committed.engine.resume, null);
  assert.equal(committed.commitSubject, subject);
  assert.deepEqual(committed.tasks, { checked: 1, unchecked: 0 });
  assert.ok(committed.filesChanged.includes('openspec/changes/guard-test/tasks.md'));
  assert.equal(finalizeRun(options, config).alreadyCommitted, true);
  assert.throws(() => locked(() => reconcileCommit(state, options, config)), { code: 'INVALID_STATE' });
  delete committed.engine.reviewTree;
  delete committed.engine.checkpointVersion;
  delete committed.engine.checkpoints;
  saveState(stateDir, committed);
  assert.equal(finalizeRun(options, config).alreadyCommitted, true);
  assert.equal(git(wt, 'rev-list', '--count', `${state.baseSha}..HEAD`), '1');
});

test('对账拒绝主题不符、非直接子提交和带阻塞问题的审查', (t) => {
  const { wt, approve, current, options, config, locked } = fixture(t);
  const state = approve();
  const reconcile = () => locked(() => reconcileCommit(current(), options, config));
  git(wt, 'add', '-A');
  git(wt, 'commit', '-m', 'feat: 其他主题');
  assert.throws(reconcile, { code: 'COMMIT_SUBJECT_MISMATCH' });
  git(wt, 'commit', '--allow-empty', '-m', subject);
  assert.equal(git(wt, 'rev-parse', 'HEAD^{tree}'), state.engine.reviewTree);
  assert.throws(reconcile, { code: 'HEAD_MISMATCH' });
  locked(() => recordEngineState(options, config, { review: { verdict: 'pass', tasksRemaining: 0, issues: [{ severity: 'high' }] } }));
  assert.throws(reconcile, { code: 'REVIEW_REQUIRED' });
  assert.equal(current().status, 'prepared');
});

test('检查失败的 pass 不可提交或推送，缺凭据的新版本状态不按旧版本放行', (t) => {
  const { wt, approve, current, options, config, locked } = fixture(t);
  const state = approve();
  const contradiction = { ...state.engine.review, checks: [{ status: 'failed', name: 'lint' }] };
  const patch = (value) => locked(() => recordEngineState(options, config, value));
  patch({ review: contradiction });
  assert.throws(() => finalizeRun(options, config), { code: 'REVIEW_REQUIRED' });
  assert.equal(git(wt, 'rev-parse', 'HEAD'), state.baseSha);
  patch({ review: state.engine.review });
  finalizeRun(options, config);
  const push = () => pushRun({ ...options, confirmed: true }, config);
  patch({ review: contradiction });
  assert.throws(push, { code: 'REVIEW_REQUIRED' });
  patch({ review: state.engine.review, reviewTree: null });
  assert.throws(push, { code: 'REVIEW_REQUIRED' });
  assert.equal(current().status, 'committed');
});

for (const [hook, script, code] of [
  ['post-index-change', 'echo changed > from-hook.txt', 'REVIEW_TREE_MISMATCH'],
  ['pre-commit', 'echo changed > from-hook.txt\ngit add from-hook.txt', 'REVIEW_TREE_MISMATCH'],
  ['commit-msg', 'echo "feat: hook changed message" > "$1"', 'COMMIT_SUBJECT_MISMATCH'],
  ['post-commit', 'echo changed > from-hook.txt', 'POST_COMMIT_DIRTY'],
]) {
  test(`${hook} 改写已审内容、消息或工作树时不记 committed，也不允许推送`, (t) => {
    const { hooks, wt, remote, approve, current, options, config, locked } = fixture(t);
    const state = approve();
    writeFileSync(path.join(hooks, hook), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    assert.throws(() => finalizeRun(options, config), { code });
    if (hook === 'post-index-change') {
      assert.equal(git(wt, 'rev-parse', 'HEAD'), state.baseSha);
    } else {
      assert.throws(() => locked(() => reconcileCommit(current(), options, config)), { code });
    }
    assert.equal(current().status, 'prepared');
    assert.throws(() => pushRun({ ...options, confirmed: true }, config), { code: 'INVALID_STATE' });
    assert.equal(git(remote, 'for-each-ref', 'refs/heads'), '');
  });
}
