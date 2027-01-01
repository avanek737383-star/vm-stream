# VM Stream guest clipboard agent installer (Andrew Jan 1, 2027).
# Run inside the Windows VM guest. Fetches pc/clip-agent.ps1 from the
# NUC bridge as a FILE (never typed through the VNC keyboard, which
# mangles shifted characters), installs it in the user's Startup
# folder so it survives resume and boot/logon, and starts it now.
$Base = "http://100.87.81.52:8492"
$Startup = "$env:APPDATA\Microsoft\Windows\Start Menu\Programs\Startup"
$Agent = Join-Path $Startup "vmclip.ps1"
$Launcher = Join-Path $Startup "vmclip.cmd"
Invoke-WebRequest "$Base/clip-agent.ps1" -OutFile $Agent -UseBasicParsing
$cmd = "@echo off`r`nstart /min powershell -STA -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$Agent`""
Set-Content -LiteralPath $Launcher -Value $cmd -Encoding ASCII
# Stop any older copy, then start fresh hidden via the same launcher
# Startup will use (clipboard APIs need an STA thread; a bare hidden
# Start-Process copy died silently, foreground -STA stayed alive).
Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" |
  Where-Object { $_.CommandLine -like "*vmclip.ps1*" -and $_.ProcessId -ne $PID } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Process powershell -WindowStyle Hidden -ArgumentList `
  "-STA -NoProfile -ExecutionPolicy Bypass -File `"$Agent`""
Write-Host "VMCLIP-INSTALLED agent=$Agent launcher=$Launcher"
Get-ChildItem $Startup -Filter "vmclip.*" | Select-Object Name, Length
