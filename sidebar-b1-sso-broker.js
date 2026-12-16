'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { createRequire } = require('node:module')
const {
  computeSidebarPartition,
  redactUrl,
  appendB0SsoLog,
} = require('./sidebar-b0-sso.js')
const {
  acquireSsoCookiesViaEdge,
  convertPlaywrightCookieToElectron,
  createHostAnonymizer,
  isLoginPageState,
} = require('./sidebar-b0-edge-sso.js')

const CONFIG_FILENAME = 'sidebar-browser-config.json'
const DEFAULT_COOLDOWN_MS = 5 * 60 * 1000
const DEFAULT_ZOOM_FACTOR = 0.8
const MIN_ZOOM_FACTOR = 0.5
const MAX_ZOOM_FACTOR = 1.5
const MAX_KNOWN_WORKSPACES = 20

const DEFAULT_CONFIG = Object.freeze({
  ssoSeedUrls: [],
  loginHostPatterns: ['sso', 'login', 'auth', 'cas', 'idp', 'oauth'],
  prewarmOnStartup: true,
  prewarmOnUnlock: true,
  defaultZoomFactor: DEFAULT_ZOOM_FACTOR,
  domainZoomFactors: {},
  knownWorkspaces: [],
})

function clampZoomFactor(value, fallback = DEFAULT_ZOOM_FACTOR) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.round(Math.max(MIN_ZOOM_FACTOR, Math.min(MAX_ZOOM_FACTOR, n)) * 100) / 100
}

