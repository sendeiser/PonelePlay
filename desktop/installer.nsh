!macro customInstall
  ; Allow incoming LAN connections (TVs & mobile guests) to PonelePlay Local Server on Private/Public profiles
  nsExec::ExecToLog 'netsh advfirewall firewall add rule name="PonelePlay Local Server" dir=in action=allow program="$INSTDIR\PonelePlay.exe" enable=yes profile=private,public'
!macroend

!macro customUnInstall
  ; Remove PonelePlay Local Server firewall rule cleanly on uninstall
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="PonelePlay Local Server" program="$INSTDIR\PonelePlay.exe"'
!macroend
