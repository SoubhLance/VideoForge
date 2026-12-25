# electron-builder adds this file to the installer.
# Before the old version is removed, move the exports that v1.0 kept in its install folder.
# If that does not work, the installation stops and the old version stays.

!ifndef BUILD_UNINSTALLER

# $R1: folder of the old version
!macro moveExportsOf ROOT_KEY
  ReadRegStr $R1 ${ROOT_KEY} "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${if} $R1 == ""
    ReadRegStr $R1 ${ROOT_KEY} "${UNINSTALL_REGISTRY_KEY}" UninstallString
    ${if} $R1 != ""
      Push $R1
      Call GetInQuotes
      Call GetFileParent
      Pop $R1
    ${endIf}
  ${endIf}
  ${if} $R1 != ""
    Call moveExports
  ${endIf}
!macroend

!macro customHeader
  Function moveExports
    ${ifNot} ${FileExists} "$R1\outputs\*.*"
      Return
    ${endIf}

    # The Videos folder of the user, also when installing for all users
    SetShellVarContext current
    StrCpy $R2 "$VIDEOS"
    ${if} $R2 == ""
      StrCpy $R2 "$PROFILE\Videos"
    ${endIf}
    StrCpy $R2 "$R2\VideoForge"
    ${if} $installMode == "all"
      SetShellVarContext all
    ${endIf}

    InitPluginsDir
    File "/oname=$PLUGINSDIR\move-exports.ps1" "${BUILD_RESOURCES_DIR}\move-exports.ps1"
    ${do}
      nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\move-exports.ps1" "$R1" "$R2" "$INSTDIR"'
      Pop $R3
      ${if} $R3 == "0"
        Return
      ${endIf}
      ${if} ${Cmd} `MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Your exported videos could not be moved.$\r$\n$\r$\nFrom: $R1\outputs$\r$\nTo: $R2$\r$\n$\r$\nNothing was deleted, and the old version stays installed. Close VideoForge and every program that uses these videos, then click Retry. If that does not help, move the videos to another folder yourself." /SD IDCANCEL IDCANCEL`
        SetErrorLevel 2
        Quit
      ${endIf}
    ${loop}
  FunctionEnd

  # Runs before the section that removes the old version, and looks at the same places
  Section "-moveExports"
    # A silent update for all users starts again as administrator first
    ${if} $hasPerMachineInstallation == "1"
    ${andIf} ${Silent}
    ${andIfNot} ${UAC_IsAdmin}
      Goto done
    ${endIf}
    !insertmacro moveExportsOf HKCU
    ${if} $installMode == "all"
      !insertmacro moveExportsOf HKLM
    ${endIf}
    done:
  SectionEnd
!macroend

!endif
