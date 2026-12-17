import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { localDateKey, normalizePolicy, openStateStore } from './state-store.js'
import { createRenewalScheduler } from './scheduler.js'
import { redactSecret, syncAppliedCredentials } from './sync-engine.js'
import { applyAndFetchCredentials as defaultPortalDriver } from '../adapters/portal-driver.mjs'
import * as defaultModelWriter from '../adapters/dsh-model-writer.mjs'

export const name = 'dingpan-models'
export const inject = ['webServer', 'connection']
export const UNLOCK_SCREEN_IPC = 'dsh-desktop:unlock-screen'

const PLUGIN_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const STATUS_PATH = '/api/dingpan-models/status'

function loadModelsConfig() {
  const raw = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'config', 'models.json'), 'utf8'))
  return {
    portalUrl: typeof raw?.portalUrl === 'string' ? raw.portalUrl.trim() : '',
    models: Array.isArray(raw?.models) ? raw.models : [],
  }
}

async function readJsonBody(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > 65_536) throw new Error('请求体过大。')
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  return text ? JSON.parse(text) : {}
}

export function createDingpanService({
  dshHome,
  modelsConfig = loadModelsConfig(),
  portalDriver = defaultPortalDriver,
  modelWriter = defaultModelWriter,
  nowFn = () => new Date(),
  ctx = null,
  logger = console,
}) {
  const stateDir = join(dshHome, 'dingpan-models')
  const profileDir = join(stateDir, 'edge-profile')
  const cookieStorePath = join(stateDir, 'w3-session-cookies.dpapi.json')
  const store = openStateStore(stateDir, modelsConfig.models, { nowFn })

  let applying = false
  let applyPromise = null

  function getSnapshot() {
    const st = store.readEffective()
    const models = modelsConfig.models.map(def => {
      const mState = st.modelStates[def.role] ?? { status: 'idle', error: null }
      return {
        role: def.role,
        roleLabel: def.roleLabel,
        name: def.name,
        description: def.description,
        status: applying ? 'running' : mState.status,
        error: applying ? null : mState.error,
      }
    })
    const allReady = !applying && models.length > 0 && models.every(m => m.status === 'ready')
    const overallStatus = applying
      ? 'applying'
      : st.lastErrorCode === 'SSO_LOGIN_REQUIRED'
        ? 'sso_required'
        : allReady
          ? 'ready'
          : st.pendingUnlock
            ? 'pending_unlock'
            : models.some(m => m.status === 'error')
              ? 'error'
              : 'idle'

    return {
      overallStatus,
      applying,
      models,
      policy: st.policy,
      lastAppliedAt: st.lastAppliedAt,
      expiresAt: st.isFreshToday ? st.expiresAt : null,
      pendingUnlock: st.pendingUnlock,
      lastError: applying ? null : st.lastError,
      lastErrorCode: applying ? null : st.lastErrorCode,
    }
  }

  async function runApply({ headless = true, forceSync = false, reason = 'manual' } = {}) {
    if (applyPromise) {
      const sharedOutcome = await applyPromise
      return { ...sharedOutcome, snapshot: getSnapshot() }
    }
    applying = true
    applyPromise = (async () => {
      let secret = ''
      try {
        const res = await portalDriver({
          models: modelsConfig.models,
          portalUrl: modelsConfig.portalUrl,
          profileDir,
          cookieStorePath,
          headless,
          reason,
        })
        if (!res || res.ok !== true) {
          const errorCode = res?.errorCode || 'APPLY_FAILED'
          const message = String(res?.message || '鼎磐申请未成功。').slice(0, 260)
          store.update(cur => ({
            ...cur,
            lastError: message,
            lastErrorCode: errorCode,
            pendingUnlock: reason === 'daily_schedule' && errorCode === 'SSO_LOGIN_REQUIRED' ? true : cur.pendingUnlock,
            modelStates: Object.fromEntries(modelsConfig.models.map(m => [
              m.role,
              {
                status: errorCode === 'SSO_LOGIN_REQUIRED' ? 'error' : (cur.modelStates[m.role]?.status || 'idle'),
                error: errorCode === 'SSO_LOGIN_REQUIRED' ? '需登录授权' : message,
              },
            ])),
          }))
          return { ok: false, errorCode, message }
        }

        secret = String(res.sharedApiKey || '')
        const curRaw = store.readRaw()
        const syncOutcome = await syncAppliedCredentials({
          result: res,
          prevFingerprint: curRaw.lastSyncFingerprint,
          force: forceSync,
          dshHome,
          ctx,
          writer: modelWriter,
        })

        const now = nowFn()
        const byRole = new Map((res.models || []).map(item => [item.role, item]))
        const nextModelStates = Object.fromEntries(modelsConfig.models.map(def => {
          const item = byRole.get(def.role)
          if (!item) return [def.role, { status: 'error', error: '未返回模型结果' }]
          return [def.role, {
            status: item.status === 'ready' ? 'ready' : 'error',
            error: item.error ? redactSecret(item.error, secret) : null,
          }]
        }))
        const allOk = Object.values(nextModelStates).every(v => v.status === 'ready')
        const firstErr = Object.values(nextModelStates).find(v => v.error)?.error || null

        store.update(cur => ({
          ...cur,
          lastAppliedDate: allOk ? localDateKey(now) : cur.lastAppliedDate,
          lastAppliedAt: now.toISOString(),
          expiresAt: res.expiresAt || null,
          pendingUnlock: false,
          lastError: allOk ? null : firstErr,
          lastErrorCode: allOk ? null : 'PARTIAL_FAILED',
          lastSyncFingerprint: syncOutcome.fingerprint,
          modelStates: nextModelStates,
        }))

        return { ok: allOk, syncOutcome }
      } catch (err) {
        const message = redactSecret(err?.message || String(err), secret).slice(0, 260)
        store.update(cur => ({
          ...cur,
          lastError: message,
          lastErrorCode: 'APPLY_FAILED',
        }))
        return { ok: false, errorCode: 'APPLY_FAILED', message }
      } finally {
        applying = false
        applyPromise = null
      }
    })()
    const outcome = await applyPromise
    return { ...outcome, snapshot: getSnapshot() }
  }

  const scheduler = createRenewalScheduler({
    store,
    nowFn,
    logger,
    onTrigger: ({ reason, headless }) => runApply({ reason, headless }),
  })

  function savePolicy(input) {
    const nextPolicy = normalizePolicy(input, store.readRaw().policy)
    store.update(cur => ({
      ...cur,
      policy: nextPolicy,
      pendingUnlock: nextPolicy.mode === 'manual' ? false : cur.pendingUnlock,
    }))
    scheduler.resetDailyAttempt()
    return getSnapshot()
  }

  return {
    getSnapshot,
    runApply,
    savePolicy,
    scheduler,
    dispose() {
      scheduler.dispose()
    },
  }
}

