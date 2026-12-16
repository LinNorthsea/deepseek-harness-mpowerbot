'use strict'

const crypto = require('node:crypto')
const http = require('node:http')

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const DEFAULT_TTL_MS = 30 * 60 * 1000
const MAX_WS_PAYLOAD_BYTES = 32 * 1024 * 1024
const CDP_SCREENSHOT_FALLBACK_MS = 6_000

const MUTATING_PREFIXES = [
  'Input.',
  'Fetch.',
]

const MUTATING_EXACT = new Set([
  'Page.navigate',
  'Page.reload',
  'Page.navigateToHistoryEntry',
  'Page.handleJavaScriptDialog',
  'Page.setInterceptFileChooserDialog',
  'Page.stopLoading',
  'DOM.focus',
  'DOM.setAttributeValue',
  'DOM.setAttributesAsText',
  'DOM.removeAttribute',
  'DOM.setNodeValue',
  'DOM.setOuterHTML',
  'DOM.removeNode',
  'DOM.setFileInputFiles',
  'Runtime.evaluate',
  'Runtime.callFunctionOn',
  'Runtime.awaitPromise',
  'Emulation.setDeviceMetricsOverride',
  'Emulation.setTouchEmulationEnabled',
  'Network.setExtraHTTPHeaders',
  'Network.setCookie',
  'Network.setCookies',
  'Network.deleteCookies',
  'Network.clearBrowserCookies',
  'Storage.clearDataForOrigin',
  'Target.createTarget',
  'Target.closeTarget',
])

const READONLY_BLOCKED = new Set([
  'Input.dispatchMouseEvent',
  'Input.dispatchKeyEvent',
  'Input.dispatchTouchEvent',
  'Input.dispatchDragEvent',
  'Input.insertText',
  'Input.imeSetComposition',
  'Input.synthesizePinchGesture',
  'Input.synthesizeScrollGesture',
  'Input.synthesizeTapGesture',
  'DOM.setFileInputFiles',
  'DOM.setAttributeValue',
  'DOM.setAttributesAsText',
  'DOM.removeAttribute',
  'DOM.setNodeValue',
  'DOM.setOuterHTML',
  'DOM.removeNode',
  'Page.setInterceptFileChooserDialog',
  'Page.handleJavaScriptDialog',
])

function isMutatingCdpMethod(method) {
  if (typeof method !== 'string' || !method) return false
  if (MUTATING_EXACT.has(method)) return true
  return MUTATING_PREFIXES.some(prefix => method.startsWith(prefix))
}

function isReadonlyBlockedCdpMethod(method) {
  if (typeof method !== 'string' || !method) return false
  return READONLY_BLOCKED.has(method)
}

function encodeWsFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(String(payloadBuf || ''), 'utf8')
  const len = payload.length
  let header
  if (len < 126) {
    header = Buffer.allocUnsafe(2)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = len
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.allocUnsafe(10)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([header, payload])
}

function encodeWsCloseFrame(code = 1000, reason = '') {
  const reasonBuf = Buffer.from(String(reason || '').slice(0, 120), 'utf8')
  const payload = Buffer.allocUnsafe(2 + reasonBuf.length)
  payload.writeUInt16BE(code, 0)
  reasonBuf.copy(payload, 2)
  return encodeWsFrame(0x8, payload)
}

