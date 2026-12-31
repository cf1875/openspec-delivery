/** 阶段技术重试策略。无 Host / 持久化依赖；不得将上游错误正文复制到状态或接管提示。 */
export function normalizeRetry(input = {}) {
  function invalid(message) {
    throw Object.assign(new Error(message), { code: 'CONFIG_INVALID' })
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalid('retry 必须是配置对象。')
  const { enabled = true, maxRetries = 3, initialDelaySeconds = 10, backupOnInterrupt = false } = input
  if (typeof enabled !== 'boolean') invalid('retry.enabled 必须是布尔值。')
  if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 5) invalid('retry.maxRetries 必须是 0-5 的整数。')
  if (!Number.isInteger(initialDelaySeconds) || initialDelaySeconds < 1 || initialDelaySeconds > 60) {
    invalid('retry.initialDelaySeconds 必须是 1-60 的整数。')
  }
  if (typeof backupOnInterrupt !== 'boolean') invalid('retry.backupOnInterrupt 必须是布尔值。')
  return { enabled, maxRetries, initialDelaySeconds, backupOnInterrupt }
}

// Retry-After 是最短等待时间，不可截短后抢跑。过长时交给用户择时恢复。
const MAX_SERVER_WAIT_MS = 5 * 60 * 1000

function retryAfterMs(sources, text) {
  const times = []
  const headerValues = [text.match(/\bretry-after\s*[:=]\s*(\d+(?:\.\d+)?|[a-z]{3},[^\r\n;]{1,40}? GMT)/i)?.[1]]
  for (const source of sources) {
    // DSH LlmFailure 使用 providerRetryAfterMs，runner 二次分类时只有 retryAfterMs。
    for (const ms of [source.retryAfterMs, source.providerRetryAfterMs]) {
      if (Number.isFinite(ms) && ms >= 0) times.push(ms)
    }
    const headers = source.headers
    const header = typeof headers?.get === 'function' ? headers.get('retry-after')
      : headers?.['retry-after'] ?? headers?.['Retry-After'] ?? headers?.['RETRY-AFTER']
    headerValues.push(header, source.retryAfter, source.retryAfterSeconds)
  }
  for (const raw of headerValues) {
    if (typeof raw !== 'string' && typeof raw !== 'number') continue
    const value = String(raw).trim()
    if (/^\d+(?:\.\d+)?$/.test(value)) times.push(Number(value) * 1000)
    else if (/^[a-z]{3},/i.test(value)) {
      const date = Date.parse(value)
      if (Number.isFinite(date)) times.push(date - Date.now())
    }
  }
  if (times.length === 0) return undefined
  return Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(Math.max(0, ...times)))
}

