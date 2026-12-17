import assert from 'node:assert/strict'
import { execSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import vm from 'node:vm'
import { openStateStore } from '../plugins/dsh-plugin-dingpan-models/src/state-store.js'
import { createRenewalScheduler } from '../plugins/dsh-plugin-dingpan-models/src/scheduler.js'
import { redactSecret, syncAppliedCredentials } from '../plugins/dsh-plugin-dingpan-models/src/sync-engine.js'
import { apply as applyHost, createDingpanService } from '../plugins/dsh-plugin-dingpan-models/src/host.js'
import { getCordisService, syncMpowerBotEmbedding } from '../plugins/dsh-plugin-dingpan-models/adapters/dsh-model-writer.mjs'
import { loadSessionCookies, saveSessionCookies } from '../plugins/dsh-plugin-dingpan-models/src/cookie-store.js'
import { applyAndFetchCredentials as mockDriver } from '../plugins/dsh-plugin-dingpan-models/adapters/portal-driver.mock.mjs'

const MODELS = JSON.parse(
  readFileSync(new URL('../plugins/dsh-plugin-dingpan-models/config/models.json', import.meta.url), 'utf8'),
).models

function textOf(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  if (!node || typeof node !== 'object') return ''
  if (typeof node.type === 'function') return textOf(node.type({ ...node.props, children: node.children }))
  return node.children ? textOf(node.children) : ''
}

test('Dingpan state-store resets ready lights when calendar date rolls over and never persists secrets', t => {
  const dir = mkdtempSync(join(tmpdir(), 'dp-state-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  let currentTime = new Date('2026-12-07T10:00:00+08:00')
  const store = openStateStore(dir, MODELS, { nowFn: () => currentTime })
  store.save({
    policy: { mode: 'hybrid', dailyTime: '00:01', unlockDelaySeconds: 30 },
    lastAppliedDate: '2026-12-07',
    lastAppliedAt: currentTime.toISOString(),
    expiresAt: '2026-12-07T23:59:59+08:00',
    sharedApiKey: 'sk-must-never-be-saved',
    modelStates: {
      llm: { status: 'ready', error: null },
      vl: { status: 'ready', error: null },
      embedding: { status: 'ready', error: null },
    },
  })

  const rawText = readFileSync(store.statePath, 'utf8')
  assert.doesNotMatch(rawText, /sk-must-never-be-saved/, 'state.json must NEVER contain plaintext API key')
  assert.equal(store.readEffective().modelStates.llm.status, 'ready')

  // Next day -> green lights automatically reset to idle
  currentTime = new Date('2026-12-08T00:00:05+08:00')
  const eff = store.readEffective()
  assert.equal(eff.isFreshToday, false)
  assert.equal(eff.modelStates.llm.status, 'idle')
  assert.equal(eff.modelStates.vl.status, 'idle')
  assert.equal(eff.modelStates.embedding.status, 'idle')
})

test('Dingpan sync-engine performs idempotent diff, redacts secrets, and writes DPAPI embedding credential to mPowerBot dataRoot', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dp-sync-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dshHome = join(root, 'dsh-home')
  const mpbData = join(root, 'mpb-data')
  mkdirSync(join(dshHome, 'personal-knowledge'), { recursive: true })
  mkdirSync(mpbData, { recursive: true })
  writeFileSync(join(dshHome, 'personal-knowledge', 'storage-pointer.json'), JSON.stringify({ schema: 1, dataRoot: mpbData }), 'utf8')

  const secret = 'sk-shared-dingpan-987654321'
  assert.equal(redactSecret(`Failed with ${secret} at host`, secret), 'Failed with [REDACTED] at host')

  let dshWrites = 0
  let embWrites = 0
  const fakeProtect = async buf => Buffer.from('ENC:' + buf.toString('utf8'), 'utf8')
  const writer = {
    upsertDshModels: async ({ models }) => { dshWrites += 1; assert.equal(models.length, 2) },
    syncMpowerBotEmbedding: async args => {
      embWrites += 1
      return syncMpowerBotEmbedding({ ...args, protectFn: fakeProtect })
    },
  }

  const baseResult = {
    ok: true,
    sharedApiKey: secret,
    models: [
      { role: 'llm', name: 'Deepseek-V4-Flash', modelId: 'Deepseek-V4-Flash', baseUrl: 'http://dingpan/llm/v1', status: 'ready' },
      { role: 'vl', name: 'Qwen-3-VL', modelId: 'Qwen-3-VL', baseUrl: 'http://dingpan/vl/v1', status: 'ready' },
      { role: 'embedding', name: 'Qwen-3-Embedding', modelId: 'Qwen3-Embedding-4B', baseUrl: 'http://dingpan/MaasPlatform/v1', dimension: 2560, status: 'ready' },
    ],
  }

  // 1) Initial sync writes both DSH & mPowerBot DPAPI credential
  const s1 = await syncAppliedCredentials({ result: baseResult, prevFingerprint: null, dshHome, writer })
  assert.equal(s1.changed, true)
  assert.equal(dshWrites, 1)
  assert.equal(embWrites, 1)
  const dpapiFile = join(mpbData, 'embedding-credential.dpapi.json')
  assert.ok(existsSync(dpapiFile), 'DPAPI embedding credential must be written into mPowerBot dataRoot')
  const dpapiJson = JSON.parse(readFileSync(dpapiFile, 'utf8'))
  assert.equal(dpapiJson.schema, 1)
  assert.equal(dpapiJson.endpoint, 'http://dingpan/MaasPlatform/v1')
  assert.doesNotMatch(readFileSync(dpapiFile, 'utf8'), /sk-shared-dingpan-987654321/, 'DPAPI file must never store plaintext key')
  // Issue AP cross-module contract check: decrypted ciphertext MUST be JSON `{ endpoint, key }` matching Core embedding-credential.js!
  const decrypted = Buffer.from(dpapiJson.ciphertext, 'base64').toString('utf8').replace(/^ENC:/, '')
  const parsedPayload = JSON.parse(decrypted)
  assert.equal(parsedPayload.endpoint, 'http://dingpan/MaasPlatform/v1')
  assert.equal(parsedPayload.key, secret)

  // 2) Same key & URLs -> idempotent skip!
  const s2 = await syncAppliedCredentials({ result: baseResult, prevFingerprint: s1.fingerprint, dshHome, writer })
  assert.equal(s2.changed, false)
  assert.equal(dshWrites, 1)
  assert.equal(embWrites, 1)

  // 3) One model Base URL changes -> re-syncs cleanly
  const changedResult = {
    ...baseResult,
    models: baseResult.models.map(m => (m.role === 'vl' ? { ...m, baseUrl: 'http://dingpan/vl-v2/v1' } : m)),
  }
  const s3 = await syncAppliedCredentials({ result: changedResult, prevFingerprint: s1.fingerprint, dshHome, writer })
  assert.equal(s3.changed, true)
  assert.equal(dshWrites, 2)
  assert.equal(embWrites, 2)
})

test('Dingpan scheduler supports hybrid (00:01 + unlock fallback), unlock_only, manual, and same-day dedupe', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dp-sched-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  let now = new Date('2026-12-07T00:00:30+08:00')
  const store = openStateStore(dir, MODELS, { nowFn: () => now })
  const triggers = []
  let queuedTimer = null
  let failWithSso = true

  const scheduler = createRenewalScheduler({
    store,
    nowFn: () => now,
    setTimer: (fn, ms) => { queuedTimer = { fn, ms }; return 1 },
    clearTimer: () => { queuedTimer = null },
    onTrigger: async payload => {
      triggers.push(payload)
      if (failWithSso) return { ok: false, errorCode: 'SSO_LOGIN_REQUIRED' }
      store.update(cur => ({
        ...cur,
        lastAppliedDate: '2026-12-07',
        expiresAt: '2026-12-07T23:59:59+08:00',
        pendingUnlock: false,
        modelStates: {
          llm: { status: 'ready', error: null },
          vl: { status: 'ready', error: null },
          embedding: { status: 'ready', error: null },
        },
      }))
      return { ok: true }
    },
  })
  t.after(() => scheduler.dispose())

  // Before 00:01 -> skip
  const t0 = await scheduler.tick()
  assert.equal(t0.skipped, 'before_daily_time')

  // At 00:02 -> triggers headless daily_schedule; when SSO fails, Issue BA automatically tries visible fallback once before arming pendingUnlock
  now = new Date('2026-12-07T00:02:00+08:00')
  await scheduler.tick()
  assert.equal(triggers.length, 2)
  assert.equal(triggers[0].reason, 'daily_schedule')
  assert.equal(triggers[0].headless, true)
  assert.equal(triggers[1].reason, 'daily_schedule_visible_fallback')
  assert.equal(triggers[1].headless, false)
  assert.equal(store.readRaw().pendingUnlock, true)

  // Morning screen unlock -> schedules delayed retry (30s) and succeeds!
  now = new Date('2026-12-07T08:45:00+08:00')
  failWithSso = false
  const u1 = scheduler.onScreenUnlock()
  assert.equal(u1.scheduled, true)
  assert.equal(u1.delayMs, 30_000)
  await queuedTimer.fn()
  assert.equal(triggers.length, 3)
  assert.equal(triggers[2].reason, 'unlock_fallback')
  assert.equal(store.readRaw().pendingUnlock, false)

  // Subsequent unlock on the same day -> skipped (already fresh today!)
  const u2 = scheduler.onScreenUnlock()
  assert.equal(u2.scheduled, false)
  assert.equal(u2.reason, 'already_fresh_today')

  // Manual mode -> never triggers on next day
  now = new Date('2026-12-08T09:00:00+08:00')
  store.update(cur => ({ ...cur, policy: { ...cur.policy, mode: 'manual' } }))
  assert.equal((await scheduler.tick()).skipped, 'not_hybrid')
  assert.equal(scheduler.onScreenUnlock().reason, 'manual')
})

test('Dingpan host HTTP API: owner auth, one-click apply, SSO interactive retry, policy save, and zero secret exposure', async t => {
  const work = mkdtempSync(join(tmpdir(), 'dp-host-'))
  t.after(() => rmSync(work, { recursive: true, force: true }))
  const dshHome = join(work, 'dsh-home')
  mkdirSync(dshHome, { recursive: true })

  const prevHome = process.env.DSH_HOME
  const prevMock = process.env.DINGPAN_MOCK
  const prevScenario = process.env.DINGPAN_MOCK_SCENARIO
  process.env.DSH_HOME = dshHome
  process.env.DINGPAN_MOCK = '1'
  process.env.DINGPAN_MOCK_SCENARIO = 'sso'
  t.after(() => {
    if (prevHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHome
    if (prevMock === undefined) delete process.env.DINGPAN_MOCK; else process.env.DINGPAN_MOCK = prevMock
    if (prevScenario === undefined) delete process.env.DINGPAN_MOCK_SCENARIO; else process.env.DINGPAN_MOCK_SCENARIO = prevScenario
  })

  const routes = new Map()
  const disposers = []
  let allowOwner = true
  const mockCtx = {
    logger: { info() {}, warn() {}, error() {} },
    effect: fn => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    webServer: { register: entry => { routes.set(entry.path, entry.handler); return () => {} } },
    connection: { admit: () => (allowOwner ? { peer: { principal: { kind: 'owner' } } } : { rejection: 403 }) },
  }

  applyHost(mockCtx)
  t.after(() => { for (const d of disposers) { try { d() } catch {} } })

  const handler = routes.get('/api/dingpan-models/status')
  assert.ok(handler, 'Must register /api/dingpan-models/status')

  async function callApi(method, action, body) {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body), 'utf8')] : [])
    req.method = method
    req.url = '/api/dingpan-models/status'
    req.headers = action ? { 'content-type': 'application/json', 'x-dingpan-action': action } : {}
    let code = 200
    let payload = ''
    const res = new EventEmitter()
    res.writeHead = c => { code = c; return res }
    res.end = chunk => { payload = String(chunk || ''); res.emit('finish') }
    await handler(req, res)
    return { code, raw: payload, json: payload ? JSON.parse(payload) : null }
  }

  // Non-owner blocked with 403
  allowOwner = false
  assert.equal((await callApi('GET')).code, 403)
  allowOwner = true

  // Initial GET -> 3 models idle
  const g0 = await callApi('GET')
  assert.equal(g0.code, 200)
  assert.equal(g0.json.overallStatus, 'idle')
  assert.deepEqual(g0.json.models.map(m => m.role), ['llm', 'vl', 'embedding'])

  // First apply under scenario=sso (headless) -> sso_required
  const a1 = await callApi('POST', 'apply', {})
  assert.equal(a1.code, 200)
  assert.equal(a1.json.overallStatus, 'sso_required')

  // Second apply from sso_required automatically runs interactive (headless=false) -> all 3 green!
  const a2 = await callApi('POST', 'apply', { interactive: true })
  assert.equal(a2.code, 200)
  assert.equal(a2.json.overallStatus, 'ready')
  assert.ok(a2.json.models.every(m => m.status === 'ready'))
  assert.doesNotMatch(a2.raw, /sk-dingpan-mock/, 'HTTP response must NEVER expose sharedApiKey')

  // Save policy
  const p1 = await callApi('POST', 'save-policy', { mode: 'unlock_only', unlockDelaySeconds: 45 })
  assert.equal(p1.code, 200)
  assert.equal(p1.json.policy.mode, 'unlock_only')
  assert.equal(p1.json.policy.unlockDelaySeconds, 45)
})

