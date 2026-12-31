/** 复用 DSH HTTP 入口的鉴权和同源检查；没有单独的监听端口、写接口或历史回放。 */
import { execFile } from 'node:child_process'
import { win32 } from 'node:path'

export const NOTICE_PATH = '/openspec-delivery/api/notifications/stream'

// Chromium 的授权与 Windows「获取来自应用和其他发送者的通知」不是同一个开关。
// 仅查询当前用户的固定 DWORD，不依赖 PowerShell，不接受客户端给出的命令或注册表路径。
export function readWindowsToastEnabled() {
  const root = process.env.SystemRoot
  if (process.platform !== 'win32' || !root || !win32.isAbsolute(root)) return Promise.resolve(null)
  return new Promise(resolve => {
    execFile(win32.join(root, 'System32', 'reg.exe'), [
      'query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\PushNotifications', '/v', 'ToastEnabled',
    ], { windowsHide: true, timeout: 1200, maxBuffer: 4096 }, (error, stdout) => {
      const flag = !error && stdout.match(/^\s*ToastEnabled\s+REG_DWORD\s+0x0*([01])\s*$/im)
      resolve(flag ? flag[1] === '1' : null)
    })
  }).catch(() => null)
}

export function createNotificationStream(readSwitch = readWindowsToastEnabled) {
  const clients = new Set()
  let status = 'unavailable'
  let checking

  async function sendStatus(req, res) {
    const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket?.remoteAddress)
    let windowsToastEnabled = null
    if (local) {
      // 只合并并发请求。不缓存已完成的结果，避免切换 Windows 开关后测试仍拿到旧值。
      checking ??= Promise.resolve().then(readSwitch).catch(() => null).finally(() => { checking = undefined })
      windowsToastEnabled = await checking
    }
    if (res.destroyed || res.writableEnded) return
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify({ windowsToastEnabled }))
  }

  function handler(req, res, peer) {
    if (peer?.principal?.kind !== 'owner' || peer.signal?.aborted) {
      status = 'unauthorized'
      res.writeHead(403).end()
      return
    }
    if (req.method !== 'GET') {
      res.writeHead(405, { Allow: 'GET' }).end()
      return
    }
    if (req.headers?.accept === 'application/json') return sendStatus(req, res)
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no', 'X-Content-Type-Options': 'nosniff',
    })
    function close() {
      if (!clients.delete(client)) return
      status = 'disconnected'
      clearInterval(heartbeat)
      peer.signal?.removeEventListener('abort', close)
      try { res.end() } catch { /* 已断开 */ }
    }
    function send(data) {
      try {
        // 进度提醒是尽力投递，慢连接重连即可，不缓存帧或等待排空。
        if (!res.destroyed && !res.writableEnded && res.write(data) !== false) return true
      } catch { /* 客户端已离开 */ }
      close()
      return false
    }
    const client = { send, close }
    const heartbeat = setInterval(() => send(': keepalive\n\n'), 25_000)
    heartbeat.unref?.()
    clients.add(client)
    res.once('close', close)
    res.once('error', close)
    peer.signal?.addEventListener('abort', close, { once: true })
    send(': connected\n\n')
  }

  return {
    connected: () => clients.size > 0,
    status: () => clients.size ? 'connected' : status,
    register(server) {
      let off
      try {
        off = server.register({ kind: 'exact', path: NOTICE_PATH, auth: 'required', handler })
      } catch (error) {
        status = /duplicate/i.test(error?.message) ? 'duplicate-route' : 'registration-failed'
        throw error
      }
      status = 'waiting'
      return () => {
        for (const client of clients) client.close()
        status = 'unavailable'
        off?.()
      }
    },
    publish(notice) {
      // 旧页面只监听默认 message；不让它抢先认领仅页内消息并误发到系统。
      const event = notice.inAppOnly ? 'event: in-app\n' : ''
      const frame = `${event}data: ${JSON.stringify(notice)}\n\n`
      let sent = false
      for (const client of clients) if (client.send(frame)) sent = true
      return sent
    },
  }
}
