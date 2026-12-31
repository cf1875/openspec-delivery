/**
 * OpenSpec 交付流水线的本地辅助库。
 *
 * 它负责阶段编排引擎与子代理无法自己完成、且必须可靠执行的确定性操作：
 *   1. prepare —— 从主仓库 HEAD 建独立 worktree 与新分支，写运行状态；
 *   2. finalize —— 校验 OpenSpec 产物和任务勾选，提交全部改动（不 push）；
 *   3. push —— 仅当用户确认后，把已审查通过的提交推到远端；
 *   4. status / push-args —— 读取运行状态与推送目标；
 *   5. recordEngineState —— 插件 subagent 编排引擎（engine.mjs）把阶段进度写入运行状态。
 *
 * 约定：所有命令只把机器可读 JSON 写到 stdout；失败也输出 `{ ok: false, error }`。
 * 本文件不涉及模型调用；模型路由与阶段编排在 engine.mjs / runner.mjs 中。
 */
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CliError, assertWorktreeState, candidateTree, checkCommit, runGit, trimForError } from './git-guard.mjs';
import { withRunLock } from './lease.mjs';
import { DEFAULT_MAX_REVIEW_ROUNDS } from './engine.mjs';
import { blockingIssues } from './prompts.mjs';
import { normalizeRetry } from './retry.mjs';
import { normalizeNotifications } from './notify.mjs';

export { CliError, runGit };

const RUNTIME_DIR = path.dirname(fileURLToPath(import.meta.url));
/** 本 CLI 的绝对路径。 */
export const CLI_PATH = path.join(RUNTIME_DIR, 'cli.mjs');
/** 默认配置路径。 */
export const CONFIG_PATH = path.join(RUNTIME_DIR, 'config.json');

/** 合法的 OpenSpec change id：小写字母、数字与连字符，首尾不能是连字符。 */
const CHANGE_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?$/;
/** Conventional Commit 的单行 subject（本仓库强制单行，禁止正文与归因行）。 */
const COMMIT_SUBJECT_RE = /^(feat|fix|refactor|docs|test|chore|perf|ci)(\([a-z0-9][a-z0-9._/-]*\))?: \S/;

/** 不依赖进程 cwd 的默认状态目录。 */
function defaultStateDir() {
  const home = process.env.DSH_HOME && process.env.DSH_HOME.trim()
    ? process.env.DSH_HOME.trim()
    : path.join(os.homedir(), '.dsh');
  return path.join(path.resolve(home), 'storages', 'openspec-delivery');
}

/** 校验 change id；不合法时抛 CliError。 */
export function validateChangeId(changeId) {
  if (typeof changeId !== 'string' || !CHANGE_ID_RE.test(changeId)) {
    throw new CliError(
      'INVALID_CHANGE_ID',
      'changeId 必须为小写 kebab-case（字母/数字/连字符，2-60 字符，首尾不能是连字符），例如 add-user-auth。',
    );
  }
  return changeId;
}

/**
 * 校验单行 commit subject。
 * 本仓库的记忆规则要求只写单行、不加正文或 Co-Authored-By；同时避免容易破坏 shell 引号的字符。
 */
