import { createHash } from 'node:crypto'

const sha256 = text => createHash('sha256').update(String(text || '')).digest('hex')

export function redactSecret(text, secret) {
  const raw = String(text || '')
  if (!secret || secret.length < 4) return raw
  return raw.replaceAll(secret, '[REDACTED]')
}

export function computeSyncFingerprint({ sharedApiKey, models }) {
  const normalized = (models || [])
    .filter(m => m && m.status === 'ready')
    .map(m => ({
      role: m.role,
      modelId: m.modelId || m.name,
      baseUrl: String(m.baseUrl || '').trim().replace(/\/+$/, ''),
      dimension: m.dimension ?? null,
    }))
    .sort((a, b) => a.role.localeCompare(b.role))
  return sha256(JSON.stringify({ keyHash: sha256(sharedApiKey), models: normalized }))
}

/**
 * Idempotent credential sync engine:
 * - Writes LLM & VL (each with its own Base URL + shared API key) to DSH via `writer.upsertDshModels`.
 * - Writes Embedding (its own Base URL + shared API key) to mPowerBot DPAPI store via `writer.syncMpowerBotEmbedding`.
 * - Skips redundant target writes when neither sharedApiKey nor any model Base URL changed (unless force=true).
 */
export async function syncAppliedCredentials({
  result,
  prevFingerprint = null,
  force = false,
  dshHome,
  ctx,
  writer,
}) {
  const sharedApiKey = String(result?.sharedApiKey || '').trim()
  if (!sharedApiKey) throw new Error('鼎磐未返回有效的共享 API Key。')
  const readyModels = (result?.models || []).filter(m => m.status === 'ready' && m.baseUrl)
  const fingerprint = computeSyncFingerprint({ sharedApiKey, models: readyModels })

  if (!force && prevFingerprint && fingerprint === prevFingerprint) {
    return { changed: false, fingerprint, dshSynced: false, embeddingSynced: false }
  }

  const dshModels = readyModels.filter(m => m.role === 'llm' || m.role === 'vl')
  const embeddingModel = readyModels.find(m => m.role === 'embedding') || null

  let dshSynced = false
  let embeddingSynced = false
  try {
    if (dshModels.length > 0 && typeof writer?.upsertDshModels === 'function') {
      await writer.upsertDshModels({ models: dshModels, sharedApiKey, dshHome, ctx })
      dshSynced = true
    }
    if (embeddingModel && typeof writer?.syncMpowerBotEmbedding === 'function') {
      await writer.syncMpowerBotEmbedding({ embedding: embeddingModel, sharedApiKey, dshHome, ctx })
      embeddingSynced = true
    }
  } catch (err) {
    throw new Error(redactSecret(err?.message || String(err), sharedApiKey))
  }

  return { changed: true, fingerprint, dshSynced, embeddingSynced }
}