export function apply(ctx) {
  const dshHome = resolve(process.env.DSH_HOME?.trim() || join(homedir(), '.dsh'))
  const service = createDingpanService({
    dshHome,
    ctx,
    logger: ctx.logger || console,
  })

  // S3 fix: Cross-version DSH Cordis compatibility (0.2.2-rc.5 AND >=0.2.3 / 0.3.0-rc.2).
  // Capture `connection.authentication` dynamically via child ctx.inject so `connection.admit()`
  // never throws `cannot get property "connection.authentication" without inject` on Official Desktop!
  let admitConnection = ctx.connection
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['connection', 'connection.authentication'], authCtx => {
        admitConnection = authCtx.connection
        authCtx.on?.('dispose', () => {
          if (admitConnection === authCtx.connection) admitConnection = ctx.connection
        })
      })
    } catch { /* older DSH (<0.2.3) or unit test stub */ }
  }

  async function admitOwnerRequest(request, routePeer = null) {
    if (routePeer?.principal?.kind === 'owner') {
      return { peer: routePeer, rejection: null }
    }
    return await Promise.resolve(admitConnection.admit(request))
  }

  ctx.effect(() => {
    service.scheduler.start()
    const onIpc = message => {
      if (message && typeof message === 'object' && message.type === UNLOCK_SCREEN_IPC) {
        service.scheduler.onScreenUnlock()
      }
    }
    process.on('message', onIpc)
    return () => {
      process.off('message', onIpc)
      service.dispose()
    }
  })

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: STATUS_PATH,
    handler: async (request, response, routePeer) => {
      const send = (code, value) => {
        response.writeHead(code, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        })
        response.end(JSON.stringify(value))
      }
      try {
        const admission = await admitOwnerRequest(request, routePeer)
        if (!admission?.peer || admission.peer.principal?.kind !== 'owner') {
          send(admission?.rejection ?? 403, { error: '需要 DSH 本机用户认证。' })
          return
        }
        if (request.method === 'GET') {
          send(200, service.getSnapshot())
          return
        }
        if (request.method !== 'POST') {
          send(405, { error: '请求方法不受支持。' })
          return
        }
        const action = request.headers['x-dingpan-action']
        const input = await readJsonBody(request)

        if (action === 'apply') {
          // Interactive=true opens visible Edge for W3 SSO login; default manual click tries headless first
          // or visible when recovering from SSO_LOGIN_REQUIRED
          const current = service.getSnapshot()
          const interactive = input.interactive === true || current.overallStatus === 'sso_required'
          const outcome = await service.runApply({
            headless: !interactive,
            forceSync: input.forceSync === true,
            reason: interactive ? 'manual_interactive' : 'manual',
          })
          send(200, outcome.snapshot)
          return
        }
        if (action === 'save-policy') {
          send(200, service.savePolicy(input))
          return
        }
        if (action === 'trigger-unlock') {
          const result = service.scheduler.onScreenUnlock()
          send(200, { ...service.getSnapshot(), unlockTrigger: result })
          return
        }
        send(400, { error: '未知操作。' })
      } catch (err) {
        send(400, { error: err?.message || '请求处理失败。' })
      }
    },
  }))
}
