/**
 * Intranet customization helpers for deepseek-harness-mpowerbot.
 * Kept in a standalone CJS module so upstream rebases against
 * Onenightcarnival/deepseek-harness-desktop stay virtually conflict-free.
 */
'use strict'

const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

function cleanHttpUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return ''
  try {
    const u = new URL(value.trim())
    return ['http:', 'https:'].includes(u.protocol) ? u.href.replace(/\/$/, '') : ''
  } catch {
    return ''
  }
}

/**
 * Load optional intranet-config.json (userData override -> bundled runtime -> repo root).
 */
function loadIntranetConfig(runtimeDir, userDataDir = '', repoRoot = __dirname) {
  const candidates = [
    process.env.DSH_INTRANET_ENV_PATH && process.env.DSH_INTRANET_ENV_PATH.trim(),
    userDataDir ? path.join(userDataDir, 'intranet-config.json') : null,
    runtimeDir ? path.join(runtimeDir, 'intranet-config.json') : null,
    repoRoot ? path.join(repoRoot, 'intranet-config.json') : null,
  ].filter(Boolean)

  for (const file of candidates) {
    try {
      if (!fs.existsSync(file) || !fs.lstatSync(file).isFile()) continue
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
      const npmRegistry = cleanHttpUrl(raw.npmRegistry)
      const pipIndexUrl = cleanHttpUrl(raw.pipIndexUrl)
      let pipTrustedHost = String(raw.pipTrustedHost || '').trim()
      if (!pipTrustedHost && pipIndexUrl) {
        try { pipTrustedHost = new URL(pipIndexUrl).hostname } catch { /* ignore */ }
      }
      const noProxyHosts = Array.isArray(raw.noProxyHosts)
        ? raw.noProxyHosts.map(v => String(v || '').trim()).filter(Boolean)
        : []
      return {
        sourcePath: file,
        npmRegistry,
        pipIndexUrl,
        pipTrustedHost,
        pipCertPath: String(raw.pipCertPath || '').trim(),
        noProxyHosts,
        disableGithubUpdate: raw.disableGithubUpdate !== false,
        updateUrl: cleanHttpUrl(raw.updateUrl),
        createAgentPythonSandbox: raw.createAgentPythonSandbox !== false,
      }
    } catch { /* try next candidate */ }
  }
  return {
    sourcePath: null,
    npmRegistry: '',
    pipIndexUrl: '',
    pipTrustedHost: '',
    pipCertPath: '',
    noProxyHosts: ['127.0.0.1', 'localhost', '::1'],
    disableGithubUpdate: true,
    updateUrl: '',
    createAgentPythonSandbox: true,
  }
}

/**
 * Write an isolated npmrc inside userData (NEVER modifies ~/.npmrc).
 */
function writeIntranetNpmrc(userDataDir, config) {
  if (!userDataDir || !config || !config.npmRegistry) return null
  fs.mkdirSync(userDataDir, { recursive: true })
  const npmrcPath = path.join(userDataDir, 'intranet.npmrc')
  const lines = [
    `registry=${config.npmRegistry}`,
    'audit=false',
    'fund=false',
  ]
  fs.writeFileSync(npmrcPath, lines.join('\n') + '\n', 'utf8')
  return npmrcPath
}

function pnpmRegistryFlag(config) {
  if (!config || !config.npmRegistry) return ''
  return `--config.registry=${config.npmRegistry}`
}

const DEFAULT_ISOLATED_DSH_DIR = '.dsh-mpowerbot'

function resolveDshHome(homeDir) {
  return process.env.DSH_HOME && process.env.DSH_HOME.trim()
    ? path.resolve(process.env.DSH_HOME.trim())
    : path.join(homeDir, DEFAULT_ISOLATED_DSH_DIR)
}

function resolveLegacyDshHome(homeDir) {
  return path.join(homeDir, '.dsh')
}

/**
 * Resolve the isolated writable Agent Python sandbox (<dataRoot>/env/agent-python/venv)
 * using mPowerBot's storage-pointer.json (NEVER exposes the locked OpenViking venv!).
 */
