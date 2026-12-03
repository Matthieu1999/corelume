; Corelume installer hooks (Tauri NSIS). The installer runs elevated (perMachine).

!macro NSIS_HOOK_POSTINSTALL
  ; PawnIO reads CPU temperatures. Install it only when missing: other tools share it.
  SetRegView 64
  ReadRegStr $0 HKLM "SYSTEM\CurrentControlSet\Services\PawnIO" "ImagePath"
  SetRegView 32
  ${If} $0 == ""
    DetailPrint "Installing the PawnIO driver (CPU temperatures)..."
    ExecWait '"$INSTDIR\PawnIO_setup.exe" -install -silent' $1
    DetailPrint "PawnIO setup exit code: $1"
  ${Else}
    DetailPrint "PawnIO is already installed."
  ${EndIf}
  ; The sensor helper's task (elevated, no UAC prompt afterwards) and Start with Windows.
  ExecWait '"$INSTDIR\corelume.exe" --install-tasks' $1
  DetailPrint "Scheduled tasks exit code: $1"
  ; Setups saved by Corelume's "Download and install". The one running now stays until the next.
  Delete "$INSTDIR\corelume-update-*.exe"
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  ; PawnIO stays: other tools may use it.
  ExecWait '"$INSTDIR\corelume.exe" --remove-tasks'
  Delete "$INSTDIR\corelume-update-*.exe"
!macroend
