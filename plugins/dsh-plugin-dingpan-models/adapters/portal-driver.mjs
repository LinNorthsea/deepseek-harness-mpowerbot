import { mkdirSync } from 'node:fs'
import { applyAndFetchCredentials as runMock } from './portal-driver.mock.mjs'

/**
 * Pure Node.js `playwright-core` + System Edge (`channel: 'msedge'`) portal driver.
 * Zero Python dependency: runs immediately on first app launch via Electron's embedded Node!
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

    const page = context.pages()[0] || await context.newPage()
    page.setDefaultTimeout(30_000)
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 })

    // ==================== INTRANET_PORTAL_AUTOMATION (START) ====================
    // 内网薄适配区（从内网现有 Python Playwright 脚本 1:1 平移到此）：
    //
    // 1) SSO 登录态检查：
    //    若检测到跳转到企业 W3 / uniportal 登录页：
    //    - headless === true 时立即返回：{ ok: false, errorCode: 'SSO_LOGIN_REQUIRED', message: '检测到跳转至 W3 登录页' }
    //    - headless === false 时等待用户在可见 Edge 窗口完成登录（如 page.waitForURL(...)，超时 180_000ms）
    //
    // 2) 在单次会话内遍历 `models`（LLM / VL / Embedding），点击申请/续期：
    //    - 匹配名称：优先精确匹配 m.name，其次匹配 m.aliases（忽略大小写与 -/_）
    //    - 若今日已申请生效则视为 ready，跳过重复点击
    //
    // 3) 读取共享 API Key 与各模型各自独立的 Base URL，按下方标准契约返回：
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
