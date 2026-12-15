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

test('package.json build.files includes all B0 prototype modules', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))
  for (const f of ['sidebar-b0-sso.js', 'sidebar-b0-edge-sso.js', 'sidebar-b0-cdp-bridge.js', 'sidebar-b0-control.js']) {
    assert.ok(pkg.build.files.includes(f), `package.json build.files missing ${f}`)
  }
})
