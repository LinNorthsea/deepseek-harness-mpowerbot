'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { redactUrl } = require('./sidebar-b0-sso.js')

const LOGIN_HINTS_RE = /(登录|sign\s*in|log\s*in|统一认证|单点登录|扫码登录|账号登录)/i
const LOGIN_PATH_RE = /\/(login|signin|sso|oauth|auth|cas)\b/i

function findSystemEdgeExecutable() {
  const candidates = []
  if (process.env.DSH_EDGE_EXE) candidates.push(process.env.DSH_EDGE_EXE)
  if (process.platform === 'win32') {
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
    const pf = process.env.ProgramFiles || 'C:\\Program Files'
    const localAppData = process.env.LOCALAPPDATA || ''
    candidates.push(
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    )
    if (localAppData) {
      candidates.push(path.join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
    }
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge')
  } else {
    candidates.push('/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable')
  }
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c
  }
  return ''
}

function mapSameSiteToElectron(sameSite) {
  const s = String(sameSite || '').toLowerCase()
  if (s === 'strict') return 'strict'
  if (s === 'lax') return 'lax'
  if (s === 'none' || s === 'no_restriction') return 'no_restriction'
  return 'unspecified'
}

/**
 * Convert a Playwright/CDP cookie object into an Electron `session.cookies.set()` payload.
 * Preserves host-only vs domain cookies, `__Host-`/`__Secure-` invariants, and session-only semantics.
 */
function convertPlaywrightCookieToElectron(cookie) {
  if (!cookie || typeof cookie !== 'object') return null
  const name = String(cookie.name || '')
  const rawDomain = String(cookie.domain || '').trim()
  if (!name || !rawDomain) return null

  const isDomainCookie = rawDomain.startsWith('.')
  const cleanHost = rawDomain.replace(/^\.+/, '')
  if (!cleanHost) return null

  const cookiePath = String(cookie.path || '/') || '/'
  const sameSite = mapSameSiteToElectron(cookie.sameSite)
  const mustBeSecure = Boolean(cookie.secure) || sameSite === 'no_restriction' || name.startsWith('__Secure-') || name.startsWith('__Host-')
  const scheme = mustBeSecure ? 'https' : 'http'
  const url = `${scheme}://${cleanHost}${cookiePath.startsWith('/') ? cookiePath : '/' + cookiePath}`

  const details = {
    url,
    name,
    value: String(cookie.value ?? ''),
    path: name.startsWith('__Host-') ? '/' : cookiePath,
    secure: mustBeSecure,
    httpOnly: Boolean(cookie.httpOnly),
    sameSite,
  }

  // Host-only cookies and __Host- cookies MUST omit `domain` in Electron cookies.set()
  if (isDomainCookie && !name.startsWith('__Host-')) {
    details.domain = rawDomain
  }

  // Keep session cookies strictly in-memory (omit expirationDate when expires <= 0)
  const exp = Number(cookie.expires)
  if (Number.isFinite(exp) && exp > 0) {
    details.expirationDate = Math.floor(exp)
  }

  return details
}

function isLoginPageState({ url = '', title = '', hasPasswordInput = false } = {}) {
  if (hasPasswordInput) return true
  const redacted = redactUrl(url)
  if (LOGIN_HINTS_RE.test(String(title || ''))) return true
  if (LOGIN_PATH_RE.test(redacted)) return true
  return false
}

