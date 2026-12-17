import { localDateKey } from './state-store.js'

function hhmm(date) {
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

/**
 * Dual-mode daily auto-renewal scheduler:
 * - hybrid (default): silent headless apply at `dailyTime` (00:01); if SSO fails while screen locked
 *   or machine was asleep/off, automatically retries `unlockDelaySeconds` (30s) after screen unlock.
 * - unlock_only: skips night schedule, runs once per calendar day `unlockDelaySeconds` after unlock.
 * - manual: no automatic triggers.
 * Strictly deduplicated per calendar day once all models succeed.
 */
export function createRenewalScheduler({
  store,
  onTrigger,
  nowFn = () => new Date(),
  setTimer = (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t },
  clearTimer = id => clearTimeout(id),
  setIntervalFn = (fn, ms) => { const t = setInterval(fn, ms); t.unref?.(); return t },
  clearIntervalFn = id => clearInterval(id),
  tickIntervalMs = 30_000,
  logger = console,
}) {
  let intervalId = null
  let unlockTimerId = null
  let startupTimerId = null
  let lastAutoAttemptDate = null
  let lastTickWallMs = null
  let disposed = false

  function clearUnlockTimer() {
    if (unlockTimerId != null) {
      clearTimer(unlockTimerId)
      unlockTimerId = null
    }
  }

  function clearStartupTimer() {
    if (startupTimerId != null) {
      clearTimer(startupTimerId)
      startupTimerId = null
    }
  }

  async function runScheduled(reason) {
    if (disposed) return null
    const st = store.readEffective()
    if (st.policy.mode === 'manual') return { skipped: 'manual' }
    if (st.isFreshToday && Object.values(st.modelStates).every(m => m.status === 'ready')) {
      return { skipped: 'already_fresh_today' }
    }
    try {
      // Issue BA: Try silent headless first (which also attempts 4s W3 auto-login); if SSO still requires
      // a visible browser window, automatically fall back once to headless=false (verified working even on lock screen).
      const first = await onTrigger({ reason, headless: true })
      if (first && first.ok === false && first.errorCode === 'SSO_LOGIN_REQUIRED' && !disposed) {
        return await onTrigger({ reason: `${reason}_visible_fallback`, headless: false })
      }
      return first
    } catch (err) {
      logger?.warn?.('dingpan-models: scheduled renewal error', err)
      return { ok: false, error: err?.message || String(err) }
    }
  }

  async function tick() {
    if (disposed) return { skipped: 'disposed' }
    const now = nowFn()
    const nowMs = now.getTime()
    // Official Desktop standalone resume detection (no shell IPC required):
    // A wall-clock jump > max(3 * tickIntervalMs, 120s) indicates sleep/hibernation resume!
    const wokeFromSleep = lastTickWallMs != null && (nowMs - lastTickWallMs) > Math.max(tickIntervalMs * 3, 120_000)
    lastTickWallMs = nowMs
    if (wokeFromSleep) {
      const wakeRes = onScreenUnlock()
      if (wakeRes?.scheduled) return { wokeFromSleep: true, ...wakeRes }
    }
    const today = localDateKey(now)
    const st = store.readEffective()
    if (st.policy.mode !== 'hybrid') return { skipped: 'not_hybrid' }
    if (st.isFreshToday && Object.values(st.modelStates).every(m => m.status === 'ready')) {
      return { skipped: 'already_fresh_today' }
    }
    if (st.pendingUnlock) return { skipped: 'waiting_unlock' }
    if (lastAutoAttemptDate === today) return { skipped: 'already_attempted_today' }
    if (hhmm(now) < st.policy.dailyTime) return { skipped: 'before_daily_time' }

    lastAutoAttemptDate = today
    const res = await runScheduled('daily_schedule')
    // If silent night renewal failed due to SSO/lock-screen/network, arm unlock fallback automatically
    if (res && res.ok === false && ['SSO_LOGIN_REQUIRED', 'PORTAL_UNREACHABLE', 'APPLY_FAILED'].includes(res.errorCode)) {
      store.update(cur => ({ ...cur, pendingUnlock: true }))
    }
    return res
  }

  function onScreenUnlock() {
    if (disposed) return { scheduled: false, reason: 'disposed' }
    const now = nowFn()
    const st = store.readEffective()
    if (st.policy.mode === 'manual') return { scheduled: false, reason: 'manual' }
    if (st.isFreshToday && Object.values(st.modelStates).every(m => m.status === 'ready')) {
      return { scheduled: false, reason: 'already_fresh_today' }
    }
    const shouldRun = st.policy.mode === 'unlock_only' ||
      st.pendingUnlock ||
      (st.policy.mode === 'hybrid' && hhmm(now) >= st.policy.dailyTime)
    if (!shouldRun) return { scheduled: false, reason: 'not_due' }

    clearUnlockTimer()
    const delayMs = Math.max(1000, st.policy.unlockDelaySeconds * 1000)
    unlockTimerId = setTimer(() => {
      unlockTimerId = null
      void runScheduled('unlock_fallback')
    }, delayMs)
    return { scheduled: true, delayMs }
  }

  function start() {
    if (intervalId != null || disposed) return
    lastTickWallMs = nowFn().getTime()
    intervalId = setIntervalFn(() => { void tick() }, tickIntervalMs)
    // Standalone Official Desktop startup check: catch up missed daily renewal 15s after cold launch
    clearStartupTimer()
    startupTimerId = setTimer(() => {
      startupTimerId = null
      void tick()
    }, 15_000)
  }

  function resetDailyAttempt() {
    lastAutoAttemptDate = null
  }

  function dispose() {
    disposed = true
    clearUnlockTimer()
    clearStartupTimer()
    if (intervalId != null) {
      clearIntervalFn(intervalId)
      intervalId = null
    }
  }

  return {
    start,
    tick,
    onScreenUnlock,
    resetDailyAttempt,
    dispose,
    hasPendingUnlockTimer: () => unlockTimerId != null,
  }
}