function parseSeedUrlList(raw) {
  const items = Array.isArray(raw)
    ? raw
    : String(raw || '').split(/[,;\r\n]+/)
  const out = []
  const seen = new Set()
  for (const item of items) {
    const s = String(item || '').trim()
    if (!/^https?:\/\//i.test(s)) continue
    if (seen.has(s)) continue
    seen.add(s)
    out.push(s)
  }
  return out
}

function normalizeConfig(raw = {}, env = process.env) {
  const base = (raw && typeof raw === 'object') ? raw : {}
  const envSeeds = parseSeedUrlList(env && env.DSH_SIDEBAR_SSO_SEED_URLS)
  const fileSeeds = parseSeedUrlList(base.ssoSeedUrls)
  const mergedSeeds = [...new Set([...fileSeeds, ...envSeeds])]

  const domainZoomFactors = {}
  if (base.domainZoomFactors && typeof base.domainZoomFactors === 'object') {
    for (const [host, val] of Object.entries(base.domainZoomFactors)) {
      const cleanHost = String(host || '').trim().toLowerCase()
      if (!cleanHost || cleanHost.length > 255) continue
      domainZoomFactors[cleanHost] = clampZoomFactor(val)
    }
  }

  const knownWorkspaces = Array.isArray(base.knownWorkspaces)
    ? [...new Set(base.knownWorkspaces.map(w => String(w || '').trim()).filter(Boolean))].slice(-MAX_KNOWN_WORKSPACES)
    : []

  const loginHostPatterns = Array.isArray(base.loginHostPatterns) && base.loginHostPatterns.length
    ? base.loginHostPatterns.map(p => String(p || '').trim().toLowerCase()).filter(Boolean)
    : [...DEFAULT_CONFIG.loginHostPatterns]

  const prewarmEnv = env && env.DSH_SIDEBAR_PREWARM_ENABLED
  const prewarmOnStartup = prewarmEnv !== undefined
    ? !/^(0|false|no|off)$/i.test(String(prewarmEnv).trim())
    : (base.prewarmOnStartup !== false)

  return {
    ssoSeedUrls: mergedSeeds,
    loginHostPatterns,
    prewarmOnStartup,
    prewarmOnUnlock: base.prewarmOnUnlock !== false,
    defaultZoomFactor: clampZoomFactor(base.defaultZoomFactor, DEFAULT_ZOOM_FACTOR),
    domainZoomFactors,
    knownWorkspaces,
  }
}

function configPath(userDataDir) {
  return path.join(userDataDir, CONFIG_FILENAME)
}

function loadSidebarConfig(userDataDir, env = process.env) {
  let raw = {}
  if (userDataDir) {
    try {
      raw = JSON.parse(fs.readFileSync(configPath(userDataDir), 'utf8'))
    } catch { /* first launch */ }
  }
  return normalizeConfig(raw, env)
}

function saveSidebarConfig(userDataDir, nextConfig, env = process.env) {
  const normalized = normalizeConfig(nextConfig, {})
  if (userDataDir) {
    try {
      fs.mkdirSync(userDataDir, { recursive: true })
      fs.writeFileSync(configPath(userDataDir), JSON.stringify(normalized, null, 2), 'utf8')
    } catch { /* best effort */ }
  }
  return normalizeConfig(normalized, env)
}

function resolveZoomForUrl(rawUrl, config = DEFAULT_CONFIG) {
  const fallback = clampZoomFactor(config && config.defaultZoomFactor, DEFAULT_ZOOM_FACTOR)
  if (!rawUrl || typeof rawUrl !== 'string') return fallback
  try {
    const u = new URL(rawUrl)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return 1.0
    const host = u.hostname.toLowerCase()
    const map = (config && config.domainZoomFactors) || {}
    if (Object.prototype.hasOwnProperty.call(map, host)) {
      return clampZoomFactor(map[host], fallback)
    }
    return fallback
  } catch {
    return fallback
  }
}

function isLikelyLoginRedirect(fromUrl, toUrl, config = DEFAULT_CONFIG) {
  if (!toUrl || typeof toUrl !== 'string') return false
  try {
    const to = new URL(toUrl)
    if (to.protocol !== 'http:' && to.protocol !== 'https:') return false
    const toHost = to.hostname.toLowerCase()
    const toPath = to.pathname.toLowerCase()
    const patterns = (config && config.loginHostPatterns) || DEFAULT_CONFIG.loginHostPatterns
    const hostLooksLogin = patterns.some(p => toHost.includes(p))
    const pathLooksLogin = isLoginPageState({ url: toUrl })
    if (!hostLooksLogin && !pathLooksLogin) return false
    if (fromUrl && typeof fromUrl === 'string') {
      try {
        const from = new URL(fromUrl)
        // Same host & same path: already on login page, not a fresh business->login redirect
        if (from.hostname.toLowerCase() === toHost && isLoginPageState({ url: fromUrl })) {
          return false
        }
      } catch { /* ignore */ }
    }
    return true
  } catch {
    return false
  }
}

function loadBundledPlaywrightCore({ runtimeDir = '', userDataDir = '', repoRoot = __dirname } = {}) {
  const req = createRequire(path.join(repoRoot, 'package.json'))
  const candidates = []
  if (process.env.DSH_PLAYWRIGHT_CORE) candidates.push(process.env.DSH_PLAYWRIGHT_CORE)
  if (runtimeDir) {
    candidates.push(path.join(runtimeDir, 'node_modules', 'playwright-core'))
  }
  candidates.push('playwright-core')
  candidates.push(path.join(repoRoot, 'staging', `${process.platform}-${process.arch}`, 'dsh', 'node_modules', 'playwright-core'))

  for (const cand of candidates) {
    try {
      return req(cand)
    } catch { /* try next */ }
  }

  // Fallback: extract vendored playwright-core tarball into userData/cache (or os.tmpdir)
  const tgzCandidates = [
    path.join(repoRoot, 'vendor', 'playwright-core', 'playwright-core-1.65.2.tgz'),
    path.join(process.resourcesPath || '', 'vendor', 'playwright-core', 'playwright-core-1.65.2.tgz'),
  ]
  const tgz = tgzCandidates.find(p => p && fs.existsSync(p))
  if (!tgz) {
    throw new Error('playwright-core unavailable for EdgeSsoBroker')
  }
  const cacheBase = userDataDir ? path.join(userDataDir, 'cache') : os.tmpdir()
  const extractDir = path.join(cacheBase, 'playwright-core-1.65.2')
  const pkgEntry = path.join(extractDir, 'package', 'index.js')
  if (!fs.existsSync(pkgEntry)) {
    fs.mkdirSync(extractDir, { recursive: true })
    execFileSync('tar', ['-xzf', tgz, '-C', extractDir], { stdio: 'pipe' })
  }
  return req(path.join(extractDir, 'package'))
}

async function injectCookiesIntoSession(targetSession, rawCookies, { clearExisting = false } = {}) {
  if (!targetSession || !targetSession.cookies || typeof targetSession.cookies.set !== 'function') {
    return { injectedCount: 0, failedCount: 0, failedReasons: [], totalCookiesAfter: 0, sessionCookieCount: 0 }
  }
  if (clearExisting && typeof targetSession.cookies.get === 'function' && typeof targetSession.cookies.remove === 'function') {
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
  for (const raw of (Array.isArray(rawCookies) ? rawCookies : [])) {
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

  return {
    injectedCount,
    failedCount,
    failedReasons,
    totalCookiesAfter,
    sessionCookieCount,
  }
}

/**
 * B1 Built-in 4-Layer EdgeSsoBroker:
 * - Layer 1: Deterministic workspace partitions + instant RAM cookie hydration on new partitions (fixes B05-1)
 * - Layer 2: Silent startup prewarm via `msedge.exe --headless=new` (offscreen fallback) (fixes B05-2)
 * - Layer 3: Single-flight lock + 5-min per-origin cooldown + redirect intercept + unlock-screen refresh
 * - Layer 4: Multi-portal cookie sharing across foreground `<webview>` and hidden background windows
 */
function createEdgeSsoBroker({
  userDataDir,
  runtimeDir = '',
  repoRoot = __dirname,
  session,
  env = process.env,
  cooldownMs = DEFAULT_COOLDOWN_MS,
  acquireFn = null,
  onStateChange = () => {},
} = {}) {
  let config = loadSidebarConfig(userDataDir, env)
  const anonymizer = createHostAnonymizer()

  // Strictly in-memory, partition-scoped cookie buffers (NEVER persisted to disk, NEVER shared across workspaces)
  const cookiesByPartition = new Map() // partition -> Cookie[]
  const epochByPartition = new Map() // partition -> number
  let globalEpoch = 0
  let state = 'idle' // idle | warming | ready | cooldown | error | needs_manual_login
  let lastSuccessAt = null
  let lastAttemptAt = null
  let lastTrigger = ''
  let lastEdgeMode = ''
  let lastDurationMs = 0
  let lastCookieCount = 0
  let lastError = ''
  let consecutiveFailures = 0

  const inflightByKey = new Map()
  const cooldownUntilByKey = new Map()
  const failureCountByKey = new Map()
  const hydratedPartitions = new Set()

  function getPartitionEpoch(partition) {
    return globalEpoch + (epochByPartition.get(partition) || 0)
  }

  function totalInMemoryCookieCount() {
    let n = 0
    for (const arr of cookiesByPartition.values()) n += arr.length
    return n
  }

  function getConfig() {
    return config
  }

  function updateConfig(patch = {}) {
    config = saveSidebarConfig(userDataDir, {
      ...config,
      ...patch,
      domainZoomFactors: {
        ...config.domainZoomFactors,
        ...(patch && patch.domainZoomFactors ? patch.domainZoomFactors : {}),
      },
    }, env)
    emitState()
    return config
  }

  function rememberWorkspace(workspace) {
    const w = String(workspace || '').trim()
    if (!w) return ''
    const partition = computeSidebarPartition(w)
    if (!config.knownWorkspaces.includes(w)) {
      updateConfig({ knownWorkspaces: [...config.knownWorkspaces, w].slice(-MAX_KNOWN_WORKSPACES) })
    }
    return partition
  }

  function rememberZoomForUrl(rawUrl, zoomFactor) {
    const z = clampZoomFactor(zoomFactor, config.defaultZoomFactor)
    if (!rawUrl) {
      updateConfig({ defaultZoomFactor: z })
      return z
    }
    try {
      const host = new URL(rawUrl).hostname.toLowerCase()
      if (!host) return z
      updateConfig({ domainZoomFactors: { ...config.domainZoomFactors, [host]: z } })
      return z
    } catch {
      return z
    }
  }

  function getKnownPartitions(extraPartitions = []) {
    const out = new Set()
    for (const w of config.knownWorkspaces) {
      out.add(computeSidebarPartition(w))
    }
    for (const p of extraPartitions) {
      if (typeof p === 'string' && p.trim()) out.add(p.trim())
    }
    if (out.size === 0) {
      out.add(computeSidebarPartition('default'))
    }
    return Array.from(out)
  }

  function status() {
    const totalCookies = totalInMemoryCookieCount()
    return {
      state,
      hasInMemoryCookies: totalCookies > 0,
      inMemoryCookieCount: totalCookies,
      cachedPartitionCount: cookiesByPartition.size,
      lastSuccessAt,
      lastAttemptAt,
      lastTrigger,
      lastEdgeMode,
      lastDurationMs,
      lastCookieCount,
      lastError,
      consecutiveFailures,
      seedUrlCount: config.ssoSeedUrls.length,
      knownPartitionsCount: getKnownPartitions().length,
      prewarmOnStartup: config.prewarmOnStartup,
      prewarmOnUnlock: config.prewarmOnUnlock,
      defaultZoomFactor: config.defaultZoomFactor,
    }
  }

  function emitState() {
    try { onStateChange(status()) } catch { /* ignore */ }
  }

  /**
   * Immediately hydrate a newly created Electron partition strictly from THAT partition's own RAM cache (<5ms).
   * P0 #05: Never reads or shares cookies cached for another workspace/partition.
   */
  async function hydratePartition(targetSession, partitionLabel = '') {
    const key = String(partitionLabel || '').trim()
    const cached = key ? (cookiesByPartition.get(key) || []) : []
    if (!targetSession || cached.length === 0) {
      return { hydrated: false, injectedCount: 0, failedCount: 0 }
    }
    const res = await injectCookiesIntoSession(targetSession, cached, { clearExisting: false })
    if (res.injectedCount > 0 && key) hydratedPartitions.add(key)
    appendB0SsoLog(userDataDir, {
      event: 'broker-hydrate-partition',
      partition: key,
      injectedCount: res.injectedCount,
      failedCount: res.failedCount,
    })
    return { hydrated: res.injectedCount > 0, ...res }
  }

  function mergePartitionCookies(partitionKey, newCookies) {
    if (!partitionKey || !Array.isArray(newCookies) || !newCookies.length) return []
    const existing = cookiesByPartition.get(partitionKey) || []
    const map = new Map()
    for (const c of existing) {
      map.set(`${c.domain}|${c.path || '/'}|${c.name}`, c)
    }
    for (const c of newCookies) {
      if (c && c.name && c.domain) {
        map.set(`${c.domain}|${c.path || '/'}|${c.name}`, c)
      }
    }
    const merged = Array.from(map.values())
    cookiesByPartition.set(partitionKey, merged)
    return merged
  }

  async function runEdgeAcquisition(targetUrl, { timeoutMs = 45_000 } = {}) {
    if (typeof acquireFn === 'function') {
      return acquireFn({ targetUrl, mode: 'headless', timeoutMs })
    }
    const pw = loadBundledPlaywrightCore({ runtimeDir, userDataDir, repoRoot })
    const resHeadless = await acquireSsoCookiesViaEdge({
      playwright: pw,
      targetUrl,
      mode: 'headless',
      timeoutMs,
      anonymizer,
    })
    if (resHeadless.ok && resHeadless.cookies && resHeadless.cookies.length > 0) {
      return resHeadless
    }
    const resOffscreen = await acquireSsoCookiesViaEdge({
      playwright: pw,
      targetUrl,
      mode: 'offscreen',
      timeoutMs,
      anonymizer,
    })
    return resOffscreen.ok ? resOffscreen : resHeadless
  }

  async function ensureAuthenticated(targetUrl, {
    partition = '',
    extraPartitions = [],
    trigger = 'on_demand', // startup | unlock | redirect | on_demand | manual
    force = false,
    timeoutMs = 45_000,
  } = {}) {
    const url = String(targetUrl || '').trim()
    if (!/^https?:\/\//i.test(url)) {
      return { ok: false, error: 'INVALID_URL' }
    }
    let originKey = 'default'
    try { originKey = new URL(url).origin.toLowerCase() } catch { /* ignore */ }
    const explicitPartition = typeof partition === 'string' && partition.trim() ? partition.trim() : ''
    // P0 #05: Bind single-flight & cooldown keys to (origin, targetPartition) and NEVER fan out across unrelated workspaces!
    const targetPartitions = explicitPartition
      ? [explicitPartition]
      : (Array.isArray(extraPartitions) && extraPartitions.filter(p => typeof p === 'string' && p.trim()).length > 0
          ? Array.from(new Set(extraPartitions.map(p => String(p).trim()).filter(Boolean)))
          : [computeSidebarPartition(config.knownWorkspaces[config.knownWorkspaces.length - 1] || 'default')])
    const flightKey = `${originKey}::${targetPartitions.join(',')}`

    // Single-flight lock: deduplicate concurrent refresh attempts for the same (origin, targetPartitions)
    if (inflightByKey.has(flightKey)) {
      return inflightByKey.get(flightKey)
    }

    // 5-minute per-(origin,partition) cooldown on non-forced automatic triggers
    const now = Date.now()
    const cooldownUntil = cooldownUntilByKey.get(flightKey) || 0
    if (!force && now < cooldownUntil) {
      return {
        ok: false,
        skipped: true,
        reason: 'COOLDOWN_ACTIVE',
        retryAfterMs: cooldownUntil - now,
        broker: status(),
      }
    }

    const startEpochs = new Map(targetPartitions.map(p => [p, getPartitionEpoch(p)]))

    const work = (async () => {
      state = 'warming'
      lastAttemptAt = new Date().toISOString()
      lastTrigger = trigger
      lastError = ''
      emitState()

      appendB0SsoLog(userDataDir, {
        event: 'broker-refresh-start',
        trigger,
        url: redactUrl(url),
        partition: explicitPartition || targetPartitions[0] || 'default',
      })

      try {
        const res = await runEdgeAcquisition(url, { timeoutMs })
        lastDurationMs = Number(res && res.durationMs) || 0
        lastEdgeMode = String((res && res.mode) || '')

        if (res && res.ok && Array.isArray(res.cookies) && res.cookies.length > 0) {
          const injectionResults = []
          let totalInjected = 0
          let totalFailed = 0
          let discardedStale = 0

          for (const p of targetPartitions) {
            // P0 #05: Discard late-arriving refresh if partition was cleared/revoked while in-flight
            if (getPartitionEpoch(p) !== startEpochs.get(p)) {
              discardedStale += 1
              injectionResults.push({ partition: p, injectedCount: 0, failedCount: 0, discardedStale: true })
              continue
            }
            if (session && typeof session.fromPartition === 'function') {
              const r = await injectCookiesIntoSession(session.fromPartition(p), res.cookies, { clearExisting: false })
              totalInjected += r.injectedCount
              totalFailed += r.failedCount
              if (r.injectedCount > 0) {
                mergePartitionCookies(p, res.cookies)
                hydratedPartitions.add(p)
              }
              injectionResults.push({ partition: p, injectedCount: r.injectedCount, failedCount: r.failedCount })
            } else {
              mergePartitionCookies(p, res.cookies)
              hydratedPartitions.add(p)
              totalInjected += res.cookies.length
              injectionResults.push({ partition: p, injectedCount: res.cookies.length, failedCount: 0 })
            }
          }

          if (discardedStale === targetPartitions.length) {
            state = 'idle'
            emitState()
            return {
              ok: false,
              discardedStale: true,
              error: 'PARTITION_CLEARED_DURING_REFRESH',
              injectionResults,
              broker: status(),
            }
          }

          // P0 #05: Never report ready/ok when ALL cookie writes failed!
          if (totalInjected === 0) {
            consecutiveFailures += 1
            lastError = 'COOKIE_INJECTION_FAILED'
            state = 'error'
            appendB0SsoLog(userDataDir, {
              event: 'broker-refresh-injection-failed',
              trigger,
              totalFailed,
              partitionsAttempted: targetPartitions.length,
            })
            emitState()
            return {
              ok: false,
              trigger,
              mode: lastEdgeMode,
              durationMs: lastDurationMs,
              error: 'COOKIE_INJECTION_FAILED',
              injectionResults,
              broker: status(),
            }
          }

          state = 'ready'
          lastSuccessAt = new Date().toISOString()
          lastCookieCount = totalInjected
          consecutiveFailures = 0
          failureCountByKey.set(flightKey, 0)
          cooldownUntilByKey.delete(flightKey)

          appendB0SsoLog(userDataDir, {
            event: 'broker-refresh-ok',
            trigger,
            mode: lastEdgeMode,
            durationMs: lastDurationMs,
            cookieCount: totalInjected,
            failedCount: totalFailed,
            partitionsHydrated: injectionResults.filter(r => r.injectedCount > 0).length,
          })
          emitState()

          return {
            ok: true,
            trigger,
            mode: lastEdgeMode,
            durationMs: lastDurationMs,
            cookieCount: totalInjected,
            failedCount: totalFailed,
            injectionResults,
            broker: status(),
          }
        }

        // Failure path: track consecutive failures & engage cooldown to avoid loops
        consecutiveFailures += 1
        const keyFails = (failureCountByKey.get(flightKey) || 0) + 1
        failureCountByKey.set(flightKey, keyFails)
        cooldownUntilByKey.set(flightKey, Date.now() + cooldownMs)
        lastError = String((res && res.error) || 'SSO_NOT_COMPLETED')
        state = keyFails >= 2 ? 'needs_manual_login' : 'cooldown'

        appendB0SsoLog(userDataDir, {
          event: 'broker-refresh-failed',
          trigger,
          mode: lastEdgeMode,
          durationMs: lastDurationMs,
          error: lastError,
          consecutiveFailures: keyFails,
        })
        emitState()

        return {
          ok: false,
          trigger,
          mode: lastEdgeMode,
          durationMs: lastDurationMs,
          error: lastError,
          needsManualLogin: state === 'needs_manual_login',
          broker: status(),
        }
      } catch (err) {
        consecutiveFailures += 1
        const keyFails = (failureCountByKey.get(flightKey) || 0) + 1
        failureCountByKey.set(flightKey, keyFails)
        cooldownUntilByKey.set(flightKey, Date.now() + cooldownMs)
        lastError = String((err && err.message) || err)
        state = keyFails >= 2 ? 'needs_manual_login' : 'cooldown'

        appendB0SsoLog(userDataDir, {
          event: 'broker-refresh-error',
          trigger,
          error: lastError.slice(0, 200),
        })
        emitState()

        return {
          ok: false,
          trigger,
          error: lastError,
          needsManualLogin: state === 'needs_manual_login',
          broker: status(),
        }
      } finally {
        inflightByKey.delete(flightKey)
      }
    })()

    inflightByKey.set(flightKey, work)
    return work
  }

  async function prewarmConfiguredSeeds({ trigger = 'startup', force = false, extraPartitions = [] } = {}) {
    if (trigger === 'startup' && !config.prewarmOnStartup && !force) {
      return { ok: true, skipped: true, reason: 'STARTUP_PREWARM_DISABLED', results: [] }
    }
    if (trigger === 'unlock' && !config.prewarmOnUnlock && !force) {
      return { ok: true, skipped: true, reason: 'UNLOCK_PREWARM_DISABLED', results: [] }
    }
    const seeds = config.ssoSeedUrls || []
    if (!seeds.length) {
      return { ok: true, skipped: true, reason: 'NO_SEED_URLS', results: [] }
    }
    const results = []
    for (const seedUrl of seeds) {
      const r = await ensureAuthenticated(seedUrl, { trigger, force, extraPartitions })
      results.push({ urlRedacted: redactUrl(seedUrl), ok: Boolean(r.ok), skipped: Boolean(r.skipped), mode: r.mode || '', error: r.error || '' })
    }
    return {
      ok: results.some(r => r.ok),
      results,
      broker: status(),
    }
  }

  function recordInjectedCookies(cookies, partitionLabel = '') {
    const key = String(partitionLabel || '').trim()
    if (!key) return
    const merged = mergePartitionCookies(key, cookies)
    if (merged.length > 0) {
      state = 'ready'
      lastSuccessAt = new Date().toISOString()
      lastCookieCount = merged.length
      consecutiveFailures = 0
      hydratedPartitions.add(key)
      emitState()
    }
  }

  function clearInMemoryCookies(partitionLabel = '') {
    const key = String(partitionLabel || '').trim()
    if (key) {
      cookiesByPartition.delete(key)
      hydratedPartitions.delete(key)
      epochByPartition.set(key, (epochByPartition.get(key) || 0) + 1)
    } else {
      cookiesByPartition.clear()
      hydratedPartitions.clear()
      globalEpoch += 1
    }
    if (cookiesByPartition.size === 0) state = 'idle'
    emitState()
  }

  return {
    getConfig,
    updateConfig,
    rememberWorkspace,
    rememberZoomForUrl,
    resolveZoomForUrl: (url) => resolveZoomForUrl(url, config),
    isLikelyLoginRedirect: (fromUrl, toUrl) => isLikelyLoginRedirect(fromUrl, toUrl, config),
    getKnownPartitions,
    hydratePartition,
    ensureAuthenticated,
    prewarmConfiguredSeeds,
    recordInjectedCookies,
    clearInMemoryCookies,
    status,
  }
}

module.exports = {
  CONFIG_FILENAME,
  DEFAULT_ZOOM_FACTOR,
  clampZoomFactor,
  loadSidebarConfig,
  saveSidebarConfig,
  resolveZoomForUrl,
  isLikelyLoginRedirect,
  injectCookiesIntoSession,
  createEdgeSsoBroker,
}
