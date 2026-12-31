/**
 * 用临时 git 仓库验证 prepare → finalize → push 的真实 CLI 行为。
 * 不连接真实远端、不触碰任何真实仓库。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readConfig, recordEngineState, reviewTree, validateCommitSubject } from '../lib.mjs';
import { withRunLock } from '../lease.mjs';

const RUNTIME_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(RUNTIME_DIR, 'cli.mjs');
const CONFIG = path.join(RUNTIME_DIR, 'config.json');

function git(cwd, args, opts = {}) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    ...opts,
  });
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  return result.stdout.trim();
}

function runCli(args) {
  const result = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
  let json = null;
  try { json = JSON.parse(result.stdout); } catch { /* 由断言输出原始 stdout */ }
  return { status: result.status, json, stdout: result.stdout, stderr: result.stderr };
}

function write(file, content) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content, 'utf8');
}

let temp;
let repo;
let remote;
let stateDir;
let requirementFile;

before(() => {
  temp = mkdtempSync(path.join(os.tmpdir(), 'openspec-delivery-test-'));
  repo = path.join(temp, 'demo-repo');
  remote = path.join(temp, 'demo-remote.git');
  stateDir = path.join(temp, 'state');
  requirementFile = path.join(temp, 'requirement.txt');

  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'user.name', '测试']);
  git(repo, ['config', 'commit.gpgsign', 'false']);
  write(path.join(repo, 'openspec', 'config.yaml'), 'schema: spec-driven\n');
  write(path.join(repo, 'AGENTS.md'), '# Demo\n');
  write(path.join(repo, 'README.md'), '# demo\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'chore: init demo']);

  git(temp, ['init', '--bare', '-b', 'main', remote]);
  git(repo, ['remote', 'add', 'origin', remote]);
  write(requirementFile, '实现一个演示功能。\n');
});

