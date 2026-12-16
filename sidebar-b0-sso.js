'use strict'

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const MAX_SSO_LOG_BYTES = 2 * 1024 * 1024
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const SAFE_HEADER_NAMES = new Set([
  'origin',
  'sec-fetch-site',
  'sec-fetch-mode',
  'sec-fetch-dest',
  'sec-ch-ua',
  'sec-ch-ua-mobile',
  'sec-ch-ua-platform',
  'user-agent',
  'x-requested-with',
  'access-control-request-method',
  'access-control-request-headers',
])

function isTruthyFlag(value) {
  return /^(1|true|yes|on)$/i.test(String(value || '').trim())
}

function isFalsyFlag(value) {
  return /^(0|false|no|off)$/i.test(String(value || '').trim())
}

function isB0Enabled(env = process.env) {
  if (!env || typeof env !== 'object') return false
  if (isTruthyFlag(env.DSH_SIDEBAR_BROWSER_DISABLED)) return false
  if (env.DSH_SIDEBAR_B0 !== undefined && String(env.DSH_SIDEBAR_B0).trim() !== '') {
    return isTruthyFlag(env.DSH_SIDEBAR_B0)
  }
  return false
}

/**
 * B1 production default: enabled unless explicitly disabled via
 * `DSH_SIDEBAR_BROWSER_DISABLED=1` or `DSH_SIDEBAR_B0=0`.
 */
function isSidebarBrowserEnabled(env = process.env) {
  if (!env || typeof env !== 'object') return true
  if (isTruthyFlag(env.DSH_SIDEBAR_BROWSER_DISABLED)) return false
  if (env.DSH_SIDEBAR_B0 !== undefined && isFalsyFlag(env.DSH_SIDEBAR_B0)) return false
  return true
}

function resolveB0Options(env = process.env, { defaultEnabled = false } = {}) {
  const enabled = defaultEnabled ? isSidebarBrowserEnabled(env) : isB0Enabled(env)
  const authAllowlist = String((env && env.DSH_SIDEBAR_B0_AUTH_ALLOWLIST) || '').trim()
  const persistExplicit = env && env.DSH_SIDEBAR_B0_PERSIST !== undefined && String(env.DSH_SIDEBAR_B0_PERSIST).trim() !== ''
  const persist = enabled && (persistExplicit ? isTruthyFlag(env.DSH_SIDEBAR_B0_PERSIST) : defaultEnabled)
  return {
    enabled,
    persist,
    edgeHints: enabled && isTruthyFlag(env && env.DSH_SIDEBAR_B0_EDGE_HINTS),
    loopbackCert: enabled && isTruthyFlag(env && env.DSH_SIDEBAR_B0_LOOPBACK_CERT),
    authAllowlist,
    logAllRequests: enabled && isTruthyFlag(env && env.DSH_SIDEBAR_B0_LOG_ALL),
  }
}

function computeSidebarPartition(workspace) {
  const digest = crypto.createHash('sha256').update(String(workspace || 'default')).digest('hex').slice(0, 24)
  return `persist:dsh-sidebar-b0-${digest}`
}

function buildEdgeUserAgent(rawUa = '') {
  const base = String(rawUa || '')
  const chromeMatch = /Chrome\/(\d+(?:\.\d+)*)/.exec(base)
  const chromeVersion = chromeMatch ? chromeMatch[1] : '144.0.0.0'
  const cleaned = base
    .replace(/\s*Electron\/\S+/gi, '')
    .replace(/\s*DeepSeek[\w-]*\/\S+/gi, '')
    .replace(/\s*mPowerBot\/\S+/gi, '')
    .replace(/\s+Edg\/\S+/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
  if (cleaned && /Chrome\/\d+/.test(cleaned)) {
    return `${cleaned} Edg/${chromeVersion}`
  }
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVersion} Safari/537.36 Edg/${chromeVersion}`
}

function buildEdgeSecChUa(rawUa = '') {
  const m = /Chrome\/(\d+)/.exec(String(rawUa || ''))
  const major = m ? m[1] : '144'
  return `"Not:A-Brand";v="99", "Microsoft Edge";v="${major}", "Chromium";v="${major}"`
}

function isLoopbackHostname(hostname) {
  return LOOPBACK_HOSTS.has(String(hostname || '').toLowerCase())
}

function redactUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return ''
  try {
    const u = new URL(rawUrl)
    if (u.protocol === 'about:' || u.protocol === 'data:' || u.protocol === 'blob:') {
      return `${u.protocol}//[redacted]`
    }
    return `${u.origin}${u.pathname}`
  } catch {
    return '[invalid-url]'
  }
}

