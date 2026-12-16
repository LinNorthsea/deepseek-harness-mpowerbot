#!/usr/bin/env node
'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { createRequire } = require('node:module')

const repoRoot = path.resolve(__dirname, '..')
const {
  acquireSsoCookiesViaEdge,
  createHostAnonymizer,
  isLoginPageState,
} = require(path.join(repoRoot, 'sidebar-b0-edge-sso.js'))

function parseArgs(argv) {
  const out = {
    url: '',
    control: '',
    outFile: '',
    mode: 'plan1', // plan1 | all | foreground | background
    edgeMode: 'auto', // auto (headless -> offscreen fallback) | headless | offscreen
    partition: '',
    workspace: '',
    manualTakeover: false,
    waitMs: 12000,
    edgeTimeoutMs: 45000,
    skipReadonly: false,
    clearBeforeInject: true,
  }
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--url' && argv[i + 1]) out.url = argv[++i]
    else if (a === '--control' && argv[i + 1]) out.control = argv[++i]
    else if (a === '--out' && argv[i + 1]) out.outFile = argv[++i]
    else if (a === '--mode' && argv[i + 1]) out.mode = argv[++i]
    else if (a === '--edge-mode' && argv[i + 1]) out.edgeMode = argv[++i]
    else if (a === '--partition' && argv[i + 1]) out.partition = argv[++i]
    else if (a === '--workspace' && argv[i + 1]) out.workspace = argv[++i]
    else if (a === '--wait-ms' && argv[i + 1]) out.waitMs = Number(argv[++i]) || 12000
    else if (a === '--edge-timeout-ms' && argv[i + 1]) out.edgeTimeoutMs = Number(argv[++i]) || 45000
    else if (a === '--manual-takeover') out.manualTakeover = true
    else if (a === '--skip-readonly') out.skipReadonly = true
    else if (a === '--no-clear') out.clearBeforeInject = false
  }
  return out
}

function discoverControlFile(explicitPath) {
  const candidates = []
  if (explicitPath) candidates.push(path.resolve(explicitPath))
  if (process.env.DSH_DESKTOP_USER_DATA) {
    candidates.push(path.join(path.resolve(process.env.DSH_DESKTOP_USER_DATA), 'sidebar-b0-control.json'))
  }
  if (process.env.APPDATA) {
    candidates.push(path.join(process.env.APPDATA, 'DeepSeek Harness mPowerBot', 'sidebar-b0-control.json'))
    candidates.push(path.join(process.env.APPDATA, 'deepseek-harness-mpowerbot', 'sidebar-b0-control.json'))
  }
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c
  }
  throw new Error(
    '找不到 sidebar-b0-control.json。请确认已通过 DSH_SIDEBAR_B0=1 启动桌面壳，或使用 --control <路径> 指定。\n已检查:\n- ' +
    candidates.join('\n- ')
  )
}

function loadPlaywrightCore() {
  const req = createRequire(path.join(repoRoot, 'package.json'))
  const directCandidates = [
    'playwright-core',
    path.join(repoRoot, 'staging', `${process.platform}-${process.arch}`, 'dsh', 'node_modules', 'playwright-core'),
  ]
  if (process.env.DSH_PLAYWRIGHT_CORE) directCandidates.unshift(process.env.DSH_PLAYWRIGHT_CORE)

  for (const cand of directCandidates) {
    try {
      return req(cand)
    } catch { /* try next */ }
  }

  const tgz = path.join(repoRoot, 'vendor', 'playwright-core', 'playwright-core-1.65.2.tgz')
  if (!fs.existsSync(tgz)) {
    throw new Error(`无法加载 playwright-core，且未找到 ${tgz}`)
  }
  const extractDir = path.join(os.tmpdir(), 'dsh-b0-playwright-core-1.65.2')
  const pkgEntry = path.join(extractDir, 'package', 'index.js')
  if (!fs.existsSync(pkgEntry)) {
    fs.mkdirSync(extractDir, { recursive: true })
    execFileSync('tar', ['-xzf', tgz, '-C', extractDir], { stdio: 'pipe' })
  }
  return req(path.join(extractDir, 'package'))
}

