# setup-windows-vnc.ps1 - one-time Windows VM VNC enablement.
# Prerequisite: encryption password stored DPAPI-encrypted at
# C:\AI\vm-stream\vm-encryption-password.dpapi, e.g. in PowerShell as owner:
#   Read-Host -AsSecureString 'VM encryption password' |
#     ConvertFrom-SecureString |
#     Out-File C:\AI\vm-stream\vm-encryption-password.dpapi
# Sequence: resume suspended VM -> clean guest shutdown -> backup .vmx ->
# enable RemoteDisplay VNC 5901 (Tailscale IP only) -> start headless.
# VNC password is read from C:\AI\vm-stream\vnc-password.txt if present
# (delete that file afterwards); otherwise pass -VncPasswordFile.
param([string]$VncPasswordFile = 'C:\AI\vm-stream\vnc-password.txt')
$ErrorActionPreference = 'Stop'
$vmrun = 'C:\Program Files\VMware\VMware Workstation\vmrun.exe'
$vmx = 'Y:\VMware Virtual Machines\Win11-Fresh\Windows 11 x64.vmx'
function Log($m) { Write-Output "$(Get-Date -Format 'HH:mm:ss') $m" }
function Running { (& $vmrun list) -contains $vmx }

$secure = Get-Content -LiteralPath 'C:\AI\vm-stream\vm-encryption-password.dpapi' -Raw |
  ConvertTo-SecureString
$pw = [System.Net.NetworkCredential]::new('', $secure).Password
$vncPw = (Get-Content -LiteralPath $VncPasswordFile -Raw).Trim()

if (-not (Running)) {
  Log 'resuming Windows VM'
  & $vmrun -T ws -vp $pw start $vmx nogui
  Log "start exit=$LASTEXITCODE"
}
$deadline = (Get-Date).AddMinutes(5)
while (-not (Running) -and (Get-Date) -lt $deadline) { Start-Sleep 3 }
if (-not (Running)) { throw 'VM did not resume' }
Log 'waiting for VMware Tools'
$deadline = (Get-Date).AddMinutes(5)
do {
  $tools = & $vmrun -T ws -vp $pw checkToolsState $vmx 2>$null
  Log "tools=$tools"
  if ($tools -match 'running') { break }
  Start-Sleep 5
} while ((Get-Date) -lt $deadline)
Start-Sleep 10
Log 'clean guest shutdown'
& $vmrun -T ws -vp $pw stop $vmx soft
Log "stop exit=$LASTEXITCODE"
$deadline = (Get-Date).AddMinutes(5)
while ((Running) -and (Get-Date) -lt $deadline) { Start-Sleep 3 }
if (Running) { throw 'VM did not shut down' }

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$backupDir = "C:\AI\vm-stream-backups\$stamp"
New-Item -ItemType Directory -Force -Path $backupDir | Out-Null
Copy-Item -LiteralPath $vmx -Destination (Join-Path $backupDir 'Windows 11 x64.vmx.bak')
Log "vmx backup: $backupDir"
$lines = Get-Content -LiteralPath $vmx |
  Where-Object { $_ -notmatch '^RemoteDisplay\.vnc\.' -and $_ -notmatch '^msg\.autoAnswer' }
$lines += 'RemoteDisplay.vnc.enabled = "TRUE"'
$lines += 'RemoteDisplay.vnc.port = "5901"'
$lines += 'RemoteDisplay.vnc.ip = "100.64.20.50"'
$lines += "RemoteDisplay.vnc.password = `"$vncPw`""
$lines += 'msg.autoAnswer = "TRUE"'
Set-Content -LiteralPath $vmx -Value $lines -Encoding ASCII
Log 'VNC enabled on 5901 (Tailscale IP only)'

Log 'starting Windows VM headless'
& $vmrun -T ws -vp $pw start $vmx nogui
Log "start exit=$LASTEXITCODE"
$deadline = (Get-Date).AddMinutes(3)
while ((Get-Date) -lt $deadline) {
  $listening = netstat -ano -p TCP | Where-Object { $_ -match ':5901\s+.*LISTENING' }
  if ((Running) -and $listening) { Log 'Windows VM running, VNC listening on 5901'; exit 0 }
  Start-Sleep 3
}
throw 'VM started but VNC 5901 not listening within 3 minutes'
