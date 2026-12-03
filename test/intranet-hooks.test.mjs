import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const require = createRequire(import.meta.url)
const {
  loadIntranetConfig,
  writeIntranetNpmrc,
  pnpmRegistryFlag,
  resolveDshHome,
  resolveAgentPythonPaths,
  writeAgentPythonShims,
  applyIntranetServerEnv,
} = require('../intranet-runtime.js')

test('intranet-runtime loads intranet-config.json, writes isolated npmrc, and formats pnpm registry flag', () => {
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

test('intranet-runtime resolves isolated agent-python sandbox via storage-pointer.json and writes dynamic shims', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-intranet-py-'))
  try {
    const fakeHome = join(root, 'home')
    const customData = join(root, 'D_mPowerBot')
    const pointerDir = join(fakeHome, '.dsh', 'personal-knowledge')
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

test('syntax check & side-by-side isolation: main.js respects DSH_HOME and DSH_DESKTOP_USER_DATA', () => {
  execFileSync(process.execPath, ['--check', 'main.js'], { stdio: 'pipe' })
  execFileSync(process.execPath, ['--check', 'stage-dsh.mjs'], { stdio: 'pipe' })
  execFileSync(process.execPath, ['--check', 'intranet-runtime.js'], { stdio: 'pipe' })
  JSON.parse(readFileSync('plugins-intranet.json', 'utf8'))
  JSON.parse(readFileSync('intranet-config.json', 'utf8'))
  JSON.parse(readFileSync('intranet-config.example.json', 'utf8'))
  JSON.parse(readFileSync('package.json', 'utf8'))

  const mainSrc = readFileSync('main.js', 'utf8')
  assert.match(mainSrc, /DSH_DESKTOP_USER_DATA/, 'main.js must support DSH_DESKTOP_USER_DATA override')
  assert.doesNotMatch(mainSrc, /path\.join\(app\.getPath\('home'\),\s*'\.dsh'/, 'main.js must never hardcode ~/.dsh bypassing DSH_HOME')

  const prev = process.env.DSH_HOME
  try {
    delete process.env.DSH_HOME
    assert.equal(resolveDshHome('/home/tester'), join('/home/tester', '.dsh'))
    process.env.DSH_HOME = '/tmp/isolated-dsh-home'
    assert.equal(resolveDshHome('/home/tester'), '/tmp/isolated-dsh-home')
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
  }
})