export function validateCommitSubject(subject) {
  if (typeof subject !== 'string') {
    throw new CliError('INVALID_COMMIT_SUBJECT', 'commit subject 必须是字符串。');
  }
  const value = subject.trim();
  if (value === '') throw new CliError('INVALID_COMMIT_SUBJECT', 'commit subject 不能为空。');
  if (/[\r\n]/.test(value)) throw new CliError('INVALID_COMMIT_SUBJECT', 'commit subject 只能有单行，不能包含换行。');
  if (value.length > 120) throw new CliError('INVALID_COMMIT_SUBJECT', 'commit subject 不能超过 120 个字符。');
  if (!COMMIT_SUBJECT_RE.test(value)) {
    throw new CliError(
      'INVALID_COMMIT_SUBJECT',
      'commit subject 必须是 Conventional Commit 中文一行，例如 `feat: 支持角色管理`。',
    );
  }
  if (/["`$]/.test(value)) {
    throw new CliError('INVALID_COMMIT_SUBJECT', 'commit subject 不能包含双引号、反引号或美元符号，以免 shell 转义失败。');
  }
  return value;
}

function retrySnapshot(input) {
  try {
    return normalizeRetry(input);
  } catch (error) {
    if (error.code === 'CONFIG_INVALID') throw new CliError(error.code, error.message);
    throw error;
  }
}

const subagentBackend = (value) => typeof value === 'string' && value.trim() ? value.trim() : 'spawn';

/** 归一化文件配置或 Host 插件直接传入的运行时配置。 */
function normalizeConfig(parsed, configPath) {
  const input = parsed && typeof parsed === 'object' ? parsed : {};
  const models = input.models && typeof input.models === 'object' ? input.models : {};
  const normalizedModels = {};
  for (const role of ['planner', 'developer', 'reviewer']) {
    const route = models[role];
    if (!route || typeof route.provider !== 'string' || route.provider.trim() === ''
      || typeof route.model !== 'string' || route.model.trim() === '') {
      throw new CliError('CONFIG_INVALID', `models.${role} 必须同时配置非空的 provider 与 model。`);
    }
    if (route.reasoningEffort != null && typeof route.reasoningEffort !== 'string') {
      throw new CliError('CONFIG_INVALID', `models.${role}.reasoningEffort 必须是推理档位 ID 或空字符串。`);
    }
    const reasoningEffort = route.reasoningEffort?.trim();
    normalizedModels[role] = {
      provider: route.provider.trim(), model: route.model.trim(),
      ...(reasoningEffort ? { reasoningEffort } : {}),
    };
  }
  const git = input.git && typeof input.git === 'object' && input.git !== null ? input.git : {};
  const maxReviewRounds = input.maxReviewRounds === undefined ? DEFAULT_MAX_REVIEW_ROUNDS : input.maxReviewRounds;
  if (!Number.isInteger(maxReviewRounds) || maxReviewRounds < 0 || maxReviewRounds > 5) {
    throw new CliError('CONFIG_INVALID', `maxReviewRounds 必须是 0-5 的整数（默认最多返工 ${DEFAULT_MAX_REVIEW_ROUNDS} 次）。`);
  }
  return {
    configPath: configPath ?? null,
    stateDir: typeof input.stateDir === 'string' ? input.stateDir.trim() : '',
    models: normalizedModels,
    git: {
      remote: typeof git.remote === 'string' && git.remote.trim() ? git.remote.trim() : 'origin',
      baseBranch: typeof git.baseBranch === 'string' ? git.baseBranch.trim() : '',
      branchPrefix: typeof git.branchPrefix === 'string' ? git.branchPrefix.trim() : 'feat/',
      worktreeRoot: typeof git.worktreeRoot === 'string' ? git.worktreeRoot.trim() : '',
    },
    maxReviewRounds,
    retry: retrySnapshot(input.retry),
    notifications: normalizeNotifications(input.notifications),
    subagentProvider: subagentBackend(input.subagentProvider),
    linkNodeModules: input.linkNodeModules !== false,
  };
}

/** 读取并校验 config.json；Host 插件也可以传入等价的内存配置。 */
export function readConfig(configPath = CONFIG_PATH) {
  if (configPath && typeof configPath === 'object') return normalizeConfig(configPath, null);
  let raw;
  try {
    raw = readFileSync(configPath, 'utf8');
  } catch (error) {
    throw new CliError('CONFIG_READ_FAILED', `无法读取配置文件：${configPath}（${error.message}）`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new CliError('CONFIG_INVALID', `配置文件不是合法 JSON：${configPath}（${error.message}）`);
  }
  return normalizeConfig(parsed, configPath);
}

/** 解析命令行：`--key value` / `--key=value`；`--confirmed` 与 `--help` 是无值布尔量。 */
export function parseCliArgs(argv) {
  const options = {};
  let command = null;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('-')) {
      if (command === null) command = token;
      else throw new CliError('UNEXPECTED_ARGUMENT', `多余的参数：${token}`);
      continue;
    }
    if (token === '--help' || token === '-h') {
      options.help = true;
      continue;
    }
    if (token === '--confirmed') {
      options.confirmed = true;
      continue;
    }
    if (token === '--no-link-node-modules') {
      options.linkNodeModules = false;
      continue;
    }
    if (!token.startsWith('--')) {
      throw new CliError('UNKNOWN_OPTION', `未知参数：${token}`);
    }
    const eq = token.indexOf('=');
    if (eq >= 0) {
      options[token.slice(2, eq)] = token.slice(eq + 1);
    } else {
      const key = token.slice(2);
      if (index + 1 >= argv.length) throw new CliError('MISSING_OPTION_VALUE', `参数 --${key} 缺少值。`);
      options[key] = argv[index + 1];
      index += 1;
    }
  }
  return { command, options };
}

/** 找到并返回主仓库真实根目录。 */
export function resolveRepoRoot(repoArg) {
  const start = repoArg ? path.resolve(repoArg) : process.cwd();
  if (!existsSync(start)) throw new CliError('REPO_NOT_FOUND', `仓库目录不存在：${start}`);
  const result = runGit(start, ['rev-parse', '--show-toplevel'], { allowFailure: true });
  if (result.status !== 0) throw new CliError('NOT_A_GIT_REPO', `不是 Git 仓库：${start}`);
  const root = result.stdout.trim();
  try {
    return realpathSync.native(root);
  } catch {
    return path.resolve(root);
  }
}

/** 从 DSH_HOME 推导状态目录；允许命令行显式覆盖。 */
export function resolveStateRoot(options, config) {
  if (options['state-dir']) return path.resolve(options['state-dir']);
  return config.stateDir ? path.resolve(config.stateDir) : defaultStateDir();
}

/** 运行状态的路径。 */
export function statePath(stateRoot, changeId) {
  validateChangeId(changeId);
  return path.join(stateRoot, 'runs', `${changeId}.json`);
}

/** 读取运行状态。 */
export function loadState(stateRoot, changeId) {
  const file = statePath(stateRoot, changeId);
  if (!existsSync(file)) {
    throw new CliError('STATE_NOT_FOUND', `没有找到 ${changeId} 的运行状态（${file}）。请先执行 prepare。`);
  }
  let state;
  try {
    state = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new CliError('STATE_CORRUPT', `运行状态文件损坏：${file}（${error.message}）`);
  }
  if (state?.changeId !== changeId) throw new CliError('STATE_CORRUPT', `状态记录与请求的变更 ${changeId} 不一致。`);
  return state;
}

