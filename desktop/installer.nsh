; Nassaj's additions to the electron-builder installer (ADR-276 D8, I2). Each macro is one hook of its template.

!define NASSAJ_WAIT_SECONDS 60
!define NASSAJ_SAVE_SECONDS 20
!define NASSAJ_EXIT_CANCELLED 1
!define NASSAJ_EXIT_OLD_VERSION_KEPT 2
!define NASSAJ_EXIT_RUNNING 3
!define NASSAJ_EXIT_NOT_UNPACKED 4 ; The recovery entry stays, so the next sign-in tries again.
!define NASSAJ_RUN_ONCE "Software\Microsoft\Windows\CurrentVersion\RunOnce"
!define NASSAJ_RUN_ONCE_NAME "!NassajFinishInstall" ; "!": Windows removes the entry only after it ran.
!define NASSAJ_RUN_ONCE_LIMIT 260
!define NASSAJ_OPEN_AFTER "$APPDATA\${PRODUCT_FILENAME}\open-after-update" ; Written by application.cjs, named in product.cjs.

; Windows allows 259 characters in a path, a user name takes up to 20 and our deepest file 194, so the
; program folder is "Nassaj" instead of the longer package name. See also installer-extract.nsh.
!undef APP_FILENAME
!define APP_FILENAME "${PRODUCT_FILENAME}"

; Inserted after the texts of electron-builder, so these replace them: its Arabic lacks these three,
; and its uninstall question does not say where the data stays. Keep the places as in product.cjs.
!macro customHeader
  !pragma warning push
  !pragma warning disable 6030 ; "LangString set multiple times": the last one counts.
  LangString installing 1033 "Installing Nassaj, please wait..."
  LangString installing 1025 "جارٍ تثبيت نسّاج، يُرجى الانتظار..."
  LangString x64WinRequired 1033 "Nassaj needs 64-bit Windows."
  LangString x64WinRequired 1025 "يحتاج نسّاج إلى نظام ويندوز 64 بت."
  LangString areYouSureToUninstall 1033 "Remove Nassaj from this computer?$\r$\n$\r$\nYour data is not deleted. It stays here:$\r$\nDatabase and logs: $APPDATA\${PRODUCT_FILENAME}$\r$\nFiles and log of the Nassaj window: $LOCALAPPDATA\${PRODUCT_FILENAME}$\r$\nClaude conversations and settings: $PROFILE\.claude$\r$\nFiles of Nassaj members: $PROFILE\.nassaj-users$\r$\nProtection files and tools of Nassaj: $PROFILE\.local\share\nassaj$\r$\nKey that encrypts saved secrets: $PROFILE\.nassaj-provider-secrets.key$\r$\n$\r$\nYour projects stay in the folders you chose."
  LangString areYouSureToUninstall 1025 "هل تريد إزالة نسّاج من هذا الجهاز؟$\r$\n$\r$\nلن تُحذف بياناتك، وتبقى هنا:$\r$\nقاعدة البيانات والسجلات: $APPDATA\${PRODUCT_FILENAME}$\r$\nملفات نافذة نسّاج وسجلّها: $LOCALAPPDATA\${PRODUCT_FILENAME}$\r$\nمحادثات Claude وإعداداته: $PROFILE\.claude$\r$\nملفات أعضاء نسّاج: $PROFILE\.nassaj-users$\r$\nملفات الحماية وأدوات نسّاج: $PROFILE\.local\share\nassaj$\r$\nمفتاح تشفير الأسرار المحفوظة: $PROFILE\.nassaj-provider-secrets.key$\r$\n$\r$\nتبقى مشاريعك في المجلدات التي اخترتها."
  !pragma warning pop

  LangString nassajWaiting 1033 "Waiting for Nassaj to close..."
  LangString nassajWaiting 1025 "بانتظار إغلاق نسّاج..."
  LangString nassajRunning 1033 "Nassaj is still running.$\r$\n$\r$\nClose it, then choose Retry. If you choose Cancel, nothing changes."
  LangString nassajRunning 1025 "ما زال نسّاج يعمل.$\r$\n$\r$\nأغلقه ثم اختر «إعادة المحاولة». إن اخترت «إلغاء الأمر» فلن يتغيّر شيء."
