; Included by installer.nsh after the template defined its own macro. The template unpacks below %TEMP% and
; then copies, which needs the space twice and a path too long for Windows when the user name is long.
; This unpacks where the files belong ($OUTDIR is the program folder), as the template does at last.
;
; Nsis7z::Extract tells nobody that files are missing: the disk was full, or an antivirus program refused
; one. Nassaj.exe is among the first files, so it proves nothing about the others. The size of all files
; does: electron-builder measured it before it packed them. GetSize cuts the last KB, which
; electron-builder counts in full, and counts nothing for a file that another program just holds open.
!define NASSAJ_SIZE_ATTEMPTS 10 ; One second apart.

!macroundef extractUsing7za
!macro extractUsing7za FILE
  !ifndef APP_64_UNPACKED_SIZE
    !error "electron-builder does not tell the size of the unpacked files any more"
  !endif
  Push $R0
  Push $R1
  Push $R2
  Push $R3
  Nsis7z::Extract "${FILE}"
  StrCpy $R3 1
  ${Do}
    ${GetSize} "$INSTDIR" "/S=0K" $R0 $R1 $R2
    IntOp $R0 $R0 + 1
    ${If} $R0 >= ${APP_64_UNPACKED_SIZE}
    ${OrIf} $R3 = ${NASSAJ_SIZE_ATTEMPTS}
      ${ExitDo}
    ${EndIf}
    IntOp $R3 $R3 + 1
    Sleep 1000
  ${Loop}
  SetDetailsPrint none ; As the template has it; GetSize turned the texts on.
  ${If} $R0 < ${APP_64_UNPACKED_SIZE}
  ${OrIfNot} ${FileExists} "$appExe"
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(decompressionFailed)" /SD IDOK
    SetErrorLevel ${NASSAJ_EXIT_NOT_UNPACKED}
    Quit
  ${EndIf}
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
!macroend
