import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'

const require = createRequire(import.meta.url)
const {
  DEFAULT_ISOLATED_DSH_DIR,
  loadIntranetConfig,
  writeIntranetNpmrc,
  pnpmRegistryFlag,
  resolveDshHome,
  resolveLegacyDshHome,
  resolveAgentPythonPaths,
  writeAgentPythonShims,
  applyIntranetServerEnv,
  computeSidebarPartition,
  cleanSidebarUserAgent,
  configureSidebarSsoSession,
} = require('../intranet-runtime.js')
const {
  inspectLegacyDshSessions,
  importLegacyDshSessions,
} = require('../session-import.js')

/**
 * R08: Isolate tests from host DSH session environment variables (e.g. DSH_HOME, DSH_INTRANET_ENV_PATH).
 */
function withCleanIntranetEnv(fn) {
  const keys = ['DSH_HOME', 'DSH_INTRANET_ENV_PATH', 'DSH_DESKTOP_USER_DATA']
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]))
  for (const k of keys) delete process.env[k]
  try {
    return fn()
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  }
}

test('intranet-runtime loads intranet-config.json, writes isolated npmrc, and formats pnpm registry flag', () => {
  withCleanIntranetEnv(() => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-intranet-cfg-'))
    try {
      const runtimeDir = join(root, 'runtime')
      const userDataDir = join(root, 'userData')
      mkdirSync(runtimeDir, { recursive: true })
      writeFileSync(join(runtimeDir, 'intranet-config.json'), JSON.stringify({
        npmRegistry: 'https://npm.corp.internal/',
        pipIndexUrl: 'https://pypi.corp.internal/simple/',
        noProxyHosts: ['*.corp.internal'],
        disableGithubUpdate: true,
        updateUrl: 'http://updates.corp.internal/dsh/',
      }), 'utf8')

      const cfg = loadIntranetConfig(runtimeDir, userDataDir, root)
      assert.equal(cfg.npmRegistry, 'https://npm.corp.internal')
      assert.equal(cfg.pipIndexUrl, 'https://pypi.corp.internal/simple')
      assert.equal(cfg.pipTrustedHost, 'pypi.corp.internal')
      assert.equal(cfg.disableGithubUpdate, true)
      assert.equal(cfg.updateUrl, 'http://updates.corp.internal/dsh')
      assert.equal(pnpmRegistryFlag(cfg), '--config.registry=https://npm.corp.internal')

      const npmrc = writeIntranetNpmrc(userDataDir, cfg)
      assert.ok(npmrc && existsSync(npmrc))
      const npmrcText = readFileSync(npmrc, 'utf8')
      assert.match(npmrcText, /registry=https:\/\/npm\.corp\.internal/)

      const env = { NO_PROXY: 'existing.local' }
      applyIntranetServerEnv(env, { runtimeDir, userDataDir, config: cfg })
      assert.equal(env.NPM_CONFIG_USERCONFIG, npmrc)
      assert.equal(env.NPM_CONFIG_REGISTRY, 'https://npm.corp.internal')
      assert.equal(env.DSH_INTRANET_ENV_PATH, cfg.sourcePath)
      assert.match(env.NO_PROXY, /127\.0\.0\.1/)
      assert.match(env.NO_PROXY, /localhost/)
      assert.match(env.NO_PROXY, /\*\.corp\.internal/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

test('intranet-runtime resolves isolated agent-python sandbox via storage-pointer.json and writes dynamic shims', () => {
  withCleanIntranetEnv(() => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-intranet-py-'))
    try {
      const fakeHome = join(root, 'home')
      const customData = join(root, 'D_mPowerBot')
      const pointerDir = join(fakeHome, DEFAULT_ISOLATED_DSH_DIR, 'personal-knowledge')
      const agentScripts = join(customData, 'env', 'agent-python', 'venv', 'Scripts')
      mkdirSync(pointerDir, { recursive: true })
      mkdirSync(agentScripts, { recursive: true })
      writeFileSync(join(pointerDir, 'storage-pointer.json'), JSON.stringify({ schema: 1, dataRoot: customData }), 'utf8')
      writeFileSync(join(agentScripts, 'python.exe'), 'fake-py', 'utf8')

      const resolved = resolveAgentPythonPaths(fakeHome, 'win32')
      assert.equal(resolved.dataRoot, customData)
      assert.equal(resolved.ready, true)
      assert.equal(resolved.pythonExe, join(agentScripts, 'python.exe'))
      assert.ok(!resolved.pythonExe.includes('env\\python\\venv'), 'Must NEVER point at locked OpenViking base venv!')

      const binDir = join(root, 'bin')
      const { resolverScript } = writeAgentPythonShims(binDir, fakeHome, 'win32', 'C:\\App\\DSH.exe')
      assert.ok(existsSync(resolverScript))
      assert.ok(existsSync(join(binDir, 'python.cmd')))
      assert.ok(existsSync(join(binDir, 'pip.cmd')))
      assert.match(readFileSync(join(binDir, 'python.cmd'), 'utf8'), /ELECTRON_RUN_AS_NODE=1/)
      assert.match(readFileSync(join(binDir, 'pip.cmd'), 'utf8'), /agent-python-shim\.js" pip/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

test('syntax check, cross-platform DSH_HOME isolation, and R03 strict $INSTDIR installer cleanup', () => {
  withCleanIntranetEnv(() => {
    execFileSync(process.execPath, ['--check', 'main.js'], { stdio: 'pipe' })
    execFileSync(process.execPath, ['--check', 'stage-dsh.mjs'], { stdio: 'pipe' })
    execFileSync(process.execPath, ['--check', 'intranet-runtime.js'], { stdio: 'pipe' })
    execFileSync(process.execPath, ['--check', 'session-import.js'], { stdio: 'pipe' })
    JSON.parse(readFileSync('plugins-intranet.json', 'utf8'))
    JSON.parse(readFileSync('intranet-config.json', 'utf8'))
    JSON.parse(readFileSync('intranet-config.example.json', 'utf8'))
    JSON.parse(readFileSync('package.json', 'utf8'))

    const mainSrc = readFileSync('main.js', 'utf8')
    assert.match(mainSrc, /DSH_DESKTOP_USER_DATA/, 'main.js must support DSH_DESKTOP_USER_DATA override')
    assert.match(mainSrc, /DSH_HOME:\s*dshHomeDir\(\)/, 'main.js must propagate isolated DSH_HOME to DSH server and CLI')
    assert.match(mainSrc, /从原 DSH 导入历史会话/, 'main.js must expose menu action to import legacy DSH sessions')
    assert.match(mainSrc, /redactLogTokens/, 'main.js must redact session tokens before writing to dsh-server.log (Issue BJ)')
    assert.doesNotMatch(mainSrc, /if\s*\(logStream\)\s*logStream\.write\(text\)/, 'main.js must never write raw unredacted stdout chunks directly to dsh-server.log (Issue BJ)')
    assert.doesNotMatch(mainSrc, /path\.join\(app\.getPath\('home'\),\s*'\.dsh'/, 'main.js must never hardcode ~/.dsh bypassing DSH_HOME')

    // R08 + Full Isolation: Default DSH_HOME is isolated ~/.dsh-mpowerbot while still honoring explicit DSH_HOME env override
    const testerHome = resolve(tmpdir(), 'dsh-tester-home')
    assert.equal(resolveDshHome(testerHome), join(testerHome, '.dsh-mpowerbot'))
    assert.equal(resolveLegacyDshHome(testerHome), join(testerHome, '.dsh'))
    const isolatedHome = resolve(tmpdir(), 'isolated-dsh-home')
    process.env.DSH_HOME = isolatedHome
    assert.equal(resolveDshHome(testerHome), isolatedHome)

    // Preset plugins regression: keep upstream full presets (minus dsh-ssh) + dsh-personal-knowledge, and default stage flavor to intranet
    const intranetPlugins = JSON.parse(readFileSync('plugins-intranet.json', 'utf8'))
    assert.ok(intranetPlugins.packages.includes('dsh-better-sidebar'), 'plugins-intranet.json must include dsh-better-sidebar')
    assert.ok(intranetPlugins.packages.includes('@linxin666/dsh-client-ui-task-board'), 'plugins-intranet.json must include task-board')
    assert.ok(intranetPlugins.packages.includes('dsh-personal-knowledge'), 'plugins-intranet.json must include dsh-personal-knowledge')
    assert.ok(!intranetPlugins.packages.includes('@linxin666/dsh-ssh'), 'plugins-intranet.json must exclude @linxin666/dsh-ssh')
    assert.ok((intranetPlugins.carry || []).includes('@huanlin/dsh-plugin-better-locale'), 'plugins-intranet.json must carry better-locale')
    assert.equal(intranetPlugins.dshVersion, '0.2.2-rc.5', 'plugins-intranet.json must pin compatible dshVersion')
    assert.equal(intranetPlugins.pinnedVersions?.['@linxin666/dsh-client-ui-task-board'], '0.4.21', 'task-board must be pinned to 0.4.21 compatible with dsh 0.2.2-rc.5')
    assert.equal(intranetPlugins.pinnedVersions?.['dsh-better-sidebar'], '0.33.0')
    assert.equal(intranetPlugins.pinnedVersions?.['@huanlin/dsh-plugin-better-locale'], '0.1.0')
    const stageSrc = readFileSync('stage-dsh.mjs', 'utf8')
    assert.match(stageSrc, /process\.env\.DSH_FLAVOR\s*\|\|\s*'intranet'/, 'stage-dsh.mjs must default DSH_FLAVOR to intranet')
    assert.match(stageSrc, /pluginsManifest\.dshVersion/, 'stage-dsh.mjs must honor pinned dshVersion')
    assert.match(stageSrc, /pinnedVersions\[pkgName\]/, 'stage-dsh.mjs must honor pinnedVersions for preset plugins')
    assert.match(stageSrc, /liveFlags\s*=\s*\[\.\.\.baseFlags,\s*'--force'/, 'stage-dsh.mjs live install must pass --force')
    assert.match(stageSrc, /openviking-dsh-memory-plugin-/, 'stage-dsh.mjs must unpack bundled @openviking/dsh-memory-plugin offline')
    assert.match(stageSrc, /@openviking', 'dsh-memory-plugin', 'package\.json'/, 'stage-dsh.mjs must assert @openviking/dsh-memory-plugin presence')

    // R03: NSIS installer must NEVER use global taskkill /IM across instances
    const nshSrc = readFileSync(join('build', 'installer.nsh'), 'utf8')
    assert.doesNotMatch(nshSrc, /taskkill\s+\/F(?:\s+\/T)?\s+\/IM/i, 'installer.nsh must NOT globally kill processes by image name')
    assert.match(nshSrc, /ExecutablePath\.StartsWith\(\$\$inst/, 'installer.nsh must scope cleanup strictly to $INSTDIR')
    assert.match(nshSrc, /customCheckScopedRunning/, 'installer.nsh must check running instances scoped to $INSTDIR')
  })
})

test('session-import safely imports legacy ~/.dsh workspaces/sessions/attachments into ~/.dsh-mpowerbot without touching profiles or secrets', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-session-import-'))
  try {
    const legacy = join(root, '.dsh')
    const isolated = join(root, '.dsh-mpowerbot')
    mkdirSync(join(legacy, 'storages'), { recursive: true })
    mkdirSync(join(legacy, 'profiles', 'web'), { recursive: true })
    mkdirSync(join(legacy, 'sessions', '--C-Users-test-projA--', 'session-1111'), { recursive: true })
    mkdirSync(join(legacy, 'sessions', '--C-Users-test-projA--', 'session-2222'), { recursive: true })
    mkdirSync(join(legacy, 'sessions', '--C-Users-test-.dsh-personal-knowledge-pipeline-abc-collect--', 'session-9999'), { recursive: true })
    mkdirSync(join(legacy, 'attachments', 'v1', 'ab'), { recursive: true })

    writeFileSync(join(legacy, '.credentials.yaml'), 'secret: DO_NOT_COPY\n', 'utf8')
    writeFileSync(join(legacy, 'profiles', 'web', 'package.json'), '{"name":"legacy-profile"}\n', 'utf8')
    writeFileSync(join(legacy, 'sessions', '--C-Users-test-projA--', 'session-1111', 'events.jsonl'), '{"msg":"hello"}\n', 'utf8')
    writeFileSync(join(legacy, 'sessions', '--C-Users-test-projA--', 'session-2222', 'events.jsonl'), '{"msg":"world"}\n', 'utf8')
    writeFileSync(join(legacy, 'sessions', '--C-Users-test-.dsh-personal-knowledge-pipeline-abc-collect--', 'session-9999', 'events.jsonl'), '{"msg":"internal"}\n', 'utf8')
    writeFileSync(join(legacy, 'attachments', 'v1', 'ab', 'img.png'), 'PNG_DATA', 'utf8')
    writeFileSync(join(legacy, 'storages', 'workspace.json'), JSON.stringify({
      unit: { name: 'workspace', version: 2 },
      global: {
        initialized: true,
        defaultWorkspaceId: 'ws-projA',
        workspaceIds: ['ws-projA', 'ws-internal-pipe'],
        archivedSessionIds: ['session-2222'],
        pinnedSessionIds: ['session-1111'],
      },
      tables: {
        workspaces: {
          'ws-projA': {
            path: 'C:\\Users\\test\\projA',
            title: 'projA',
            sessionIds: ['session-1111', 'session-2222'],
            createdAt: '2026-12-01T00:00:00Z',
            updatedAt: '2026-12-07T00:00:00Z',
          },
          'ws-internal-pipe': {
            path: 'C:\\Users\\test\\.dsh\\personal-knowledge\\pipeline\\abc\\collect',
            title: '助手业务任务',
            sessionIds: ['session-9999'],
          },
        },
      },
    }, null, 2), 'utf8')

    // Pre-seed isolated target with session-1111 modified to verify append-only NEVER overwrites existing session!
    mkdirSync(join(isolated, 'sessions', '--C-Users-test-projA--', 'session-1111'), { recursive: true })
    writeFileSync(join(isolated, 'sessions', '--C-Users-test-projA--', 'session-1111', 'events.jsonl'), '{"msg":"existing-target"}\n', 'utf8')

    const preview = inspectLegacyDshSessions(legacy, isolated)
    assert.equal(preview.available, true)
    assert.equal(preview.totalWorkspaces, 1)
    assert.equal(preview.internalSkippedWorkspaces, 1)
    assert.equal(preview.totalSessions, 2)
    assert.equal(preview.newSessions, 1)
    assert.equal(preview.skippedExistingSessions, 1)

    const res1 = importLegacyDshSessions(legacy, isolated)
    assert.equal(res1.ok, true)
    assert.equal(res1.importedWorkspaces, 1)
    assert.equal(res1.importedSessions, 1)
    assert.equal(res1.skippedSessions, 1)
    assert.equal(res1.copiedAttachments, 1)

    // Verify existing session-1111 was NOT overwritten, new session-2222 & attachment WERE copied
    assert.equal(readFileSync(join(isolated, 'sessions', '--C-Users-test-projA--', 'session-1111', 'events.jsonl'), 'utf8'), '{"msg":"existing-target"}\n')
    assert.equal(readFileSync(join(isolated, 'sessions', '--C-Users-test-projA--', 'session-2222', 'events.jsonl'), 'utf8'), '{"msg":"world"}\n')
    assert.equal(readFileSync(join(isolated, 'attachments', 'v1', 'ab', 'img.png'), 'utf8'), 'PNG_DATA')

    // Verify internal pipeline workspace & credentials & profiles were NEVER copied!
    assert.equal(existsSync(join(isolated, '.credentials.yaml')), false)
    assert.equal(existsSync(join(isolated, 'profiles', 'web', 'package.json')), false)
    assert.equal(existsSync(join(isolated, 'sessions', '--C-Users-test-.dsh-personal-knowledge-pipeline-abc-collect--')), false)

    const mergedWs = JSON.parse(readFileSync(join(isolated, 'storages', 'workspace.json'), 'utf8'))
    assert.deepEqual(Object.keys(mergedWs.tables.workspaces), ['ws-projA'])
    assert.deepEqual(mergedWs.global.archivedSessionIds, ['session-2222'])
    assert.deepEqual(mergedWs.global.pinnedSessionIds, ['session-1111'])

    // Idempotent second run imports 0 new workspaces/sessions/attachments
    const res2 = importLegacyDshSessions(legacy, isolated)
    assert.equal(res2.importedWorkspaces, 0)
    assert.equal(res2.importedSessions, 0)
    assert.equal(res2.copiedAttachments, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Step 0 sidebar SSO hook allows loopback LNA + localhost certs, cleans UA, preserves security, and logs redacted probe events', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-sidebar-sso-'))
  try {
    // Partition determinism & persist: prefix
    const p1 = computeSidebarPartition('workspace:a')
    const p2 = computeSidebarPartition('workspace:a')
    const p3 = computeSidebarPartition('workspace:b')
    assert.equal(p1, p2)
    assert.notEqual(p1, p3)
    assert.ok(p1.startsWith('persist:mpowerbot-sidebar-'))

    // User-Agent cleanup strips app product name + Electron token and appends Edg/<chromeVer>
    const ua = cleanSidebarUserAgent(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DeepSeek Harness mPowerBot/0.2.14-mpowerbot.12 Chrome/146.0.0.0 Electron/44.0.0 Safari/537.36',
    )
    assert.equal(
      ua,
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36 Edg/146.0.0.0',
    )

    // Mock Electron Session
    let permReqHandler = null
    let permCheckHandler = null
    let certVerifyProc = null
    let completedListener = null
    let errorListener = null
    let onBeforeRequestTouched = false
    let currentUa = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) deepseek-harness-mpowerbot/0.2.14 Chrome/146.0.0.0 Electron/44.0.0 Safari/537.36'
    const fakeSession = {
      getUserAgent: () => currentUa,
      setUserAgent: (next) => { currentUa = next },
      getStoragePath: () => join(root, 'Partitions', 'mpowerbot'),
      setPermissionRequestHandler: (fn) => { permReqHandler = fn },
      setPermissionCheckHandler: (fn) => { permCheckHandler = fn },
      setCertificateVerifyProc: (fn) => { certVerifyProc = fn },
      webRequest: {
        onBeforeRequest: () => { onBeforeRequestTouched = true },
        onCompleted: (_filter, fn) => { completedListener = fn },
        onErrorOccurred: (_filter, fn) => { errorListener = fn },
      },
    }

    configureSidebarSsoSession(fakeSession, {
      userDataDir: root,
      probeLog: true,
      getAppHostUrl: () => 'http://127.0.0.1:45678/',
    })

    // Must NEVER overwrite browser-guests.js onBeforeRequest security handler
    assert.equal(onBeforeRequestTouched, false)
    assert.match(currentUa, /Chrome\/146\.0\.0\.0 Safari\/537\.36 Edg\/146\.0\.0\.0$/)
    assert.doesNotMatch(currentUa, /Electron\//)

    // Permissions: loopback LNA allowed, geolocation/media strictly denied
    let allowLna = null
    permReqHandler(null, 'local-network-access', (v) => { allowLna = v }, { requestingUrl: 'https://portal.corp.internal/login?secret=123' })
    assert.equal(allowLna, true)
    let allowGeo = null
    permReqHandler(null, 'geolocation', (v) => { allowGeo = v }, { requestingUrl: 'https://portal.corp.internal/login' })
    assert.equal(allowGeo, false)
    assert.equal(permCheckHandler(null, 'loopback-network', 'https://portal.corp.internal'), true)
    assert.equal(permCheckHandler(null, 'geolocation', 'https://portal.corp.internal'), false)

    // Cert verify: localhost allowed (0), external host keeps Chromium default (-3)
    let certLocal = null
    certVerifyProc({ hostname: 'localhost', verificationResult: 'net::ERR_CERT_AUTHORITY_INVALID', errorCode: -202 }, (code) => { certLocal = code })
    assert.equal(certLocal, 0)
    let certExt = null
    certVerifyProc({ hostname: 'portal.corp.internal', verificationResult: 'net::OK', errorCode: 0 }, (code) => { certExt = code })
    assert.equal(certExt, -3)

    // Loopback webRequest probe: logs localhost:18080 without query string, skips DSH own port
    completedListener({ url: 'https://localhost:18080/getSpesInfo?token=TOPSECRET', method: 'GET', statusCode: 200, resourceType: 'xhr' })
    completedListener({ url: 'http://127.0.0.1:45678/api/sessions', method: 'GET', statusCode: 200, resourceType: 'xhr' })
    errorListener({ url: 'https://localhost:18080/getSpesInfo?ticket=ABC', method: 'POST', error: 'net::ERR_CONNECTION_REFUSED', resourceType: 'xhr' })

    const logText = readFileSync(join(root, 'sidebar-sso-probe.log'), 'utf8')
    assert.match(logText, /"event":"session-configured"/)
    assert.match(logText, /"permission":"local-network-access","allow":true/)
    assert.match(logText, /"event":"cert-verify","hostname":"localhost".*"action":"allow-loopback"/)
    assert.match(logText, /"origin":"https:\/\/localhost:18080","pathname":"\/getSpesInfo","statusCode":200/)
    assert.match(logText, /"event":"loopback-error".*"error":"net::ERR_CONNECTION_REFUSED"/)
    assert.doesNotMatch(logText, /TOPSECRET|secret=123|ticket=ABC|45678/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
