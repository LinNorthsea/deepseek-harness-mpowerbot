#!/usr/bin/env node
'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { createRequire } = require('node:module')

const repoRoot = path.resolve(__dirname, '..')
const { redactUrl } = require(path.join(repoRoot, 'sidebar-b0-sso.js'))

function parseArgs(argv) {
  const out = {
    url: '',
    control: '',
    outFile: '',
    mode: 'all', // all | foreground | background | sso-only
    manualTakeover: false,
    waitMs: 12000,
    skipReadonly: false,
  }
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--url' && argv[i + 1]) out.url = argv[++i]
    else if (a === '--control' && argv[i + 1]) out.control = argv[++i]
    else if (a === '--out' && argv[i + 1]) out.outFile = argv[++i]
    else if (a === '--mode' && argv[i + 1]) out.mode = argv[++i]
    else if (a === '--wait-ms' && argv[i + 1]) out.waitMs = Number(argv[++i]) || 12000
    else if (a === '--manual-takeover') out.manualTakeover = true
    else if (a === '--skip-readonly') out.skipReadonly = true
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

  // Fallback: extract vendored playwright-core-1.65.2.tgz into temp dir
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

async function run() {
  const args = parseArgs(process.argv)
  const controlFile = discoverControlFile(args.control)
  const ctrl = JSON.parse(fs.readFileSync(controlFile, 'utf8'))
  const report = {
    generatedAt: new Date().toISOString(),
    nodeVersion: process.version,
    controlPort: ctrl.port,
    options: ctrl.options || {},
    targetUrlRedacted: args.url ? redactUrl(args.url) : '',
    tests: {},
  }

  // T0: Status check
  const stRes = await apiRequest(ctrl, 'GET', '/b0/status')
  if (!stRes.ok) {
    throw new Error(`控制面 /b0/status 请求失败 (HTTP ${stRes.status}): ${JSON.stringify(stRes.json)}`)
  }
  report.tests.T0_status = {
    pass: true,
    pid: stRes.json.pid,
    options: stRes.json.options,
    guestCount: (stRes.json.guests || []).length,
    guests: stRes.json.guests || [],
  }

  let pw = null
  if (args.mode !== 'sso-only' && args.mode !== 'background') {
    pw = loadPlaywrightCore()
    const pwVersion = (() => {
      try { return require(path.join(os.tmpdir(), 'dsh-b0-playwright-core-1.65.2', 'package', 'package.json')).version } catch { return 'loaded' }
    })()
    report.playwrightCore = pwVersion
  }

  // Foreground tests: T1..T5
  if (args.mode === 'all' || args.mode === 'foreground') {
    if ((stRes.json.guests || []).length === 0) {
      report.tests.T1_foreground_isolation = {
        pass: false,
        skipped: true,
        error: 'NO_SIDEBAR_GUEST',
        hint: '请先在 DSH 主窗口按 Ctrl+T 打开侧边栏浏览器，然后重新运行此脚本。',
      }
    } else {
      const ssoBefore = (await apiRequest(ctrl, 'GET', '/b0/sso-log?limit=2000')).json?.entries?.length || 0
      const createRes = await apiRequest(ctrl, 'POST', '/b0/task/create', {
        mode: 'foreground',
        access: 'interactive',
        url: args.url || undefined,
      })
      if (!createRes.ok) {
        throw new Error(`创建 foreground 任务失败: ${JSON.stringify(createRes.json)}`)
      }
      const task = createRes.json.task
      if (args.url) {
        await sleep(Math.min(12000, Math.max(2000, args.waitMs)))
      }

      // Check wrong token rejection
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
          newPageBlocked = /B0_SCOPE_VIOLATION|Target\.createTarget|disabled/i.test(String(err && err.message || err))
        }

        report.tests.T1_foreground_isolation = {
          pass: badTokenRejected && contexts.length === 1 && pages.length === 1 && newPageBlocked,
          badTokenRejected,
          contextCount: contexts.length,
          pageCount: pages.length,
          newPageBlocked,
        }

        // T2: Playwright compatibility checks
        const t2 = { pass: false }
        try {
          const title = await page.title()
          const pageUrlRedacted = redactUrl(page.url())
          const evalRes = await page.evaluate(() => ({
            readyState: document.readyState,
            innerWidth: window.innerWidth,
            innerHeight: window.innerHeight,
            hasPasswordInput: Boolean(document.querySelector('input[type="password"]')),
            bodyTextLength: (document.body && document.body.innerText) ? document.body.innerText.length : 0,
            iframeCount: document.querySelectorAll('iframe').length,
          }))
          const interactiveCount = await page.locator('a, button, input').count()
          await page.mouse.wheel(0, 120)
          const shot = await page.screenshot({ type: 'png' })
          const frameCount = page.frames().length
          const ssoAfterEntries = (await apiRequest(ctrl, 'GET', '/b0/sso-log?limit=2000')).json?.entries || []
          const ssoDelta = ssoAfterEntries.slice(ssoBefore)

          Object.assign(t2, {
            pass: Boolean(shot && shot.length > 100 && evalRes && evalRes.innerWidth > 0),
            title: String(title || '').slice(0, 120),
            urlRedacted: pageUrlRedacted,
            readyState: evalRes.readyState,
            viewport: { width: evalRes.innerWidth, height: evalRes.innerHeight },
            hasPasswordInput: evalRes.hasPasswordInput,
            bodyTextLength: evalRes.bodyTextLength,
            interactiveLocatorCount: interactiveCount,
            domIframeCount: evalRes.iframeCount,
            playwrightFrameCount: frameCount,
            screenshotBytes: shot.length,
            ssoEventsDeltaCount: ssoDelta.length,
            ssoEventsTail: ssoDelta.slice(-25),
          })
        } catch (err) {
          t2.error = String((err && err.message) || err)
        }
        report.tests.T2_playwright_compat = t2

        // T4: Takeover mid-script
        const t4 = { pass: false, leakedActions: 0 }
        if (args.manualTakeover) {
          console.error('\n[T4 手动接管] 请在 20 秒内点击 DSH 窗口右下角浮条的「接管」按钮...')
          const deadline = Date.now() + 20_000
          let takenOver = false
          while (Date.now() < deadline) {
            const cur = await apiRequest(ctrl, 'GET', '/b0/status')
            const found = (cur.json.tasks || []).find(x => x.taskId === task.taskId)
            if (found && found.controlState === 'user_taken_over') {
              takenOver = true
              break
            }
            await sleep(400)
          }
          t4.manualTriggered = takenOver
          if (!takenOver) {
            await apiRequest(ctrl, 'POST', '/b0/task/takeover', { taskId: task.taskId, reason: 'manual_timeout_fallback' })
          }
        } else {
          await apiRequest(ctrl, 'POST', '/b0/task/takeover', { taskId: task.taskId, reason: 'verify_script_takeover' })
        }

        // Immediately verify subsequent actions fail (0 leaked actions)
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
        t4.pass = evalBlocked && clickBlocked && oldTokenRevoked && t4.leakedActions === 0
        report.tests.T4_takeover_gate = t4

        try { await browser.close() } catch { /* already closed by takeover */ }
        browser = null

        // T5: Handback & token rotation
        const hbRes = await apiRequest(ctrl, 'POST', '/b0/task/handback', { taskId: task.taskId })
        const hbTask = hbRes.json.task
        const rotated = Boolean(hbTask && hbTask.token && hbTask.token !== task.token && hbTask.generation === task.generation + 1)
        let reconnected = false
        let freshTitle = ''
        let freshUrlRedacted = ''
        if (hbRes.ok && hbTask.cdpEndpointUrl) {
          const b2 = await pw.chromium.connectOverCDP(hbTask.cdpEndpointUrl, { timeout: 15000 })
          try {
            const p2 = b2.contexts()[0].pages()[0]
            freshTitle = String(await p2.title()).slice(0, 120)
            freshUrlRedacted = redactUrl(p2.url())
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
          freshUrlRedacted,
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
              clickBlocked = /B0_READONLY_BLOCKED/i.test(String(err && err.message || err))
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
  }

  // T6: Background hidden Auto-SSO probe (clean partition + shared foreground partition)
  if ((args.mode === 'all' || args.mode === 'background' || args.mode === 'sso-only') && args.url) {
    const cleanProbe = await apiRequest(ctrl, 'POST', '/b0/bg/probe', {
      url: args.url,
      cleanPartition: true,
      waitMs: args.waitMs,
    })
    const sharedProbe = await apiRequest(ctrl, 'POST', '/b0/bg/probe', {
      url: args.url,
      useForegroundPartition: true,
      waitMs: args.waitMs,
    })
    report.tests.T6_background_sso_probe = {
      cleanPartition: cleanProbe.ok ? cleanProbe.json.probe : { error: cleanProbe.json },
      sharedForegroundPartition: sharedProbe.ok ? sharedProbe.json.probe : { error: sharedProbe.json },
    }
  }

  const outJson = JSON.stringify(report, null, 2)
  if (args.outFile) {
    fs.mkdirSync(path.dirname(path.resolve(args.outFile)), { recursive: true })
    fs.writeFileSync(args.outFile, outJson, 'utf8')
    console.log(`已写入脱敏报告: ${path.resolve(args.outFile)}`)
  } else {
    console.log(outJson)
  }
}

run().catch((err) => {
  console.error('[b0-verify-playwright] 失败:', String((err && err.stack) || err))
  process.exit(1)
})