after(() => {
  // 只清理本测试创建的临时目录；路径由 mkdtemp 保证。
  if (temp && temp.startsWith(os.tmpdir())) {
    rmSync(temp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
});

test('prepare 建独立 worktree/新分支且不改主工作区', () => {
  const requirementText = readFileSync(requirementFile, 'utf8').trim();
  const result = runCli([
    'prepare', '--change', 'demo-change', '--repo', repo,
    '--requirement-file', requirementFile, '--state-dir', stateDir, '--config', CONFIG,
  ]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.json.ok, true);
  assert.equal(result.json.branch, 'feat/demo-change');
  assert.ok(existsSync(result.json.worktreePath), 'worktree 应已创建');
  assert.equal(git(result.json.worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']), 'feat/demo-change');
  assert.equal(git(repo, ['status', '--porcelain']), '', '主工作区应保持干净');
  assert.equal(result.json.workflowArgs.requirement, requirementText);
  assert.equal(result.json.workflowArgs.models.planner.provider, 'feishu');
  assert.equal(result.json.workflowArgs.models.planner.model, 'gpt-6-astra');
  assert.equal(result.json.workflowArgs.subagentProvider, 'spawn');
  assert.deepEqual(result.json.workflowArgs.retry, { enabled: true, maxRetries: 3, initialDelaySeconds: 10, backupOnInterrupt: false });
  assert.equal(result.json.workflowArgs.maxReviewRounds, 3);
  assert.equal(result.json.workflowArgs.remote, 'origin');
  assert.equal(result.json.workflowArgs.baseBranch, 'main');
  assert.equal(git(remote, ['for-each-ref', '--format=%(refname)', 'refs/heads']), '', 'prepare 不应推送');
});

test('prepare 快照保存档位 ID、重试策略和子代理后端；修改配置不影响已准备的运行', () => {
  const config = readConfig(CONFIG);
  config.subagentProvider = '  alternate  ';
  config.retry = { enabled: false, maxRetries: 4, initialDelaySeconds: 7, backupOnInterrupt: true };
  config.models.planner.reasoningEffort = ' max ';
  config.models.developer.reasoningEffort = 'off';
  config.models.reviewer.reasoningEffort = ' ';
  const file = path.join(temp, 'model-settings.json');
  write(file, JSON.stringify(config));
  const args = ['--change', 'effort-check', '--state-dir', stateDir, '--config', file];
  const result = runCli(['prepare', ...args, '--repo', repo, '--requirement', '测试配置快照。']);
  assert.equal(result.status, 0, result.stdout);
  const { models } = result.json.workflowArgs;
  assert.equal(models.planner.reasoningEffort, 'max');
  assert.equal(models.developer.reasoningEffort, 'off');
  assert.ok(!Object.hasOwn(models.reviewer, 'reasoningEffort'));
  assert.deepEqual(result.json.workflowArgs.retry, config.retry);
  assert.equal(result.json.workflowArgs.subagentProvider, 'alternate');
  config.subagentProvider = 'new';
  config.retry.maxRetries = 1;
  config.models.planner.reasoningEffort = 'low';
  write(file, JSON.stringify(config));
  const status = runCli(['status', ...args]).json;
  assert.deepEqual(status.models, models);
  assert.deepEqual(status.retry, result.json.workflowArgs.retry);
  assert.equal(status.subagentProvider, 'alternate');
  assert.throws(() => readConfig({ ...config, retry: { maxRetries: -1 } }), { code: 'CONFIG_INVALID' });
  config.models.planner.reasoningEffort = 1;
  assert.throws(() => readConfig(config), /models\.planner\.reasoningEffort/);
});

test('并发 CLI prepare/finalize/push 遵守同一把运行锁且保留错误码', () => {
  withRunLock(stateDir, 'demo-change', () => {
    for (const command of ['prepare', 'finalize', 'push']) {
      const blocked = runCli([command, '--confirmed', '--change', 'demo-change', '--state-dir', stateDir, '--config', CONFIG]);
      assert.equal(blocked.status, 1);
      assert.equal(blocked.json.error.code, 'RUN_IN_PROGRESS', blocked.stdout + blocked.stderr);
    }
  });
});

test('recordEngineState 只更新 engine 进度，不影响 status 与 finalize 门禁', () => {
  const options = { change: 'demo-change', 'state-dir': stateDir, config: CONFIG };
  const engine = recordEngineState(options, undefined, { status: 'running', stage: 'review', reviewRound: 1 });
  assert.equal(engine.status, 'running');
  assert.equal(engine.stage, 'review');
  assert.equal(typeof engine.updatedAt, 'string');

  const status = runCli(['status', '--change', 'demo-change', '--state-dir', stateDir, '--config', CONFIG]);
  assert.equal(status.json.status, 'prepared', '编排进度不能改变持久状态');
  assert.equal(status.json.engineStatus, 'running');
  assert.equal(status.json.stage, 'review');
  assert.equal(status.json.engine.reviewRound, 1);
});

test('finalize 拒绝未勾选的 tasks.md', () => {
  const { json } = runCli(['status', '--change', 'demo-change', '--state-dir', stateDir, '--config', CONFIG]);
  const wt = json.worktreePath;
  const beforeReview = runCli(['finalize', '--change', 'demo-change', '--state-dir', stateDir, '--config', CONFIG]);
  assert.equal(beforeReview.status, 1);
  assert.equal(beforeReview.json.error.code, 'REVIEW_REQUIRED');
  recordEngineState({ change: 'demo-change', 'state-dir': stateDir, config: CONFIG }, undefined, {
    status: 'running',
    stage: 'commit',
    reviewPassed: true,
    review: { verdict: 'pass', tasksRemaining: 0 },
  });
  const changeDir = path.join(wt, 'openspec', 'changes', 'demo-change');
  write(path.join(changeDir, '.openspec.yaml'), 'schema: spec-driven\ncreated: 2026-12-23\n');
  write(path.join(changeDir, 'proposal.md'), '## Why\n\n演示需求。\n');
  write(path.join(changeDir, 'design.md'), '## 方案\n\n演示设计。\n');
  write(path.join(changeDir, 'specs', 'demo-capability', 'spec.md'), '## ADDED Requirements\n\n### Requirement: 演示\n系统 SHALL 演示。\n\n#### Scenario: 可用\n- **WHEN** 调用\n- **THEN** 成功\n');
  write(path.join(changeDir, 'tasks.md'), '## 1. 实现\n\n- [ ] 1.1 [feature，1h，依赖：无] 新增 demo.js。验收：node -e 可运行。\n');
  write(path.join(wt, 'demo.js'), 'export const ok = true;\n');

  const old = runCli(['finalize', '--change', 'demo-change', '--state-dir', stateDir, '--config', CONFIG]);
  assert.equal(old.json.error.code, 'REVIEW_REQUIRED', '只有旧版通过标记但未绑定 Git 树时必须重审');
  recordEngineState({ change: 'demo-change', 'state-dir': stateDir, config: CONFIG }, undefined, { reviewTree: reviewTree(json) });
  const result = runCli(['finalize', '--change', 'demo-change', '--commit-subject', 'feat: 实现演示功能', '--state-dir', stateDir, '--config', CONFIG]);
  assert.equal(result.status, 1);
  assert.equal(result.json.error.code, 'UNCHECKED_TASKS');
  assert.equal(git(wt, ['rev-parse', '--abbrev-ref', 'HEAD']), 'feat/demo-change');
  assert.equal(git(wt, ['status', '--porcelain', '-uall']).includes('tasks.md'), true);
});

test('finalize 提交但不 push；push 需 --confirmed', () => {
  const { json } = runCli(['status', '--change', 'demo-change', '--state-dir', stateDir, '--config', CONFIG]);
  const wt = json.worktreePath;
  const tasksFile = path.join(wt, 'openspec', 'changes', 'demo-change', 'tasks.md');
  writeFileSync(tasksFile, readFileSync(tasksFile, 'utf8').replace('- [ ] 1.1', '- [x] 1.1'), 'utf8');

  const stale = runCli(['finalize', '--change', 'demo-change', '--state-dir', stateDir, '--config', CONFIG]);
  assert.equal(stale.json.error.code, 'REVIEW_TREE_MISMATCH', 'CLI 不能沿用变动前的审查结论');
  assert.equal(git(wt, ['diff', '--cached', '--name-only']), '', '过期凭据不得触碰实际暂存区');
  recordEngineState({ change: 'demo-change', 'state-dir': stateDir, config: CONFIG }, undefined, { reviewTree: reviewTree(json) });
  const finalize = runCli(['finalize', '--change', 'demo-change', '--commit-subject', 'feat: 实现演示功能', '--state-dir', stateDir, '--config', CONFIG]);
  assert.equal(finalize.status, 0, finalize.stdout + finalize.stderr);
  assert.equal(finalize.json.ok, true);
  assert.match(finalize.json.commitHash, /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
  assert.ok(finalize.json.filesChanged.includes('demo.js'));
  assert.equal(finalize.json.pushed, false);
  assert.equal(git(wt, ['status', '--porcelain']), '');
  assert.equal(git(remote, ['for-each-ref', '--format=%(refname)', 'refs/heads']), '', 'finalize 后仍不应推送');
  assert.equal(git(wt, ['show', '--format=%s', '--no-patch', 'HEAD']), 'feat: 实现演示功能');

  const refused = runCli(['push', '--change', 'demo-change', '--state-dir', stateDir, '--config', CONFIG]);
  assert.equal(refused.status, 1);
  assert.equal(refused.json.error.code, 'CONFIRMATION_REQUIRED');
  assert.equal(git(remote, ['for-each-ref', '--format=%(refname)', 'refs/heads']), '', '未确认时不能推送');

  const pushed = runCli(['push', '--change', 'demo-change', '--confirmed', '--state-dir', stateDir, '--config', CONFIG]);
  assert.equal(pushed.status, 0, pushed.stdout + pushed.stderr);
  assert.equal(pushed.json.pushed, true);
  assert.equal(git(remote, ['rev-parse', '--verify', 'refs/heads/feat/demo-change']), finalize.json.commitHash);
  assert.equal(git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']), 'main');
  assert.equal(git(repo, ['status', '--porcelain']), '');
});

test('重复 finalize/push 幂等，push-args 在已推送后拒绝', () => {
  const again = runCli(['finalize', '--change', 'demo-change', '--commit-subject', 'feat: 实现演示功能', '--state-dir', stateDir, '--config', CONFIG]);
  assert.equal(again.status, 0, again.stdout);
  assert.equal(again.json.alreadyCommitted, true);

  const againPush = runCli(['push', '--change', 'demo-change', '--confirmed', '--state-dir', stateDir, '--config', CONFIG]);
  assert.equal(againPush.status, 0, againPush.stdout);
  assert.equal(againPush.json.alreadyPushed, true);

  const pushArgs = runCli(['push-args', '--change', 'demo-change', '--state-dir', stateDir, '--config', CONFIG]);
  assert.equal(pushArgs.status, 1);
  assert.equal(pushArgs.json.error.code, 'ALREADY_PUSHED');

  const status = runCli(['status', '--change', 'demo-change', '--state-dir', stateDir, '--config', CONFIG]);
  assert.equal(status.status, 0);
  assert.equal(status.json.status, 'pushed');
  assert.equal(status.json.dirty, false);
});

test('prepare 拒绝已存在的分支/变更并输出 JSON 错误', () => {
  const result = runCli([
    'prepare', '--change', 'demo-change', '--repo', repo,
    '--requirement-file', requirementFile, '--state-dir', stateDir, '--config', CONFIG,
  ]);
  assert.equal(result.status, 1);
  assert.equal(result.json.ok, false);
  assert.equal(result.json.error.code, 'STATE_EXISTS');

  const invalid = runCli(['prepare', '--change', 'Not_Valid_ID', '--repo', repo, '--requirement', 'x', '--state-dir', stateDir, '--config', CONFIG]);
  assert.equal(invalid.status, 1);
  assert.equal(invalid.json.error.code, 'INVALID_CHANGE_ID');
});

test('prepare 兼容没有 config.yaml 的 openspec 仓库，仍拒绝完全未初始化的仓库', () => {
  function makeRepo(name, withOpenspec) {
    const dir = path.join(temp, name);
    mkdirSync(dir, { recursive: true });
    git(dir, ['init', '-b', 'main']);
    git(dir, ['config', 'user.email', 'test@example.com']);
    git(dir, ['config', 'user.name', '测试']);
    git(dir, ['config', 'commit.gpgsign', 'false']);
    write(path.join(dir, 'README.md'), '# demo\n');
    if (withOpenspec) write(path.join(dir, 'openspec', 'changes', '.gitkeep'), '');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-m', 'chore: init']);
    git(dir, ['remote', 'add', 'origin', remote]);
    return dir;
  }

  const noConfig = makeRepo('repo-no-config', true);
  const ok = runCli([
    'prepare', '--change', 'no-config-change', '--repo', noConfig, '--requirement', '测试无 config 的仓库。',
    '--state-dir', path.join(temp, 'state-no-config'), '--config', CONFIG,
  ]);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.equal(ok.json.ok, true);
  assert.ok(existsSync(path.join(ok.json.worktreePath, 'openspec', 'changes')));

  const noOpenSpec = makeRepo('repo-no-openspec', false);
  const fail = runCli([
    'prepare', '--change', 'no-openspec-change', '--repo', noOpenSpec, '--requirement', '测试未初始化仓库。',
    '--state-dir', path.join(temp, 'state-no-openspec'), '--config', CONFIG,
  ]);
  assert.equal(fail.status, 1);
  assert.equal(fail.json.error.code, 'OPENSPEC_NOT_INITIALIZED');
});

test('commit subject 校验：单行、Conventional Commit、无 shell 危险字符', () => {
  assert.equal(validateCommitSubject('feat: 支持角色管理'), 'feat: 支持角色管理');
  assert.throws(() => validateCommitSubject('feat: x\nbody'), /单行/);
  assert.throws(() => validateCommitSubject('随便写'), /Conventional Commit/);
  assert.throws(() => validateCommitSubject('feat: "quoted"'), /双引号/);
});