/** 原子写入运行状态。 */
export function saveState(stateRoot, state) {
  const file = statePath(stateRoot, state.changeId);
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(state, null, 2) + '\n', 'utf8');
  renameSync(temp, file);
  return file;
}

function nowIso() {
  return new Date().toISOString();
}

function localToday() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function stampForRunId() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

/** 确保路径目录存在。 */
function ensureDir(dir) {
  mkdirSync(dir, { recursive: true });
}

/** 递归列出文件（最多用于小型产物目录，例如 specs/）。 */
function listFilesRecursive(root, depth = 0) {
  if (depth > 6 || !existsSync(root)) return [];
  const out = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full, depth + 1));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

/** 统计 tasks.md 的勾选状态。 */
export function taskCounts(tasksFile) {
  const text = readFileSync(tasksFile, 'utf8');
  const checked = (text.match(/^\s*-\s*\[[xX]\]/gm) || []).length;
  const unchecked = (text.match(/^\s*-\s*\[ \]/gm) || []).length;
  return { checked, unchecked };
}

/** 主仓库 node_modules 在工作树内按相同相对路径建目录符号链接，避免重复安装。 */
function linkNodeModules(repoRoot, worktreePath) {
  const candidates = [];
  const walk = (dir, depth) => {
    if (depth > 4) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (entries.some((entry) => entry.name === 'node_modules' && entry.isDirectory())) {
      candidates.push(path.relative(repoRoot, dir));
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (['.git', 'node_modules', 'target', 'dist', 'build', '.idea', '.vscode'].includes(entry.name)) continue;
      walk(path.join(dir, entry.name), depth + 1);
    }
  };
  walk(repoRoot, 0);
  const linked = [];
  for (const rel of candidates) {
    const source = path.join(repoRoot, rel, 'node_modules');
    const target = path.join(worktreePath, rel, 'node_modules');
    if (!existsSync(source) || existsSync(target)) continue;
    ensureDir(path.dirname(target));
    try {
      // 用目录 symlink，而不是 Windows junction：实测 `git worktree remove --force`
      // 只删除 symlink 本身，不会递归删除主仓库的 node_modules。创建失败（如无符号链接权限）
      // 时直接跳过，不降级为 junction，避免清理 worktree 时误删主仓库依赖。
      symlinkSync(source, target, 'dir');
      linked.push(path.join(rel, 'node_modules').replaceAll('\\', '/'));
    } catch {
      // 依赖链接只是提速手段，失败不阻断 prepare；开发 agent 可自行安装依赖。
    }
  }
  return linked;
}

/** 读取 requirement：--requirement 或 --requirement-file。 */
function readRequirement(options) {
  if (typeof options.requirement === 'string' && options.requirement.trim() !== '') return options.requirement.trim();
  if (typeof options['requirement-file'] === 'string' && options['requirement-file'].trim() !== '') {
    const file = path.resolve(options['requirement-file']);
    try {
      const text = readFileSync(file, 'utf8');
      if (text.trim() === '') throw new Error('文件为空');
      return text.trim();
    } catch (error) {
      throw new CliError('REQUIREMENT_READ_FAILED', `无法读取需求文件：${file}（${error.message}）`);
    }
  }
  throw new CliError('MISSING_REQUIREMENT', '必须通过 --requirement 或 --requirement-file 提供本次需求原文。');
}

/**
 * prepare：建独立 worktree 与新分支，写入运行状态。
 * @param {Record<string, string|boolean|undefined>} options CLI options
 */
export function prepareRun(options, runtimeConfig) {
  const config = runtimeConfig ?? readConfig(options.config ? path.resolve(options.config) : CONFIG_PATH);
  const stateRoot = resolveStateRoot(options, config);
  const changeId = validateChangeId(String(options.change || '').trim());
  return withRunLock(stateRoot, changeId, (lease) => prepareLocked(options, config, stateRoot, changeId, lease));
}

