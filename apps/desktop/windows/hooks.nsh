Var PwWebview2Pv

!define PW_WEBVIEW2_GUID "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"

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
!macroend
