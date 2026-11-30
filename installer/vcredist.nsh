; Included by electron-builder's NSIS installer (package.json build.nsis.include).
; @napi-rs/keyring's Windows binding needs vcruntime140.dll, which a clean Windows lacks. When it is missing,
; run the Microsoft Visual C++ Redistributable that scripts/fetch-vendor.ts pinned and fetched. The redistributable
; asks for elevation itself. A declined prompt or a failed run only logs: Strand still installs, and the cockpit
; starts without the keychain.
!include x64.nsh

!macro customInstall
  ${DisableX64FSRedirection}
  ${IfNot} ${FileExists} "$WINDIR\System32\vcruntime140.dll"
    ${EnableX64FSRedirection}
    InitPluginsDir
    File "/oname=$PLUGINSDIR\vc_redist.x64.exe" "${PROJECT_DIR}\vendor\vcredist\vc_redist.x64.exe"
    DetailPrint "Installing the Microsoft Visual C++ Redistributable"
    ClearErrors
    ExecWait '"$PLUGINSDIR\vc_redist.x64.exe" /install /quiet /norestart' $0
    ${If} ${Errors}
      DetailPrint "The Microsoft Visual C++ Redistributable did not start; Strand works without the keychain until it is installed"
    ${ElseIf} $0 <> 0
    ${AndIf} $0 <> 3010
    ${AndIf} $0 <> 1638
      DetailPrint "The Microsoft Visual C++ Redistributable exited with $0; Strand works without the keychain until it is installed"
    ${EndIf}
    ClearErrors
    Delete "$PLUGINSDIR\vc_redist.x64.exe"
  ${EndIf}
  ${EnableX64FSRedirection}
!macroend