function prepareLocked(options, config, stateRoot, changeId, lease) {
  const retry = retrySnapshot(config.retry);
  const requirement = readRequirement(options);
  const repoRoot = resolveRepoRoot(options.repo);
  const stateFile = statePath(stateRoot, changeId);
  if (existsSync(stateFile)) {
    throw new CliError('STATE_EXISTS', `已存在 ${changeId} 的运行状态：${stateFile}。请换一个 changeId，或先处理已有运行。`);
  }

  const head = runGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim();
  const currentBranch = head === 'HEAD' ? '' : head;
  const requestedBase = options.base ? String(options.base).trim() : (config.git.baseBranch || currentBranch);
  const baseLabel = requestedBase || 'HEAD';
  const baseSha = runGit(repoRoot, ['rev-parse', '--verify', `${baseLabel}^{commit}`]).stdout.trim();

  const branchPrefix = config.git.branchPrefix;
  const branch = options.branch ? String(options.branch).trim() : `${branchPrefix}${changeId}`;
  const refCheck = runGit(repoRoot, ['check-ref-format', '--branch', branch], { allowFailure: true });
  if (refCheck.status !== 0) throw new CliError('INVALID_BRANCH', `分支名不合法：${branch}`);

  const exists = runGit(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { allowFailure: true });
  if (exists.status === 0) throw new CliError('BRANCH_EXISTS', `分支已存在：${branch}`);
  const changeExists = runGit(repoRoot, ['cat-file', '-e', `${baseSha}:openspec/changes/${changeId}`], { allowFailure: true });
  if (changeExists.status === 0) throw new CliError('CHANGE_EXISTS', `基准提交中已存在 openspec/changes/${changeId}，请换一个 changeId。`);
  const openspecExists = runGit(repoRoot, ['cat-file', '-e', `${baseSha}:openspec`], { allowFailure: true });
  if (openspecExists.status !== 0) {
    throw new CliError('OPENSPEC_NOT_INITIALIZED', '基准提交里没有 openspec/ 目录，请先在仓库初始化 OpenSpec。');
  }
  const remote = options.remote ? String(options.remote).trim() : config.git.remote;
  const remoteCheck = runGit(repoRoot, ['remote', 'get-url', remote], { allowFailure: true });
  if (remoteCheck.status !== 0) {
    throw new CliError('REMOTE_NOT_FOUND', `未找到 Git 远端 ${remote}；可以在 config.json 的 git.remote 中修改。`);
  }

  const repoKey = `${path.basename(repoRoot).replace(/[^a-zA-Z0-9._-]/g, '-')}-${createHash('sha1').update(repoRoot.toLowerCase()).digest('hex').slice(0, 8)}`;
  let worktreePath;
  if (options.worktree) {
    worktreePath = path.resolve(String(options.worktree));
  } else if (config.git.worktreeRoot) {
    worktreePath = path.resolve(config.git.worktreeRoot, changeId);
  } else {
    // 与 --state-dir / 配置的 stateDir 保持一致，便于隔离测试与迁移。
    worktreePath = path.join(stateRoot, 'worktrees', repoKey, changeId);
  }
  if (existsSync(worktreePath)) {
    throw new CliError('WORKTREE_EXISTS', `worktree 路径已存在：${worktreePath}。请清理后重试，或换一个 changeId。`);
  }

  lease.assertOwned();
  ensureDir(path.dirname(worktreePath));
  runGit(repoRoot, ['worktree', 'add', '-b', branch, worktreePath, baseSha]);

  let linkedNodeModules = [];
  const shouldLink = options.linkNodeModules !== false && config.linkNodeModules;
  if (shouldLink) linkedNodeModules = linkNodeModules(repoRoot, worktreePath);

  const createdAt = nowIso();
  const today = localToday();
  const runId = `${changeId}-${stampForRunId()}`;
  const workflowArgs = {
    runId,
    changeId,
    requirement,
    today,
    repoRoot,
    worktreePath,
    branch,
    baseBranch: baseLabel,
    baseSha,
    remote,
    models: config.models,
    maxReviewRounds: config.maxReviewRounds,
    retry,
    subagentProvider: subagentBackend(config.subagentProvider),
    cliPath: CLI_PATH,
    stateDir: stateRoot,
    configPath: config.configPath,
    linkedNodeModules,
  };
  const state = {
    ...workflowArgs,
    status: 'prepared',
    createdAt,
    updatedAt: createdAt,
    linkedNodeModules,
  };
  lease.assertOwned();
  saveState(stateRoot, state);
  return {
    ok: true,
    changeId,
    runId,
    stateFile,
    worktreePath,
    branch,
    baseBranch: baseLabel,
    baseSha,
    remote,
    linkedNodeModules,
    workflowArgs,
  };
}

const REQUIRED_ARTIFACTS = ['proposal.md', 'design.md', 'tasks.md', '.openspec.yaml'];

/** 检查 OpenSpec 产物是否为可交付形态；返回统计信息。 */
function inspectArtifacts(state) {
  const changeDir = path.join(state.worktreePath, 'openspec', 'changes', state.changeId);
  for (const dir of ['openspec', 'openspec/changes', `openspec/changes/${state.changeId}`, `openspec/changes/${state.changeId}/specs`]) {
    if (!lstatSync(path.join(state.worktreePath, dir), { throwIfNoEntry: false })?.isDirectory()) {
      throw new CliError('ARTIFACTS_INCOMPLETE', `缺少 OpenSpec 产物目录或使用了符号链接：${dir}`);
    }
  }
  const missing = REQUIRED_ARTIFACTS.filter((name) => !lstatSync(path.join(changeDir, name), { throwIfNoEntry: false })?.isFile());
  if (missing.length > 0) {
    throw new CliError('ARTIFACTS_INCOMPLETE', `OpenSpec 产物缺少：${missing.join('、')}（目录：${changeDir}）`);
  }
  const specFiles = listFilesRecursive(path.join(changeDir, 'specs')).filter((file) => path.basename(file) === 'spec.md');
  if (specFiles.length === 0) {
    throw new CliError('ARTIFACTS_INCOMPLETE', `OpenSpec 产物缺少 specs/<capability>/spec.md（目录：${changeDir}）`);
  }
  const tasks = taskCounts(path.join(changeDir, 'tasks.md'));
  if (tasks.checked + tasks.unchecked === 0) {
    throw new CliError('TASKS_EMPTY', 'tasks.md 里没有任务复选框（应为 `- [ ] ...`），无法进入提交阶段。');
  }
  return {
    changeDir,
    specFiles: specFiles.map((file) => path.relative(state.worktreePath, file).replaceAll('\\', '/')),
    tasks,
  };
}

