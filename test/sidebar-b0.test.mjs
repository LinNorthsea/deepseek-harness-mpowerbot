import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')
const require = createRequire(import.meta.url)

const sso = require(path.join(repoRoot, 'sidebar-b0-sso.js'))
const edgeSso = require(path.join(repoRoot, 'sidebar-b0-edge-sso.js'))
const ssoBrokerMod = require(path.join(repoRoot, 'sidebar-b1-sso-broker.js'))
const cdpBridge = require(path.join(repoRoot, 'sidebar-b0-cdp-bridge.js'))
const b0Control = require(path.join(repoRoot, 'sidebar-b0-control.js'))

function loadVendoredPlaywrightCore() {
  const tgz = path.join(repoRoot, 'vendor', 'playwright-core', 'playwright-core-1.65.2.tgz')
  assert.ok(fs.existsSync(tgz), `missing vendored playwright-core: ${tgz}`)
  const extractDir = path.join(os.tmpdir(), 'dsh-b0-test-playwright-core-1.65.2')
  const pkgEntry = path.join(extractDir, 'package', 'index.js')
  if (!fs.existsSync(pkgEntry)) {
    fs.mkdirSync(extractDir, { recursive: true })
    execFileSync('tar', ['-xzf', tgz, '-C', extractDir], { stdio: 'pipe' })
  }
  return require(path.join(extractDir, 'package'))
}

function createMockWebContents({ url = 'https://portal.corp.local/workspace', title = 'Corp Portal' } = {}) {
  const emitter = new EventEmitter()
  const dbg = new EventEmitter()
  let attached = false
  let destroyed = false
  const receivedCommands = []

  dbg.attach = () => { attached = true }
  dbg.detach = () => { attached = false }
  dbg.isAttached = () => attached
  dbg.sendCommand = async (method, params = {}) => {
    receivedCommands.push({ method, params })
    if (method === 'Target.setAutoAttach') {
      // Simulate Electron <webview> rejecting nested Target.setAutoAttach to verify graceful fallback
      throw new Error('Target.setAutoAttach not supported on webview')
    }
    if (method === 'Page.getFrameTree') {
      return {
        frameTree: {
          frame: {
            id: 'frame-main',
            loaderId: 'loader-1',
            url,
            securityOrigin: 'https://portal.corp.local',
            mimeType: 'text/html',
          },
          childFrames: [],
        },
      }
    }
    if (method === 'Runtime.enable') {
      setImmediate(() => {
        dbg.emit('message', {}, 'Runtime.executionContextCreated', {
          context: {
            id: 1,
            origin: 'https://portal.corp.local',
            name: '',
            auxData: { isDefault: true, frameId: 'frame-main', type: 'default' },
          },
        })
      })
      return {}
    }
    if (method === 'Page.getLayoutMetrics') {
      return {
        layoutViewport: { pageX: 0, pageY: 0, clientWidth: 611, clientHeight: 765 },
        visualViewport: { offsetX: 0, offsetY: 0, pageX: 0, pageY: 0, clientWidth: 611, clientHeight: 765, scale: 1, zoom: 1 },
        contentSize: { x: 0, y: 0, width: 611, height: 765 },
        cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 611, clientHeight: 765 },
        cssVisualViewport: { offsetX: 0, offsetY: 0, pageX: 0, pageY: 0, clientWidth: 611, clientHeight: 765, scale: 1, zoom: 1 },
        cssContentSize: { x: 0, y: 0, width: 611, height: 765 },
      }
    }
    if (method === 'Page.addScriptToEvaluateOnNewDocument') {
      return { identifier: '1' }
    }
    if (method === 'Runtime.evaluate') {
      const expr = String(params.expression || '')
      if (expr.includes('40 + 2') || expr.includes('40+2')) {
        return { result: { type: 'number', value: 42 } }
      }
      if (expr.includes('document.title')) {
        return { result: { type: 'string', value: title } }
      }
      if (params.returnByValue) {
        return { result: { type: 'object', value: {} } }
      }
      return { result: { type: 'object', objectId: 'mock-obj-1' } }
    }
    if (method === 'Runtime.callFunctionOn') {
      const blob = JSON.stringify(params || {})
      if (blob.includes('40 + 2') || blob.includes('40+2')) {
        return { result: { type: 'number', value: 42 } }
      }
      return { result: { type: 'string', value: title } }
    }
    return {}
  }

  return Object.assign(emitter, {
    debugger: dbg,
    receivedCommands,
    getURL: () => url,
    setUrlForTest: (nextUrl) => { url = nextUrl },
    getTitle: () => title,
    setTitleForTest: (nextTitle) => { title = nextTitle },
    getUserAgent: () => 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/144.0.0.0 Safari/537.36',
    isDestroyed: () => destroyed,
    destroyForTest: () => { destroyed = true; emitter.emit('destroyed') },
    loadURL: async (next) => { url = next },
  })
}