function createHostAnonymizer() {
  const hostMap = new Map()
  let seq = 0

  function anonymizeHost(hostname) {
    const h = String(hostname || '').toLowerCase()
    if (!h) return ''
    if (h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]') return h
    if (!hostMap.has(h)) {
      seq += 1
      hostMap.set(h, `<HOST_${seq}>`)
    }
    return hostMap.get(h)
  }

  function anonymizeUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return ''
    try {
      const u = new URL(rawUrl)
      if (u.protocol === 'about:' || u.protocol === 'data:' || u.protocol === 'blob:') {
        return `${u.protocol}//[redacted]`
      }
      const hostTag = anonymizeHost(u.hostname)
      const portPart = u.port ? `:${u.port}` : ''
      return `${u.protocol}//${hostTag}${portPart}${u.pathname}`
    } catch {
      return '[invalid-url]'
    }
  }

  return {
    anonymizeHost,
    anonymizeUrl,
    hostCount: () => seq,
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * Plan 1 core worker: launch a clean, temporary system `msedge.exe` instance
 * (`headless` via `--headless=new` or `offscreen` fallback), complete enterprise
 * Auto-SSO against `targetUrl`, harvest in-memory cookies via CDP/Playwright,
 * and tear down the temporary profile immediately.
 */
async function acquireSsoCookiesViaEdge({
  playwright,
  targetUrl,
  mode = 'headless', // 'headless' | 'offscreen'
  edgeExecutablePath = '',
  timeoutMs = 45_000,
  settleMs = 3_000,
  anonymizer = createHostAnonymizer(),
}) {
  if (!playwright || !playwright.chromium) {
    throw new Error('acquireSsoCookiesViaEdge requires playwright-core')
  }
  const edgeExe = edgeExecutablePath || findSystemEdgeExecutable()
  if (!edgeExe) {
    return {
      ok: false,
      mode,
      error: 'EDGE_NOT_FOUND',
      cookies: [],
      cookieCount: 0,
    }
  }

  const targetOriginHost = (() => {
    try { return new URL(targetUrl).hostname.toLowerCase() } catch { return '' }
  })()

  const tmpProfileDir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-b0-edge-sso-${mode}-`))
  const startedAt = Date.now()
  let context = null

  try {
    const launchArgs = [
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-default-apps',
      '--disable-sync',
      '--disable-background-networking',
    ]
    const isHeadless = mode === 'headless'
    if (isHeadless) {
      launchArgs.push('--headless=new')
    } else {
      launchArgs.push('--window-position=-32000,-32000', '--window-size=1280,800', '--start-minimized')
    }

    context = await playwright.chromium.launchPersistentContext(tmpProfileDir, {
      executablePath: edgeExe,
      headless: isHeadless,
      args: launchArgs,
      viewport: { width: 1280, height: 800 },
      ignoreHTTPSErrors: false,
    })

    const page = context.pages()[0] || await context.newPage()
    const navTrace = []
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) {
        navTrace.push({
          elapsedMs: Date.now() - startedAt,
          url: anonymizer.anonymizeUrl(frame.url()),
        })
      }
    })

    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: Math.min(25_000, timeoutMs) }).catch(() => {})

    const deadline = startedAt + timeoutMs
    let stableBusinessSince = 0
    let lastState = {
      url: '',
      title: '',
      hasPasswordInput: false,
      bodyTextLength: 0,
      localStorageKeyCount: 0,
      sessionStorageKeyCount: 0,
    }

    while (Date.now() < deadline) {
      try {
        const curUrl = page.url() || ''
        const curTitle = await page.title().catch(() => '')
        const dom = await page.evaluate(() => ({
          hasPasswordInput: Boolean(document.querySelector('input[type="password"]')),
          bodyTextLength: (document.body && document.body.innerText) ? document.body.innerText.trim().length : 0,
          localStorageKeyCount: (() => { try { return window.localStorage ? window.localStorage.length : 0 } catch { return 0 } })(),
          sessionStorageKeyCount: (() => { try { return window.sessionStorage ? window.sessionStorage.length : 0 } catch { return 0 } })(),
          readyState: document.readyState,
        })).catch(() => null)

        if (dom) {
          lastState = {
            url: curUrl,
            title: curTitle,
            hasPasswordInput: dom.hasPasswordInput,
            bodyTextLength: dom.bodyTextLength,
            localStorageKeyCount: dom.localStorageKeyCount,
            sessionStorageKeyCount: dom.sessionStorageKeyCount,
          }
          let onTargetHost = false
          try {
            onTargetHost = Boolean(targetOriginHost && new URL(curUrl).hostname.toLowerCase() === targetOriginHost)
          } catch { /* ignore */ }
          const looksLikeLogin = isLoginPageState({
            url: curUrl,
            title: curTitle,
            hasPasswordInput: dom.hasPasswordInput,
          })
          if (!looksLikeLogin && (onTargetHost || dom.bodyTextLength > 80) && dom.readyState === 'complete') {
            if (!stableBusinessSince) stableBusinessSince = Date.now()
            if (Date.now() - stableBusinessSince >= settleMs) break
          } else {
            stableBusinessSince = 0
          }
        }
      } catch {
        stableBusinessSince = 0
      }
      await sleep(750)
    }

    // Read ALL cookies in memory (including HttpOnly + Secure across SSO + portal domains)
    let cookies = []
    try {
      const cdp = await context.newCDPSession(page)
      const res = await cdp.send('Network.getAllCookies')
      if (res && Array.isArray(res.cookies)) {
        cookies = res.cookies
      }
    } catch {
      cookies = await context.cookies()
    }

    const landedOnBusinessPage = !isLoginPageState({
      url: lastState.url,
      title: lastState.title,
      hasPasswordInput: lastState.hasPasswordInput,
    }) && lastState.bodyTextLength > 0

    const sessionCookieCount = cookies.filter(c => !c.expires || Number(c.expires) <= 0).length
    const persistentCookieCount = cookies.length - sessionCookieCount

    return {
      ok: landedOnBusinessPage,
      mode,
      edgeExecutableName: path.basename(edgeExe),
      durationMs: Date.now() - startedAt,
      landedOnBusinessPage,
      finalUrlAnonymized: anonymizer.anonymizeUrl(lastState.url),
      title: String(lastState.title || '').slice(0, 120),
      hasPasswordInput: lastState.hasPasswordInput,
      bodyTextLength: lastState.bodyTextLength,
      localStorageKeyCount: lastState.localStorageKeyCount,
      sessionStorageKeyCount: lastState.sessionStorageKeyCount,
      cookieCount: cookies.length,
      sessionCookieCount,
      persistentCookieCount,
      navTrace: navTrace.slice(-20),
      cookies,
    }
  } catch (err) {
    return {
      ok: false,
      mode,
      durationMs: Date.now() - startedAt,
      error: String((err && err.message) || err),
      cookies: [],
      cookieCount: 0,
    }
  } finally {
    if (context) {
      await context.close().catch(() => {})
    }
    try { fs.rmSync(tmpProfileDir, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

module.exports = {
  findSystemEdgeExecutable,
  mapSameSiteToElectron,
  convertPlaywrightCookieToElectron,
  isLoginPageState,
  createHostAnonymizer,
  acquireSsoCookiesViaEdge,
}