/** 恢复/重试只能继续在原分支的原基准上，不能把未知提交混进本次变更。 */
export function inspectWorktree(state, { artifacts = false, changes = false } = {}) {
  validateChangeId(state.changeId);
  const current = assertWorktreeState(state, ['prepared']);
  if (current.head !== state.baseSha) {
    throw new CliError('HEAD_MISMATCH', `worktree HEAD ${current.head} 与基准提交 ${state.baseSha} 不一致，请人工检查。`);
  }
  const result = artifacts ? inspectArtifacts(state) : { tasks: null };
  return { ...current, ...result, changes: changes ? current.summary.map((entry) => entry.slice(3)) : [] };
}

/** 全量 Git 树的对象 ID，不从给模型的有界文件清单推断审查范围。 */
export function reviewTree(state) {
  const { gitDir } = inspectWorktree(state);
  return candidateTree(state.worktreePath, gitDir);
}

/**
 * 校验提交/推送前必须存在的独立审查通过凭据。
 * reviewPassed 由 engine.mjs 在 reviewer verdict=pass 且 tasksRemaining=0 后写入，
 * 不接受仅凭调用参数或持久状态 status 伪造的提交链路。
 * @param {object} state 交付运行状态
 */
function assertReviewPassed(state) {
  const engine = state && state.engine && typeof state.engine === 'object' ? state.engine : null;
  const review = engine && engine.review && typeof engine.review === 'object' ? engine.review : null;
  const legacy = ['committed', 'pushed'].includes(state.status) && engine?.reviewTree == null && !engine?.checkpointVersion;
  const failedCheck = Array.isArray(review?.checks) && review.checks.some((check) => check?.status === 'failed');
  if (engine?.reviewPassed !== true || review?.verdict !== 'pass' || review?.tasksRemaining !== 0
    || blockingIssues(review).length > 0 || (!legacy && failedCheck)) {
    throw new CliError(
      'REVIEW_REQUIRED',
      '当前运行没有可验证的独立 Code Review 通过记录；请先通过 openspec_delivery_run 完成 reviewer 审查，不能直接 finalize 或 push。',
      { reviewPassed: engine?.reviewPassed === true, verdict: review?.verdict ?? null, tasksRemaining: review?.tasksRemaining ?? null },
    );
  }
  // 旧版本的 committed/pushed 没有树凭据，仍能幂等查询和确认推送；旧 prepared 必须重审。
  if (legacy) return;
  const validTree = typeof engine.reviewTree === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(engine.reviewTree);
  const validStage = engine.stage === 'commit' && Number.isInteger(engine.reviewRound)
    && engine.reviewRound >= 1 && engine.reviewRound <= (state.maxReviewRounds ?? DEFAULT_MAX_REVIEW_ROUNDS) + 1;
  if (!validTree || (state.status === 'prepared' && !validStage)) {
    throw new CliError('REVIEW_REQUIRED', '缺少提交阶段的独立审查树凭据，请先通过 openspec_delivery_run 重新审查。');
  }
}

function assertCurrentCommit(state) {
  const { head, dirty } = assertWorktreeState(state, ['committed', 'pushed']);
  if (head !== state.commitHash) {
    throw new CliError('HEAD_MISMATCH', `worktree HEAD ${head} 与记录的提交 ${state.commitHash} 不一致。`);
  }
  if (dirty || state.postCommitDirty) throw new CliError('WORKTREE_DIRTY', '提交后工作树有改动；请人工检查后再操作。');
  if (state.engine.reviewTree != null) checkCommit(state, head, state.commitSubject);
}

/** 同时校验磁盘产物和受审 Git 树；被忽略的文件不能充当随提交交付的产物。 */
function checkedDelivery(state, artifacts) {
  const { changeId } = state;
  if (artifacts.tasks.unchecked > 0) {
    throw new CliError(
      'UNCHECKED_TASKS',
      `tasks.md 还有 ${artifacts.tasks.unchecked} 个未勾选任务（已勾选 ${artifacts.tasks.checked} 个）。请先完成并勾选。`,
      { tasks: artifacts.tasks, tasksPath: 'openspec/changes/' + changeId + '/tasks.md' },
    );
  }
  const filesChanged = runGit(state.worktreePath, [
    'diff', '--no-renames', '--name-only', '-z', state.baseSha, state.engine.reviewTree, '--',
  ]).stdout.split('\0').filter(Boolean);
  if (!filesChanged.length) throw new CliError('EMPTY_CHANGE', '工作树没有任何可提交的改动。');
  const files = new Set(filesChanged);
  if (REQUIRED_ARTIFACTS.some((name) => !files.has(`openspec/changes/${changeId}/${name}`))
    || artifacts.specFiles.some((name) => !files.has(name))) {
    throw new CliError('ARTIFACTS_INCOMPLETE', '受审的 Git 树不含全部 OpenSpec 产物，请检查 .gitignore 和暂存内容。');
  }
  return { filesChanged, tasks: artifacts.tasks, specFiles: artifacts.specFiles };
}