function resolveAgentPythonPaths(homeDir, platform = process.platform) {
  const dshHome = resolveDshHome(homeDir)
  const pointerPath = path.join(dshHome, 'personal-knowledge', 'storage-pointer.json')
  let dataRoot = path.join(dshHome, 'personal-knowledge')
  try {
    if (fs.existsSync(pointerPath)) {
      const parsed = JSON.parse(fs.readFileSync(pointerPath, 'utf8'))
      if (parsed && typeof parsed.dataRoot === 'string' && path.isAbsolute(parsed.dataRoot)) {
        dataRoot = path.resolve(parsed.dataRoot)
      }
    }
  } catch { /* fallback to default dataRoot */ }
  const venvDir = path.join(dataRoot, 'env', 'agent-python', 'venv')
  const scriptsDir = path.join(venvDir, platform === 'win32' ? 'Scripts' : 'bin')
  const pythonExe = path.join(scriptsDir, platform === 'win32' ? 'python.exe' : 'python')
  const pipExe = path.join(scriptsDir, platform === 'win32' ? 'pip.exe' : 'pip')
  return {
    dshHome,
    pointerPath,
    dataRoot,
    venvDir,
    scriptsDir,
    pythonExe,
    pipExe,
    ready: fs.existsSync(pythonExe),
  }
}

/**
 * Write dynamic python/pip shims inside userData/bin that resolve the isolated Agent Python
 * sandbox at invocation time (works immediately once mPowerBot initialization completes,
 * without restarting DSH, and NEVER touches the locked OpenViking venv or user system Python).
 */
function writeAgentPythonShims(binDir, homeDir, platform = process.platform, exePath = process.execPath) {
  fs.mkdirSync(binDir, { recursive: true })
  const resolverScript = path.join(binDir, 'agent-python-shim.js')
  const scriptSource = `'use strict'
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')

const mode = process.argv[2] === 'pip' ? 'pip' : 'python'
const args = process.argv.slice(3)
const homeDir = process.env.USERPROFILE || process.env.HOME || ''
const dshHome = (process.env.DSH_HOME && process.env.DSH_HOME.trim())
  ? path.resolve(process.env.DSH_HOME.trim())
  : path.join(homeDir, '${DEFAULT_ISOLATED_DSH_DIR}')
const pointerPath = path.join(dshHome, 'personal-knowledge', 'storage-pointer.json')
let dataRoot = path.join(dshHome, 'personal-knowledge')
try {
  if (fs.existsSync(pointerPath)) {
    const parsed = JSON.parse(fs.readFileSync(pointerPath, 'utf8'))
    if (parsed && typeof parsed.dataRoot === 'string' && path.isAbsolute(parsed.dataRoot)) {
      dataRoot = path.resolve(parsed.dataRoot)
    }
  }
} catch {}

const venvDir = path.join(dataRoot, 'env', 'agent-python', 'venv')
const binSub = process.platform === 'win32' ? 'Scripts' : 'bin'
const pyExe = path.join(venvDir, binSub, process.platform === 'win32' ? 'python.exe' : 'python')
if (!fs.existsSync(pyExe)) {
  process.stderr.write('[mPowerBot] 受管 Agent Python 沙箱尚未初始化，请先在侧边栏打开「mPowerBot助手」完成初始化。\\n')
  process.exit(1)
}
const finalArgs = mode === 'pip' ? ['-m', 'pip', ...args] : args
const child = spawn(pyExe, finalArgs, {
  stdio: 'inherit',
  env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', VIRTUAL_ENV: venvDir },
})
child.on('exit', (code, sig) => process.exit(sig ? 1 : (code ?? 1)))
`
  fs.writeFileSync(resolverScript, scriptSource, 'utf8')
  if (platform === 'win32') {
    fs.writeFileSync(
      path.join(binDir, 'python.cmd'),
      `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${exePath}" "${resolverScript}" python %*\r\n`,
    )
    fs.writeFileSync(
      path.join(binDir, 'pip.cmd'),
      `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${exePath}" "${resolverScript}" pip %*\r\n`,
    )
  } else {
    fs.writeFileSync(
      path.join(binDir, 'python'),
      `#!/bin/sh\nexport ELECTRON_RUN_AS_NODE=1\nexec "${exePath}" "${resolverScript}" python "$@"\n`,
      { mode: 0o755 },
    )
    fs.writeFileSync(
      path.join(binDir, 'pip'),
      `#!/bin/sh\nexport ELECTRON_RUN_AS_NODE=1\nexec "${exePath}" "${resolverScript}" pip "$@"\n`,
      { mode: 0o755 },
    )
  }
  return { resolverScript, info: resolveAgentPythonPaths(homeDir, platform) }
}