function redactHeadersSummary(headers) {
  const summary = {
    present: {},
    hasCookie: false,
    hasAuthorization: false,
    hasReferer: false,
    refererRedacted: null,
  }
  if (!headers || typeof headers !== 'object') return summary
  for (const [rawKey, rawVal] of Object.entries(headers)) {
    const key = String(rawKey || '').toLowerCase()
    const val = Array.isArray(rawVal) ? rawVal.join(', ') : String(rawVal ?? '')
    if (key === 'cookie') {
      summary.hasCookie = val.trim().length > 0
      continue
    }
    if (key === 'authorization' || key === 'proxy-authorization' || key.includes('token') || key.includes('secret')) {
      summary.hasAuthorization = summary.hasAuthorization || val.trim().length > 0
      continue
    }
    if (key === 'referer') {
      summary.hasReferer = val.trim().length > 0
      summary.refererRedacted = val.trim() ? redactUrl(val.trim()) : null
      continue
    }
    if (SAFE_HEADER_NAMES.has(key)) {
      summary.present[key] = val.slice(0, 240)
    }
  }
  return summary
}

function summarizeSetCookieHeaders(responseHeaders) {
  if (!responseHeaders || typeof responseHeaders !== 'object') return { count: 0, attributes: [] }
  let rawList = []
  for (const [k, v] of Object.entries(responseHeaders)) {
    if (String(k).toLowerCase() === 'set-cookie') {
      rawList = rawList.concat(Array.isArray(v) ? v : [String(v)])
    }
  }
  const attributes = rawList.slice(0, 20).map((line) => {
    const parts = String(line || '').split(';').slice(1).map(p => p.trim())
    const flags = {}
    for (const part of parts) {
      const lower = part.toLowerCase()
      if (lower === 'secure') flags.secure = true
      else if (lower === 'httponly') flags.httpOnly = true
      else if (lower.startsWith('samesite=')) flags.sameSite = part.slice('samesite='.length).trim()
      else if (lower.startsWith('domain=')) flags.hasDomain = true
      else if (lower.startsWith('path=')) flags.path = part.slice('path='.length).trim().slice(0, 64)
      else if (lower.startsWith('max-age=')) flags.hasMaxAge = true
    }
    return flags
  })
  return { count: rawList.length, attributes }
}

function shouldLogUrl(rawUrl, options) {
  if (options && options.logAllRequests) return true
  try {
    const u = new URL(rawUrl)
    if (isLoopbackHostname(u.hostname)) return true
    const lower = `${u.hostname}${u.pathname}`.toLowerCase()
    return /sso|login|auth|oauth|saml|cas|spes|token|idp|portal|signin|session/.test(lower)
  } catch {
    return false
  }
}

function ssoLogPath(userDataDir) {
  return path.join(userDataDir, 'sidebar-b0-sso.log')
}

function appendB0SsoLog(userDataDir, entry) {
  if (!userDataDir) return
  try {
    fs.mkdirSync(userDataDir, { recursive: true })
    const file = ssoLogPath(userDataDir)
    try {
      const stat = fs.statSync(file)
      if (stat.size > MAX_SSO_LOG_BYTES) {
        const rotated = `${file}.prev`
        try { fs.rmSync(rotated, { force: true }) } catch { /* ignore */ }
        fs.renameSync(file, rotated)
      }
    } catch { /* file does not exist yet */ }
    const line = JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n'
    fs.appendFileSync(file, line, 'utf8')
  } catch { /* diagnostic logging must never throw */ }
}

