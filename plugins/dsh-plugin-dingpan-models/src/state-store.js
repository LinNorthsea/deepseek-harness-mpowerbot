import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const DEFAULT_POLICY = Object.freeze({
  mode: 'hybrid', // 'hybrid' | 'unlock_only' | 'manual'
  dailyTime: '00:01',
  unlockDelaySeconds: 30,
})

const VALID_MODES = new Set(['hybrid', 'unlock_only', 'manual'])
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/

export function localDateKey(date = new Date()) {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

export function normalizePolicy(input = {}, fallback = DEFAULT_POLICY) {
  const base = { ...DEFAULT_POLICY, ...(fallback || {}) }
  const mode = VALID_MODES.has(input?.mode) ? input.mode : base.mode
  const dailyTime = typeof input?.dailyTime === 'string' && TIME_RE.test(input.dailyTime.trim())
    ? input.dailyTime.trim()
    : base.dailyTime
  const rawDelay = input?.unlockDelaySeconds ?? base.unlockDelaySeconds
  const numDelay = Number(rawDelay)
  const unlockDelaySeconds = Number.isFinite(numDelay)
    ? Math.min(300, Math.max(5, Math.round(numDelay)))
    : base.unlockDelaySeconds
  return { mode, dailyTime, unlockDelaySeconds }
}

function writeJsonAtomic(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${randomUUID().slice(0, 8)}.tmp`
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8')
  renameSync(tmp, filePath)
}

function defaultState(modelDefs) {
  return {
    schemaVersion: 1,
    policy: { ...DEFAULT_POLICY },
    lastAppliedDate: null,
    lastAppliedAt: null,
    expiresAt: null,
    pendingUnlock: false,
    lastError: null,
    lastErrorCode: null,
    lastSyncFingerprint: null,
    modelStates: Object.fromEntries(modelDefs.map(m => [m.role, { status: 'idle', error: null }])),
  }
}

export function openStateStore(stateDir, modelDefs, { nowFn = () => new Date() } = {}) {
  const statePath = join(stateDir, 'state.json')

  function readRaw() {
    if (!existsSync(statePath)) return defaultState(modelDefs)
    try {
      const parsed = JSON.parse(readFileSync(statePath, 'utf8'))
      const base = defaultState(modelDefs)
      const modelStates = { ...base.modelStates }
      if (parsed?.modelStates && typeof parsed.modelStates === 'object') {
        for (const m of modelDefs) {
          const item = parsed.modelStates[m.role]
          if (item && typeof item === 'object') {
            modelStates[m.role] = {
              status: ['idle', 'ready', 'error'].includes(item.status) ? item.status : 'idle',
              error: typeof item.error === 'string' ? item.error.slice(0, 240) : null,
            }
          }
        }
      }
      return {
        schemaVersion: 1,
        policy: normalizePolicy(parsed?.policy, base.policy),
        lastAppliedDate: typeof parsed?.lastAppliedDate === 'string' ? parsed.lastAppliedDate : null,
        lastAppliedAt: typeof parsed?.lastAppliedAt === 'string' ? parsed.lastAppliedAt : null,
        expiresAt: typeof parsed?.expiresAt === 'string' ? parsed.expiresAt : null,
        pendingUnlock: parsed?.pendingUnlock === true,
        lastError: typeof parsed?.lastError === 'string' ? parsed.lastError.slice(0, 300) : null,
        lastErrorCode: typeof parsed?.lastErrorCode === 'string' ? parsed.lastErrorCode : null,
        lastSyncFingerprint: typeof parsed?.lastSyncFingerprint === 'string' ? parsed.lastSyncFingerprint : null,
        modelStates,
      }
    } catch {
      return defaultState(modelDefs)
    }
  }

  function save(next) {
    // Defense in depth: never persist any API key field in state.json
    const sanitized = {
      schemaVersion: 1,
      policy: normalizePolicy(next.policy),
      lastAppliedDate: next.lastAppliedDate ?? null,
      lastAppliedAt: next.lastAppliedAt ?? null,
      expiresAt: next.expiresAt ?? null,
      pendingUnlock: Boolean(next.pendingUnlock),
      lastError: next.lastError ? String(next.lastError).slice(0, 300) : null,
      lastErrorCode: next.lastErrorCode ?? null,
      lastSyncFingerprint: next.lastSyncFingerprint ?? null,
      modelStates: Object.fromEntries(modelDefs.map(m => {
        const item = next.modelStates?.[m.role]
        return [m.role, {
          status: ['idle', 'ready', 'error'].includes(item?.status) ? item.status : 'idle',
          error: item?.error ? String(item.error).slice(0, 240) : null,
        }]
      })),
    }
    writeJsonAtomic(statePath, sanitized)
    return sanitized
  }

  /**
   * Read state with live daily expiration check: if today's date has moved past `lastAppliedDate`
   * (or `expiresAt` has elapsed), green lights automatically reset to `idle` until renewed.
   */
  function readEffective() {
    const raw = readRaw()
    const now = nowFn()
    const today = localDateKey(now)
    const expiredByClock = raw.expiresAt ? Date.parse(raw.expiresAt) <= now.getTime() : false
    const expiredByDay = Boolean(raw.lastAppliedDate && raw.lastAppliedDate !== today)
    const isFreshToday = Boolean(raw.lastAppliedDate === today && !expiredByClock)
    const modelStates = Object.fromEntries(modelDefs.map(m => {
      const entry = raw.modelStates[m.role] ?? { status: 'idle', error: null }
      if (!isFreshToday && entry.status === 'ready') {
        return [m.role, { status: 'idle', error: null }]
      }
      return [m.role, entry]
    }))
    return { ...raw, expired: expiredByClock || expiredByDay, isFreshToday, today, modelStates }
  }

  return {
    statePath,
    readRaw,
    readEffective,
    save,
    update(mutator) {
      const current = readRaw()
      const next = mutator({ ...current, modelStates: { ...current.modelStates }, policy: { ...current.policy } })
      return save(next)
    },
  }
}