/**
 * Issue AU: Export Windows Root + Intermediate CA certificates (including enterprise GPO CAs such as
 * HWBPIT Enterprise CA) into a single PEM bundle so Python clients (OpenViking httpx/requests/pip)
 * trust intranet HTTPS endpoints out of the box on clean Windows machines.
 */
function ensureWindowsEnterpriseCaBundle(userDataDir, { platform = process.platform, force = false, maxAgeMs = 12 * 3600_000, exportFn = null } = {}) {
  if (platform !== 'win32' || !userDataDir) return null
  try {
    fs.mkdirSync(userDataDir, { recursive: true })
    const bundlePath = path.join(userDataDir, 'enterprise-ca-bundle.pem')
    if (!force && fs.existsSync(bundlePath)) {
      const stat = fs.statSync(bundlePath)
      if (stat.isFile() && stat.size > 4096 && (Date.now() - stat.mtimeMs) < maxAgeMs) {
        return bundlePath
      }
    }
    let pem = ''
    if (typeof exportFn === 'function') {
      pem = String(exportFn() || '')
    } else {
      const script = [
        "$ErrorActionPreference='SilentlyContinue'",
        '$seen = New-Object System.Collections.Generic.HashSet[string]',
        '$sb = New-Object System.Text.StringBuilder',
        "foreach ($store in @('Cert:\\LocalMachine\\Root','Cert:\\CurrentUser\\Root','Cert:\\LocalMachine\\CA','Cert:\\CurrentUser\\CA')) {",
        '  if (Test-Path $store) {',
        '    foreach ($c in (Get-ChildItem $store)) {',
        '      if ($c.RawData -and $seen.Add($c.Thumbprint)) {',
        '        $b64 = [Convert]::ToBase64String($c.RawData, [Base64FormattingOptions]::InsertLineBreaks)',
        '        [void]$sb.AppendLine("-----BEGIN CERTIFICATE-----")',
        '        [void]$sb.AppendLine($b64)',
        '        [void]$sb.AppendLine("-----END CERTIFICATE-----")',
        '      }',
        '    }',
        '  }',
        '}',
        '[Console]::Out.Write($sb.ToString())',
      ].join('; ')
      const psExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      pem = execFileSync(psExe, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
        encoding: 'utf8',
        timeout: 12_000,
        maxBuffer: 32 * 1024 * 1024,
        windowsHide: true,
      })
    }
    if (!pem || !pem.includes('-----BEGIN CERTIFICATE-----')) return null
    const tmpPath = `${bundlePath}.${process.pid}.tmp`
    fs.writeFileSync(tmpPath, pem, 'utf8')
    fs.renameSync(tmpPath, bundlePath)
    return bundlePath
  } catch {
    return null
  }
}