!macroend

; Sets $R0 to 1 while Nassaj.exe runs: Windows refuses to open a running program for writing. This also
; sees a copy that runs elevated or in another session, and it needs no list of processes.
!macro nassajFindRunning
  StrCpy $R0 0
  ${If} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    ClearErrors
    FileOpen $R0 "$INSTDIR\${APP_EXECUTABLE_FILENAME}" a
    ${If} ${Errors}
      StrCpy $R0 1
    ${Else}
      FileClose $R0
      StrCpy $R0 0
    ${EndIf}
  ${EndIf}
!macroend

; The text of the small progress window; the uninstaller and a silent run have none.
!macro nassajShowProgress TEXT
  !ifndef BUILD_UNINSTALLER
    ${IfNot} ${Silent}
      FindWindow $R1 "#32770" "" $HWNDPARENT
      FindWindow $R1 "#32770" "" $HWNDPARENT $R1
      GetDlgItem $R1 $R1 1000
      SendMessage $R1 ${WM_SETTEXT} 0 "STR:${TEXT}"
    ${EndIf}
  !endif
!macroend

; End what an ended Nassaj left running from its folder, after its server (node.exe) had 20 seconds to
; finish saving. Never Nassaj.exe, never this program or the uninstaller. The folder goes through the environment because a user name may hold an apostrophe.
; Where PowerShell is blocked nothing is ended, and a file in use then stops the removal of the old version.
!macro nassajEndLeftovers
  StrCpy $R0 "$INSTDIR\"
  System::Call 'kernel32::GetCurrentProcessId() i .R1'
  System::Call 'kernel32::SetEnvironmentVariable(t "NASSAJ_FOLDER", t R0)'
  System::Call 'kernel32::SetEnvironmentVariable(t "NASSAJ_SELF", t R1)'
  nsExec::Exec `"$PowerShellPath" -NoProfile -NonInteractive -Command "$$left = { Get-CimInstance Win32_Process | Where-Object { $$_.Path -and $$_.Path.StartsWith($$env:NASSAJ_FOLDER, 'OrdinalIgnoreCase') -and $$_.ProcessId -ne $$env:NASSAJ_SELF -and $$_.Name -notin '${APP_EXECUTABLE_FILENAME}', '${UNINSTALL_FILENAME}' } }; for ($$i = 0; $$i -lt ${NASSAJ_SAVE_SECONDS} -and ((& $$left).Name -contains 'node.exe'); $$i++) { Start-Sleep 1 }; & $$left | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force }"`
  Pop $R0
!macroend

; The next step removes the old version. Should the computer stop before the new one is complete, Windows
; runs this installer again at the next sign-in.
!macro nassajPlanRecovery
  StrCpy $R0 `"$EXEPATH" --updated --force-run`
  StrLen $R1 $R0
  ${If} $R1 <= ${NASSAJ_RUN_ONCE_LIMIT}
    WriteRegStr HKCU "${NASSAJ_RUN_ONCE}" "${NASSAJ_RUN_ONCE_NAME}" $R0
  ${EndIf}
!macroend

!macro nassajForgetRecovery
  DeleteRegValue HKCU "${NASSAJ_RUN_ONCE}" "${NASSAJ_RUN_ONCE_NAME}"
!macroend

; Sets RESULT to 1 when the user opened Nassaj while this installer worked. The launcher then left without
; starting its server and wrote this file; its wish counts once.
!macro nassajTakeWish RESULT
  StrCpy ${RESULT} 0
  ${If} ${FileExists} "${NASSAJ_OPEN_AFTER}"
    Delete "${NASSAJ_OPEN_AFTER}"
    StrCpy ${RESULT} 1
  ${EndIf}
!macroend