async function apiRequest(ctrl, method, route, body) {
  const res = await fetch(`http://127.0.0.1:${ctrl.port}${route}`, {
    method,
    headers: {
      Authorization: `Bearer ${ctrl.token}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch { json = { raw: text.slice(0, 300) } }
  return { status: res.status, ok: res.ok, json }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function anonymizeSsoEvents(events, anonymizer) {
  return (events || []).map((ev) => {
    const copy = { ...ev }
    if (copy.url) copy.url = anonymizer.anonymizeUrl(copy.url)
    if (copy.from) copy.from = anonymizer.anonymizeUrl(copy.from)
    if (copy.to) copy.to = anonymizer.anonymizeUrl(copy.to)
    if (copy.origin) copy.origin = anonymizer.anonymizeUrl(copy.origin)
    if (copy.headers && copy.headers.refererRedacted) {
      copy.headers = {
        ...copy.headers,
        refererRedacted: anonymizer.anonymizeUrl(copy.headers.refererRedacted),
      }
      if (copy.headers.present && copy.headers.present.origin) {
        copy.headers.present = {
          ...copy.headers.present,
          origin: anonymizer.anonymizeUrl(copy.headers.present.origin),
        }
      }
    }
    return copy
  })
}

function anonymizeProbe(probe, anonymizer) {
  if (!probe || typeof probe !== 'object') return probe
  return {
    ...probe,
    initialUrlRedacted: anonymizer.anonymizeUrl(probe.initialUrlRedacted),
    finalUrlRedacted: anonymizer.anonymizeUrl(probe.finalUrlRedacted),
    ssoEvents: anonymizeSsoEvents(probe.ssoEvents, anonymizer),
  }
}

async function runForegroundPlaywrightSuite({ ctrl, pw, args, anonymizer, report, navigateUrl }) {
  const ssoBefore = (await apiRequest(ctrl, 'GET', '/b0/sso-log?limit=2000')).json?.entries?.length || 0
  const createRes = await apiRequest(ctrl, 'POST', '/b0/task/create', {
    mode: 'foreground',
    access: 'interactive',
    url: navigateUrl || undefined,
  })
  if (!createRes.ok) {
    throw new Error(`创建 foreground 任务失败: ${JSON.stringify(createRes.json)}`)
  }
  const task = createRes.json.task
  if (navigateUrl) {
    await sleep(Math.min(12000, Math.max(3000, args.waitMs)))
  }

  // Wrong token must be rejected
  const badTokenRes = await fetch(`http://127.0.0.1:${task.port}/t/00000000000000000000000000000000/json/version`)
  const badTokenRejected = badTokenRes.status === 401 || badTokenRes.status === 403

  let browser = null
  try {
    browser = await pw.chromium.connectOverCDP(task.cdpEndpointUrl, { timeout: 15000 })
    const contexts = browser.contexts()
    const pages = contexts[0] ? contexts[0].pages() : []
    const page = pages[0]

    let newPageBlocked = false
    try {
      await contexts[0].newPage()
    } catch (err) {
      newPageBlocked = /B0_SCOPE_VIOLATION|Target\.createTarget|disabled/i.test(String((err && err.message) || err))
    }

    report.tests.T1_foreground_isolation = {
      pass: badTokenRejected && contexts.length === 1 && pages.length === 1 && newPageBlocked,
      badTokenRejected,
      contextCount: contexts.length,
      pageCount: pages.length,
      newPageBlocked,
    }

    // T2: Playwright compatibility checks (B05-3 & B05-4 FIX: always persist partial metrics &
    // fallback to native Electron webContents.capturePage() if Playwright screenshot stalls on fonts)
    const t2 = { pass: false }
    try {
      const title = await page.title()
      const rawPageUrl = page.url()
      const evalRes = await page.evaluate(() => ({
        readyState: document.readyState,
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        scrollBefore: window.scrollY,
        hasPasswordInput: Boolean(document.querySelector('input[type="password"]')),
        bodyTextLength: (document.body && document.body.innerText) ? document.body.innerText.trim().length : 0,
        iframeCount: document.querySelectorAll('iframe').length,
      }))
      const interactiveCount = await page.locator('a, button, input').count()
      await page.mouse.wheel(0, 180)
      await sleep(250)
      const scrollAfter = await page.evaluate(() => window.scrollY).catch(() => evalRes.scrollBefore)
      const frameCount = page.frames().length
      const ssoAfterEntries = (await apiRequest(ctrl, 'GET', '/b0/sso-log?limit=2000')).json?.entries || []
      const ssoDelta = anonymizeSsoEvents(ssoAfterEntries.slice(ssoBefore), anonymizer)
      const looksLikeLogin = isLoginPageState({
        url: rawPageUrl,
        title,
        hasPasswordInput: evalRes.hasPasswordInput,
      })

      // Record all read/DOM/scroll/frame metrics BEFORE screenshot so B05-4 never loses data
      Object.assign(t2, {
        landedOnBusinessPage: !looksLikeLogin && evalRes.bodyTextLength > 0,
        looksLikeLogin,
        title: String(title || '').slice(0, 120),
        urlAnonymized: anonymizer.anonymizeUrl(rawPageUrl),
        readyState: evalRes.readyState,
        viewport: { width: evalRes.innerWidth, height: evalRes.innerHeight },
        scrollBefore: evalRes.scrollBefore,
        scrollAfter,
        hasPasswordInput: evalRes.hasPasswordInput,
        bodyTextLength: evalRes.bodyTextLength,
        interactiveLocatorCount: interactiveCount,
        domIframeCount: evalRes.iframeCount,
        playwrightFrameCount: frameCount,
        ssoEventsDeltaCount: ssoDelta.length,
        ssoEventsTail: ssoDelta.slice(-20),
      })

      let shotBytes = 0
      let shotMethod = 'none'
      try {
        const shot = await page.screenshot({ type: 'png', timeout: 12000, animations: 'disabled' })
        shotBytes = shot.length
        shotMethod = 'playwright_cdp'
      } catch (pwShotErr) {
        t2.playwrightScreenshotError = String((pwShotErr && pwShotErr.message) || pwShotErr).slice(0, 200)
        const nativeRes = await apiRequest(ctrl, 'POST', '/b0/task/screenshot', { taskId: task.taskId })
        if (nativeRes.ok && nativeRes.json && nativeRes.json.bytes > 100) {
          shotBytes = nativeRes.json.bytes
          shotMethod = 'native_capturePage'
        }
      }
      t2.screenshotBytes = shotBytes
      t2.screenshotMethod = shotMethod
      t2.pass = Boolean(shotBytes > 100 && evalRes && evalRes.innerWidth > 0)
    } catch (err) {
      t2.error = String((err && err.message) || err)
    }
    report.tests.T2_playwright_compat = t2

    // T4: Takeover mid-script (B0-2 FIX: only prompt human AFTER connectOverCDP & T2 complete!)
    const t4 = { pass: false, leakedActions: 0, manualMode: Boolean(args.manualTakeover) }
    if (args.manualTakeover) {
      console.error('\n====================================================================')
      console.error('[T4 真人接管] T1/T2 已完成！现在请在 25 秒内点击 DSH 右下角浮条的「接管」按钮...')
      console.error('====================================================================')
      const deadline = Date.now() + 25_000
      let takenOver = false
      while (Date.now() < deadline) {
        const cur = await apiRequest(ctrl, 'GET', '/b0/status')
        const found = (cur.json.tasks || []).find(x => x.taskId === task.taskId)
        if (found && found.controlState === 'user_taken_over') {
          takenOver = true
          break
        }
        await sleep(300)
      }
      t4.manualTriggered = takenOver
      if (!takenOver) {
        await apiRequest(ctrl, 'POST', '/b0/task/takeover', { taskId: task.taskId, reason: 'manual_timeout_fallback' })
      }
    } else {
      await apiRequest(ctrl, 'POST', '/b0/task/takeover', { taskId: task.taskId, reason: 'verify_script_takeover' })
    }

    let evalBlocked = false
    let clickBlocked = false
    try {
      await page.evaluate(() => 'should_not_run')
      t4.leakedActions += 1
    } catch {
      evalBlocked = true
    }
    try {
      await page.mouse.click(5, 5)
      t4.leakedActions += 1
    } catch {
      clickBlocked = true
    }
    const oldTokenRes = await fetch(`${task.cdpEndpointUrl}/json/version`)
    const oldTokenRevoked = oldTokenRes.status === 401 || oldTokenRes.status === 403

    t4.evalBlocked = evalBlocked
    t4.clickBlocked = clickBlocked
    t4.oldTokenRevoked = oldTokenRevoked
    t4.pass = evalBlocked && clickBlocked && oldTokenRevoked && t4.leakedActions === 0 && (!args.manualTakeover || t4.manualTriggered === true)
    report.tests.T4_takeover_gate = t4

    try { await browser.close() } catch { /* already closed by takeover */ }
    browser = null

    // T5: Handback & token rotation (uses the NEW token from /b0/task/handback)
    const hbRes = await apiRequest(ctrl, 'POST', '/b0/task/handback', { taskId: task.taskId })
    const hbTask = hbRes.json.task
    const rotated = Boolean(hbTask && hbTask.token && hbTask.token !== task.token && hbTask.generation === task.generation + 1)
    let reconnected = false
    let freshTitle = ''
    let freshUrlAnonymized = ''
    if (hbRes.ok && hbTask.cdpEndpointUrl) {
      const b2 = await pw.chromium.connectOverCDP(hbTask.cdpEndpointUrl, { timeout: 15000 })
      try {
        const p2 = b2.contexts()[0].pages()[0]
        freshTitle = String(await p2.title()).slice(0, 120)
        freshUrlAnonymized = anonymizer.anonymizeUrl(p2.url())
        reconnected = true
      } finally {
        await b2.close().catch(() => {})
      }
    }
    report.tests.T5_handback_rotation = {
      pass: hbRes.ok && rotated && reconnected,
      rotated,
      generation: hbTask ? hbTask.generation : null,
      reconnected,
      freshTitle,
      freshUrlAnonymized,
    }
  } finally {
    if (browser) await browser.close().catch(() => {})
    await apiRequest(ctrl, 'POST', '/b0/task/stop', { taskId: task.taskId })
  }

  // T3: Readonly gate
  if (!args.skipReadonly) {
    const roCreate = await apiRequest(ctrl, 'POST', '/b0/task/create', {
      mode: 'foreground',
      access: 'readonly',
    })
    if (roCreate.ok) {
      const roTask = roCreate.json.task
      let roBrowser = null
      try {
        roBrowser = await pw.chromium.connectOverCDP(roTask.cdpEndpointUrl, { timeout: 15000 })
        const roPage = roBrowser.contexts()[0].pages()[0]
        const roTitle = await roPage.title()
        let clickBlocked = false
        try {
          await roPage.mouse.click(2, 2)
        } catch (err) {
          clickBlocked = /B0_READONLY_BLOCKED/i.test(String((err && err.message) || err))
        }
        report.tests.T3_readonly_gate = {
          pass: typeof roTitle === 'string' && clickBlocked,
          readSucceeded: typeof roTitle === 'string',
          mutatingClickBlocked: clickBlocked,
        }
      } finally {
        if (roBrowser) await roBrowser.close().catch(() => {})
        await apiRequest(ctrl, 'POST', '/b0/task/stop', { taskId: roTask.taskId })
      }
    }
  }
}

async function run() {
  const args = parseArgs(process.argv)
  const anonymizer = createHostAnonymizer()
  const controlFile = discoverControlFile(args.control)
  const ctrl = JSON.parse(fs.readFileSync(controlFile, 'utf8'))
  const pw = loadPlaywrightCore()

  const report = {
    generatedAt: new Date().toISOString(),
    scriptVersion: 'B1.0',
    nodeVersion: process.version,
    mode: args.mode,
    options: ctrl.options || {},
    targetUrlAnonymized: args.url ? anonymizer.anonymizeUrl(args.url) : '',
    tests: {},
  }

  // T0: Control plane status
  const stRes = await apiRequest(ctrl, 'GET', '/b0/status')
  if (!stRes.ok) {
    throw new Error(`控制面 /b0/status 请求失败 (HTTP ${stRes.status}): ${JSON.stringify(stRes.json)}`)
  }
  const safeGuests = (stRes.json.guests || []).map(g => ({
    partition: g.partition,
    attachedAt: g.attachedAt,
    urlAnonymized: anonymizer.anonymizeUrl(g.urlRedacted),
    title: g.title,
  }))
  report.tests.T0_status = {
    pass: true,
    version: stRes.json.version || 'b0',
    options: stRes.json.options,
    ssoBroker: stRes.json.ssoBroker || null,
    guestCount: safeGuests.length,
    guests: safeGuests,
  }

  // B1 Built-in mode: tests Desktop Shell's OWN built-in EdgeSsoBroker (no external Edge script!)
  if (args.mode === 'b1-builtin') {
    if (!args.url) throw new Error('b1-builtin 模式需要传入 --url "<PortalUrl>"')
    const bSt = stRes.json.ssoBroker || {}
    let refreshResult = null
    if (!bSt.hasInMemoryCookies || args.clearBeforeInject) {
      console.error('[B1] 调用桌面壳内置 EdgeSsoBroker (/b0/sso/refresh)...')
      const r = await apiRequest(ctrl, 'POST', '/b0/sso/refresh', { url: args.url, force: true })
      refreshResult = r.json
    }
    report.tests.B1_builtin_sso_broker = {
      pass: Boolean((refreshResult && refreshResult.ok) || bSt.hasInMemoryCookies),
      alreadyPrewarmed: Boolean(bSt.hasInMemoryCookies && !refreshResult),
      refreshResult,
    }
    if (safeGuests.length > 0) {
      await runForegroundPlaywrightSuite({
        ctrl,
        pw,
        args,
        anonymizer,
        report,
        navigateUrl: args.url,
      })
    }
    const bgRes = await apiRequest(ctrl, 'POST', '/b0/bg/probe', {
      url: args.url,
      partition: args.partition || undefined,
      workspace: args.workspace || undefined,
      useForegroundPartition: true,
      waitMs: args.waitMs,
    })
    const bgProbe = bgRes.ok ? anonymizeProbe(bgRes.json.probe, anonymizer) : { error: bgRes.json }
    report.tests.B1_background_after_builtin_sso = {
      pass: Boolean(bgRes.ok && bgProbe && !bgProbe.looksLikeLogin && bgProbe.bodyTextLength > 0),
      ...bgProbe,
    }
  } else if (args.mode === 'plan1' || args.mode === 'all') {
    if (!args.url) {
      throw new Error('plan1 / all 模式需要传入 --url "<PortalUrl>"')
    }

    let winningCookies = []
    let winningMode = ''

    // P1-A: Try headless (--headless=new) first unless explicitly offscreen
    if (args.edgeMode === 'auto' || args.edgeMode === 'headless') {
      console.error('[P1-A] 正在使用 msedge.exe --headless=new 执行自动 SSO 取证...')
      const p1a = await acquireSsoCookiesViaEdge({
        playwright: pw,
        targetUrl: args.url,
        mode: 'headless',
        timeoutMs: args.edgeTimeoutMs,
        anonymizer,
      })
      const { cookies: cA, ...summaryA } = p1a
      report.tests.P1A_edge_headless_sso = summaryA
      if (p1a.ok && cA.length > 0) {
        winningCookies = cA
        winningMode = 'headless'
      }
    }

    // P1-B: Offscreen fallback ONLY if headless didn't land on business page (or explicit offscreen)
    if ((!winningCookies.length && args.edgeMode === 'auto') || args.edgeMode === 'offscreen') {
      console.error('[P1-B] 正在使用离屏最小化 msedge.exe 执行自动 SSO 对照...')
      const p1b = await acquireSsoCookiesViaEdge({
        playwright: pw,
        targetUrl: args.url,
        mode: 'offscreen',
        timeoutMs: args.edgeTimeoutMs,
        anonymizer,
      })
      const { cookies: cB, ...summaryB } = p1b
      report.tests.P1B_edge_offscreen_sso = summaryB
      if (p1b.ok && cB.length > 0) {
        winningCookies = cB
        winningMode = 'offscreen'
      }
    }

    // P1-C: Inject in-memory cookies into Sidebar Electron partition & verify Sidebar lands directly on business page
    if (winningCookies.length > 0) {
      console.error(`[P1-C] Edge(${winningMode}) 成功获取 ${winningCookies.length} 条内存 Cookie，正在注入 Electron 侧边栏分区...`)
      const injectRes = await apiRequest(ctrl, 'POST', '/b0/session/inject-cookies', {
        partition: args.partition || undefined,
        workspace: args.workspace || undefined,
        clearExisting: args.clearBeforeInject,
        cookies: winningCookies,
      })
      report.tests.P1C_cookie_handoff = {
        pass: injectRes.ok && injectRes.json.injectedCount > 0,
        sourceEdgeMode: winningMode,
        sourceCookieCount: winningCookies.length,
        ...(injectRes.json || {}),
      }

      // Navigate live foreground Sidebar <webview> to targetUrl and run T1-T5 on the real business page!
      if (safeGuests.length > 0 && injectRes.ok) {
        await runForegroundPlaywrightSuite({
          ctrl,
          pw,
          args,
          anonymizer,
          report,
          navigateUrl: args.url,
        })
      } else if (safeGuests.length === 0) {
        report.tests.T1_foreground_isolation = {
          pass: false,
          skipped: true,
          error: 'NO_SIDEBAR_GUEST',
          hint: '请先在 DSH 主窗口按 Ctrl+T 打开侧边栏浏览器。',
        }
      }

      // P1-D: Verify background hidden window ALSO lands directly on business page using the injected partition
      const bgRes = await apiRequest(ctrl, 'POST', '/b0/bg/probe', {
        url: args.url,
        partition: (injectRes.json && injectRes.json.partition) || args.partition || undefined,
        workspace: args.workspace || undefined,
        useForegroundPartition: true,
        waitMs: args.waitMs,
      })
      const bgProbe = bgRes.ok ? anonymizeProbe(bgRes.json.probe, anonymizer) : { error: bgRes.json }
      report.tests.P1D_background_after_handoff = {
        pass: Boolean(bgRes.ok && bgProbe && !bgProbe.looksLikeLogin && bgProbe.bodyTextLength > 0),
        ...bgProbe,
      }
    } else {
      report.tests.P1C_cookie_handoff = {
        pass: false,
        skipped: true,
        reason: 'Edge Auto-SSO did not land on business page in either headless or offscreen mode',
      }
    }
  } else if (args.mode === 'foreground') {
    if (safeGuests.length === 0) {
      report.tests.T1_foreground_isolation = {
        pass: false,
        skipped: true,
        error: 'NO_SIDEBAR_GUEST',
        hint: '请先在 DSH 主窗口按 Ctrl+T 打开侧边栏浏览器。',
      }
    } else {
      await runForegroundPlaywrightSuite({
        ctrl,
        pw,
        args,
        anonymizer,
        report,
        navigateUrl: args.url || '',
      })
    }
  } else if (args.mode === 'background') {
    if (!args.url) throw new Error('background 模式需要传入 --url "<PortalUrl>"')
    const sharedProbe = await apiRequest(ctrl, 'POST', '/b0/bg/probe', {
      url: args.url,
      partition: args.partition || undefined,
      workspace: args.workspace || undefined,
      useForegroundPartition: true,
      waitMs: args.waitMs,
    })
    report.tests.T6_background_sso_probe = sharedProbe.ok
      ? anonymizeProbe(sharedProbe.json.probe, anonymizer)
      : { error: sharedProbe.json }
  }

  const outJson = JSON.stringify(report, null, 2)
  if (args.outFile) {
    fs.mkdirSync(path.dirname(path.resolve(args.outFile)), { recursive: true })
    fs.writeFileSync(args.outFile, outJson, 'utf8')
    console.log(`已写入严格脱敏报告（已匿名化 ${anonymizer.hostCount()} 个内部域名）: ${path.resolve(args.outFile)}`)
  } else {
    console.log(outJson)
  }
}

run().catch((err) => {
  console.error('[b0-verify-playwright] 失败:', String((err && err.stack) || err))
  process.exit(1)
})