function applyIntranetServerEnv(env, { runtimeDir, userDataDir, config, platform = process.platform, exportCaFn = null } = {}) {
  const cfg = config || loadIntranetConfig(runtimeDir, userDataDir)
  if (cfg.sourcePath) env.DSH_INTRANET_ENV_PATH = cfg.sourcePath
  if (cfg.npmRegistry) {
    const npmrc = writeIntranetNpmrc(userDataDir, cfg)
    if (npmrc) env.NPM_CONFIG_USERCONFIG = npmrc
    env.NPM_CONFIG_REGISTRY = cfg.npmRegistry
    env.npm_config_registry = cfg.npmRegistry
  }
  // Issue AU: Provide merged Windows Root/Intermediate CA bundle to Python (OpenViking httpx/requests/pip) & Node.
  const caBundlePath = (cfg.pipCertPath && fs.existsSync(cfg.pipCertPath))
    ? path.resolve(cfg.pipCertPath)
    : ensureWindowsEnterpriseCaBundle(userDataDir, { platform, exportFn: exportCaFn })
  if (caBundlePath) {
    env.SSL_CERT_FILE = env.SSL_CERT_FILE || caBundlePath
    env.REQUESTS_CA_BUNDLE = env.REQUESTS_CA_BUNDLE || caBundlePath
    env.CURL_CA_BUNDLE = env.CURL_CA_BUNDLE || caBundlePath
    env.PIP_CERT = env.PIP_CERT || caBundlePath
    env.NODE_EXTRA_CA_CERTS = env.NODE_EXTRA_CA_CERTS || caBundlePath
  }
  const existingNoProxy = env.NO_PROXY || env.no_proxy || ''
  const merged = [...new Set([
    '127.0.0.1', 'localhost', '::1',
    ...existingNoProxy.split(/[,;\s]+/).map(s => s.trim()).filter(Boolean),
    ...(cfg.noProxyHosts || []),
  ])].join(',')
  env.NO_PROXY = merged
  env.no_proxy = merged
  return { env, config: cfg, caBundlePath }
}

const SIDEBAR_LOOPBACK_PERMISSIONS = new Set([
  'local-network-access',
  'loopback-network',
  'local-network',
  'private-network-access',
])

const SIDEBAR_LOOPBACK_URL_FILTERS = [
  'http://localhost:*/*',
  'https://localhost:*/*',
  'http://127.0.0.1:*/*',
  'https://127.0.0.1:*/*',
  'ws://localhost:*/*',
  'wss://localhost:*/*',
  'ws://127.0.0.1:*/*',
  'wss://127.0.0.1:*/*',
]

const SIDEBAR_PROBE_MAX_BYTES = 512 * 1024

function isLoopbackHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase()
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]'
}

function isLoopbackNetworkPermission(permission) {
  return typeof permission === 'string' && SIDEBAR_LOOPBACK_PERMISSIONS.has(permission)
}

function computeSidebarPartition(workspace) {
  const digest = createHash('sha256').update(String(workspace || '')).digest('hex').slice(0, 16)
  return `persist:mpowerbot-sidebar-${digest}`
}

function cleanSidebarUserAgent(rawUa) {
  if (typeof rawUa !== 'string' || !rawUa.trim()) return ''
  let ua = rawUa
    .replace(/(KHTML, like Gecko\))\s+.*?(?=\s+Chrome\/)/, '$1')
    .replace(/\s+Electron\/[^\s]+/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
  const chromeMatch = ua.match(/Chrome\/([^\s]+)/)
  if (chromeMatch && !/\bEdg\//.test(ua)) {
    ua = `${ua} Edg/${chromeMatch[1]}`
  }
  return ua
}

function safeOriginOnly(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return ''
  try {
    return new URL(rawUrl).origin
  } catch {
    return ''
  }
}

function safeOriginAndPath(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return { origin: '', pathname: '' }
  try {
    const u = new URL(rawUrl)
    return { origin: u.origin, pathname: u.pathname }
  } catch {
    return { origin: '', pathname: '' }
  }
}

function appendSidebarProbeLog(userDataDir, entry) {
  if (!userDataDir) return
  try {
    fs.mkdirSync(userDataDir, { recursive: true })
    const logPath = path.join(userDataDir, 'sidebar-sso-probe.log')
    if (fs.existsSync(logPath) && fs.statSync(logPath).size > SIDEBAR_PROBE_MAX_BYTES) {
      fs.truncateSync(logPath, 0)
    }
    fs.appendFileSync(logPath, `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`, 'utf8')
  } catch { /* best-effort diagnostic log */ }
}

/**
 * Step 0 verification hook for the official Ctrl+T sidebar browser session:
 * - Allows Chromium Local Network Access / loopback permissions (keeps all other permissions denied).
 * - Accepts local loopback HTTPS certificates (keeps Chromium default verification for all non-loopback hosts).
 * - Strips Electron/app tokens from User-Agent to match standard Edge/Chrome.
 * - Logs redacted loopback request outcomes to <userData>/sidebar-sso-probe.log (never touches onBeforeRequest).
 */
