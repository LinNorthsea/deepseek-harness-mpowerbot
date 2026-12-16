'use strict'

const crypto = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const { createScopedCdpBridge } = require('./sidebar-b0-cdp-bridge.js')
const {
  resolveB0Options,
  computeSidebarPartition,
  redactUrl,
  ssoLogPath,
  appendB0SsoLog,
  readB0SsoLog,
} = require('./sidebar-b0-sso.js')
const { convertPlaywrightCookieToElectron } = require('./sidebar-b0-edge-sso.js')
const {
  createEdgeSsoBroker,
  clampZoomFactor,
} = require('./sidebar-b1-sso-broker.js')

const CONTROL_FILENAME = 'sidebar-b0-control.json'
const MAX_AUDIT_ENTRIES = 500
const LOGIN_HINTS_RE = /(登录|sign\s*in|log\s*in|统一认证|单点登录|password|密码|扫码登录|账号登录)/i

function safeTokenEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false
  const ba = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  if (ba.length !== bb.length) return false
  return crypto.timingSafeEqual(ba, bb)
}

function readJsonBody(req, maxBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > maxBytes) {
        reject(new Error('Request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) { resolve({}); return }
      try { resolve(JSON.parse(raw)) } catch { reject(new Error('Invalid JSON body')) }
    })
    req.on('error', reject)
  })
}

