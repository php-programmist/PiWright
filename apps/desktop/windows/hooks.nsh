Var PwWebview2Pv
Var PwOldUninstallKey

!define PW_WEBVIEW2_GUID "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
!define PW_UNINSTALL_KEY_ROOT "Software\Microsoft\Windows\CurrentVersion\Uninstall"
!define PW_ELECTRON_UNINSTALL_KEY "${PW_UNINSTALL_KEY_ROOT}\5daaa8b0-0d16-5e33-b02e-c7dbac31108e"
!define PW_OLD_RUST_UNINSTALL_KEY "${PW_UNINSTALL_KEY_ROOT}\PiWright Rust"

Function PwUninstallPrevious
  ReadRegStr $0 HKCU "$PwOldUninstallKey" "UninstallString"
  ${If} $0 == ""
    Return
  ${EndIf}
  DetailPrint "Uninstalling previous version: $0"
  ExecWait '$0 /S' $1
  StrCpy $2 0
  ${Do}
    Sleep 500
    ReadRegStr $3 HKCU "$PwOldUninstallKey" "UninstallString"
    ${If} $3 == ""
      Return
    ${EndIf}
    IntOp $2 $2 + 1
  ${LoopUntil} $2 >= 120
  DetailPrint "Previous uninstaller did not remove its registry key in 60 seconds: $0"
FunctionEnd

!macro NSIS_HOOK_PREINSTALL
  StrCpy $PwWebview2Pv ""
  ${If} ${RunningX64}
    ReadRegStr $PwWebview2Pv HKLM "SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\${PW_WEBVIEW2_GUID}" "pv"
  ${Else}
    ReadRegStr $PwWebview2Pv HKLM "SOFTWARE\Microsoft\EdgeUpdate\Clients\${PW_WEBVIEW2_GUID}" "pv"
  ${EndIf}
  ${If} $PwWebview2Pv == ""
    ReadRegStr $PwWebview2Pv HKCU "SOFTWARE\Microsoft\EdgeUpdate\Clients\${PW_WEBVIEW2_GUID}" "pv"
  ${EndIf}
  ${If} $PwWebview2Pv == ""
    ${If} ${Silent}
      !insertmacro WriteErrorToConsole "WebView2 Runtime is not installed. PiWright cannot open a window without it. Install the Microsoft Edge WebView2 Runtime, then run this installer again."
    ${Else}
      MessageBox MB_ICONSTOP "WebView2 Runtime is not installed. PiWright cannot open a window without it. Install the Microsoft Edge WebView2 Runtime, then run this installer again."
    ${EndIf}
    Abort
  ${EndIf}

  StrCpy $PwOldUninstallKey "${PW_ELECTRON_UNINSTALL_KEY}"
  Call PwUninstallPrevious
  StrCpy $PwOldUninstallKey "${PW_OLD_RUST_UNINSTALL_KEY}"
  Call PwUninstallPrevious
!macroend