function configureSidebarSsoSession(target, { userDataDir = '', probeLog = true, getAppHostUrl = null } = {}) {
  if (!target || typeof target !== 'object') return
  const log = (entry) => {
    if (probeLog) appendSidebarProbeLog(userDataDir, entry)
  }
  const isAppHost = (rawUrl) => {
    if (typeof getAppHostUrl !== 'function') return false
    try {
      const appUrl = getAppHostUrl()
      if (!appUrl) return false
      const host = new URL(appUrl)
      const u = new URL(rawUrl)
      return u.port === host.port && isLoopbackHost(u.hostname)
    } catch {
      return false
    }
  }

  let appliedUa = ''
  if (typeof target.getUserAgent === 'function' && typeof target.setUserAgent === 'function') {
    appliedUa = cleanSidebarUserAgent(target.getUserAgent())
    if (appliedUa) target.setUserAgent(appliedUa)
  }

  if (typeof target.setPermissionRequestHandler === 'function') {
    target.setPermissionRequestHandler((_contents, permission, callback, details) => {
      const allow = isLoopbackNetworkPermission(permission)
      log({
        event: 'permission-request',
        permission: String(permission || ''),
        allow,
        origin: safeOriginOnly(details && (details.requestingUrl || details.securityOrigin)),
      })
      callback(allow)
    })
  }

  if (typeof target.setPermissionCheckHandler === 'function') {
    target.setPermissionCheckHandler((_contents, permission, requestingOrigin) => {
      const allow = isLoopbackNetworkPermission(permission)
      log({
        event: 'permission-check',
        permission: String(permission || ''),
        allow,
        origin: safeOriginOnly(requestingOrigin),
      })
      return allow
    })
  }

  if (typeof target.setCertificateVerifyProc === 'function') {
    target.setCertificateVerifyProc((request, callback) => {
      const hostname = request && request.hostname ? String(request.hostname) : ''
      if (isLoopbackHost(hostname)) {
        log({
          event: 'cert-verify',
          hostname,
          verificationResult: request && request.verificationResult ? String(request.verificationResult) : '',
          errorCode: request && typeof request.errorCode === 'number' ? request.errorCode : null,
          action: 'allow-loopback',
        })
        callback(0)
        return
      }
      callback(-3)
    })
  }

  if (target.webRequest && typeof target.webRequest.onCompleted === 'function' && typeof target.webRequest.onErrorOccurred === 'function') {
    const filter = { urls: SIDEBAR_LOOPBACK_URL_FILTERS }
    target.webRequest.onCompleted(filter, (details) => {
      if (!details || isAppHost(details.url)) return
      const { origin, pathname } = safeOriginAndPath(details.url)
      log({
        event: 'loopback-completed',
        method: details.method || '',
        origin,
        pathname,
        statusCode: details.statusCode,
        resourceType: details.resourceType || '',
      })
    })
    target.webRequest.onErrorOccurred(filter, (details) => {
      if (!details || isAppHost(details.url)) return
      const { origin, pathname } = safeOriginAndPath(details.url)
      log({
        event: 'loopback-error',
        method: details.method || '',
        origin,
        pathname,
        error: details.error || '',
        resourceType: details.resourceType || '',
      })
    })
  }

  log({
    event: 'session-configured',
    userAgent: appliedUa,
    storagePathSet: typeof target.getStoragePath === 'function' ? Boolean(target.getStoragePath()) : null,
  })
}

module.exports = {
  DEFAULT_ISOLATED_DSH_DIR,
  loadIntranetConfig,
  writeIntranetNpmrc,
  pnpmRegistryFlag,
  resolveDshHome,
  resolveLegacyDshHome,
  resolveAgentPythonPaths,
  writeAgentPythonShims,
  ensureWindowsEnterpriseCaBundle,
  applyIntranetServerEnv,
  isLoopbackHost,
  isLoopbackNetworkPermission,
  computeSidebarPartition,
  cleanSidebarUserAgent,
  configureSidebarSsoSession,
}
