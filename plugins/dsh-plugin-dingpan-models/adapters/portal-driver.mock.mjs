/**
 * Offline Mock driver for outer-net development, UI verification, and automated tests.
 * Enabled automatically when DINGPAN_MOCK=1 or injected in tests.
 * Scenarios via DINGPAN_MOCK_SCENARIO:
 * - 'ok' (default): all 3 models succeed with shared key and distinct per-model Base URLs
 * - 'sso': fails headless with SSO_LOGIN_REQUIRED; succeeds when headless=false (interactive login)
 * - 'partial': LLM & Embedding succeed, VL fails
 * - 'unreachable': returns PORTAL_UNREACHABLE
 */
export async function applyAndFetchCredentials({ models, headless = true }) {
  const scenario = String(process.env.DINGPAN_MOCK_SCENARIO || 'ok').trim().toLowerCase()
  if (scenario === 'unreachable') {
    return {
      ok: false,
      errorCode: 'PORTAL_UNREACHABLE',
      message: '无法连接鼎磐平台，请检查企业内网连接。',
    }
  }
  if (scenario === 'sso' && headless) {
    return {
      ok: false,
      errorCode: 'SSO_LOGIN_REQUIRED',
      message: '检测到 W3 登录态已过期，请点击按钮在可见 Edge 窗口完成一次登录。',
    }
  }

  const endOfDay = new Date()
  endOfDay.setHours(23, 59, 59, 999)
  const sharedApiKey = process.env.DINGPAN_MOCK_KEY || 'sk-dingpan-mock-fixed-shared-key-2026'

  const baseUrls = {
    llm: 'http://dingpan.digitalpower.huawei.com/MaasPlatform/deepseek-v4-flash/v1',
    vl: 'http://dingpan.digitalpower.huawei.com/MaasPlatform/qwen-3-vl/v1',
    embedding: 'http://dingpan.digitalpower.huawei.com/MaasPlatform/v1',
  }

  const results = (models || []).map(m => {
    if (scenario === 'partial' && m.role === 'vl') {
      return {
        role: m.role,
        name: m.name,
        modelId: m.name,
        baseUrl: '',
        status: 'error',
        error: '模拟 VL 模型申请暂未通过。',
      }
    }
    return {
      role: m.role,
      name: m.name,
      modelId: m.role === 'embedding' ? 'Qwen3-Embedding-4B' : m.name,
      baseUrl: baseUrls[m.role] || 'http://dingpan.digitalpower.huawei.com/MaasPlatform/v1',
      status: 'ready',
      ...(m.role === 'embedding' ? { dimension: m.defaultDimension || 2560 } : {}),
      ...(m.role === 'vl' ? { supportsImage: true } : {}),
      error: null,
    }
  })

  return {
    ok: true,
    sharedApiKey,
    expiresAt: endOfDay.toISOString(),
    models: results,
  }
}