/** 正常提交和中断认领共用同一后置门禁。未通过时保留 prepared，不能据此 push。 */
function finishCommit(stateRoot, state, current, { dryRun, lease, delivery, changedBeforeStage } = {}) {
  const commitHash = current.head;
  const commitSubject = validateCommitSubject(state.engine.commitSubject);
  checkCommit(state, commitHash, commitSubject);
  if (current.dirty) {
    throw new CliError('POST_COMMIT_DIRTY', `提交 ${commitHash} 已创建，但工作树仍有改动。未 push，请人工检查。`);
  }
  const { filesChanged, tasks, specFiles } = delivery ?? checkedDelivery(state, inspectArtifacts(state));
  if (!dryRun) {
    const updatedAt = nowIso();
    const engine = {
      ...state.engine, status: 'committed', stage: 'commit', message: null, commitHash, commitSubject, filesChanged,
      completedAt: updatedAt, updatedAt, resume: null, nextRetryAt: null, lastError: null,
    };
    if (engine.checkpoints) {
      engine.checkpoints = { ...engine.checkpoints, commit: { ...engine.checkpoints.commit, status: 'completed', updatedAt } };
    }
    lease?.assertOwned();
    saveState(stateRoot, {
      ...state, status: 'committed', commitHash, commitSubject, filesChanged, tasks,
      artifactSummary: { specFiles }, committedAt: updatedAt, updatedAt, engine,
    });
  }
  return {
    ok: true, changeId: state.changeId, runId: state.runId, branch: state.branch, commitHash, commitSubject,
    filesChanged, tasks, specFiles, worktreePath: state.worktreePath, baseSha: state.baseSha, pushed: false,
    ...(changedBeforeStage ? { changedBeforeStage } : { reconciled: true }),
    next: '已提交到功能分支；请询问用户是否推送。',
  };
}

/** 在持锁后补记「commit 成功但进程来不及写状态」；筛选可恢复运行时只读预检。 */
export function reconcileCommit(state, options, runtimeConfig, { dryRun = false, lease } = {}) {
  const config = runtimeConfig ?? readConfig(options.config ? path.resolve(options.config) : CONFIG_PATH);
  const stateRoot = resolveStateRoot(options, config);
  const changeId = validateChangeId(state.changeId);
  if (!dryRun) {
    lease?.assertOwned();
    const persisted = loadState(stateRoot, changeId);
    if (persisted.runId !== state.runId) throw new CliError('INVALID_STATE', '运行记录已更换，不能认领旧提交。');
    state = persisted;
  }
  if ((options.change && options.change !== changeId) || state.engine?.stage !== 'commit') {
    throw new CliError('INVALID_STATE', '只能对账当前运行的提交阶段。');
  }
  const current = assertWorktreeState(state, ['prepared']);
  if (current.head === state.baseSha) return null;
  assertReviewPassed(state);
  return finishCommit(stateRoot, state, current, { dryRun, lease });
}

/** finalize 仅提交，绝不推送。引擎复用已有锁，CLI 和独立工具自行加锁。 */
export function finalizeRun(options, runtimeConfig, lease) {
  const config = runtimeConfig ?? readConfig(options.config ? path.resolve(options.config) : CONFIG_PATH);
  const stateRoot = resolveStateRoot(options, config);
  const changeId = validateChangeId(String(options.change || '').trim());
  if (!lease) return withRunLock(stateRoot, changeId, (owner) => finalizeRun(options, config, owner));
  lease.assertOwned();
  const state = loadState(stateRoot, changeId);
  assertReviewPassed(state);
  if (state.status === 'committed' || state.status === 'pushed') {
    assertCurrentCommit(state);
    return {
      ok: true, alreadyCommitted: true, changeId, branch: state.branch, commitHash: state.commitHash,
      commitSubject: state.commitSubject, filesChanged: state.filesChanged || [], worktreePath: state.worktreePath,
      next: '已提交；确认后执行 push。',
    };
  }

  const current = inspectWorktree(state, { artifacts: true });
  const { worktreePath, engine } = state;
  const subject = validateCommitSubject(options['commit-subject'] || engine.commitSubject || `feat: 实现 ${changeId}`);
  if (candidateTree(worktreePath, current.gitDir) !== engine.reviewTree) {
    throw new CliError('REVIEW_TREE_MISMATCH', '审查后工作树已有变化，不能直接提交，请先重新独立审查。');
  }
  const delivery = checkedDelivery(state, current);
  lease.assertOwned();
  runGit(worktreePath, ['add', '-A']);
  const staged = inspectWorktree(state);
  if (staged.unstaged || runGit(worktreePath, ['write-tree']).stdout.trim() !== engine.reviewTree) {
    throw new CliError('REVIEW_TREE_MISMATCH', '暂存时工作树发生变化或实际暂存树与审查凭据不一致，请重新审查。');
  }
  lease.assertOwned();
  // CLI 允许指定合法主题；执行 commit 前先把实际采用的主题写入断点，供意外中断后精确核对。
  if (subject !== engine.commitSubject) {
    engine.commitSubject = subject;
    state.updatedAt = engine.updatedAt = nowIso();
    saveState(stateRoot, state);
  }
  runGit(worktreePath, ['commit', '-m', subject], { timeout: 300000 });
  return finishCommit(stateRoot, state, assertWorktreeState(state, ['prepared']), {
    lease, delivery, changedBeforeStage: current.summary,
  });
}

