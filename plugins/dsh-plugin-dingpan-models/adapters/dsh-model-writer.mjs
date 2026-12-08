import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

/**
 * Windows DPAPI CurrentUser encryption matching `dsh-personal-knowledge/src/embedding-credential.js`
 * (`schema: 1`, `embedding-credential.dpapi.json`). Never writes plaintext secrets to disk.
 */
export function protectDpapi(buffer) {
  if (process.platform !== 'win32') {
    throw new Error('Windows DPAPI 凭据加密需要 Windows 环境。')
  }
  const script = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; " +
    '$data = [Convert]::FromBase64String([Console]::In.ReadToEnd()); ' +
    '$result = [Security.Cryptography.ProtectedData]::Protect($data, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser); ' +
    '[Console]::Write([Convert]::ToBase64String($result))'
  const executable = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return new Promise((res, rej) => {
    const fail = () => rej(new Error('Windows DPAPI 加密 Embedding 凭据失败。'))
    const child = spawn(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64')], {
      signal: AbortSignal.timeout(15_000),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    let output = ''
    child.stdout.setEncoding('ascii').on('data', chunk => { output += chunk })
    child.stdin.on('error', fail)
    child.on('error', fail)
    child.on('close', code => code === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(output)
      ? res(Buffer.from(output, 'base64')) : fail())
    child.stdin.end(buffer.toString('base64'))
  })
}

function writeJsonAtomic(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${randomUUID().slice(0, 8)}.tmp`
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8')
  renameSync(tmp, filePath)
}

/**
 * Resolve mPowerBot `dataRoot` from `<DSH_HOME>/personal-knowledge/storage-pointer.json`.
 */
export function resolveMpowerBotDataRoot(dshHome) {
  try {
    const pointerPath = join(dshHome, 'personal-knowledge', 'storage-pointer.json')
    if (!existsSync(pointerPath)) return null
    const parsed = JSON.parse(readFileSync(pointerPath, 'utf8'))
    const dir = typeof parsed?.dataRoot === 'string' && parsed.dataRoot.trim() ? resolve(parsed.dataRoot.trim()) : null
    return dir && existsSync(dir) ? dir : null
  } catch {
    return null
  }
}

/**
 * Built-in sync to mPowerBot Core (`embedding-credential.dpapi.json`, schema: 1).
 * When mPowerBot has already been initialized with a dataRoot, writes directly into
 * `<dataRoot>/embedding-credential.dpapi.json`; otherwise stores an encrypted copy under
 * `<DSH_HOME>/dingpan-models/embedding-credential.dpapi.json` ready for later pickup.
 */
export async function syncMpowerBotEmbedding({ embedding, sharedApiKey, dshHome, protectFn = protectDpapi }) {
  if (!embedding?.baseUrl || !sharedApiKey) return { written: false, reason: 'missing_embedding_or_key' }
  const dataRoot = resolveMpowerBotDataRoot(dshHome)
  const targetDir = dataRoot || join(dshHome, 'dingpan-models')
  // Match intranet contract (Section 9.6): stage as pending-embedding.dpapi.json before mPowerBot initializes dataRoot,
  // and write directly to <dataRoot>/embedding-credential.dpapi.json once mPowerBot is configured.
  const targetFile = join(targetDir, dataRoot ? 'embedding-credential.dpapi.json' : 'pending-embedding.dpapi.json')

  if (process.platform !== 'win32' && protectFn === protectDpapi) {
    // Non-Windows dev/test fallback: skip DPAPI write unless test injects protectFn
    return { written: false, reason: 'non_win32', targetDir }
  }

  const cleanEndpoint = String(embedding.baseUrl).trim()
  const cleanKey = String(sharedApiKey).trim()
  // Issue AP: Match dsh-personal-knowledge/src/embedding-credential.js exact DPAPI plaintext JSON contract:
  // `{ endpoint, key }` (NOT raw string!), verified by cross-module integration test.
  const encrypted = await protectFn(Buffer.from(JSON.stringify({ endpoint: cleanEndpoint, key: cleanKey }), 'utf8'))
  const entry = {
    schema: 1,
    endpoint: cleanEndpoint,
    model: String(embedding.modelId || embedding.name || 'Qwen3-Embedding-4B').trim(),
    dimension: Number(embedding.dimension) || 2560,
    revision: randomUUID(),
    ciphertext: encrypted.toString('base64'),
    updatedAt: new Date().toISOString(),
  }
  writeJsonAtomic(targetFile, entry)
  return { written: true, targetFile, attachedToMpowerBot: Boolean(dataRoot) }
}

/**
 * Issue AH: Cordis throws `cannot get property "<name>" without inject` when accessing optional
 * services via direct property lookup (`ctx.credentials`). Always resolve optional services via
 * Cordis's named lookup (`ctx.get(serviceName)`) so plugins remain decoupled and crash-free.
 */
export function getCordisService(ctx, serviceName) {
  if (!ctx || !serviceName) return null
  try {
    if (typeof ctx.get === 'function') {
      const svc = ctx.get(serviceName)
      if (svc != null) return svc
    }
  } catch { /* ignore */ }
  try {
    if (typeof ctx.root?.get === 'function') {
      const svc = ctx.root.get(serviceName)
      if (svc != null) return svc
    }
  } catch { /* ignore */ }
  return null
}

/**
 * INTRANET ADAPTER BOUNDARY (DSH LLM / VL Model Registration):
 * Upsert LLM & VL models (each with its own Base URL + sharedApiKey) into DSH's global model config,
 * matching the intranet `dsh-hw-llm-adapter` plugin's write mechanism.
 *
 * Default outer-net implementation persists non-secret model metadata under
 * `<DSH_HOME>/dingpan-models/synced-dsh-models.json` (NEVER writing plaintext key!).
 * Intranet Agent: wire the actual DSH provider registration call inside the marked block below,
 * using `getCordisService(ctx, 'credentials')` / `getCordisService(ctx, 'configEditor')` instead of
 * direct property access on `ctx` (Issue AH).
 */
export async function upsertDshModels({ models, sharedApiKey, dshHome, ctx }) {
  // ==================== INTRANET_DSH_MODEL_WRITER (START) ====================
  // 参考内网已有插件 `dsh-hw-llm-adapter`，将 `models`（每个模型含 role/name/modelId/baseUrl/supportsImage）
  // 与 `sharedApiKey` 写入 DSH 的模型提供方配置（或通过 `getCordisService(ctx, ...)` 热生效）。
  // 注意（Issue AH）：严禁直接属性访问 `ctx.credentials` 等未声明 inject 的服务，统一使用 `getCordisService(ctx, name)`。
  // 严禁将 sharedApiKey 写入日志或任何普通非受保护文件。
  void sharedApiKey
  void ctx
  void getCordisService
  // ===================== INTRANET_DSH_MODEL_WRITER (END) =====================

  const receiptPath = join(dshHome, 'dingpan-models', 'synced-dsh-models.json')
  writeJsonAtomic(receiptPath, {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    models: (models || []).map(m => ({
      role: m.role,
      name: m.name,
      modelId: m.modelId || m.name,
      baseUrl: m.baseUrl,
      supportsImage: m.role === 'vl' ? true : Boolean(m.supportsImage),
    })),
  })
  return { ok: true, count: (models || []).length }
}