function createWsConnection(socket, { onText, onClose }) {
  let buffer = Buffer.alloc(0)
  let closed = false
  let fragOpcode = null
  let fragChunks = []

  const sendRaw = (buf) => {
    if (closed || socket.destroyed || !socket.writable) return false
    try {
      socket.write(buf)
      return true
    } catch {
      return false
    }
  }

  const close = (code = 1000, reason = '') => {
    if (closed) return
    closed = true
    try {
      if (!socket.destroyed && socket.writable) {
        socket.write(encodeWsCloseFrame(code, reason))
      }
    } catch { /* ignore */ }
    try { socket.end() } catch { /* ignore */ }
    try { socket.destroy() } catch { /* ignore */ }
    onClose?.(code, reason)
  }

  const handleData = (chunk) => {
    if (closed) return
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk

    while (buffer.length >= 2) {
      const b0 = buffer[0]
      const b1 = buffer[1]
      const fin = (b0 & 0x80) !== 0
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let payloadLen = b1 & 0x7f
      let offset = 2

      if (payloadLen === 126) {
        if (buffer.length < 4) return
        payloadLen = buffer.readUInt16BE(2)
        offset = 4
      } else if (payloadLen === 127) {
        if (buffer.length < 10) return
        const bigLen = buffer.readBigUInt64BE(2)
        if (bigLen > BigInt(MAX_WS_PAYLOAD_BYTES)) {
          close(1009, 'Message too big')
          return
        }
        payloadLen = Number(bigLen)
        offset = 10
      }

      if (payloadLen > MAX_WS_PAYLOAD_BYTES) {
        close(1009, 'Message too big')
        return
      }

      const maskLen = masked ? 4 : 0
      const frameLen = offset + maskLen + payloadLen
      if (buffer.length < frameLen) return

      let payload = buffer.subarray(offset + maskLen, frameLen)
      if (masked) {
        const mask = buffer.subarray(offset, offset + 4)
        const unmasked = Buffer.allocUnsafe(payloadLen)
        for (let i = 0; i < payloadLen; i++) {
          unmasked[i] = payload[i] ^ mask[i & 3]
        }
        payload = unmasked
      } else {
        payload = Buffer.from(payload)
      }

      buffer = buffer.subarray(frameLen)

      if (opcode === 0x8) {
        close(1000, 'client_closed')
        return
      }
      if (opcode === 0x9) {
        sendRaw(encodeWsFrame(0xA, payload))
        continue
      }
      if (opcode === 0xA) {
        continue
      }
      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          if (opcode === 0x1) onText?.(payload.toString('utf8'))
        } else {
          fragOpcode = opcode
          fragChunks = [payload]
        }
      } else if (opcode === 0x0 && fragOpcode !== null) {
        fragChunks.push(payload)
        if (fin) {
          const full = Buffer.concat(fragChunks)
          const op = fragOpcode
          fragOpcode = null
          fragChunks = []
          if (op === 0x1) onText?.(full.toString('utf8'))
        }
      }
    }
  }

  socket.on('data', handleData)
  socket.on('error', () => close(1011, 'socket_error'))
  socket.on('close', () => {
    if (!closed) {
      closed = true
      onClose?.(1006, 'socket_closed')
    }
  })

  return {
    sendText(text) {
      return sendRaw(encodeWsFrame(0x1, text))
    },
    sendJson(obj) {
      return sendRaw(encodeWsFrame(0x1, JSON.stringify(obj)))
    },
    close,
    isClosed() { return closed },
  }
}

function safeTokenEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false
  const ba = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  if (ba.length !== bb.length) return false
  return crypto.timingSafeEqual(ba, bb)
}

function extractBearerToken(req) {
  const auth = String((req && req.headers && req.headers.authorization) || '')
  const m = /^Bearer\s+(\S+)$/i.exec(auth.trim())
  return m ? m[1] : ''
}

function parseHttpRequestAuth(reqUrl, req) {
  const u = new URL(reqUrl || '/', 'http://127.0.0.1')
  const pathname = u.pathname
  const pathTokenMatch = /^\/t\/([a-f0-9]{16,128})(\/.*)?$/i.exec(pathname)
  if (pathTokenMatch) {
    return {
      token: pathTokenMatch[1],
      route: pathTokenMatch[2] || '/',
    }
  }
  const token = extractBearerToken(req) || u.searchParams.get('token') || ''
  return { token, route: pathname }
}

/**
 * Create a scoped, per-page Playwright CDP bridge backed by a single Electron
 * WebContents (`webContents.debugger`).
 *
 * Security & control guarantees:
 * - Binds strictly to 127.0.0.1:0 with an ephemeral 256-bit token and TTL.
 * - Exposes ONLY the single authorized page target (never DSH main window or other tabs).
 * - Enforces Main-Process takeover/pause/readonly gating on every CDP command.
 * - `takeover()` revokes the active token, disconnects WS, and detaches debugger.
 * - `handback()` rotates the token and returns fresh `{ url, title }`.
 */