/**
 * push：必须在用户明确确认后调用；把已提交的功能分支推到远端。
 * @param {Record<string, string|boolean|undefined>} options
 */
export function pushRun(options, runtimeConfig) {
  const config = runtimeConfig ?? readConfig(options.config ? path.resolve(options.config) : CONFIG_PATH);
  const stateRoot = resolveStateRoot(options, config);
  const changeId = validateChangeId(String(options.change || '').trim());
  if (options.confirmed !== true) {
    throw new CliError('CONFIRMATION_REQUIRED', '推送需要用户确认：请先询问用户，确认后再显式传 --confirmed。');
  }
  return withRunLock(stateRoot, changeId, (lease) => pushLocked(stateRoot, changeId, lease));
}

function pushLocked(stateRoot, changeId, lease) {
  const state = loadState(stateRoot, changeId);
  assertReviewPassed(state);
  assertCurrentCommit(state);
  if (state.status === 'pushed') {
    return {
      ok: true,
      alreadyPushed: true,
      changeId,
      branch: state.branch,
      commitHash: state.commitHash,
      remote: state.remote,
      worktreePath: state.worktreePath,
    };
  }
  const remoteCheck = runGit(state.worktreePath, ['remote', 'get-url', state.remote], { allowFailure: true });
  if (remoteCheck.status !== 0) throw new CliError('REMOTE_NOT_FOUND', `未找到远端 ${state.remote}，无法推送。`);
  lease.assertOwned();
  // 使用已校验的对象 ID，而不是检查后仍可能被别的 Git 进程移动的分支引用。
  const pushed = runGit(state.worktreePath, ['push', '--', state.remote, `${state.commitHash}:refs/heads/${state.branch}`], {
    allowFailure: true,
    timeout: 300000,
  });
  if (pushed.status !== 0) {
    throw new CliError(
      'PUSH_FAILED',
      `git push 失败（exit ${pushed.status}）：${trimForError(pushed.stderr || pushed.stdout)}`,
      { stderr: trimForError(pushed.stderr), stdout: trimForError(pushed.stdout) },
    );
  }
  state.status = 'pushed';
  state.pushedAt = nowIso();
  state.updatedAt = nowIso();
  state.pushOutput = trimForError(pushed.stderr || pushed.stdout, 2000);
  if (state.engine && typeof state.engine === 'object') {
    state.engine = { ...state.engine, status: 'pushed', stage: 'push', message: null, updatedAt: nowIso() };
  }
  lease.assertOwned();
  saveState(stateRoot, state);
  // 显式 OID 源无法由 push -u 建立跟踪；保持原有上游配置行为，配置失败不重复推送。
  runGit(state.worktreePath, ['branch', `--set-upstream-to=refs/remotes/${state.remote}/${state.branch}`, state.branch], { allowFailure: true });
  return {
    ok: true,
    changeId,
    branch: state.branch,
    commitHash: state.commitHash,
    remote: state.remote,
    remoteUrl: runGit(state.worktreePath, ['remote', 'get-url', state.remote], { allowFailure: true }).stdout.trim(),
    pushed: true,
    worktreePath: state.worktreePath,
    summary: '功能分支已推送；未合并到基准分支，也未删除 worktree。',
  };
}

/** 只读查看运行状态。 */
export function statusRun(options, runtimeConfig) {
  const config = runtimeConfig ?? readConfig(options.config ? path.resolve(options.config) : CONFIG_PATH);
  const stateRoot = resolveStateRoot(options, config);
  const changeId = validateChangeId(String(options.change || '').trim());
  const state = loadState(stateRoot, changeId);
  const result = { ok: true, ...state };
  delete result.requirement;
  result.requirementPreview = typeof state.requirement === 'string' ? state.requirement.slice(0, 180) : '';
  // 把编排引擎的最新进度提升到顶层，方便直接判断流程停在哪一步。
  result.engineStatus = state.engine && typeof state.engine === 'object' ? (state.engine.status ?? null) : null;
  result.stage = state.engine && typeof state.engine === 'object' ? (state.engine.stage ?? null) : null;
  if (existsSync(state.worktreePath)) {
    const head = runGit(state.worktreePath, ['rev-parse', 'HEAD'], { allowFailure: true });
    result.currentHead = head.status === 0 ? head.stdout.trim() : null;
    result.dirty = runGit(state.worktreePath, ['status', '--porcelain=v1'], { allowFailure: true }).stdout.trim() !== '';
    const tasksFile = path.join(state.worktreePath, 'openspec', 'changes', state.changeId, 'tasks.md');
    if (existsSync(tasksFile)) result.liveTasks = taskCounts(tasksFile);
  }
  return result;
}

