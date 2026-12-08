import { mkdirSync } from 'node:fs'
import { applyAndFetchCredentials as runMock } from './portal-driver.mock.mjs'
import { loadSessionCookies, saveSessionCookies } from '../src/cookie-store.js'

/**
 * Pure Node.js `playwright-core` + System Edge (`channel: 'msedge'`) portal driver.
 * Zero Python dependency: runs immediately on first app launch via Electron's embedded Node!
 *
 * Issue AK: Restores DPAPI-encrypted W3 session cookies before navigation and persists refreshed
 * session cookies on success so headless silent renewals complete in 3-4 seconds.
 *
 * INTRANET ADAPTER BOUNDARY:
 * Replace the marked `INTRANET_PORTAL_AUTOMATION` block below with the intranet Dingpan portal URL
 * and DOM selectors (1:1 translation from existing Python Playwright script).
 */
export async function applyAndFetchCredentials(options) {
  if (process.env.DINGPAN_MOCK === '1') {
    return runMock(options)
  }

  const {
    models = [],
    portalUrl = '',
    profileDir,
    cookieStorePath = '',
    headless = true,
  } = options || {}

  let playwrightCore
  try {
    playwrightCore = await import('playwright-core')
  } catch {
    return {
      ok: false,
      errorCode: 'PLAYWRIGHT_MISSING',
      message: '运行时缺少 playwright-core 模块，请确认使用完整版 mPowerBot 安装包。',
    }
  }

  const targetUrl = String(portalUrl || process.env.DINGPAN_PORTAL_URL || '').trim()
  if (!targetUrl) {
    return {
      ok: false,
      errorCode: 'APPLY_FAILED',
      message: '尚未配置内网鼎磐平台地址（请在 plugins/dsh-plugin-dingpan-models/config/models.json 中填写 portalUrl 并对接页面选择器）。',
    }
  }

  mkdirSync(profileDir, { recursive: true })
  let context = null
  try {
    context = await playwrightCore.chromium.launchPersistentContext(profileDir, {
      channel: 'msedge',
      headless: Boolean(headless),
      ignoreHTTPSErrors: true,
      viewport: { width: 1280, height: 840 },
    })

    // Issue AK: Restore DPAPI-encrypted W3 session cookies so headless Edge retains SSO login across runs.
    if (cookieStorePath) {
      try {
        const savedCookies = await loadSessionCookies(cookieStorePath)
        if (savedCookies.length > 0) await context.addCookies(savedCookies)
      } catch { /* best-effort cookie restore */ }
    }

    const page = context.pages()[0] || await context.newPage()
    page.setDefaultTimeout(30_000)
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 })

    // Helper for intranet automation block: persist refreshed W3 session cookies right after login/apply.
    const persistSessionCookies = async () => {
      if (!cookieStorePath) return
      try {
        const cookies = await context.cookies()
        await saveSessionCookies(cookieStorePath, cookies)
      } catch { /* best-effort encrypted save */ }
    }

    // ==================== INTRANET_PORTAL_AUTOMATION (START) ====================
    // 内网薄适配区（从内网现有 Python Playwright 脚本 1:1 平移到此）：
    //
    // 提示（Issue AI / AK）：
    // - 禁止用字符串形式传给 page.evaluate，请直接使用独立 JS 函数传参；
    // - 首次加载模型卡片可能耗时 ~10 秒，建议显式等待卡片出现（超时 30_000ms），点击失败重试一次；
    // - 完成登录或申请成功后务必调用 `await persistSessionCookies()` 保存加密 W3 Session Cookie，
    //   以保障下次后台无头静默续期在 3-4 秒内直接命中登录态。
    //
    // 1) SSO 登录态检查（Issue BA）：
    //    若检测到未登录或跳转至企业 W3 / uniportal 登录页：
    //    - headless === true 时：不要立即放弃！先打开 W3 登录页等待本机安全软件自动登录（超时 20_000ms，内网实测 4 秒完成）；
    //      若超时仍未登录，再返回：{ ok: false, errorCode: 'SSO_LOGIN_REQUIRED', message: '检测到跳转至 W3 登录页' }
    //    - headless === false 时：打开可见 Edge 窗口等待自动登录或人工登录（超时 180_000ms，锁屏下实测 9 秒自动完成）
    //      登录成功后立即调用 `await persistSessionCookies()`。
    //
    // 2) 在单次会话内遍历 `models`（LLM / VL / Embedding），点击申请/续期：
    //    - 匹配名称：优先精确匹配 m.name，其次匹配 m.aliases（忽略大小写与 -/_）
    //    - 若今日已申请生效则视为 ready，跳过重复点击
    //
    // 3) 读取共享 API Key 与各模型各自独立的 Base URL，调用 `await persistSessionCookies()` 后按契约返回：
    //    return {
    //      ok: true,
    //      sharedApiKey,          // 三模型共享的固定 API Key（严禁 console.log 输出！）
    //      expiresAt,             // 今日截止 ISO 时间（如当晚 23:59:59+08:00）
    //      models: models.map(m => ({
    //        role: m.role,        // 'llm' | 'vl' | 'embedding'
    //        name: m.name,
    //        modelId: '...',      // 实际调用使用的模型 ID
    //        baseUrl: '...',      // 该模型独立的 OpenAI 兼容 Base URL
    //        status: 'ready',     // 'ready' | 'error'
    //        ...(m.role === 'embedding' ? { dimension: m.defaultDimension || 2560 } : {}),
    //        ...(m.role === 'vl' ? { supportsImage: true } : {}),
    //        error: null,
    //      })),
    //    }
    void persistSessionCookies
    return {
      ok: false,
      errorCode: 'APPLY_FAILED',
      message: '已成功拉起系统 Edge 打开鼎磐页面，尚需内网 Agent 在 adapters/portal-driver.mjs 中填入页面元素选择器。',
    }
    // ===================== INTRANET_PORTAL_AUTOMATION (END) =====================
  } catch (err) {
    const msg = String(err?.message || err)
    if (/ERR_NAME_NOT_RESOLVED|ERR_CONNECTION_REFUSED|ERR_TIMED_OUT|net::/i.test(msg)) {
      return { ok: false, errorCode: 'PORTAL_UNREACHABLE', message: `无法访问鼎磐平台：${msg.slice(0, 160)}` }
    }
    return { ok: false, errorCode: 'APPLY_FAILED', message: `鼎磐自动申请失败：${msg.slice(0, 180)}` }
  } finally {
    if (context) {
      try { await context.close() } catch { /* ignore */ }
    }
  }
}
