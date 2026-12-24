/**
 * OpenSpec 交付流水线 —— 用户确认推送后的收尾 workflow 脚本正文。
 *
 * 由 skill 在用户明确说「推送」之后调用：
 *   push-args → workflow({script: push-workflow.js, args: workflowArgs})
 * 只执行 `cli.mjs push --confirmed`，不修改代码、不合并基准分支。
 * 阶段标题同样供 dsh-pharos 做 Windows Toast。
 */

const input = args || {};
const required = (raw, name) => {
  if (typeof raw !== 'string' || raw.trim() === '') throw new Error('push workflow 缺少参数：' + name);
  return raw.trim();
};

if (input.action !== 'push') throw new Error('push workflow 只接受 action=push 的参数。');
const changeId = required(input.changeId, 'changeId');
const branch = required(input.branch, 'branch');
const commitHash = required(input.commitHash, 'commitHash');
const cliPath = required(input.cliPath, 'cliPath');
const operator = input.operator || {};
if (typeof operator.provider !== 'string' || !operator.provider || typeof operator.model !== 'string' || !operator.model) {
  throw new Error('push workflow.operator 必须包含 provider 与 model。');
}

const schema = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    message: { type: 'string' },
    branch: { type: 'string' },
    commitHash: { type: 'string' },
  },
  required: ['ok'],
  additionalProperties: false,
};

const stateFlags = (typeof input.stateDir === 'string' && input.stateDir ? ' --state-dir ' + JSON.stringify(input.stateDir) : '')
  + (typeof input.configPath === 'string' && input.configPath ? ' --config ' + JSON.stringify(input.configPath) : '');
const command = 'node ' + JSON.stringify(cliPath) + ' push --change ' + JSON.stringify(changeId) + ' --confirmed' + stateFlags;
const prompt = [
  '你是**推送执行者（push operator）**。用户刚刚在对话里确认推送；你只执行这一次已确认的推送，不修改任何文件，也不做其它 git 操作。',
  '',
  '- 变更 ID：' + changeId,
  '- 分支：' + branch,
  '- 预期提交：' + commitHash,
  '- 工作副本：' + input.worktreePath,
  '',
  '只运行以下这一条命令（直接复制到 pwsh 执行；不要重试，不要改写参数，不要绕过 CLI 自行 git push）：',
  '',
  '    ' + command,
  '',
  '命令会向 stdout 输出 JSON（ok、branch、commitHash、pushed、error 等）。请解析它，并返回同样的 ok、branch、commitHash；如果 ok=false，把 error.message 或 message 原样放进 message 字段，不要重试。',
].join('\n');

phase('已确认推送 → 正在推送分支 ' + branch);
const result = await agent(prompt, {
  label: 'openspec-delivery:push',
  provider: operator.provider,
  model: operator.model,
  schema,
});
if (!result || result.ok !== true) {
  phase('推送未成功 → 请查看会话中的原因');
  return {
    status: 'push-failed',
    changeId,
    branch,
    commitHash,
    message: (result && result.message) || 'push operator 没有返回成功结果；请查看会话中的子 agent 记录。',
  };
}

phase('分支 ' + branch + ' 已推送 → OpenSpec 交付全部完成');
return {
  status: 'pushed',
  changeId,
  branch,
  commitHash: result.commitHash || commitHash,
  message: result.message || '已推送',
};