async function createScopedCdpBridge({
  taskId,
  mode = 'foreground',
  access = 'interactive',
  ttlMs = DEFAULT_TTL_MS,
  getTarget,
  onStateChange = () => {},
  onAudit = () => {},
}) {
  if (typeof getTarget !== 'function') {
    throw new Error('createScopedCdpBridge requires getTarget()')
  }

  const id = String(taskId || `b0-${crypto.randomUUID().slice(0, 8)}`)
  const pageSessionId = `b0-page-${id}`
  let pageTargetId = `b0-target-${id}`
  const browserContextId = `b0-ctx-${id}`
  const chromeVersion = (process.versions && process.versions.chrome) || '144.0.0.0'

  let generation = 1
  let activeToken = crypto.randomBytes(32).toString('hex')
  let controlState = 'agent_running' // agent_running | paused | user_taken_over | revoked
  let expiresAt = Date.now() + Math.max(10_000, Number(ttlMs) || DEFAULT_TTL_MS)
  let port = 0
  let activeWs = null
  let attachedTarget = null
  let debuggerMessageListener = null
  let debuggerDetachListener = null
  let targetDestroyedListener = null
  let commandCount = 0
  let blockedCount = 0
  let lastReason = ''

  const audit = (event, detail = {}) => {
    try {
      onAudit({ taskId: id, generation, controlState, event, ...detail })
    } catch { /* ignore */ }
  }

  const emitState = () => {
    try {
      onStateChange(status())
    } catch { /* ignore */ }
  }

  const getLiveTarget = () => {
    const wc = getTarget()
    if (!wc || (typeof wc.isDestroyed === 'function' && wc.isDestroyed())) return null
    return wc
  }

  const safeTargetInfo = () => {
    const wc = getLiveTarget()
    let url = 'about:blank'
    let title = ''
    let userAgent = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVersion} Safari/537.36`
    if (wc) {
      try { url = wc.getURL() || 'about:blank' } catch { /* ignore */ }
      try { title = wc.getTitle() || '' } catch { /* ignore */ }
      try {
        if (typeof wc.getUserAgent === 'function') {
          userAgent = wc.getUserAgent() || userAgent
        }
      } catch { /* ignore */ }
    }
    return { url, title, userAgent }
  }

  const makePageTargetInfo = () => {
    const { url, title } = safeTargetInfo()
    return {
      targetId: pageTargetId,
      type: 'page',
      title,
      url,
      attached: true,
      canAccessOpener: false,
      browserContextId,
    }
  }

  const detachDebugger = () => {
    if (!attachedTarget) return
    const wc = attachedTarget
    attachedTarget = null
    try {
      if (debuggerMessageListener && wc.debugger && typeof wc.debugger.removeListener === 'function') {
        wc.debugger.removeListener('message', debuggerMessageListener)
      }
      if (debuggerDetachListener && wc.debugger && typeof wc.debugger.removeListener === 'function') {
        wc.debugger.removeListener('detach', debuggerDetachListener)
      }
      if (targetDestroyedListener && typeof wc.removeListener === 'function') {
        wc.removeListener('destroyed', targetDestroyedListener)
      }
    } catch { /* ignore */ }
    debuggerMessageListener = null
    debuggerDetachListener = null
    targetDestroyedListener = null
    try {
      if ((!wc.isDestroyed || !wc.isDestroyed()) && wc.debugger && wc.debugger.isAttached()) {
        wc.debugger.detach()
      }
    } catch { /* ignore */ }
  }

  const attachDebuggerForWs = (ws) => {
    const wc = getLiveTarget()
    if (!wc || !wc.debugger) {
      throw new Error('Target webContents unavailable')
    }
    detachDebugger()
    if (!wc.debugger.isAttached()) {
      wc.debugger.attach('1.3')
    }
    attachedTarget = wc
    debuggerMessageListener = (_event, method, params) => {
      if (!activeWs || activeWs !== ws || ws.isClosed()) return
      // Never leak sibling page targets if Electron emits Target events
      if (method === 'Target.attachedToTarget' && params && params.targetInfo) {
        const t = params.targetInfo.type
        if (t !== 'iframe' && t !== 'worker' && t !== 'service_worker') return
      }
      ws.sendJson({ sessionId: pageSessionId, method, params })
    }
    debuggerDetachListener = (_event, reason) => {
      audit('debugger_detached', { reason: String(reason || '') })
      if (activeWs === ws && !ws.isClosed()) {
        ws.close(4003, 'debugger_detached')
      }
    }
    targetDestroyedListener = () => {
      audit('target_destroyed')
      void stop('target_destroyed')
    }
    wc.debugger.on('message', debuggerMessageListener)
    wc.debugger.on('detach', debuggerDetachListener)
    if (typeof wc.once === 'function') {
      wc.once('destroyed', targetDestroyedListener)
    }
    return wc
  }

  const validateToken = (candidate) => {
    if (!activeToken || controlState === 'revoked' || controlState === 'user_taken_over') {
      return { ok: false, status: 403, code: 'B0_CONTROL_REVOKED' }
    }
    if (Date.now() > expiresAt) {
      return { ok: false, status: 401, code: 'B0_TOKEN_EXPIRED' }
    }
    if (!safeTokenEqual(candidate, activeToken)) {
      return { ok: false, status: 401, code: 'B0_INVALID_TOKEN' }
    }
    return { ok: true }
  }

  const resolveRealTargetId = async () => {
    const wc = getLiveTarget()
    if (!wc || !wc.debugger || !wc.debugger.isAttached()) return pageTargetId
    try {
      const ft = await wc.debugger.sendCommand('Page.getFrameTree', {})
      const mainFrameId = ft && ft.frameTree && ft.frameTree.frame && ft.frameTree.frame.id
      if (typeof mainFrameId === 'string' && mainFrameId) {
        pageTargetId = mainFrameId
        return pageTargetId
      }
    } catch { /* fallback below */ }
    try {
      const ti = await wc.debugger.sendCommand('Target.getTargetInfo', {})
      const tid = ti && ti.targetInfo && ti.targetInfo.targetId
      if (typeof tid === 'string' && tid) {
        pageTargetId = tid
        return pageTargetId
      }
    } catch { /* keep fallback targetId */ }
    return pageTargetId
  }

  const handleRootCommand = async (ws, msg) => {
    const { id: msgId, method, params } = msg
    const reply = (result) => {
      if (!ws.isClosed()) ws.sendJson({ id: msgId, result: result || {} })
    }
    const fail = (code, message) => {
      if (!ws.isClosed()) ws.sendJson({ id: msgId, error: { code, message } })
    }

    if (method === 'Browser.getVersion') {
      const { userAgent } = safeTargetInfo()
      reply({
        protocolVersion: '1.3',
        product: `Chrome/${chromeVersion}`,
        revision: '0',
        userAgent,
        jsVersion: (process.versions && process.versions.v8) || '13.0',
      })
      return
    }
    if (method === 'Browser.setDownloadBehavior' || method === 'Target.setDiscoverTargets' || method === 'Target.detachFromTarget') {
      reply({})
      return
    }
    if (method === 'Browser.getBrowserContexts') {
      reply({ browserContextIds: [browserContextId] })
      return
    }
    if (method === 'Target.getTargetInfo') {
      reply({
        targetInfo: {
          targetId: 'b0-browser',
          type: 'browser',
          title: '',
          url: '',
          attached: true,
          canAccessOpener: false,
        },
      })
      return
    }
    if (method === 'Target.getTargets') {
      await resolveRealTargetId()
      reply({ targetInfos: [makePageTargetInfo()] })
      return
    }
    if (method === 'Target.setAutoAttach') {
      if (params && params.autoAttach) {
        // Resolve the real mainFrame.id BEFORE emitting attachedToTarget so Playwright's
        // CRPage._sessions.get(frame._id) matches 1:1 on real Electron <webview> & BrowserWindow.
        await resolveRealTargetId()
        if (!ws.isClosed()) {
          ws.sendJson({
            method: 'Target.attachedToTarget',
            params: {
              sessionId: pageSessionId,
              targetInfo: makePageTargetInfo(),
              waitingForDebugger: false,
            },
          })
        }
      }
      reply({})
      return
    }
    if (method === 'Target.createTarget' || method === 'Target.createBrowserContext' || method === 'Target.disposeBrowserContext' || method === 'Target.closeTarget') {
      blockedCount += 1
      audit('scope_violation', { method })
      fail(-32000, `B0_SCOPE_VIOLATION: ${method} is disabled in scoped B0 bridge`)
      return
    }
    fail(-32601, `B0_UNSUPPORTED_ROOT_METHOD: ${method}`)
  }

  const handlePageCommand = async (ws, msg) => {
    const { id: msgId, method, params, sessionId } = msg
    const reply = (result) => {
      if (!ws.isClosed()) ws.sendJson({ id: msgId, sessionId, result: result || {} })
    }
    const fail = (code, message) => {
      if (!ws.isClosed()) ws.sendJson({ id: msgId, sessionId, error: { code, message } })
    }

    if (sessionId !== pageSessionId) {
      blockedCount += 1
      fail(-32000, 'B0_SCOPE_VIOLATION: unknown target sessionId')
      return
    }

    // Main-Process hard gate: control state & readonly checks run BEFORE forwarding to debugger.
    if (controlState === 'revoked' || controlState === 'user_taken_over') {
      blockedCount += 1
      audit('blocked_command', { method, reason: controlState })
      fail(-32000, `B0_CONTROL_REVOKED: control state is ${controlState}`)
      return
    }
    if (controlState === 'paused' && isMutatingCdpMethod(method)) {
      blockedCount += 1
      audit('blocked_command', { method, reason: 'paused' })
      fail(-32000, `B0_CONTROL_PAUSED: mutating command blocked while paused (${method})`)
      return
    }
    if (access === 'readonly' && isReadonlyBlockedCdpMethod(method)) {
      blockedCount += 1
      audit('blocked_command', { method, reason: 'readonly' })
      fail(-32000, `B0_READONLY_BLOCKED: command not permitted in readonly mode (${method})`)
      return
    }

    if (method === 'Browser.getWindowForTarget') {
      fail(-32601, 'Browser.getWindowForTarget is not supported on scoped page target')
      return
    }

    const wc = getLiveTarget()
    if (!wc || !wc.debugger || !wc.debugger.isAttached()) {
      fail(-32000, 'B0_TARGET_DETACHED: target debugger is not attached')
      return
    }

    commandCount += 1

    // B05-3 FIX: Page.captureScreenshot on Electron <webview> can hang waiting for remote webfonts
    // right after reload. Race CDP screenshot against a bounded timeout and fall back to Electron's
    // instant native `webContents.capturePage()` so screenshots NEVER stall 30s!
    if (method === 'Page.captureScreenshot') {
      try {
        const cdpShot = await Promise.race([
          wc.debugger.sendCommand(method, params || {}),
          new Promise((_, reject) => setTimeout(() => reject(new Error('CDP_SCREENSHOT_TIMEOUT')), CDP_SCREENSHOT_FALLBACK_MS)),
        ])
        if (cdpShot && typeof cdpShot.data === 'string' && cdpShot.data.length > 0) {
          reply(cdpShot)
          return
        }
      } catch (shotErr) {
        if (typeof wc.capturePage === 'function') {
          try {
            const nativeImg = await wc.capturePage()
            const isJpeg = params && String(params.format || '').toLowerCase() === 'jpeg'
            const quality = params && Number.isFinite(Number(params.quality)) ? Number(params.quality) : 85
            const buf = isJpeg && typeof nativeImg.toJPEG === 'function'
              ? nativeImg.toJPEG(quality)
              : nativeImg.toPNG()
            audit('screenshot_native_fallback', {
              reason: String((shotErr && shotErr.message) || shotErr).slice(0, 100),
              bytes: buf.length,
            })
            reply({ data: buf.toString('base64') })
            return
          } catch (nativeErr) {
            fail(-32000, `Screenshot fallback failed: ${String((nativeErr && nativeErr.message) || nativeErr)}`)
            return
          }
        }
        fail(-32000, String((shotErr && shotErr.message) || shotErr))
        return
      }
    }

    try {
      const result = await wc.debugger.sendCommand(method, params || {})
      reply(result || {})
    } catch (err) {
      const errMsg = String((err && err.message) || err || 'CDP command failed')
      // Graceful fallbacks for Electron <webview> debugger methods Playwright probes during CRPage._initialize
      if (
        method === 'Target.setAutoAttach' ||
        method === 'Runtime.runIfWaitingForDebugger' ||
        method === 'Emulation.setFocusEmulationEnabled' ||
        method === 'Page.setDownloadBehavior' ||
        method === 'Network.setAttachDebugStack'
      ) {
        reply({})
        return
      }
      fail(-32000, errMsg)
    }
  }

  const server = http.createServer((req, res) => {
    const { token, route } = parseHttpRequestAuth(req.url, req)
    const auth = validateToken(token)
    if (!auth.ok) {
      res.writeHead(auth.status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: auth.code }))
      return
    }
    const cleanRoute = route.replace(/\/+$/, '') || '/'
    if (cleanRoute === '/json/version') {
      const { userAgent } = safeTargetInfo()
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        Browser: `Chrome/${chromeVersion}`,
        'Protocol-Version': '1.3',
        'User-Agent': userAgent,
        'V8-Version': (process.versions && process.versions.v8) || '13.0',
        'WebKit-Version': '537.36',
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/cdp/${activeToken}`,
      }))
      return
    }
    if (cleanRoute === '/json/list' || cleanRoute === '/json') {
      const info = makePageTargetInfo()
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify([{
        id: info.targetId,
        type: info.type,
        title: info.title,
        url: info.url,
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/cdp/${activeToken}`,
      }]))
      return
    }
    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'NOT_FOUND' }))
  })

  server.on('upgrade', (req, socket) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1')
    const match = /^\/cdp\/([a-f0-9]{16,128})$/i.exec(u.pathname)
    const token = (match && match[1]) || extractBearerToken(req)
    const auth = validateToken(token)
    if (!auth.ok) {
      socket.write(`HTTP/1.1 ${auth.status} ${auth.status === 403 ? 'Forbidden' : 'Unauthorized'}\r\nConnection: close\r\n\r\n${auth.code}`)
      socket.destroy()
      return
    }
    const wsKey = req.headers['sec-websocket-key']
    if (!wsKey || typeof wsKey !== 'string') {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    if (!getLiveTarget()) {
      socket.write('HTTP/1.1 410 Gone\r\nConnection: close\r\n\r\nB0_TARGET_GONE')
      socket.destroy()
      return
    }

    if (activeWs && !activeWs.isClosed()) {
      activeWs.close(4002, 'superseded')
    }

    const accept = crypto.createHash('sha1').update(wsKey + WS_MAGIC_GUID).digest('base64')
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n` +
      '\r\n'
    )

    let ws
    ws = createWsConnection(socket, {
      onText(raw) {
        let msg
        try {
          msg = JSON.parse(raw)
        } catch {
          return
        }
        if (!msg || typeof msg.method !== 'string') return
        if (!msg.sessionId) {
          void handleRootCommand(ws, msg)
        } else {
          void handlePageCommand(ws, msg)
        }
      },
      onClose() {
        if (activeWs === ws) {
          activeWs = null
          detachDebugger()
          audit('ws_disconnected')
          emitState()
        }
      },
    })

    activeWs = ws
    try {
      attachDebuggerForWs(ws)
      audit('ws_connected')
      emitState()
    } catch (err) {
      audit('debugger_attach_failed', { error: String((err && err.message) || err) })
      ws.close(4004, 'debugger_attach_failed')
    }
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject)
      const addr = server.address()
      port = addr && typeof addr === 'object' ? addr.port : 0
      resolve()
    })
  })

  function endpoints() {
    if (!activeToken || !port) return { cdpEndpointUrl: null, cdpWsUrl: null }
    return {
      cdpEndpointUrl: `http://127.0.0.1:${port}/t/${activeToken}`,
      cdpWsUrl: `ws://127.0.0.1:${port}/cdp/${activeToken}`,
    }
  }

  function status() {
    const info = safeTargetInfo()
    const ep = endpoints()
    return {
      taskId: id,
      mode,
      access,
      generation,
      controlState,
      connected: Boolean(activeWs && !activeWs.isClosed()),
      port,
      token: activeToken,
      cdpEndpointUrl: ep.cdpEndpointUrl,
      cdpWsUrl: ep.cdpWsUrl,
      expiresAt,
      targetUrl: info.url,
      targetTitle: info.title,
      commandCount,
      blockedCount,
      lastReason,
    }
  }

  function pause(reason = 'user_paused') {
    if (controlState === 'revoked' || controlState === 'user_taken_over') return status()
    controlState = 'paused'
    lastReason = String(reason || 'paused')
    audit('paused', { reason: lastReason })
    emitState()
    return status()
  }

  function resume() {
    if (controlState !== 'paused') return status()
    controlState = 'agent_running'
    lastReason = 'resumed'
    audit('resumed')
    emitState()
    return status()
  }

  function takeover(reason = 'user_taken_over') {
    if (controlState === 'revoked') return status()
    controlState = 'user_taken_over'
    lastReason = String(reason || 'user_taken_over')
    activeToken = null
    if (activeWs && !activeWs.isClosed()) {
      activeWs.close(4001, 'B0_CONTROL_REVOKED')
    }
    detachDebugger()
    audit('takeover', { reason: lastReason })
    emitState()
    return status()
  }

  function handback() {
    if (controlState === 'revoked') {
      throw new Error('Cannot hand back a revoked task')
    }
    if (!getLiveTarget()) {
      throw new Error('Target webContents no longer exists')
    }
    generation += 1
    activeToken = crypto.randomBytes(32).toString('hex')
    expiresAt = Date.now() + Math.max(10_000, Number(ttlMs) || DEFAULT_TTL_MS)
    controlState = 'agent_running'
    lastReason = 'handback'
    audit('handback', { generation })
    emitState()
    return status()
  }

  async function stop(reason = 'stopped') {
    if (controlState === 'revoked') return status()
    controlState = 'revoked'
    lastReason = String(reason || 'stopped')
    activeToken = null
    if (activeWs && !activeWs.isClosed()) {
      activeWs.close(4000, 'B0_TASK_STOPPED')
    }
    detachDebugger()
    await new Promise((resolve) => {
      try {
        server.close(() => resolve())
      } catch {
        resolve()
      }
    })
    audit('stopped', { reason: lastReason })
    emitState()
    return status()
  }

  audit('task_created', { mode, access, port })
  emitState()

  async function captureNativePng() {
    if (controlState !== 'agent_running') {
      const err = new Error(`TASK_CONTROL_NOT_ACTIVE: cannot capture screenshot while task is ${controlState}`)
      err.code = 'CONTROL_NOT_ACTIVE'
      throw err
    }
    const wc = getLiveTarget()
    if (!wc || typeof wc.capturePage !== 'function') {
      throw new Error('Native capturePage unavailable on target')
    }
    const img = await wc.capturePage()
    return img.toPNG()
  }

  return {
    taskId: id,
    status,
    pause,
    resume,
    takeover,
    handback,
    captureNativePng,
    stop,
  }
}

module.exports = {
  isMutatingCdpMethod,
  isReadonlyBlockedCdpMethod,
  encodeWsFrame,
  createScopedCdpBridge,
}