/**
 * 读取运行状态与解析后的配置，供 Host 工具（run/push）和编排进度写入复用。
 * @param {Record<string, string|boolean|undefined>} options
 * @param {object} [runtimeConfig] Host 插件的归一化配置
 */
export function loadRun(options, runtimeConfig) {
  const config = runtimeConfig ?? readConfig(options.config ? path.resolve(options.config) : CONFIG_PATH);
  const stateRoot = resolveStateRoot(options, config);
  const changeId = validateChangeId(String(options.change || '').trim());
  const state = loadState(stateRoot, changeId);
  return { config, stateRoot, changeId, state };
}

/**
 * 把阶段编排进度合并进运行状态的 `engine` 字段。
 * 每次写入都会重新读取状态文件，只覆盖 `engine`，不会改动 `status`、`commitHash` 等既有字段。
 * @param {Record<string, string|boolean|undefined>} options CLI 风格选项（change / state-dir / config）
 * @param {object} [runtimeConfig] Host 插件的归一化配置
 * @param {object} patch 要合并进 `engine` 的字段（如 status / stage / reviewRound）
 */
export function recordEngineState(options, runtimeConfig, patch) {
  if (!patch || typeof patch !== 'object') throw new CliError('INVALID_PATCH', 'recordEngineState 需要对象类型的进度补丁。');
  const { stateRoot, state } = loadRun(options, runtimeConfig);
  const previous = state.engine && typeof state.engine === 'object' ? state.engine : {};
  state.engine = { ...previous, ...patch, updatedAt: nowIso() };
  state.updatedAt = nowIso();
  saveState(stateRoot, state);
  return state.engine;
}

/** 生成推送阶段的参数（只读预览；真正 push 由用户确认后的 push 工具/CLI 执行）。 */
export function pushArgsRun(options, runtimeConfig) {
  const config = runtimeConfig ?? readConfig(options.config ? path.resolve(options.config) : CONFIG_PATH);
  const stateRoot = resolveStateRoot(options, config);
  const changeId = validateChangeId(String(options.change || '').trim());
  const state = loadState(stateRoot, changeId);
  assertReviewPassed(state);
  if (state.status === 'pushed') {
    throw new CliError('ALREADY_PUSHED', `${changeId} 的分支已经推送过：${state.branch}`);
  }
  if (state.status !== 'committed') {
    throw new CliError('NOT_COMMITTED', `当前状态为 ${state.status}，只有已提交且等待推送的变更才能生成 push 参数。`);
  }
  if (!state.commitHash) throw new CliError('STATE_CORRUPT', '运行状态缺少 commitHash。');
  const operator = state.models?.developer ?? config.models.developer;
  return {
    ok: true,
    changeId,
    workflowArgs: {
      action: 'push',
      runId: state.runId,
      changeId,
      worktreePath: state.worktreePath,
      branch: state.branch,
      remote: state.remote,
      commitHash: state.commitHash,
      commitSubject: state.commitSubject,
      cliPath: CLI_PATH,
      stateDir: stateRoot,
      configPath: config.configPath,
      operator,
    },
  };
}

const HELP_TEXT = `OpenSpec 交付流水线 CLI

用法：
  node cli.mjs prepare --change <id> --requirement-file <file> [--base <branch>] [--repo <path>] [--worktree <path>]
  node cli.mjs finalize --change <id> --commit-subject "<feat: 中文一行>"
  node cli.mjs status --change <id>
  node cli.mjs push-args --change <id>
  node cli.mjs push --change <id> --confirmed

说明：
  - prepare 创建独立 git worktree 与新分支，写入运行状态；不会改动主工作区。
  - finalize 会先检查 OpenSpec 产物与 tasks.md 全部已勾选，再 commit；不会 push。
  - push 必须显式 --confirmed；只有用户在对话里确认后才能执行。
  - 输出统一为 JSON；失败时 ok=false 且有 error.code / error.message。
  - 可用 --state-dir 覆盖状态目录，--config 覆盖配置。
`;

/** CLI 入口：执行命令并返回进程退出码。 */
export function runCli(argv) {
  let parsed;
  try {
    parsed = parseCliArgs(argv);
    if (parsed.options.help || !parsed.command) {
      process.stdout.write(HELP_TEXT);
      return 0;
    }
    let result;
    switch (parsed.command) {
      case 'prepare':
        result = prepareRun(parsed.options);
        break;
      case 'finalize':
        result = finalizeRun(parsed.options);
        break;
      case 'push':
        result = pushRun(parsed.options);
        break;
      case 'status':
        result = statusRun(parsed.options);
        break;
      case 'push-args':
        result = pushArgsRun(parsed.options);
        break;
      default:
        throw new CliError('UNKNOWN_COMMAND', `未知命令：${parsed.command}。可用命令：prepare / finalize / push / status / push-args。`);
    }
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return 0;
  } catch (error) {
    const known = error instanceof CliError || ['RUN_IN_PROGRESS', 'LOCK_LOST'].includes(error?.code);
    const payload = {
      ok: false,
      error: {
        code: known ? error.code : 'UNEXPECTED_ERROR',
        message: error && error.message ? error.message : String(error),
      },
    };
    if (known && error.details !== undefined) payload.error.details = error.details;
    process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
    return 1;
  }
}
