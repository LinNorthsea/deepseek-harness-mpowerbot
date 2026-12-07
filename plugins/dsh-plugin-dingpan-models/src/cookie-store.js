import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

function runPowerShellDpapi(action, base64Input) {
  if (process.platform !== 'win32') {
    throw new Error('Windows DPAPI 需要 Windows 环境。')
  }
  const method = action === 'unprotect' ? 'Unprotect' : 'Protect'
  const script = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; " +
    '$data = [Convert]::FromBase64String([Console]::In.ReadToEnd()); ' +
    `$result = [Security.Cryptography.ProtectedData]::${method}($data, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser); ` +
    '[Console]::Write([Convert]::ToBase64String($result))'
  const executable = `${process.env.SystemRoot || 'C:\\Windows'}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
  return new Promise((res, rej) => {
    const fail = () => rej(new Error(`Windows DPAPI ${action} 失败。`))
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
    child.stdin.end(base64Input)
  })
}

export function protectDpapi(buffer) {
  return runPowerShellDpapi('protect', buffer.toString('base64'))
}

export function unprotectDpapi(buffer) {
  return runPowerShellDpapi('unprotect', buffer.toString('base64'))
}

function writeJsonAtomic(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${randomUUID().slice(0, 8)}.tmp`
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8')
  renameSync(tmp, filePath)
}

function sanitizeCookiesForPlaywright(cookies) {
  if (!Array.isArray(cookies)) return []
  return cookies
    .filter(c => c && typeof c.name === 'string' && typeof c.value === 'string' && typeof c.domain === 'string')
    .map(c => {
      const normalized = {
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: typeof c.path === 'string' && c.path ? c.path : '/',
        httpOnly: Boolean(c.httpOnly),
        secure: Boolean(c.secure),
      }
      if (typeof c.expires === 'number' && Number.isFinite(c.expires) && c.expires > 0) {
        normalized.expires = c.expires
      }
      if (c.sameSite === 'Strict' || c.sameSite === 'Lax' || c.sameSite === 'None') {
        normalized.sameSite = c.sameSite
      }
      return normalized
    })
}

/**
 * Issue AK: W3 SSO issues session cookies that Edge discards on exit.
 * Persist cookies encrypted via Windows DPAPI CurrentUser so headless renewals
 * restore the authenticated session (3-4s silent renewal) with zero plaintext secrets on disk.
 */
export async function saveSessionCookies(cookieFilePath, cookies, { protectFn = protectDpapi } = {}) {
  const clean = sanitizeCookiesForPlaywright(cookies)
  if (!cookieFilePath || clean.length === 0) return { saved: false, reason: 'empty' }
  if (process.platform !== 'win32' && protectFn === protectDpapi) {
    return { saved: false, reason: 'non_win32' }
  }
  const encrypted = await protectFn(Buffer.from(JSON.stringify(clean), 'utf8'))
  writeJsonAtomic(cookieFilePath, {
    schema: 1,
    count: clean.length,
    ciphertext: encrypted.toString('base64'),
    updatedAt: new Date().toISOString(),
  })
  return { saved: true, count: clean.length }
}

export async function loadSessionCookies(cookieFilePath, { unprotectFn = unprotectDpapi } = {}) {
  if (!cookieFilePath || !existsSync(cookieFilePath)) return []
  if (process.platform !== 'win32' && unprotectFn === unprotectDpapi) return []
  try {
    const parsed = JSON.parse(readFileSync(cookieFilePath, 'utf8'))
    if (parsed?.schema !== 1 || typeof parsed.ciphertext !== 'string' || !parsed.ciphertext) return []
    const plain = await unprotectFn(Buffer.from(parsed.ciphertext, 'base64'))
    const cookies = JSON.parse(plain.toString('utf8'))
    return sanitizeCookiesForPlaywright(cookies)
  } catch {
    return []
  }
}