function readB0SsoLog(userDataDir, limit = 200) {
  if (!userDataDir) return []
  try {
    const raw = fs.readFileSync(ssoLogPath(userDataDir), 'utf8')
    const lines = raw.trim().split('\n').filter(Boolean)
    const slice = lines.slice(-Math.max(1, Math.min(2000, Number(limit) || 200)))
    return slice.map((line) => {
      try { return JSON.parse(line) } catch { return { raw: '[unparseable]' } }
    })
  } catch {
    return []
  }
}

function isLoopbackLnaPermission(permission, details) {
  const perm = String(permission || '').toLowerCase()
  if (perm === 'local-network-access' || perm === 'loopback-network' || perm === 'local-network') {
    return true
  }
  if (details && typeof details.requestingUrl === 'string') {
    try {
      const u = new URL(details.requestingUrl)
      if (isLoopbackHostname(u.hostname) && perm.includes('network')) return true
    } catch { /* ignore */ }
  }
  return false
}

const configuredSessions = new WeakSet()

/**
 * Attach redacted SSO forensics and optional B0 compatibility toggles onto a
 * BrowserWindow / <webview> Electron Session.
 *
 * IMPORTANT: Never registers webRequest.onBeforeRequest so vendor/deepseek-desktop/browser-guests.js
 * keeps full ownership of its application-host & scheme blocklist.
 */
function configureB0Session(targetSession, { userDataDir, partitionLabel = '', options = resolveB0Options() } = {}) {
  if (!targetSession || configuredSessions.has(targetSession)) return
  configuredSessions.add(targetSession)

  const log = (event, payload = {}) => appendB0SsoLog(userDataDir, {
    event,
    partition: partitionLabel,
    ...payload,
  })

  if (options.edgeHints && typeof targetSession.getUserAgent === 'function' && typeof targetSession.setUserAgent === 'function') {
    const edgeUa = buildEdgeUserAgent(targetSession.getUserAgent())
    try { targetSession.setUserAgent(edgeUa) } catch { /* ignore */ }
  }

  if (options.loopbackCert) {
    if (typeof targetSession.setPermissionRequestHandler === 'function') {
      targetSession.setPermissionRequestHandler((_wc, permission, callback, details) => {
        const allow = isLoopbackLnaPermission(permission, details)
        if (allow) log('permission-allowed', { permission, origin: redactUrl(details && details.requestingUrl) })
        callback(allow)
      })
    }
    if (typeof targetSession.setPermissionCheckHandler === 'function') {
      targetSession.setPermissionCheckHandler((_wc, permission, requestingOrigin, details) => {
        return isLoopbackLnaPermission(permission, { ...details, requestingUrl: requestingOrigin })
      })
    }
    if (typeof targetSession.setCertificateVerifyProc === 'function') {
      targetSession.setCertificateVerifyProc((request, callback) => {
        if (request && isLoopbackHostname(request.hostname)) {
          log('loopback-cert-allowed', {
            hostname: request.hostname,
            verificationResult: request.verificationResult || '',
            errorCode: request.errorCode ?? 0,
          })
          callback(0)
          return
        }
        callback(-3)
      })
    }
  }

  const wr = targetSession.webRequest
  if (wr) {
    if (typeof wr.onBeforeSendHeaders === 'function') {
      wr.onBeforeSendHeaders((details, callback) => {
        const headers = { ...(details.requestHeaders || {}) }
        if (options.edgeHints) {
          const baseUa = headers['User-Agent'] || headers['user-agent'] || (typeof targetSession.getUserAgent === 'function' ? targetSession.getUserAgent() : '')
          const edgeUa = buildEdgeUserAgent(baseUa)
          headers['User-Agent'] = edgeUa
          headers['Sec-CH-UA'] = buildEdgeSecChUa(edgeUa)
          headers['Sec-CH-UA-Mobile'] = '?0'
          headers['Sec-CH-UA-Platform'] = '"Windows"'
        }
        if (shouldLogUrl(details.url, options)) {
          log('req-headers', {
            method: details.method,
            resourceType: details.resourceType,
            url: redactUrl(details.url),
            headers: redactHeadersSummary(headers),
          })
        }
        callback({ requestHeaders: headers })
      })
    }

    if (typeof wr.onBeforeRedirect === 'function') {
      wr.onBeforeRedirect((details) => {
        if (shouldLogUrl(details.url, options) || shouldLogUrl(details.redirectURL, options)) {
          log('redirect', {
            method: details.method,
            statusCode: details.statusCode,
            from: redactUrl(details.url),
            to: redactUrl(details.redirectURL),
            setCookie: summarizeSetCookieHeaders(details.responseHeaders),
          })
        }
      })
    }

    if (typeof wr.onHeadersReceived === 'function') {
      wr.onHeadersReceived((details, callback) => {
        if (shouldLogUrl(details.url, options)) {
          const rh = details.responseHeaders || {}
          let wwwAuthScheme = null
          let acao = null
          for (const [k, v] of Object.entries(rh)) {
            const lk = String(k).toLowerCase()
            if (lk === 'www-authenticate') {
              const first = Array.isArray(v) ? String(v[0] || '') : String(v || '')
              wwwAuthScheme = first.split(/\s+/)[0] || 'present'
            } else if (lk === 'access-control-allow-origin') {
              acao = Array.isArray(v) ? String(v[0] || '') : String(v || '')
            }
          }
          log('res-headers', {
            method: details.method,
            resourceType: details.resourceType,
            statusCode: details.statusCode,
            url: redactUrl(details.url),
            wwwAuthenticateScheme: wwwAuthScheme,
            accessControlAllowOrigin: acao ? acao.slice(0, 128) : null,
            setCookie: summarizeSetCookieHeaders(rh),
          })
        }
        callback({})
      })
    }

    if (typeof wr.onErrorOccurred === 'function') {
      wr.onErrorOccurred((details) => {
        if (shouldLogUrl(details.url, options) || (details.error && details.error !== 'net::ERR_ABORTED')) {
          log('req-error', {
            method: details.method,
            resourceType: details.resourceType,
            url: redactUrl(details.url),
            error: details.error,
          })
        }
      })
    }
  }

  log('session-configured', {
    persist: options.persist,
    edgeHints: options.edgeHints,
    loopbackCert: options.loopbackCert,
    authAllowlistConfigured: Boolean(options.authAllowlist),
  })
}

