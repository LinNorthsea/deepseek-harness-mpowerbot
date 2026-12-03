# NSIS install/uninstall process cleanup and progress.
# - FIND_PROCESS controls the running-app prompt only.
# - Bounded cleanup targets the app and known ConPTY helpers under $INSTDIR.
# - Extraction handles remaining file locks through its retry dialog.
# - A failed previous uninstaller triggers registry and payload cleanup.

# With customCheckAppRunning defined the stock template skips its own
# getProcessInfo include and `Var pid` declaration; both are provided here.
!include "getProcessInfo.nsh"
Var customPid

# Interactive installs show both status and detail lines.
# MUI InstFiles controls: 1016 = list, 1027 = Show details button.
!macro customShowDetails
  ${IfNot} ${Silent}
    SetDetailsPrint both
    FindWindow $R9 "#32770" "" $HWNDPARENT
    GetDlgItem $R8 $R9 1016
    ShowWindow $R8 5
    GetDlgItem $R8 $R9 1027
    ShowWindow $R8 0
  ${endIf}
!macroend

# Phase text: Simplified Chinese for language 2052; English otherwise.
!macro customDetail zh en
  ${If} $LANGUAGE == 2052
    DetailPrint "${zh}"
  ${Else}
    DetailPrint "${en}"
  ${EndIf}
!macroend

!macro customCheckScopedRunning outVar
  # R03: Check strictly whether any process whose ExecutablePath lives under $INSTDIR\ is running.
  # Never matches side-by-side instances running from a different install directory.
  # Sets outVar to 0 when at least one scoped process is running (matching FIND_PROCESS convention), 1 otherwise.
  ${if} $IsPowerShellAvailable == 0
    nsExec::Exec `"$PowerShellPath" -NoProfile -NonInteractive -Command "$$inst = '$INSTDIR'.TrimEnd('\') + '\'; $$hit = Get-CimInstance -ClassName Win32_Process | Where-Object { $$_.ProcessId -ne $customPid -and $$_.ExecutablePath -and $$_.ExecutablePath.StartsWith($$inst, [System.StringComparison]::OrdinalIgnoreCase) } | Select-Object -First 1; if ($$hit) { exit 0 } else { exit 1 }"`
    Pop ${outVar}
  ${else}
    !insertmacro FIND_PROCESS "${APP_EXECUTABLE_FILENAME}" ${outVar}
  ${endIf}
!macroend

!macro customKillPasses
  # R03: Strict $INSTDIR-scoped process-tree cleanup ONLY.
  # NEVER invokes global `taskkill /IM` so side-by-side dev DSH, staging mPowerBot,
  # or other OpenViking/Python instances running from different directories are NEVER killed.
  # User data (%USERPROFILE%\.dsh, DSH_HOME, and <dataRoot>) is NEVER deleted.
  ${if} $IsPowerShellAvailable == 0
    nsExec::Exec `"$PowerShellPath" -NoProfile -NonInteractive -Command "$$inst = '$INSTDIR'.TrimEnd('\') + '\'; $$all = @(Get-CimInstance -ClassName Win32_Process); $$byParent = @{}; foreach ($$p in $$all) { $$pp = [int]$$p.ParentProcessId; if (-not $$byParent.ContainsKey($$pp)) { $$byParent[$$pp] = New-Object 'System.Collections.Generic.List[int]' }; $$byParent[$$pp].Add([int]$$p.ProcessId) }; $$roots = @($$all | Where-Object { $$_.ProcessId -ne $customPid -and $$_.ExecutablePath -and $$_.ExecutablePath.StartsWith($$inst, [System.StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { [int]$$_.ProcessId }); $$visited = New-Object 'System.Collections.Generic.HashSet[int]'; $$order = New-Object 'System.Collections.Generic.List[int]'; $$q = New-Object 'System.Collections.Generic.Queue[int]'; foreach ($$r in $$roots) { if ($$visited.Add($$r)) { $$q.Enqueue($$r) } }; while ($$q.Count -gt 0) { $$cur = $$q.Dequeue(); $$order.Add($$cur); if ($$byParent.ContainsKey($$cur)) { foreach ($$c in $$byParent[$$cur]) { if ($$c -ne $customPid -and $$visited.Add($$c)) { $$q.Enqueue($$c) } } } }; for ($$i = $$order.Count - 1; $$i -ge 0; $$i--) { Stop-Process -Id $$order[$$i] -Force -ErrorAction SilentlyContinue }"`
    Pop $0
  ${endIf}
!macroend

!macro customCheckAppRunning
!ifndef BUILD_UNINSTALLER
  !include "extract-long-paths.nsh"