/** 仅返回白名单分类、HTTP 状态与预算提示。不要把任意 error.code、message 或 diagnostic 回显出去。 */
export function classifyFailure(value) {
  const sources = [value, value?.cause, value?.error, value?.failure, value?.response, value?.cause?.response].filter(Boolean)
  // DSH SubagentResult 只有 stopReason、output 和 diagnostic；真实状态码可能只在 diagnostic 里。
  const text = sources.flatMap((item) => typeof item === 'string' ? [item]
    : [item.code, item.name, item.stopReason, item.diagnostic, item.message])
    .filter((part) => typeof part === 'string').map((part) => part.slice(0, 8192)).join('\n')
  // DSH 0.4 的 LLM_FAILURE_CODES 可能出现在异常 code，也可能仅出现在脱敏的 Subagent failure 括号中。
  const codes = new Set(sources.map(item => item.code))
  for (const match of text.matchAll(/\bcode\s*[:=]\s*([a-z_]+)\b/gi)) codes.add(match[1].toUpperCase())
  const has = (...names) => names.some(name => codes.has(name))
  const status = sources.flatMap((item) => [item.httpStatus, item.status, item.statusCode, item.code])
    .find((item) => (typeof item === 'string' || typeof item === 'number') && /^[45]\d\d$/.test(item))
    ?? text.match(/(?:\bhttp(?:\/\d(?:\.\d)?)?(?:\s+status)?|\bstatus(?:\s*code)?)\s*[:=_]?\s*([45]\d\d)\b/i)?.[1]
    ?? text.match(/^\s*([45]\d\d)\b/im)?.[1]
  const httpStatus = status ? Number(status) : null
  const stop = (code) => ({ code, httpStatus, retryable: false, compact: false })
  const retry = (code, compact = false) => {
    const wait = retryAfterMs(sources, text)
    return {
      code, httpStatus, retryable: wait === undefined || wait <= MAX_SERVER_WAIT_MS, compact,
      ...(compact ? { maxRetries: 1 } : {}), ...(wait === undefined ? {} : { retryAfterMs: wait }),
    }
  }

  // 取消、拒绝、权限与确定性配置错误优先，不能按泛化的 400 或网络错误重试。
  const hint = text.toLowerCase().replace(/[_-]+/g, ' ')
  if (/\b(?:abort(?:ed|error)?|cancel(?:l?ed|error|lation)?)\b|已取消|用户中断/.test(hint)) return stop('ABORTED')
  if (/\b(?:refusal|refused by model|content refused|content filter|safety policy)\b|模型拒绝/.test(hint)) return stop('REFUSAL')
  if (/\bmodel route not allowed\b/.test(hint)) return stop('MODEL_ROUTE_NOT_ALLOWED')
  if ([401, 402, 403, 407].includes(httpStatus)
    || has('AUTH', 'ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_TOKEN_INVALID', 'NO_CREDENTIAL_STORE', 'ACCOUNT_QUOTA', 'QUOTA')
    || /\b(?:auth (?:error|failed)|unauthori[sz]ed|unauthenticated|forbidden|permission denied|access denied|authentication|authorization failed|insufficient quota|insufficient balance)\b/.test(hint)
    || /\b(?:missing|invalid|incorrect) (?:api key|credentials?)\b|鉴权|无权限|认证失败|余额不足/.test(hint)) return stop('AUTH_ERROR')
  if (httpStatus === 404 || has('MODEL_UNSUPPORTED', 'NO_ADAPTER')
    || /\b(?:unknown|invalid|unsupported|missing|unavailable|no such) (?:model|provider|route|adapter)\b/.test(hint)
    || /\b(?:model|provider|route|adapter) (?:[^\n]{1,120} )?(?:route error|not found|not configured|unavailable|unknown|does not exist)\b|模型路由|模型不存在/.test(hint)) return stop('MODEL_ROUTE_ERROR')
  if (httpStatus === 422 || has('INVALID_CONFIG', 'UNSUPPORTED_CONTENT', 'REQUEST_HEADERS', 'INVALID_CWD')
    || /\b(?:invalid|unsupported|unknown|unrecognized|missing|required|unexpected) (?:param(?:eter)?s?|arguments?|fields?|options?|values?)\b/.test(hint)
    || /\b(?:validation error|unsupported capability|reasoning effort|(?:max tokens|temperature|top p) (?:must|should|is not|is invalid))\b|参数(?:错误|不合法|无效)|不支持的参数/.test(hint)) return stop('INVALID_PARAMETER')
  if (value?.stopReason === 'max-tokens' || /\bcontext (?:(?:length|window) )?(?:overflow|(?:limit )?exceeded)\b/.test(hint)
    || /\b(?:(?:context|input|prompt) (?:is )?too (?:long|large)|max(?:imum)? context (?:length|window)|too many (?:input )?tokens|token limit exceeded)\b|上下文(?:长度)?(?:过长|超限)|超出上下文/.test(hint)) return retry('CONTEXT_LENGTH_EXCEEDED', true)
  if (has('INVALID_RESPONSE', 'MALFORMED_RESPONSE', 'INVALID_TOOL_ARGUMENTS') || /\binvalid output\b/.test(hint)) return retry('INVALID_OUTPUT', true)
  if (!value || /\b(?:no result|empty (?:result|output|response)|no output)\b|无结果/.test(hint)) return retry('NO_RESULT', true)
  if (httpStatus === 429 || /\b(?:rate limit(?:ed|ing)?|too many requests)\b|限流/.test(hint)) return retry('RATE_LIMITED')
  if ([500, 502, 503, 504, 529].includes(httpStatus) || has('SERVER') || /\b(?:server error|service unavailable|overloaded|bad gateway)\b/.test(hint)) return retry('SERVER_ERROR')
  if (httpStatus === 408 || /\b(?:timeout(?:error)?|timed out|etimedout|esockettimedout)\b|超时/.test(hint)) return retry('TIMEOUT')
  if (has('TRANSPORT', 'STREAM_CLOSED') || /\b(?:network(?: error|error| failure)?|fetch failed|socket hang up|connection (?:reset|closed|lost|error))\b/.test(hint)
    || /\b(?:econnreset|econnrefused|econnaborted|ehostunreach|enetunreach|eai again|enotfound|epipe|und err socket)\b|网络(?:异常|错误|中断)/.test(hint)) return retry('NETWORK_ERROR')
  if (httpStatus === 400 || (httpStatus === null && /\binvalid request\b/.test(hint))) return retry('INVALID_REQUEST', true)
  if (httpStatus !== null) return stop('HTTP_ERROR')
  if (value.stopReason === 'completed') return retry('NO_RESULT', true)
  return stop('UNKNOWN')
}

/** retryNumber 从 1 开始；请求次数、取消以及实际等待由 engine 管理。 */
export function retryDelayMs(policy, failure, retryNumber) {
  return Math.max(policy.initialDelaySeconds * 1000 * 2 ** (retryNumber - 1), failure.retryAfterMs ?? 0)
}