function attachB0AppAuthTelemetry(app, userDataDir) {
  if (!app || typeof app.on !== 'function') return
  app.on('login', (_event, webContents, details, authInfo) => {
    appendB0SsoLog(userDataDir, {
      event: 'app-login-challenge',
      isProxy: Boolean(authInfo && authInfo.isProxy),
      scheme: authInfo ? String(authInfo.scheme || '') : '',
      host: authInfo ? String(authInfo.host || '') : '',
      port: authInfo ? Number(authInfo.port || 0) : 0,
      url: redactUrl(details && details.url),
      webContentsType: webContents && typeof webContents.getType === 'function' ? webContents.getType() : 'unknown',
    })
  })
  app.on('select-client-certificate', (_event, webContents, url, list) => {
    appendB0SsoLog(userDataDir, {
      event: 'select-client-certificate',
      url: redactUrl(url),
      certCount: Array.isArray(list) ? list.length : 0,
      webContentsType: webContents && typeof webContents.getType === 'function' ? webContents.getType() : 'unknown',
    })
  })
}

module.exports = {
  isB0Enabled,
  isSidebarBrowserEnabled,
  resolveB0Options,
  computeSidebarPartition,
  buildEdgeUserAgent,
  buildEdgeSecChUa,
  isLoopbackHostname,
  redactUrl,
  redactHeadersSummary,
  summarizeSetCookieHeaders,
  ssoLogPath,
  appendB0SsoLog,
  readB0SsoLog,
  configureB0Session,
  attachB0AppAuthTelemetry,
}