test('B0 defaults to disabled and resolves options cleanly', () => {
  assert.equal(sso.isB0Enabled({}), false)
  assert.deepEqual(sso.resolveB0Options({}), {
    enabled: false,
    persist: false,
    edgeHints: false,
    loopbackCert: false,
    authAllowlist: '',
    logAllRequests: false,
  })
  const on = sso.resolveB0Options({
    DSH_SIDEBAR_B0: '1',
    DSH_SIDEBAR_B0_PERSIST: '1',
    DSH_SIDEBAR_B0_EDGE_HINTS: 'true',
    DSH_SIDEBAR_B0_LOOPBACK_CERT: '1',
    DSH_SIDEBAR_B0_AUTH_ALLOWLIST: '*.corp.local',
  })
  assert.equal(on.enabled, true)
  assert.equal(on.persist, true)
  assert.equal(on.edgeHints, true)
  assert.equal(on.loopbackCert, true)
  assert.equal(on.authAllowlist, '*.corp.local')
  assert.match(sso.computeSidebarPartition('C:\\work\\proj'), /^persist:dsh-sidebar-b0-[a-f0-9]{24}$/)
})

test('SSO redaction strips queries, cookies, tokens, and never touches onBeforeRequest', () => {
  assert.equal(sso.redactUrl('https://sso.corp.local/oauth/callback?ticket=TOP_SECRET_999#frag'), 'https://sso.corp.local/oauth/callback')

  const headerSum = sso.redactHeadersSummary({
    Cookie: 'SESSIONID=SUPER_SECRET_COOKIE',
    Authorization: 'Bearer SECRET_JWT_TOKEN',
    'Sec-Fetch-Site': 'same-site',
    Origin: 'https://sso.corp.local',
    Referer: 'https://portal.corp.local/home?code=LEAK_ME',
  })
  const serialized = JSON.stringify(headerSum)
  assert.equal(headerSum.hasCookie, true)
  assert.equal(headerSum.hasAuthorization, true)
  assert.equal(headerSum.refererRedacted, 'https://portal.corp.local/home')
  assert.ok(!serialized.includes('SUPER_SECRET_COOKIE'))
  assert.ok(!serialized.includes('SECRET_JWT_TOKEN'))
  assert.ok(!serialized.includes('LEAK_ME'))

  const sc = sso.summarizeSetCookieHeaders({
    'Set-Cookie': ['SSO_SID=VAL_12345; Path=/; HttpOnly; Secure; SameSite=None'],
  })
  assert.equal(sc.count, 1)
  assert.equal(sc.attributes[0].sameSite, 'None')
  assert.equal(sc.attributes[0].httpOnly, true)
  assert.ok(!JSON.stringify(sc).includes('SSO_SID'))
  assert.ok(!JSON.stringify(sc).includes('VAL_12345'))

  // Verify configureB0Session never registers onBeforeRequest (preserves browser-guests.js guard)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-b0-sso-test-'))
  try {
    let onBeforeRequestCalled = false
    let beforeSendCb = null
    let permReqCb = null
    let appliedUa = ''
    const mockSession = {
      getUserAgent: () => 'Mozilla/5.0 Chrome/144.0.0.0 Electron/44.0.0 Safari/537.36',
      setUserAgent: (ua) => { appliedUa = ua },
      setPermissionRequestHandler: (cb) => { permReqCb = cb },
      setPermissionCheckHandler: () => {},
      setCertificateVerifyProc: () => {},
      webRequest: {
        onBeforeRequest: () => { onBeforeRequestCalled = true },
        onBeforeSendHeaders: (cb) => { beforeSendCb = cb },
        onBeforeRedirect: () => {},
        onHeadersReceived: () => {},
        onErrorOccurred: () => {},
      },
    }
    sso.configureB0Session(mockSession, {
      userDataDir: tmpDir,
      partitionLabel: 'test-part',
      options: sso.resolveB0Options({
        DSH_SIDEBAR_B0: '1',
        DSH_SIDEBAR_B0_EDGE_HINTS: '1',
        DSH_SIDEBAR_B0_LOOPBACK_CERT: '1',
      }),
    })
    assert.equal(onBeforeRequestCalled, false, 'configureB0Session MUST NOT touch onBeforeRequest')
    assert.ok(appliedUa.includes('Edg/144.0.0.0') && !appliedUa.includes('Electron/'))

    let mutatedHeaders = null
    beforeSendCb(
      { url: 'https://localhost:18080/getSpesInfo?secret=SHOULD_NOT_LOG', method: 'GET', resourceType: 'xhr', requestHeaders: { Cookie: 'a=SECRET_VAL' } },
      (res) => { mutatedHeaders = res.requestHeaders }
    )
    assert.ok(mutatedHeaders['Sec-CH-UA'].includes('Microsoft Edge'))

    let cameraAllowed = true
    let lnaAllowed = false
    permReqCb({}, 'media', (ok) => { cameraAllowed = ok }, {})
    permReqCb({}, 'local-network-access', (ok) => { lnaAllowed = ok }, { requestingUrl: 'https://sso.corp.local/login' })
    assert.equal(cameraAllowed, false)
    assert.equal(lnaAllowed, true)

    const logText = fs.readFileSync(sso.ssoLogPath(tmpDir), 'utf8')
    assert.ok(logText.includes('https://localhost:18080/getSpesInfo'))
    assert.ok(!logText.includes('SHOULD_NOT_LOG'))
    assert.ok(!logText.includes('SECRET_VAL'))
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('Real playwright-core 1.65.2 connectOverCDP: isolation, pause, takeover (0 leak), handback rotation, and readonly gate', async () => {
  const pw = loadVendoredPlaywrightCore()
  const wc = createMockWebContents({ url: 'https://portal.corp.local/app', title: 'Portal Home' })
  const audits = []
  const bridge = await cdpBridge.createScopedCdpBridge({
    taskId: 'test-pw-1',
    mode: 'foreground',
    access: 'interactive',
    getTarget: () => wc,
    onAudit: (ev) => audits.push(ev),
  })

  try {
    const st1 = bridge.status()
    assert.equal(st1.controlState, 'agent_running')
    assert.ok(st1.cdpEndpointUrl.startsWith('http://127.0.0.1:'))

    // 1. Invalid token must be rejected
    const badRes = await fetch(`http://127.0.0.1:${st1.port}/t/deadbeefdeadbeefdeadbeefdeadbeef/json/version`)
    assert.equal(badRes.status, 401)

    // 2. Real Playwright chromium.connectOverCDP
    const browser = await pw.chromium.connectOverCDP(st1.cdpEndpointUrl, { timeout: 10000 })
    const contexts = browser.contexts()
    assert.equal(contexts.length, 1)
    const pages = contexts[0].pages()
    assert.equal(pages.length, 1)
    const page = pages[0]
    assert.equal(page.url(), 'https://portal.corp.local/app')

    // 3. Scope isolation: creating new tabs/pages must be blocked
    await assert.rejects(
      () => contexts[0].newPage(),
      /B0_SCOPE_VIOLATION/
    )

    // 4. CDP command round-trip works over our RFC 6455 WS server
    const val = await page.evaluate(() => 40 + 2)
    assert.equal(val, 42)

    // 5. Pause blocks mutating commands, resume restores
    bridge.pause('unit_test_pause')
    await assert.rejects(
      () => page.mouse.click(10, 10),
      /B0_CONTROL_PAUSED/
    )
    bridge.resume()
    await page.mouse.click(10, 10) // succeeds after resume

    // 6. Takeover immediately revokes token, closes WS, detaches debugger, 0 leaked actions
    const cmdCountBeforeTakeover = wc.receivedCommands.length
    const afterTakeover = bridge.takeover('user_clicked')
    assert.equal(afterTakeover.controlState, 'user_taken_over')
    assert.equal(afterTakeover.token, null)
    assert.equal(wc.debugger.isAttached(), false)

    await assert.rejects(() => page.evaluate(() => 40 + 2))
    await assert.rejects(() => page.mouse.click(20, 20))
    assert.equal(wc.receivedCommands.length, cmdCountBeforeTakeover, 'zero commands may leak to debugger after takeover')

    // Old endpoint URL must fail with 403
    const oldTokenRes = await fetch(`${st1.cdpEndpointUrl}/json/version`)
    assert.equal(oldTokenRes.status, 403)
    await browser.close().catch(() => {})

    // 7. Handback rotates token, increments generation, reads fresh page state
    wc.setUrlForTest('https://portal.corp.local/after-sso')
    wc.setTitleForTest('Portal Logged In')
    const hb = bridge.handback()
    assert.equal(hb.generation, 2)
    assert.equal(hb.controlState, 'agent_running')
    assert.ok(hb.token && hb.token !== st1.token)
    assert.equal(hb.targetUrl, 'https://portal.corp.local/after-sso')

    const browser2 = await pw.chromium.connectOverCDP(hb.cdpEndpointUrl, { timeout: 10000 })
    assert.equal(browser2.contexts()[0].pages()[0].url(), 'https://portal.corp.local/after-sso')
    await browser2.close()
  } finally {
    await bridge.stop('test_done')
  }

  // 8. Readonly mode blocks Input.dispatchMouseEvent while allowing reads
  const roWc = createMockWebContents({ url: 'https://portal.corp.local/docs', title: 'Docs' })
  const roBridge = await cdpBridge.createScopedCdpBridge({
    taskId: 'test-ro-1',
    mode: 'foreground',
    access: 'readonly',
    getTarget: () => roWc,
  })
  try {
    const bRo = await pw.chromium.connectOverCDP(roBridge.status().cdpEndpointUrl, { timeout: 10000 })
    const pRo = bRo.contexts()[0].pages()[0]
    assert.equal(await pRo.evaluate(() => 40 + 2), 42)
    await assert.rejects(
      () => pRo.mouse.click(5, 5),
      /B0_READONLY_BLOCKED/
    )
    await bRo.close()
  } finally {
    await roBridge.stop('test_done')
  }
})

test('Control plane HTTP lifecycle, auth enforcement, and clean disposal', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-b0-ctrl-test-'))
  const pushedUi = []
  const fakeMainWindow = {
    isDestroyed: () => false,
    webContents: {
      isDestroyed: () => false,
      send: (ch, data) => pushedUi.push({ ch, data }),
    },
  }
  const ctrl = await b0Control.createSidebarB0Control({
    userDataDir: tmpDir,
    getMainWindow: () => fakeMainWindow,
    options: sso.resolveB0Options({ DSH_SIDEBAR_B0: '1' }),
  })

  try {
    assert.ok(fs.existsSync(ctrl.controlFile))
    const unauth = await fetch(`http://127.0.0.1:${ctrl.port}/b0/status`)
    assert.equal(unauth.status, 401)

    const wc = createMockWebContents()
    const release = ctrl.registerGuest('lease-abc', wc, { partition: 'persist:dsh-sidebar-b0-test' })

    const stRes = await fetch(`http://127.0.0.1:${ctrl.port}/b0/status`, {
      headers: { Authorization: `Bearer ${ctrl.token}` },
    })
    assert.equal(stRes.status, 200)
    const stJson = await stRes.json()
    assert.equal(stJson.guests.length, 1)

    const createRes = await fetch(`http://127.0.0.1:${ctrl.port}/b0/task/create`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ctrl.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'foreground', access: 'interactive' }),
    })
    assert.equal(createRes.status, 200)
    const { task } = await createRes.json()
    assert.ok(task.taskId)
    assert.ok(pushedUi.some(p => p.ch === 'b0-sidebar:state' && p.data && p.data.taskId === task.taskId))

    const stopRes = await fetch(`http://127.0.0.1:${ctrl.port}/b0/task/stop`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ctrl.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ taskId: task.taskId }),
    })
    assert.equal(stopRes.status, 200)
    release()
  } finally {
    await ctrl.dispose()
    assert.equal(fs.existsSync(ctrl.controlFile), false, 'control file must be removed on dispose')
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('Plan 1 cookie converter & host anonymizer preserve security invariants and zero secret leakage', () => {
  const domainCookie = edgeSso.convertPlaywrightCookieToElectron({
    name: 'SSO_TGC',
    value: 'SECRET_TGC_VALUE',
    domain: '.corp.internal',
    path: '/',
    secure: true,
    httpOnly: true,
    sameSite: 'None',
    expires: -1,
  })
  assert.equal(domainCookie.url, 'https://corp.internal/')
  assert.equal(domainCookie.domain, '.corp.internal')
  assert.equal(domainCookie.sameSite, 'no_restriction')
  assert.equal(domainCookie.secure, true)
  assert.equal(domainCookie.httpOnly, true)
  assert.equal('expirationDate' in domainCookie, false, 'session cookie must stay in-memory without expirationDate')

  const hostOnly = edgeSso.convertPlaywrightCookieToElectron({
    name: '__Host-session',
    value: 'SECRET_HOST',
    domain: 'portal.corp.internal',
    path: '/sub',
    secure: false,
    httpOnly: true,
    sameSite: 'Lax',
    expires: 1900000000.9,
  })
  assert.equal('domain' in hostOnly, false, '__Host- cookie must omit domain')
  assert.equal(hostOnly.path, '/')
  assert.equal(hostOnly.secure, true)
  assert.equal(hostOnly.sameSite, 'lax')
  assert.equal(hostOnly.expirationDate, 1900000000)

  const anon = edgeSso.createHostAnonymizer()
  const u1 = anon.anonymizeUrl('https://portal.secret-corp.com/next/indexa.html?ticket=XYZ')
  const u2 = anon.anonymizeUrl('https://login.secret-corp.com/sso/login?next=1')
  const u3 = anon.anonymizeUrl('https://portal.secret-corp.com/home')
  const uLocal = anon.anonymizeUrl('https://localhost:18080/getSpesInfo?k=1')
  assert.equal(u1, 'https://<HOST_1>/next/indexa.html')
  assert.equal(u2, 'https://<HOST_2>/sso/login')
  assert.equal(u3, 'https://<HOST_1>/home')
  assert.equal(uLocal, 'https://localhost:18080/getSpesInfo')
  assert.ok(!u1.includes('secret-corp'))
  assert.ok(!u1.includes('XYZ'))
})

test('Control plane in-memory cookie injection, summary, clear, and zero secret logging', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-b0-inject-test-'))
  const storeByPart = new Map()
  const fakeSessionApi = {
    fromPartition(partition) {
      if (!storeByPart.has(partition)) storeByPart.set(partition, [])
      const list = storeByPart.get(partition)
      return {
        cookies: {
          async set(details) {
            list.push({
              ...details,
              domain: details.domain || new URL(details.url).hostname,
              session: !details.expirationDate,
            })
          },
          async get() { return [...list] },
          async remove(_url, name) {
            const idx = list.findIndex(c => c.name === name)
            if (idx >= 0) list.splice(idx, 1)
          },
        },
      }
    },
  }

  const ctrl = await b0Control.createSidebarB0Control({
    userDataDir: tmpDir,
    getMainWindow: () => null,
    session: fakeSessionApi,
    options: sso.resolveB0Options({ DSH_SIDEBAR_B0: '1' }),
  })

  try {
    const injectRes = await fetch(`http://127.0.0.1:${ctrl.port}/b0/session/inject-cookies`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ctrl.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspace: 'C:\\work\\alpha',
        clearExisting: true,
        cookies: [
          { name: 'SSO_SECRET_NAME', value: 'TOP_SECRET_COOKIE_VAL', domain: '.corp.internal', path: '/', secure: true, httpOnly: true, sameSite: 'None', expires: -1 },
          { name: 'PREF_COOKIE', value: 'PREF_VAL', domain: 'portal.corp.internal', path: '/', secure: true, httpOnly: false, sameSite: 'Lax', expires: 1900000000 },
        ],
      }),
    })
    assert.equal(injectRes.status, 200)
    const injectJson = await injectRes.json()
    assert.equal(injectJson.injectedCount, 2)
    assert.equal(injectJson.failedCount, 0)
    assert.equal(injectJson.totalCookiesAfter, 2)
    assert.equal(injectJson.sessionCookieCount, 1)
    assert.ok(!JSON.stringify(injectJson).includes('SSO_SECRET_NAME'))
    assert.ok(!JSON.stringify(injectJson).includes('TOP_SECRET_COOKIE_VAL'))

    const logText = fs.readFileSync(sso.ssoLogPath(tmpDir), 'utf8')
    assert.ok(logText.includes('session-cookies-injected'))
    assert.ok(!logText.includes('SSO_SECRET_NAME'))
    assert.ok(!logText.includes('TOP_SECRET_COOKIE_VAL'))

    const sumRes = await fetch(`http://127.0.0.1:${ctrl.port}/b0/session/cookies-summary?workspace=${encodeURIComponent('C:\\work\\alpha')}`, {
      headers: { Authorization: `Bearer ${ctrl.token}` },
    })
    const sumJson = await sumRes.json()
    assert.equal(sumJson.totalCount, 2)
    assert.equal(sumJson.httpOnlyCount, 1)

    const clearRes = await fetch(`http://127.0.0.1:${ctrl.port}/b0/session/clear-cookies`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ctrl.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspace: 'C:\\work\\alpha' }),
    })
    const clearJson = await clearRes.json()
    assert.equal(clearJson.removedCount, 2)
  } finally {
    await ctrl.dispose()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('B1 EdgeSsoBroker: single-flight lock, cooldown, RAM hydration before Ctrl+T (B05-1), and per-domain zoom', async () => {
  assert.equal(sso.isSidebarBrowserEnabled({}), true)
  assert.equal(sso.isSidebarBrowserEnabled({ DSH_SIDEBAR_BROWSER_DISABLED: '1' }), false)
  assert.equal(sso.isSidebarBrowserEnabled({ DSH_SIDEBAR_B0: '0' }), false)
  assert.equal(sso.resolveB0Options({}, { defaultEnabled: true }).enabled, true)
  assert.equal(sso.resolveB0Options({}, { defaultEnabled: true }).persist, true)

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-b1-broker-test-'))
  const storeByPart = new Map()
  const fakeSessionApi = {
    fromPartition(partition) {
      if (!storeByPart.has(partition)) storeByPart.set(partition, [])
      const list = storeByPart.get(partition)
      return {
        cookies: {
          async set(details) {
            list.push({ ...details, domain: details.domain || new URL(details.url).hostname, session: !details.expirationDate })
          },
          async get() { return [...list] },
          async remove() {},
        },
      }
    },
  }

  let acquireCalls = 0
  let shouldFail = false
  const broker = ssoBrokerMod.createEdgeSsoBroker({
    userDataDir: tmpDir,
    session: fakeSessionApi,
    cooldownMs: 60_000,
    acquireFn: async () => {
      acquireCalls += 1
      await new Promise(r => setTimeout(r, 30))
      if (shouldFail) return { ok: false, mode: 'headless', durationMs: 30, error: 'MFA_REQUIRED', cookies: [] }
      return {
        ok: true,
        mode: 'headless',
        durationMs: 30,
        cookies: [
          { name: 'SSO_MEM', value: 'MEM_SECRET_VAL', domain: '.corp.internal', path: '/', secure: true, httpOnly: true, sameSite: 'None', expires: -1 },
        ],
      }
    },
  })

  try {
    // 1. Single-flight lock: 3 concurrent calls only invoke acquireFn once
    const [r1, r2, r3] = await Promise.all([
      broker.ensureAuthenticated('https://portal.corp.internal/app', { trigger: 'startup' }),
      broker.ensureAuthenticated('https://portal.corp.internal/app', { trigger: 'startup' }),
      broker.ensureAuthenticated('https://portal.corp.internal/app', { trigger: 'startup' }),
    ])
    assert.equal(acquireCalls, 1, 'single-flight must deduplicate concurrent Edge runs')
    assert.equal(r1.ok, true)
    assert.equal(r2.ok, true)
    assert.equal(r3.ok, true)
    assert.equal(broker.status().state, 'ready')

    // 2. B05-1 + P0 #05 FIX: same prewarmed partition hydrates instantly from RAM cookies,
    // while a brand-new unrelated workspace partition stays strictly isolated (and cookies NEVER persist to config JSON)
    const defaultPart = sso.computeSidebarPartition('default')
    const hydSame = await broker.hydratePartition(fakeSessionApi.fromPartition(defaultPart), defaultPart)
    assert.equal(hydSame.hydrated, true)
    assert.equal(hydSame.injectedCount, 1)
    const brandNewPart = broker.rememberWorkspace('C:\\work\\brand-new-ws')
    const hydOther = await broker.hydratePartition(fakeSessionApi.fromPartition(brandNewPart), brandNewPart)
    assert.equal(hydOther.hydrated, false, 'brand-new unrelated workspace must not silently inherit another partition cache')
    const cfgRaw = fs.readFileSync(path.join(tmpDir, ssoBrokerMod.CONFIG_FILENAME), 'utf8')
    assert.ok(!cfgRaw.includes('MEM_SECRET_VAL'), 'RAM cookies must NEVER be persisted to config file')

    // 3. Cooldown & consecutive failures -> needs_manual_login
    shouldFail = true
    const f1 = await broker.ensureAuthenticated('https://other.corp.internal/app', { trigger: 'redirect' })
    assert.equal(f1.ok, false)
    assert.equal(broker.status().state, 'cooldown')
    const skipped = await broker.ensureAuthenticated('https://other.corp.internal/app', { trigger: 'redirect' })
    assert.equal(skipped.skipped, true)
    assert.equal(skipped.reason, 'COOLDOWN_ACTIVE')
    // Forced manual retry bypasses cooldown; 2nd failure marks needs_manual_login
    const f2 = await broker.ensureAuthenticated('https://other.corp.internal/app', { trigger: 'manual', force: true })
    assert.equal(f2.ok, false)
    assert.equal(broker.status().state, 'needs_manual_login')

    // 4. Per-domain adaptive zoom & login redirect detection
    assert.equal(broker.resolveZoomForUrl('https://portal.corp.internal/home'), 0.8)
    broker.rememberZoomForUrl('https://portal.corp.internal/home', 0.72)
    assert.equal(broker.resolveZoomForUrl('https://portal.corp.internal/other'), 0.72)
    assert.equal(broker.resolveZoomForUrl('https://another.corp.internal/page'), 0.8)
    assert.equal(broker.isLikelyLoginRedirect('https://portal.corp.internal/home', 'https://sso.corp.internal/login'), true)
    assert.equal(broker.isLikelyLoginRedirect('https://sso.corp.internal/login', 'https://sso.corp.internal/login?retry=1'), false)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('B05-3 FIX: CDP Page.captureScreenshot and /b0/task/screenshot fall back to native webContents.capturePage() cleanly', async () => {
  const wc = createMockWebContents({ url: 'https://portal.corp.local/app', title: 'Portal' })
  const origSend = wc.debugger.sendCommand
  let cdpScreenshotAttempted = false
  wc.debugger.sendCommand = async (method, params) => {
    if (method === 'Page.captureScreenshot') {
      cdpScreenshotAttempted = true
      throw new Error('Font loading hang simulated')
    }
    return origSend(method, params)
  }
  const fakePng = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
  wc.capturePage = async () => ({ toPNG: () => fakePng })

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-b1-shot-test-'))
  const ctrl = await b0Control.createSidebarB0Control({
    userDataDir: tmpDir,
    getMainWindow: () => null,
    options: sso.resolveB0Options({}, { defaultEnabled: true }),
  })
  try {
    const release = ctrl.registerGuest('lease-shot', wc, { partition: 'persist:dsh-sidebar-b0-shot' })
    const createRes = await fetch(`http://127.0.0.1:${ctrl.port}/b0/task/create`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ctrl.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'foreground', access: 'interactive' }),
    })
    const { task } = await createRes.json()

    // 1. Direct native capture endpoint (/b0/task/screenshot)
    const shotApiRes = await fetch(`http://127.0.0.1:${ctrl.port}/b0/task/screenshot`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ctrl.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ taskId: task.taskId, includeBase64: true }),
    })
    assert.equal(shotApiRes.status, 200)
    const shotApiJson = await shotApiRes.json()
    assert.equal(shotApiJson.method, 'native_capturePage')
    assert.equal(shotApiJson.bytes, fakePng.length)
    assert.equal(shotApiJson.dataBase64, fakePng.toString('base64'))

    // 2. CDP bridge Page.captureScreenshot auto-fallback to wc.capturePage()
    const ws = new WebSocket(task.cdpWsUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', reject, { once: true })
    })
    const waitReply = (expectedId) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timeout waiting for CDP id=${expectedId}`)), 5000)
      const onMsg = (ev) => {
        const data = JSON.parse(String(ev.data))
        if (data.id === expectedId) {
          clearTimeout(timer)
          ws.removeEventListener('message', onMsg)
          resolve(data)
        }
      }
      ws.addEventListener('message', onMsg)
    })
    ws.send(JSON.stringify({ id: 1, method: 'Target.setAutoAttach', params: { autoAttach: true, waitForDebuggerOnStart: false, flatten: true } }))
    await waitReply(1)
    ws.send(JSON.stringify({ id: 2, sessionId: `b0-page-${task.taskId}`, method: 'Page.captureScreenshot', params: { format: 'png' } }))
    const cdpReply = await waitReply(2)
    assert.equal(cdpScreenshotAttempted, true)
    assert.equal(cdpReply.result.data, fakePng.toString('base64'))
    ws.close()
    release()
  } finally {
    await ctrl.dispose()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('P0 #05: EdgeSsoBroker enforces strict A/B partition isolation, rejects all-failed injection, and clears cache on clear-cookies', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-b1-p05-'))
  const storeByPart = new Map()
  let rejectAllWrites = false
  const fakeSessionApi = {
    fromPartition(partition) {
      if (!storeByPart.has(partition)) storeByPart.set(partition, [])
      const list = storeByPart.get(partition)
      return {
        cookies: {
          async set(details) {
            if (rejectAllWrites) throw new Error('COOKIE_WRITE_DENIED')
            list.push({ ...details })
          },
          async get() { return [...list] },
          async remove(_u, name) {
            const idx = list.findIndex(c => c.name === name)
            if (idx >= 0) list.splice(idx, 1)
          },
        },
      }
    },
  }
  const partA = sso.computeSidebarPartition('ws-alpha')
  const partB = sso.computeSidebarPartition('ws-beta')
  const broker = ssoBrokerMod.createEdgeSsoBroker({
    userDataDir: tmpDir,
    session: fakeSessionApi,
    acquireFn: async () => ({
      ok: true,
      mode: 'headless',
      durationMs: 120,
      cookies: [{ name: 'TGC', value: 'VAL_A', domain: 'portal.corp.local', path: '/', secure: true, httpOnly: true, expires: -1 }],
    }),
  })
  broker.rememberWorkspace('ws-alpha')
  broker.rememberWorkspace('ws-beta')
  try {
    // 1. Refresh targeting A MUST NOT write into B
    const resA = await broker.ensureAuthenticated('https://portal.corp.local/home', { partition: partA, force: true })
    assert.equal(resA.ok, true)
    assert.equal(storeByPart.get(partA)?.length, 1)
    assert.equal(storeByPart.has(partB), false, 'Partition B must remain completely untouched')

    // 2. Hydrating B must NOT read A's RAM cookies
    const hydB = await broker.hydratePartition(fakeSessionApi.fromPartition(partB), partB)
    assert.equal(hydB.hydrated, false)
    assert.equal(storeByPart.get(partB)?.length, 0)

    // 3. Clearing A clears A's RAM cache so re-hydration yields 0
    broker.clearInMemoryCookies(partA)
    const hydAAfterClear = await broker.hydratePartition(fakeSessionApi.fromPartition(partA), partA)
    assert.equal(hydAAfterClear.hydrated, false)

    // 4. All cookie writes rejected MUST return ok=false and state='error' (never 'ready')
    rejectAllWrites = true
    const failRes = await broker.ensureAuthenticated('https://portal.corp.local/home', { partition: partA, force: true })
    assert.equal(failRes.ok, false)
    assert.equal(failRes.error, 'COOKIE_INJECTION_FAILED')
    assert.equal(broker.status().state, 'error')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('P0 #06: Takeover/pause blocks native screenshot & navigate, rejects expired/ambiguous leases, and surfaces navigation errors', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-b1-p06-'))
  const wc1 = createMockWebContents({ url: 'https://portal.corp.local/a', title: 'Tab A' })
  const wc2 = createMockWebContents({ url: 'https://portal.corp.local/b', title: 'Tab B' })
  const fakePng = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
  wc1.capturePage = async () => ({ toPNG: () => fakePng })
  let failNav = false
  wc1.loadURL = async (nextUrl) => {
    if (failNav) throw new Error('ERR_NAME_NOT_RESOLVED')
    wc1.setUrlForTest(nextUrl)
  }

  const ctrl = await b0Control.createSidebarB0Control({
    userDataDir: tmpDir,
    getMainWindow: () => null,
    options: sso.resolveB0Options({}, { defaultEnabled: true }),
  })
  const headers = { Authorization: `Bearer ${ctrl.token}`, 'Content-Type': 'application/json' }
  try {
    const rel1 = ctrl.registerGuest('lease-tab-1', wc1, { partition: 'persist:p1' })
    const rel2 = ctrl.registerGuest('lease-tab-2', wc2, { partition: 'persist:p2' })

    // Create task on lease-tab-1
    const { task } = await (await fetch(`http://127.0.0.1:${ctrl.port}/b0/task/create`, {
      method: 'POST', headers, body: JSON.stringify({ mode: 'foreground', access: 'interactive', lease: 'lease-tab-1' }),
    })).json()

    // Ambiguous navigate without lease in multi-tab mode -> 409; expired lease -> 409
    const ambig = await fetch(`http://127.0.0.1:${ctrl.port}/b0/guest/navigate`, {
      method: 'POST', headers, body: JSON.stringify({ url: 'https://portal.corp.local/x' }),
    })
    assert.equal(ambig.status, 409)
    const expired = await fetch(`http://127.0.0.1:${ctrl.port}/b0/guest/navigate`, {
      method: 'POST', headers, body: JSON.stringify({ lease: 'expired-lease', url: 'https://portal.corp.local/x' }),
    })
    assert.equal(expired.status, 409)

    // Takeover -> BOTH native /b0/task/screenshot AND /b0/guest/navigate MUST return 403!
    await fetch(`http://127.0.0.1:${ctrl.port}/b0/task/takeover`, {
      method: 'POST', headers, body: JSON.stringify({ taskId: task.taskId }),
    })
    const shotBlocked = await fetch(`http://127.0.0.1:${ctrl.port}/b0/task/screenshot`, {
      method: 'POST', headers, body: JSON.stringify({ taskId: task.taskId }),
    })
    assert.equal(shotBlocked.status, 403)
    const navBlocked = await fetch(`http://127.0.0.1:${ctrl.port}/b0/guest/navigate`, {
      method: 'POST', headers, body: JSON.stringify({ lease: 'lease-tab-1', url: 'https://portal.corp.local/hack' }),
    })
    assert.equal(navBlocked.status, 403)

    // Handback -> screenshot & navigate work again; navigation failure returns 502!
    await fetch(`http://127.0.0.1:${ctrl.port}/b0/task/handback`, {
      method: 'POST', headers, body: JSON.stringify({ taskId: task.taskId }),
    })
    const shotOk = await fetch(`http://127.0.0.1:${ctrl.port}/b0/task/screenshot`, {
      method: 'POST', headers, body: JSON.stringify({ taskId: task.taskId }),
    })
    assert.equal(shotOk.status, 200)
    failNav = true
    const navFail = await fetch(`http://127.0.0.1:${ctrl.port}/b0/guest/navigate`, {
      method: 'POST', headers, body: JSON.stringify({ lease: 'lease-tab-1', url: 'https://portal.corp.local/broken' }),
    })
    assert.equal(navFail.status, 502)

    rel1()
    rel2()
  } finally {
    await ctrl.dispose()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('package.json build.files includes all B0/B1 prototype modules', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))
  for (const f of ['sidebar-b0-sso.js', 'sidebar-b0-edge-sso.js', 'sidebar-b1-sso-broker.js', 'sidebar-b0-cdp-bridge.js', 'sidebar-b0-control.js']) {
    assert.ok(pkg.build.files.includes(f), `package.json build.files missing ${f}`)
  }
})