test('Dingpan v2.0 minimalist client UI renders 3 rows + one-click apply + renewal policy without removed v1 bloat', () => {
  const clientSrc = readFileSync(new URL('../plugins/dsh-plugin-dingpan-models/src/client.js', import.meta.url), 'utf8')
  let loaded = null
  const sandbox = {
    window: { __ModuleLoader__: { load: def => { loaded = def } } },
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: () => 1,
  }
  vm.runInNewContext(clientSrc, sandbox)
  assert.equal(loaded.id, 'dsh-plugin-dingpan-models')

  const h = (type, props, ...children) => ({ type, props: props || {}, children })
  const pluginDef = loaded.factory(mod => {
    if (mod === 'react') return { createElement: h, useState: init => [init, () => {}], useEffect: () => {} }
    throw new Error(`unexpected require: ${mod}`)
  })

  const registered = []
  pluginDef.apply({
    slots: {
      inject: (_slot, fn) => { fn(); return () => {} },
      register: (meta, comp) => { registered.push({ meta, comp }); return () => {} },
    },
    effect: () => {},
  })
  const nav = registered.find(r => r.meta.name === 'sidebar.panellist')
  const main = registered.find(r => r.meta.name === 'main')
  assert.equal(nav.meta.label, '鼎磐模型')
  assert.equal(main.meta.key, 'dingpan-models')
  // Issue AM: Sidebar icon uses plain theme-following style (no blue background / white badge)
  const iconEl = nav.comp({})
  assert.equal(iconEl.props.style.background, 'transparent')
  assert.equal(iconEl.props.style.color, 'currentColor')

  const text = textOf(main.comp({}))
  assert.match(text, /DeepSeek-V4-Flash/)
  assert.match(text, /Qwen3-VL-235B-A22B-Instruct-FP8/)
  assert.match(text, /Qwen3-Embedding-4B/)
  assert.match(text, /一键申请并开启自动续期/)
  assert.match(text, /每日自动续期策略/)
  assert.match(text, /智能混合/)
  // Confirm removed v1 bloat is completely absent
  assert.doesNotMatch(text, /已同步调用信息/)
  assert.doesNotMatch(text, /脱敏回执/)
  assert.doesNotMatch(text, /最近续期记录/)
  assert.doesNotMatch(text, /获取鼎磐模型列表/)

  // Verify shell wiring in desktop-patch.yml, main.js, stage-dsh.mjs
  const patchYml = readFileSync(new URL('../desktop-patch.yml', import.meta.url), 'utf8')
  assert.match(patchYml, /name:\s*dsh-plugin-dingpan-models/)
  const mainSrc = readFileSync(new URL('../main.js', import.meta.url), 'utf8')
  assert.match(mainSrc, /powerMonitor\.on\('unlock-screen'/)
  assert.match(mainSrc, /dsh-desktop:unlock-screen/)
  const stageSrc = readFileSync(new URL('../stage-dsh.mjs', import.meta.url), 'utf8')
  assert.match(stageSrc, /PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD/)
  assert.match(stageSrc, /vendor',\s*'playwright-core'/)
  assert.match(stageSrc, /dsh-plugin-dingpan-models/)
})

test('Vendored playwright-core tarball extracts offline with zero dependencies and imports cleanly', async t => {
  const vendorDir = fileURLToPath(new URL('../vendor/playwright-core', import.meta.url))
  assert.ok(existsSync(vendorDir), 'vendor/playwright-core directory must exist for zero-download intranet staging')
  const tgz = readdirSync(vendorDir).sort().reverse().find(f => /^playwright-core-.*\.tgz$/i.test(f))
  assert.ok(tgz, 'vendor/playwright-core must contain a playwright-core-*.tgz offline tarball')

  const extractDir = mkdtempSync(join(tmpdir(), 'dp-pw-vendor-'))
  t.after(() => rmSync(extractDir, { recursive: true, force: true }))
  const pwRoot = join(extractDir, 'playwright-core')
  mkdirSync(pwRoot, { recursive: true })
  execSync(`tar -xzf ${JSON.stringify(join(vendorDir, tgz))} -C ${JSON.stringify(pwRoot)} --strip-components=1`)

  const pkg = JSON.parse(readFileSync(join(pwRoot, 'package.json'), 'utf8'))
  assert.equal(pkg.name, 'playwright-core')
  assert.equal(Object.keys(pkg.dependencies || {}).length, 0, 'playwright-core must have zero runtime npm dependencies')

  const pw = await import(pathToFileURL(join(pwRoot, 'index.mjs')).href)
  assert.equal(typeof pw.chromium?.launchPersistentContext, 'function', 'playwright-core chromium.launchPersistentContext must be callable offline')
})

test('Issues AJ, AK, AH: system CA enabled in main.js, W3 session cookies round-trip encrypted, and getCordisService avoids undeclared inject throws', async t => {
  // AJ: main.js enables system CA for DSH server & descendant Node processes
  const mainSrc = readFileSync(new URL('../main.js', import.meta.url), 'utf8')
  assert.match(mainSrc, /NODE_USE_SYSTEM_CA/, 'main.js must enable NODE_USE_SYSTEM_CA')
  assert.match(mainSrc, /'--use-system-ca'/, 'main.js must pass --use-system-ca to DSH child processes')

  // AK: DPAPI-encrypted W3 session cookie store preserves session cookies (expires=-1) with zero plaintext on disk
  const dir = mkdtempSync(join(tmpdir(), 'dp-cookies-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const cookieFile = join(dir, 'w3-session-cookies.dpapi.json')
  const fakeProtect = async buf => Buffer.from('DPAPI:' + buf.toString('base64'), 'utf8')
  const fakeUnprotect = async buf => Buffer.from(buf.toString('utf8').replace(/^DPAPI:/, ''), 'base64')

  const saved = await saveSessionCookies(cookieFile, [
    { name: 'W3_SESSION', value: 'secret-sso-token-xyz', domain: '.corp.internal', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' },
  ], { protectFn: fakeProtect })
  assert.equal(saved.saved, true)
  assert.equal(saved.count, 1)
  const raw = readFileSync(cookieFile, 'utf8')
  assert.doesNotMatch(raw, /secret-sso-token-xyz/, 'Encrypted cookie file must never contain plaintext cookie value')

  const restored = await loadSessionCookies(cookieFile, { unprotectFn: fakeUnprotect })
  assert.equal(restored.length, 1)
  assert.equal(restored[0].name, 'W3_SESSION')
  assert.equal(restored[0].value, 'secret-sso-token-xyz')
  assert.equal('expires' in restored[0], false, 'Session cookies (expires=-1) omit expires for Playwright addCookies')

  // AH: getCordisService uses ctx.get(name) and never triggers direct undeclared property getter
  const fakeCredSvc = { set: () => {} }
  const strictCordisCtx = new Proxy({
    get: name => (name === 'credentials' ? fakeCredSvc : undefined),
  }, {
    get(target, prop) {
      if (prop === 'credentials') throw new Error('cannot get property "credentials" without inject')
      return target[prop]
    },
  })
  assert.equal(getCordisService(strictCordisCtx, 'credentials'), fakeCredSvc)
  assert.equal(getCordisService(strictCordisCtx, 'nonexistent'), null)
})

test('Issue AU: intranet-runtime exports Windows enterprise CA bundle and injects SSL_CERT_FILE/REQUESTS_CA_BUNDLE for OpenViking Python', async t => {
  const { createRequire } = await import('node:module')
  const require = createRequire(import.meta.url)
  const { applyIntranetServerEnv } = require('../intranet-runtime.js')

  const work = mkdtempSync(join(tmpdir(), 'dp-ca-au-'))
  t.after(() => rmSync(work, { recursive: true, force: true }))
  const fakePem = '-----BEGIN CERTIFICATE-----\nMIIFAKEENTERPRISECA==\n-----END CERTIFICATE-----\n'.repeat(100)
  const env = {}
  const res = applyIntranetServerEnv(env, {
    runtimeDir: work,
    userDataDir: work,
    platform: 'win32',
    exportCaFn: () => fakePem,
  })
  assert.ok(res.caBundlePath && existsSync(res.caBundlePath), 'Must materialize enterprise-ca-bundle.pem')
  assert.equal(env.SSL_CERT_FILE, res.caBundlePath)
  assert.equal(env.REQUESTS_CA_BUNDLE, res.caBundlePath)
  assert.equal(env.CURL_CA_BUNDLE, res.caBundlePath)
  assert.equal(env.PIP_CERT, res.caBundlePath)
  assert.equal(env.NODE_EXTRA_CA_CERTS, res.caBundlePath)
})

test('S3 Official Desktop 0.3.0 standalone bundle: dynamic connection.authentication inject, cordis.patch.yml, and sleep-wake clock-jump renewal', async t => {
  const pkg = JSON.parse(readFileSync(new URL('../plugins/dsh-plugin-dingpan-models/package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.version, '0.2.0')
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml')
  const patchYml = readFileSync(new URL('../plugins/dsh-plugin-dingpan-models/cordis.patch.yml', import.meta.url), 'utf8')
  assert.match(patchYml, /dsh-plugin-dingpan-models/)

  // Strict DSH 0.3.0-rc.2 Cordis proxy: root connection.admit throws unless child ctx.inject(['connection','connection.authentication']) is used
  const { apply } = await import('../plugins/dsh-plugin-dingpan-models/src/host.js')
  const home = mkdtempSync(join(tmpdir(), 'dp-s3-home-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => { if (prevHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHome })

  let handler = null
  const cleanups = []
  apply({
    logger: { info() {}, warn() {}, error() {} },
    effect(fn) { const c = fn(); if (typeof c === 'function') cleanups.push(c) },
    inject(deps, cb) {
      if (Array.isArray(deps) && deps.includes('connection.authentication')) {
        cb({ connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) }, on() {} })
      }
    },
    connection: {
      admit() { throw new Error('cannot get property "connection.authentication" without inject') },
    },
    webServer: {
      register(r) { handler = r.handler; return () => {} },
    },
  })
  t.after(() => { for (const fn of cleanups) fn() })

  let code = 0
  let body = ''
  await handler(
    { method: 'GET', url: '/api/dingpan-models/status', headers: {} },
    { writeHead(c) { code = c; return this }, end(s) { body = String(s || '') } },
  )
  assert.equal(code, 200)
  assert.equal(JSON.parse(body).models.length, 3)

  // Sleep-wake clock jump (> 120s between ticks) triggers unlock fallback without shell IPC
  const schedDir = mkdtempSync(join(tmpdir(), 'dp-s3-sched-'))
  t.after(() => rmSync(schedDir, { recursive: true, force: true }))
  let now = new Date('2026-12-17T08:00:00')
  const store = openStateStore(schedDir, [
    { role: 'llm', roleLabel: '对话', name: 'M1' },
  ], { nowFn: () => now })
  let triggered = 0
  const timers = []
  const sched = createRenewalScheduler({
    store,
    nowFn: () => now,
    tickIntervalMs: 30_000,
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
    setTimer: fn => { timers.push(fn); return timers.length },
    clearTimer: () => {},
    onTrigger: async () => { triggered += 1; return { ok: true } },
  })
  sched.start()
  // Simulate 10-minute hibernation wake-up
  now = new Date('2026-12-17T08:10:00')
  const wake = await sched.tick()
  assert.equal(wake.wokeFromSleep, true)
  assert.equal(wake.scheduled, true)
  await timers.at(-1)()
  assert.equal(triggered, 1)
  sched.dispose()
})
