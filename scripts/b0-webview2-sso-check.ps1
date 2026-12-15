<#
.SYNOPSIS
  Route B (Windows Edge WebView2) & Edge Runtime environment pre-check for B0 SSO diagnosis.
  Strictly read-only diagnostic script (no modifications to system config).
#>
param(
  [string]$ProbeUrl = ""
)

$ErrorActionPreference = "SilentlyContinue"

function Get-RedactedUrl([string]$raw) {
  if (-not $raw) { return "" }
  try {
    $u = [System.Uri]$raw
    return "$($u.Scheme)://$($u.Authority)$($u.AbsolutePath)"
  } catch {
    return "[invalid-url]"
  }
}

$result = [ordered]@{
  generatedAt = (Get-Date).ToString("o")
  osVersion = [System.Environment]::OSVersion.VersionString
  webview2 = [ordered]@{
    installed = $false
    version = ""
    executablePath = ""
  }
  edge = [ordered]@{
    installed = $false
    version = ""
    executablePath = ""
  }
  loopback18080 = [ordered]@{
    listening = $false
    processName = ""
  }
  probeUrlRedacted = (Get-RedactedUrl $ProbeUrl)
}

# 1. Check WebView2 Runtime registry keys
$wvRegPaths = @(
  "HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}",
  "HKLM:\SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}",
  "HKCU:\SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
)
foreach ($rp in $wvRegPaths) {
  if (Test-Path $rp) {
    $pv = (Get-ItemProperty -Path $rp -Name pv).pv
    if ($pv -and $pv -ne "0.0.0.0") {
      $result.webview2.installed = $true
      $result.webview2.version = [string]$pv
      break
    }
  }
}

$wvDirs = @(
  "$env:ProgramFiles (x86)\Microsoft\EdgeWebView\Application",
  "$env:ProgramFiles\Microsoft\EdgeWebView\Application",
  "$env:LOCALAPPDATA\Microsoft\EdgeWebView\Application"
)
foreach ($d in $wvDirs) {
  if (Test-Path $d) {
    $exe = Get-ChildItem -Path $d -Filter "msedgewebview2.exe" -Recurse | Select-Object -First 1
    if ($exe) {
      $result.webview2.installed = $true
      $result.webview2.executablePath = $exe.Name
      if (-not $result.webview2.version) {
        $result.webview2.version = $exe.VersionInfo.ProductVersion
      }
      break
    }
  }
}

# 2. Check Edge installation
$edgeCandidates = @(
  "$env:ProgramFiles (x86)\Microsoft\Edge\Application\msedge.exe",
  "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe"
)
foreach ($ec in $edgeCandidates) {
  if (Test-Path $ec) {
    $item = Get-Item $ec
    $result.edge.installed = $true
    $result.edge.version = $item.VersionInfo.ProductVersion
    $result.edge.executablePath = $item.Name
    break
  }
}

# 3. Check localhost:18080 listener (security software local SSO daemon)
$conn = Get-NetTCPConnection -LocalPort 18080 -State Listen | Select-Object -First 1
if ($conn) {
  $result.loopback18080.listening = $true
  $proc = Get-Process -Id $conn.OwningProcess
  if ($proc) {
    $result.loopback18080.processName = $proc.ProcessName
  }
}

$result | ConvertTo-Json -Depth 5