!endif
  !insertmacro customShowDetails
  !insertmacro customDetail "正在检查运行中的实例…" "Checking for running instances..."
  !insertmacro IS_POWERSHELL_AVAILABLE
  ${GetProcessInfo} 0 $customPid $1 $2 $3 $4

  !insertmacro customCheckScopedRunning $R0
  ${if} $R0 == 0
    ${ifNot} ${isUpdated}
      MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$(appRunning)" /SD IDOK IDOK customDoSweep
      Quit
    ${endIf}
  ${endIf}

  customDoSweep:
  !insertmacro customDetail "正在关闭当前安装目录运行中的 ${PRODUCT_NAME}…" "Closing running ${PRODUCT_NAME} in target directory..."
  StrCpy $R1 0
  customKillLoop:
    !insertmacro customKillPasses
    Sleep 800
    !insertmacro customCheckScopedRunning $R0
    ${if} $R0 == 0
      IntOp $R1 $R1 + 1
      ${if} $R1 < 4
        Goto customKillLoop
      ${endIf}
      # Still "found" after several rounds: a stuck process (extraction's
      # retry dialog surfaces it) or a false positive. Log scoped processes for
      # diagnosis and proceed; the install is not blocked here.
      ${if} $IsPowerShellAvailable == 0
        nsExec::Exec `"$PowerShellPath" -NoProfile -NonInteractive -Command "Get-Date | Out-File -Encoding utf8 -Append '$DESKTOP\dsh-install-debug.txt'; $$inst = '$INSTDIR'.TrimEnd('\') + '\'; Get-CimInstance -ClassName Win32_Process | Where-Object { $$_.ExecutablePath -and $$_.ExecutablePath.StartsWith($$inst, [System.StringComparison]::OrdinalIgnoreCase) } | Select-Object ProcessId,Name,ExecutablePath | Format-List | Out-File -Encoding utf8 -Append '$DESKTOP\dsh-install-debug.txt'"`
        Pop $0
      ${endIf}
      !insertmacro customDetail "运行检查无法确定，继续安装（详情见桌面上的 dsh-install-debug.txt）" "Close check inconclusive, proceeding (see dsh-install-debug.txt on the desktop)"
    ${endIf}

!ifndef BUILD_UNINSTALLER
  # Pre-run of the previous build's uninstaller (installer context only),
  # after the user clicked install: onInit runs before any UI.
  ReadRegStr $R8 HKCU "${UNINSTALL_REGISTRY_KEY}" UninstallString
  ${if} $R8 != ""
    ReadRegStr $R7 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
    ${if} $R7 != ""
    ${andIf} ${FileExists} "$R7\${UNINSTALL_FILENAME}"
      !insertmacro customDetail "正在卸载旧版本…" "Uninstalling the previous version..."
      InitPluginsDir
      CopyFiles /SILENT "$R7\${UNINSTALL_FILENAME}" "$PLUGINSDIR\pre-old-uninstaller.exe"
      ExecWait '"$PLUGINSDIR\pre-old-uninstaller.exe" /S /KEEP_APP_DATA /currentuser --updated _?=$R7' $R6
      ${if} $R6 != 0
        # Old uninstaller exited non-zero: bypass it. Without registry
        # entries the template's uninstall step self-skips; clearing the
        # payload dirs keeps stale files out of the new install (the same
        # set the uninstaller deletes).
        !insertmacro customDetail "旧版卸载器异常退出，绕过并清理旧文件…" "The previous uninstaller failed; bypassing it and removing old files..."
        DeleteRegKey HKCU "${UNINSTALL_REGISTRY_KEY}"
        DeleteRegKey HKCU "${INSTALL_REGISTRY_KEY}"
        RMDir /r "$R7\resources"
        RMDir /r "$R7\locales"
        Delete "$R7\*.*"
      ${endIf}
    ${endIf}
  ${endIf}
  # Next in the stock section: the embedded 7z payload is written to the
  # plugins dir, decompressed (Nsis7z drives the progress bar), and copied
  # into $INSTDIR. One phase line covers the three steps.
  !insertmacro customDetail "正在解压程序文件（几百 MB，需要一到两分钟）…" "Extracting program files (a few hundred MB, one to two minutes)..."
!endif
!macroend

!ifndef BUILD_UNINSTALLER
# Runs right after the payload landed in $INSTDIR. The stock section then
# keeps a copy of the installer in LocalAppData (for the updater), writes the
# uninstaller, registry entries and shortcuts.
!macro customFiles_x64
  !insertmacro customDetail "正在保存安装包副本、创建卸载程序和快捷方式…" "Keeping a copy of the installer, creating the uninstaller and shortcuts..."
!macroend

!macro customInstall
  !insertmacro customDetail "安装完成。" "Installation complete."
!macroend
!endif