; Replaces the default check, which ends every program of the folder after a second, the server that is
; still finishing its work included. The installer runs it, and so does the uninstaller of the version
; that is replaced. Silent (/S): the same wait, no dialog, nothing changed, exit code 3. Cancel: 1.
!macro customCheckAppRunning
  Push $R0
  Push $R1
  Push $R2
  StrCpy $R2 0
  !insertmacro nassajFindRunning
  ${If} $R0 = 1
    !insertmacro nassajShowProgress "$(nassajWaiting)"
  ${EndIf}
  ${DoWhile} $R0 = 1
    ${If} $R2 < ${NASSAJ_WAIT_SECONDS}
      Sleep 1000
      IntOp $R2 $R2 + 1
    ${ElseIf} ${Silent}
      SetErrorLevel ${NASSAJ_EXIT_RUNNING}
      Quit
    ${ElseIf} ${Cmd} `MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(nassajRunning)" IDCANCEL`
      SetErrorLevel ${NASSAJ_EXIT_CANCELLED}
      Quit
    ${EndIf}
    !insertmacro nassajFindRunning
  ${Loop}
  !insertmacro nassajShowProgress "$(installing)"
  !insertmacro nassajEndLeftovers
  !ifndef BUILD_UNINSTALLER
    !include "${PROJECT_DIR}\installer-extract.nsh"
    SetOutPath $TEMP ; A program that stands in the old folder keeps it from being moved.
    !insertmacro nassajPlanRecovery
  !endif
  Pop $R2
  Pop $R1
  Pop $R0
!macroend

; The new version is complete. Installed while Nassaj was being closed (--updated without --force-run), it
; stays closed unless the user opened Nassaj meanwhile; the template opens it.
!macro customInstall
  !insertmacro nassajForgetRecovery
  RMDir /r "$INSTDIR.old" ; Left by an interrupted run.
  !insertmacro nassajTakeWish $R0
  ${If} ${isUpdated}
  ${AndIfNot} ${isForceRun}
  ${AndIf} $R0 = 0
    !insertmacro quitSuccess
  ${EndIf}
!macroend

; As the default: go on when the old uninstaller is missing, stop when it failed. It has then put its
; files back, so nothing is left to finish. After "Restart now", or when the user opened Nassaj meanwhile,
; the old version opens again.
!macro customUnInstallCheck
  ${If} ${Errors}
    DetailPrint "The old uninstaller could not be started."
  ${ElseIf} $R0 != 0
    !insertmacro nassajForgetRecovery
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0" /SD IDOK
    !insertmacro nassajTakeWish $R1
    ${If} ${isForceRun}
    ${OrIf} $R1 = 1
      Exec '"$appExe"'
    ${EndIf}
    SetErrorLevel ${NASSAJ_EXIT_OLD_VERSION_KEPT}
    Quit
  ${EndIf}
!macroend

; An update moves the old folder away in one step, which knows no limit for the paths inside it. Where a
; file is in use the template's way follows: file by file, and all of them back when one cannot move.
!macro customRemoveFiles
  SetOutPath $TEMP
  ${If} ${isUpdated}
    RMDir /r "$INSTDIR.old"
    ClearErrors
    Rename "$INSTDIR" "$INSTDIR.old"
    ${If} ${Errors}
      CreateDirectory "$PLUGINSDIR\old-install"
      Push ""
      Call un.atomicRMDir
      Pop $R0
      ${If} $R0 != 0
        Push ""
        Call un.restoreFiles
        Pop $R0
        Abort
      ${EndIf}
    ${EndIf}
    RMDir /r "$INSTDIR.old"
  ${EndIf}
  RMDir /r "$INSTDIR"
!macroend

; Only a real uninstall forgets the recovery and removes the installers kept for updates: an update also
; runs the old uninstaller, with --updated.
!macro customUnInstall
  ${IfNot} ${isUpdated}
    !insertmacro nassajForgetRecovery
    RMDir /r "$LOCALAPPDATA\${APP_PACKAGE_NAME}-updater"
  ${EndIf}
!macroend