function writeJson(res, statusCode, payload) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(payload))
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function createSidebarB0Control({
  userDataDir,
  runtimeDir = '',
  getMainWindow,
  BrowserWindow,
  session,
  ipcMain,
  configureSession = async () => {},
  ssoBroker = null,
  options = resolveB0Options(),
}) {
  const controlToken = crypto.randomBytes(32).toString('hex')
  const guests = new Map() // lease -> { lease, guest, partition, attachedAt, lastBusinessUrl, currentZoom }
  const tasks = new Map() // taskId -> { bridge, mode, lease, bgWindow, createdAt }
  const auditLog = []
  let lastForegroundPartition = ''
  let port = 0
  let disposed = false

  const broker = ssoBroker || createEdgeSsoBroker({
    userDataDir,
    runtimeDir,
    session,
    onStateChange: () => pushUiState(),
  })

  const controlFile = path.join(userDataDir, CONTROL_FILENAME)

  function pushAudit(entry) {
    const safe = {
      at: new Date().toISOString(),
      ...entry,
    }
    auditLog.push(safe)
    if (auditLog.length > MAX_AUDIT_ENTRIES) {
      auditLog.splice(0, auditLog.length - MAX_AUDIT_ENTRIES)
    }
  }

  function pushUiState() {
    try {
      const win = typeof getMainWindow === 'function' ? getMainWindow() : null
      if (!win || win.isDestroyed() || !win.webContents || win.webContents.isDestroyed()) return
      let activeForeground = null
      for (const rec of tasks.values()) {
        const st = rec.bridge.status()
        if (rec.mode === 'foreground' && st.controlState !== 'revoked') {
          const guestRec = rec.lease ? guests.get(rec.lease) : null
          activeForeground = {
            taskId: st.taskId,
            mode: st.mode,
            access: st.access,
            generation: st.generation,
            controlState: st.controlState,
            connected: st.connected,
            targetUrlRedacted: redactUrl(st.targetUrl),
            targetTitle: String(st.targetTitle || '').slice(0, 80),
            commandCount: st.commandCount,
            blockedCount: st.blockedCount,
            zoomFactor: guestRec ? guestRec.currentZoom : broker.getConfig().defaultZoomFactor,
            ssoState: broker.status().state,
          }
        }
      }
      if (!activeForeground) {
        const bSt = broker.status()
        if (bSt.state === 'warming' || bSt.state === 'needs_manual_login') {
          activeForeground = {
            taskId: null,
            controlState: bSt.state === 'warming' ? 'sso_warming' : 'sso_needs_manual',
            ssoState: bSt.state,
            zoomFactor: bSt.defaultZoomFactor,
          }
        }
      }
      win.webContents.send('b0-sidebar:state', activeForeground)
    } catch { /* window might be closing */ }
  }

  function applyGuestZoom(entry, url) {
    if (!entry || !entry.guest || (typeof entry.guest.isDestroyed === 'function' && entry.guest.isDestroyed())) return
    const zoom = broker.resolveZoomForUrl(url)
    entry.currentZoom = zoom
    if (typeof entry.guest.setZoomFactor === 'function') {
      try { entry.guest.setZoomFactor(zoom) } catch { /* ignore */ }
    }
  }

  function hasUserTakenOverLease(lease) {
    for (const rec of tasks.values()) {
      if (rec.lease === lease && rec.bridge.status().controlState === 'user_taken_over') {
        return true
      }
    }
    return false
  }

  function isLeaseAutomationBlocked(lease) {
    for (const rec of tasks.values()) {
      if (rec.lease === lease) {
        const cs = rec.bridge.status().controlState
        if (cs === 'user_taken_over' || cs === 'paused') return cs
      }
    }
    return null
  }

  function registerGuest(lease, guest, info = {}) {
    if (!lease || !guest) return () => {}
    const entry = {
      lease,
      guest,
      partition: info.partition || '',
      attachedAt: new Date().toISOString(),
      lastBusinessUrl: '',
      currentZoom: broker.getConfig().defaultZoomFactor,
      refreshingRedirect: false,
    }
    guests.set(lease, entry)
    if (entry.partition) lastForegroundPartition = entry.partition
    appendB0SsoLog(userDataDir, {
      event: 'guest-attached',
      lease: String(lease).slice(0, 12),
      partition: entry.partition,
    })

    const maybeAutoRefreshOnLogin = (targetUrl) => {
      if (!entry.lastBusinessUrl || entry.refreshingRedirect || hasUserTakenOverLease(lease)) return
      if (!broker.isLikelyLoginRedirect(entry.lastBusinessUrl, targetUrl)) return
      const resumeUrl = entry.lastBusinessUrl
      entry.refreshingRedirect = true
      void broker.ensureAuthenticated(resumeUrl, {
        partition: entry.partition,
        trigger: 'redirect',
      }).then((res) => {
        if (res && res.ok && !guest.isDestroyed?.() && !hasUserTakenOverLease(lease)) {
          appendB0SsoLog(userDataDir, {
            event: 'guest-redirect-sso-recovered',
            lease: String(lease).slice(0, 12),
            url: redactUrl(resumeUrl),
          })
          return guest.loadURL(resumeUrl).catch(() => {})
        }
      }).catch(() => {}).finally(() => {
        entry.refreshingRedirect = false
      })
    }

    const onDomReady = () => {
      try {
        const u = guest.getURL() || ''
        if (/^https?:\/\//i.test(u)) applyGuestZoom(entry, u)
      } catch { /* ignore */ }
    }
    const onNav = (_ev, url) => {
      appendB0SsoLog(userDataDir, {
        event: 'guest-did-navigate',
        lease: String(lease).slice(0, 12),
        url: redactUrl(url),
      })
      if (/^https?:\/\//i.test(String(url || ''))) {
        applyGuestZoom(entry, url)
        if (!broker.isLikelyLoginRedirect('', url)) {
          entry.lastBusinessUrl = url
        } else {
          maybeAutoRefreshOnLogin(url)
        }
      }
    }
    const onRedirect = (_ev, url) => {
      appendB0SsoLog(userDataDir, {
        event: 'guest-did-redirect',
        lease: String(lease).slice(0, 12),
        url: redactUrl(url),
      })
      if (/^https?:\/\//i.test(String(url || ''))) {
        maybeAutoRefreshOnLogin(url)
      }
    }
    const onFail = (_ev, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame) return
      appendB0SsoLog(userDataDir, {
        event: 'guest-did-fail-load',
        lease: String(lease).slice(0, 12),
        errorCode,
        errorDescription: String(errorDescription || '').slice(0, 160),
        url: redactUrl(validatedURL),
      })
    }
    if (typeof guest.on === 'function') {
      guest.on('dom-ready', onDomReady)
      guest.on('did-navigate', onNav)
      guest.on('did-redirect-navigation', onRedirect)
      guest.on('did-fail-load', onFail)
    }

    return () => {
      guests.delete(lease)
      try {
        if (typeof guest.removeListener === 'function') {
          guest.removeListener('dom-ready', onDomReady)
          guest.removeListener('did-navigate', onNav)
          guest.removeListener('did-redirect-navigation', onRedirect)
          guest.removeListener('did-fail-load', onFail)
        }
      } catch { /* ignore */ }
      for (const [taskId, rec] of tasks.entries()) {
        if (rec.lease === lease) {
          void rec.bridge.stop('guest_released').then(() => tasks.delete(taskId))
        }
      }
      appendB0SsoLog(userDataDir, {
        event: 'guest-released',
        lease: String(lease).slice(0, 12),
      })
      pushUiState()
    }
  }

  function listLiveGuests() {
    const out = []
    for (const [lease, rec] of guests.entries()) {
      if (!rec.guest || (typeof rec.guest.isDestroyed === 'function' && rec.guest.isDestroyed())) {
        guests.delete(lease)
        continue
      }
      let url = ''
      let title = ''
      try { url = rec.guest.getURL() || '' } catch { /* ignore */ }
      try { title = rec.guest.getTitle() || '' } catch { /* ignore */ }
      out.push({
        lease,
        partition: rec.partition,
        attachedAt: rec.attachedAt,
        urlRedacted: redactUrl(url),
        title: String(title).slice(0, 120),
      })
    }
    return out
  }

  function pickGuest(lease, { strict = false } = {}) {
    const hasExplicitLease = typeof lease === 'string' && lease.trim().length > 0
    if (hasExplicitLease) {
      if (!guests.has(lease.trim())) return null // P0 #06: never silently fall back on unknown/expired lease
      const rec = guests.get(lease.trim())
      return (rec && rec.guest && (!rec.guest.isDestroyed || !rec.guest.isDestroyed())) ? rec : null
    }
    const all = Array.from(guests.values()).filter(
      rec => rec.guest && (!rec.guest.isDestroyed || !rec.guest.isDestroyed())
    )
    if (strict && all.length > 1) return null // P0 #06: refuse ambiguous target in multi-tab mode
    return all.length ? all[all.length - 1] : null
  }

  async function createBackgroundWindow(partition) {
    if (typeof BrowserWindow !== 'function') {
      throw new Error('BrowserWindow is unavailable in this runtime')
    }
    if (session && typeof session.fromPartition === 'function') {
      await Promise.resolve(configureSession(session.fromPartition(partition), partition))
    }
    const win = new BrowserWindow({
      show: false,
      width: 1280,
      height: 800,
      focusable: false,
      skipTaskbar: true,
      webPreferences: {
        partition,
        nodeIntegration: false,
        nodeIntegrationInWorker: false,
        nodeIntegrationInSubFrames: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
        webviewTag: false,
      },
    })
    return win
  }

  async function handleTaskCreate(body) {
    const mode = body.mode === 'background' ? 'background' : 'foreground'
    const access = body.access === 'readonly' ? 'readonly' : 'interactive'
    const ttlMs = Number(body.ttlMs) || undefined
    const taskId = `b0-${crypto.randomUUID().slice(0, 8)}`

    let getTarget
    let lease = null
    let bgWindow = null

    if (mode === 'foreground') {
      const rec = pickGuest(body.lease)
      if (!rec) {
        return {
          status: 409,
          payload: {
            ok: false,
            error: 'NO_SIDEBAR_GUEST',
            hint: '请先在 DSH 主窗口打开侧边栏浏览器（Ctrl+T 或点击浏览器标签），再创建 foreground 任务。',
          },
        }
      }
      lease = rec.lease
      if (typeof body.url === 'string' && /^https?:\/\//i.test(body.url.trim())) {
        try { await rec.guest.loadURL(body.url.trim()) } catch { /* page may redirect/abort */ }
      }
      getTarget = () => {
        const current = guests.get(lease)
        return current ? current.guest : null
      }
    } else {
      const fgGuest = pickGuest(body.lease)
      let partition = typeof body.partition === 'string' && body.partition.trim()
        ? body.partition.trim()
        : (body.cleanPartition ? `dsh-sidebar-b0-bg-clean-${crypto.randomUUID().slice(0, 8)}`
          : (fgGuest && fgGuest.partition ? fgGuest.partition : `persist:dsh-sidebar-b0-bg-default`))
      bgWindow = await createBackgroundWindow(partition)
      if (typeof body.url === 'string' && /^https?:\/\//i.test(body.url.trim())) {
        try { await bgWindow.loadURL(body.url.trim()) } catch { /* redirects may reject loadURL */ }
      }
      getTarget = () => (bgWindow && !bgWindow.isDestroyed() ? bgWindow.webContents : null)
    }

    const bridge = await createScopedCdpBridge({
      taskId,
      mode,
      access,
      ttlMs,
      getTarget,
      onStateChange: () => pushUiState(),
      onAudit: (ev) => pushAudit(ev),
    })

    tasks.set(taskId, {
      bridge,
      mode,
      lease,
      bgWindow,
      createdAt: new Date().toISOString(),
    })
    pushUiState()
    return { status: 200, payload: { ok: true, task: bridge.status() } }
  }

  async function handleTaskAction(action, body) {
    const taskId = String(body.taskId || '')
    const rec = tasks.get(taskId)
    if (!rec) {
      return { status: 404, payload: { ok: false, error: 'TASK_NOT_FOUND', taskId } }
    }
    let st
    if (action === 'pause') st = rec.bridge.pause(body.reason || 'api_paused')
    else if (action === 'resume') st = rec.bridge.resume()
    else if (action === 'takeover') st = rec.bridge.takeover(body.reason || 'api_takeover')
    else if (action === 'handback') st = rec.bridge.handback()
    else if (action === 'stop') {
      st = await rec.bridge.stop(body.reason || 'api_stopped')
      if (rec.bgWindow && !rec.bgWindow.isDestroyed()) {
        try { rec.bgWindow.destroy() } catch { /* ignore */ }
      }
      tasks.delete(taskId)
    } else {
      return { status: 400, payload: { ok: false, error: 'UNKNOWN_ACTION' } }
    }
    pushUiState()
    return { status: 200, payload: { ok: true, task: st } }
  }

  function resolveTargetPartition(body = {}) {
    if (typeof body.partition === 'string' && body.partition.trim()) {
      return body.partition.trim()
    }
    if (typeof body.workspace === 'string' && body.workspace.trim()) {
      return broker.rememberWorkspace(body.workspace.trim())
    }
    const fgGuest = pickGuest(body.lease)
    if (fgGuest && fgGuest.partition) return fgGuest.partition
    if (lastForegroundPartition) return lastForegroundPartition
    // B05-1 FIX: Always fall back to the deterministic workspace partition so prewarm &
    // cookie injection succeed even before Ctrl+T mounts a <webview>.
    const known = broker.getKnownPartitions()
    return known[0] || computeSidebarPartition('default')
  }

  async function handleInjectCookies(body) {
    if (!session || typeof session.fromPartition !== 'function') {
      return { status: 500, payload: { ok: false, error: 'SESSION_API_UNAVAILABLE' } }
    }
    const partition = resolveTargetPartition(body)
    if (!partition) {
      return {
        status: 409,
        payload: {
          ok: false,
          error: 'NO_TARGET_PARTITION',
          hint: '请先打开侧边栏浏览器，或显式传入 partition / workspace。',
        },
      }
    }
    const rawCookies = Array.isArray(body.cookies) ? body.cookies : []
    const targetSession = session.fromPartition(partition)
    if (body.clearExisting && targetSession.cookies && typeof targetSession.cookies.get === 'function') {
      try {
        const existing = await targetSession.cookies.get({})
        for (const c of existing) {
          const host = String(c.domain || '').replace(/^\.+/, '')
          if (!host) continue
          const u = `${c.secure ? 'https' : 'http'}://${host}${c.path || '/'}`
          await targetSession.cookies.remove(u, c.name).catch(() => {})
        }
      } catch { /* best effort */ }
    }

    let injectedCount = 0
    let failedCount = 0
    const failedReasons = []
    for (const raw of rawCookies) {
      const details = convertPlaywrightCookieToElectron(raw)
      if (!details) {
        failedCount += 1
        continue
      }
      try {
        await targetSession.cookies.set(details)
        injectedCount += 1
      } catch (err) {
        failedCount += 1
        if (failedReasons.length < 5) {
          failedReasons.push(String((err && err.message) || err).slice(0, 120))
        }
      }
    }

    let totalCookiesAfter = 0
    let sessionCookieCount = 0
    try {
      const all = await targetSession.cookies.get({})
      totalCookiesAfter = all.length
      sessionCookieCount = all.filter(c => c.session || !c.expirationDate).length
    } catch { /* ignore */ }

    if (injectedCount > 0) {
      broker.recordInjectedCookies(rawCookies, partition)
    }

    pushAudit({
      event: 'session_cookies_injected',
      partition,
      injectedCount,
      failedCount,
      totalCookiesAfter,
    })
    appendB0SsoLog(userDataDir, {
      event: 'session-cookies-injected',
      partition,
      injectedCount,
      failedCount,
      totalCookiesAfter,
      sessionCookieCount,
    })

    return {
      status: 200,
      payload: {
        ok: true,
        partition,
        injectedCount,
        failedCount,
        failedReasons,
        totalCookiesAfter,
        sessionCookieCount,
      },
    }
  }

  async function handleCookiesSummary(query) {
    if (!session || typeof session.fromPartition !== 'function') {
      return { status: 500, payload: { ok: false, error: 'SESSION_API_UNAVAILABLE' } }
    }
    const partition = resolveTargetPartition(query)
    if (!partition) {
      return { status: 409, payload: { ok: false, error: 'NO_TARGET_PARTITION' } }
    }
    const targetSession = session.fromPartition(partition)
    const all = await targetSession.cookies.get({})
    const sessionCookieCount = all.filter(c => c.session || !c.expirationDate).length
    const httpOnlyCount = all.filter(c => c.httpOnly).length
    const secureCount = all.filter(c => c.secure).length
    return {
      status: 200,
      payload: {
        ok: true,
        partition,
        totalCount: all.length,
        sessionCookieCount,
        persistentCookieCount: all.length - sessionCookieCount,
        httpOnlyCount,
        secureCount,
      },
    }
  }

  async function handleClearCookies(body) {
    if (!session || typeof session.fromPartition !== 'function') {
      return { status: 500, payload: { ok: false, error: 'SESSION_API_UNAVAILABLE' } }
    }
    const partition = resolveTargetPartition(body)
    if (!partition) {
      return { status: 409, payload: { ok: false, error: 'NO_TARGET_PARTITION' } }
    }
    const targetSession = session.fromPartition(partition)
    const existing = await targetSession.cookies.get({})
    let removedCount = 0
    for (const c of existing) {
      const host = String(c.domain || '').replace(/^\.+/, '')
      if (!host) continue
      const u = `${c.secure ? 'https' : 'http'}://${host}${c.path || '/'}`
      try {
        await targetSession.cookies.remove(u, c.name)
        removedCount += 1
      } catch { /* ignore */ }
    }
    // P0 #05: Synchronously clear broker in-memory cache & bump epoch for this partition so stale refreshes are discarded!
    broker.clearInMemoryCookies(partition)
    return { status: 200, payload: { ok: true, partition, removedCount } }
  }

  async function handleBackgroundProbe(body) {
    const targetUrl = String(body.url || '').trim()
    if (!/^https?:\/\//i.test(targetUrl)) {
      return { status: 400, payload: { ok: false, error: 'INVALID_URL' } }
    }
    const waitMs = Math.max(1000, Math.min(45_000, Number(body.waitMs) || 10_000))
    const fgGuest = pickGuest(body.lease)
    const resolvedShared = resolveTargetPartition(body)
    const partition = typeof body.partition === 'string' && body.partition.trim()
      ? body.partition.trim()
      : (typeof body.workspace === 'string' && body.workspace.trim()
        ? computeSidebarPartition(body.workspace.trim())
        : (body.cleanPartition
          ? `dsh-sidebar-b0-probe-${crypto.randomUUID().slice(0, 8)}`
          : (body.useForegroundPartition && resolvedShared
            ? resolvedShared
            : 'persist:dsh-sidebar-b0-bg-probe')))

    const logBefore = readB0SsoLog(userDataDir, 2000).length
    const startedAt = Date.now()
    const win = await createBackgroundWindow(partition)
    let loadError = null
    try {
      const loadPromise = win.loadURL(targetUrl).catch((err) => {
        loadError = String((err && err.message) || err)
      })
      await Promise.race([loadPromise, sleep(waitMs)])
      // Allow client-side SSO JS redirects (e.g. localhost:18080/getSpesInfo -> callback) to settle
      const remaining = Math.max(1500, Math.min(8000, waitMs - (Date.now() - startedAt)))
      await sleep(remaining)

      const wc = win.webContents
      const finalUrl = wc.getURL() || ''
      const title = wc.getTitle() || ''
      let domProbe = { textLen: 0, hasPasswordInput: false, looksLikeLogin: false }
      try {
        domProbe = await wc.executeJavaScript(`(() => {
          const text = (document.body && document.body.innerText) ? document.body.innerText : '';
          const hasPasswordInput = Boolean(document.querySelector('input[type="password"]'));
          return {
            textLen: text.length,
            hasPasswordInput,
            sampleTitle: document.title || '',
          };
        })()`)
      } catch { /* cross-origin / failed load */ }

      let cookieCount = 0
      try {
        const targetHost = new URL(finalUrl || targetUrl).hostname
        const cookies = await wc.session.cookies.get({})
        cookieCount = cookies.filter(c => targetHost.endsWith(String(c.domain || '').replace(/^\./, ''))).length
      } catch { /* ignore */ }

      const allAfter = readB0SsoLog(userDataDir, 2000)
      const ssoEvents = allAfter.slice(Math.max(0, logBefore)).filter(e => e.partition === partition || e.event === 'app-login-challenge')
      const finalUrlRedacted = redactUrl(finalUrl)
      const looksLikeLogin = Boolean(
        domProbe.hasPasswordInput ||
        LOGIN_HINTS_RE.test(title) ||
        /\/(login|signin|sso|auth)\b/i.test(finalUrlRedacted)
      )

      return {
        status: 200,
        payload: {
          ok: true,
          probe: {
            partition,
            usedForegroundPartition: Boolean(fgGuest && fgGuest.partition === partition),
            cleanPartition: Boolean(body.cleanPartition),
            initialUrlRedacted: redactUrl(targetUrl),
            finalUrlRedacted,
            title: String(title).slice(0, 120),
            bodyTextLength: Number(domProbe.textLen || 0),
            hasPasswordInput: Boolean(domProbe.hasPasswordInput),
            looksLikeLogin,
            cookieCount,
            loadError,
            durationMs: Date.now() - startedAt,
            ssoEventsCount: ssoEvents.length,
            ssoEvents: ssoEvents.slice(-60),
          },
        },
      }
    } finally {
      try { if (!win.isDestroyed()) win.destroy() } catch { /* ignore */ }
    }
  }

  const server = http.createServer(async (req, res) => {
    const auth = String((req.headers && req.headers.authorization) || '')
    const m = /^Bearer\s+(\S+)$/i.exec(auth.trim())
    if (!m || !safeTokenEqual(m[1], controlToken)) {
      writeJson(res, 401, { ok: false, error: 'UNAUTHORIZED' })
      return
    }

    const u = new URL(req.url || '/', 'http://127.0.0.1')
    try {
      if (req.method === 'GET' && u.pathname === '/b0/status') {
        writeJson(res, 200, {
          ok: true,
          version: 'b1',
          pid: process.pid,
          options,
          ssoBroker: broker.status(),
          ssoLogPath: ssoLogPath(userDataDir),
          guests: listLiveGuests(),
          tasks: Array.from(tasks.values()).map(r => r.bridge.status()),
          recentAudit: auditLog.slice(-50),
        })
        return
      }
      if (req.method === 'GET' && u.pathname === '/b0/config') {
        const cfg = broker.getConfig()
        writeJson(res, 200, {
          ok: true,
          config: {
            ...cfg,
            ssoSeedUrlsCount: cfg.ssoSeedUrls.length,
            ssoSeedUrlsRedacted: cfg.ssoSeedUrls.map(redactUrl),
          },
        })
        return
      }
      if (req.method === 'GET' && u.pathname === '/b0/sso-log') {
        const limit = Number(u.searchParams.get('limit')) || 200
        writeJson(res, 200, {
          ok: true,
          logPath: ssoLogPath(userDataDir),
          entries: readB0SsoLog(userDataDir, limit),
        })
        return
      }
      if (req.method === 'GET' && u.pathname === '/b0/session/cookies-summary') {
        const r = await handleCookiesSummary({
          partition: u.searchParams.get('partition') || '',
          workspace: u.searchParams.get('workspace') || '',
          lease: u.searchParams.get('lease') || '',
        })
        writeJson(res, r.status, r.payload)
        return
      }
      if (req.method === 'POST') {
        const body = await readJsonBody(req, 2 * 1024 * 1024)
        if (u.pathname === '/b0/config') {
          const next = broker.updateConfig(body)
          writeJson(res, 200, {
            ok: true,
            config: {
              ...next,
              ssoSeedUrlsCount: next.ssoSeedUrls.length,
              ssoSeedUrlsRedacted: next.ssoSeedUrls.map(redactUrl),
            },
          })
          return
        }
        if (u.pathname === '/b0/sso/refresh') {
          const explicitPartition = resolveTargetPartition(body)
          let r
          if (typeof body.url === 'string' && /^https?:\/\//i.test(body.url.trim())) {
            // P0 #05: Scope refresh strictly to the requested partition (never broadcast to other workspaces!)
            r = await broker.ensureAuthenticated(body.url.trim(), {
              partition: explicitPartition,
              extraPartitions: [],
              trigger: 'manual',
              force: body.force !== false,
              timeoutMs: Number(body.timeoutMs) || 45_000,
            })
          } else {
            r = await broker.prewarmConfiguredSeeds({
              trigger: 'manual',
              force: body.force !== false,
              extraPartitions: explicitPartition ? [explicitPartition] : [],
            })
          }
          writeJson(res, r.ok || r.skipped ? 200 : 502, r)
          return
        }
        if (u.pathname === '/b0/task/screenshot') {
          const taskId = String(body.taskId || '')
          const rec = tasks.get(taskId)
          if (!rec) {
            writeJson(res, 404, { ok: false, error: 'TASK_NOT_FOUND', taskId })
            return
          }
          const st = rec.bridge.status()
          // P0 #06: Respect paused / user_taken_over / revoked state on native screenshot path!
          if (st.controlState !== 'agent_running') {
            writeJson(res, 403, { ok: false, error: 'CONTROL_NOT_ACTIVE', controlState: st.controlState, taskId })
            return
          }
          const pngBuf = await rec.bridge.captureNativePng()
          writeJson(res, 200, {
            ok: true,
            taskId,
            method: 'native_capturePage',
            bytes: pngBuf.length,
            ...(body.includeBase64 ? { dataBase64: pngBuf.toString('base64') } : {}),
          })
          return
        }
        if (u.pathname === '/b0/guest/zoom') {
          const rec = pickGuest(body.lease)
          const rawUrl = rec && rec.guest && !rec.guest.isDestroyed?.() ? (rec.guest.getURL() || '') : ''
          const z = clampZoomFactor(body.zoomFactor, broker.getConfig().defaultZoomFactor)
          if (body.rememberForDomain !== false) {
            broker.rememberZoomForUrl(rawUrl, z)
          }
          if (rec && rec.guest && !rec.guest.isDestroyed?.()) {
            rec.currentZoom = z
            if (typeof rec.guest.setZoomFactor === 'function') {
              rec.guest.setZoomFactor(z)
            }
          }
          pushUiState()
          writeJson(res, 200, { ok: true, zoomFactor: z })
          return
        }
        if (u.pathname === '/b0/sidebar/expand') {
          const win = typeof getMainWindow === 'function' ? getMainWindow() : null
          if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
            win.webContents.send('b0-sidebar:expand', { reason: String(body.reason || 'interactive_task') })
          }
          writeJson(res, 200, { ok: true })
          return
        }
        if (u.pathname === '/b0/session/inject-cookies') {
          const r = await handleInjectCookies(body)
          writeJson(res, r.status, r.payload)
          return
        }
        if (u.pathname === '/b0/session/clear-cookies') {
          const r = await handleClearCookies(body)
          writeJson(res, r.status, r.payload)
          return
        }
        if (u.pathname === '/b0/task/create') {
          const r = await handleTaskCreate(body)
          writeJson(res, r.status, r.payload)
          return
        }
        if (u.pathname === '/b0/task/pause') {
          const r = await handleTaskAction('pause', body)
          writeJson(res, r.status, r.payload)
          return
        }
        if (u.pathname === '/b0/task/resume') {
          const r = await handleTaskAction('resume', body)
          writeJson(res, r.status, r.payload)
          return
        }
        if (u.pathname === '/b0/task/takeover') {
          const r = await handleTaskAction('takeover', body)
          writeJson(res, r.status, r.payload)
          return
        }
        if (u.pathname === '/b0/task/handback') {
          const r = await handleTaskAction('handback', body)
          writeJson(res, r.status, r.payload)
          return
        }
        if (u.pathname === '/b0/task/stop') {
          const r = await handleTaskAction('stop', body)
          writeJson(res, r.status, r.payload)
          return
        }
        if (u.pathname === '/b0/bg/probe') {
          const r = await handleBackgroundProbe(body)
          writeJson(res, r.status, r.payload)
          return
        }
        if (u.pathname === '/b0/guest/navigate') {
          // P0 #06: Check taskId if supplied, strictly resolve lease (no silent cross-tab fallback),
          // enforce paused/user_taken_over guard, and surface navigation errors honestly!
          let targetLease = body.lease
          if (typeof body.taskId === 'string' && body.taskId.trim()) {
            const taskRec = tasks.get(body.taskId.trim())
            if (!taskRec) {
              writeJson(res, 404, { ok: false, error: 'TASK_NOT_FOUND', taskId: body.taskId.trim() })
              return
            }
            const tState = taskRec.bridge.status().controlState
            if (tState !== 'agent_running') {
              writeJson(res, 403, { ok: false, error: 'CONTROL_NOT_ACTIVE', controlState: tState })
              return
            }
            targetLease = taskRec.lease
          }
          const rec = pickGuest(targetLease, { strict: true })
          if (!rec) {
            writeJson(res, 409, { ok: false, error: 'NO_SIDEBAR_GUEST' })
            return
          }
          const blockedState = isLeaseAutomationBlocked(rec.lease)
          if (blockedState) {
            writeJson(res, 403, { ok: false, error: 'CONTROL_NOT_ACTIVE', controlState: blockedState })
            return
          }
          const url = String(body.url || '').trim()
          if (!/^https?:\/\//i.test(url)) {
            writeJson(res, 400, { ok: false, error: 'INVALID_URL' })
            return
          }
          try {
            await rec.guest.loadURL(url)
          } catch (navErr) {
            writeJson(res, 502, {
              ok: false,
              error: 'NAVIGATION_FAILED',
              detail: String((navErr && navErr.message) || navErr).slice(0, 200),
            })
            return
          }
          writeJson(res, 200, {
            ok: true,
            lease: rec.lease,
            urlRedacted: redactUrl(rec.guest.getURL()),
            title: String(rec.guest.getTitle() || '').slice(0, 120),
          })
          return
        }
      }
      writeJson(res, 404, { ok: false, error: 'NOT_FOUND' })
    } catch (err) {
      writeJson(res, 500, { ok: false, error: String((err && err.message) || err) })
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

  if (ipcMain && typeof ipcMain.handle === 'function') {
    ipcMain.handle('b0-sidebar:action', async (event, payload) => {
      const win = typeof getMainWindow === 'function' ? getMainWindow() : null
      if (!win || win.isDestroyed() || event.sender !== win.webContents) {
        throw new Error('Unauthorized B0 sidebar control sender')
      }
      const action = payload && payload.action
      const taskId = payload && payload.taskId
      if (action === 'zoom_in' || action === 'zoom_out' || action === 'zoom_reset') {
        const rec = pickGuest()
        const cur = rec ? rec.currentZoom : broker.getConfig().defaultZoomFactor
        const nextZoom = action === 'zoom_reset'
          ? broker.getConfig().defaultZoomFactor
          : clampZoomFactor(cur + (action === 'zoom_in' ? 0.1 : -0.1))
        const rawUrl = rec && rec.guest && !rec.guest.isDestroyed?.() ? (rec.guest.getURL() || '') : ''
        broker.rememberZoomForUrl(rawUrl, nextZoom)
        if (rec && rec.guest && !rec.guest.isDestroyed?.()) {
          rec.currentZoom = nextZoom
          if (typeof rec.guest.setZoomFactor === 'function') rec.guest.setZoomFactor(nextZoom)
        }
        pushUiState()
        return { ok: true, zoomFactor: nextZoom }
      }
      if (action === 'sso_refresh') {
        const extra = Array.from(guests.values()).map(g => g.partition).filter(Boolean)
        return broker.prewarmConfiguredSeeds({ trigger: 'manual', force: true, extraPartitions: extra })
      }
      const r = await handleTaskAction(action, { taskId, reason: `ui_${action}` })
      return r.payload
    })
  }

  try {
    fs.mkdirSync(userDataDir, { recursive: true })
    fs.writeFileSync(controlFile, JSON.stringify({
      port,
      token: controlToken,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      userDataDir,
      ssoLogPath: ssoLogPath(userDataDir),
      options,
    }, null, 2), { mode: 0o600 })
  } catch (err) {
    console.error('[sidebar-b0] failed to write control file:', String((err && err.message) || err))
  }

  async function dispose() {
    if (disposed) return
    disposed = true
    if (ipcMain && typeof ipcMain.removeHandler === 'function') {
      try { ipcMain.removeHandler('b0-sidebar:action') } catch { /* ignore */ }
    }
    for (const [taskId, rec] of Array.from(tasks.entries())) {
      try { await rec.bridge.stop('app_quit') } catch { /* ignore */ }
      try { if (rec.bgWindow && !rec.bgWindow.isDestroyed()) rec.bgWindow.destroy() } catch { /* ignore */ }
      tasks.delete(taskId)
    }
    try { fs.rmSync(controlFile, { force: true }) } catch { /* ignore */ }
    await new Promise((resolve) => {
      try { server.close(() => resolve()) } catch { resolve() }
    })
  }

  return {
    port,
    token: controlToken,
    controlFile,
    ssoBroker: broker,
    registerGuest,
    listLiveGuests,
    pushUiState,
    dispose,
  }
}

module.exports = {
  CONTROL_FILENAME,
  createSidebarB0Control,
}
