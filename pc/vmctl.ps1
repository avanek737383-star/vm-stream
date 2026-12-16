# vmctl.ps1 - control Andrew's VMware VMs for the VM Stream service.
# Called by the NUC vm-stream service over SSH (smbuser) and by Muse (owner).
# Actions: status | start | stop | suspend | hardstop   Vm: windows | macos
param(
  [Parameter(Mandatory=$true)][ValidateSet('status','start','stop','suspend','hardstop')][string]$Action,
  [ValidateSet('windows','macos')][string]$Vm
)
$ErrorActionPreference = 'Stop'
$vmrun = 'C:\Program Files\VMware\VMware Workstation\vmrun.exe'
$vms = @{
  windows = @{ vmx = 'Y:\VMware Virtual Machines\WIn11\Windows 11 x64.vmx'; port = 5901; name = 'Windows 11 x64' }
  macos   = @{ vmx = 'Y:\VMware Virtual Machines\macOS 26\macOS 26.vmx';    port = 5902; name = 'macOS 26' }
}
$logDir = 'C:\AI\vm-stream'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
function Log($msg) {
  $line = "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') $msg"
  Add-Content -LiteralPath (Join-Path $logDir 'vmctl.log') -Value $line
  Write-Output $line
}
function Get-Running {
  $out = & $vmrun list 2>$null
  return @($out | Where-Object { $_ -match '\.vmx' })
}
function Test-VncPort($port) {
  # netstat works for unprivileged users (smbuser); Get-NetTCPConnection/CIM does not
  $out = netstat -ano -p TCP 2>$null
  return [bool]($out | Where-Object { $_ -match ":$port\s+.*LISTENING" })
}
# The Windows 11 VM is encrypted (vTPM partial encryption): vmrun needs
# -vp <password> or it hangs/prompts. The password, once Andrew provides
# it, lives DPAPI-encrypted for the owner account at
# C:\AI\vm-stream\vm-encryption-password.dpapi (never plaintext, never git).
$script:VmPassword = $null
function Get-VmPassword {
  if ($script:VmPassword) { return $script:VmPassword }
  $file = 'C:\AI\vm-stream\vm-encryption-password.dpapi'
  if (-not (Test-Path $file)) { return $null }
  try {
    $secure = Get-Content -LiteralPath $file -Raw | ConvertTo-SecureString
    $script:VmPassword = [System.Net.NetworkCredential]::new('', $secure).Password
    return $script:VmPassword
  } catch {
    return $null
  }
}
function Get-VmrunArgs($vmKey) {
  # Extra vmrun options for a VM (encryption password for windows)
  if ($vmKey -eq 'windows') {
    $pw = Get-VmPassword
    if ($pw) { return @('-vp', $pw) }
  }
  return @()
}

if ($Action -eq 'status') {
  $running = Get-Running
  $result = [ordered]@{}
  foreach ($key in @('windows','macos')) {
    $result[$key] = [ordered]@{
      name = $vms[$key].name
      running = [bool]($running -contains $vms[$key].vmx)
      vncPort = $vms[$key].port
      vncListening = Test-VncPort $vms[$key].port
      needsPassword = [bool]($key -eq 'windows' -and -not (Get-VmPassword))
    }
  }
  $result | ConvertTo-Json -Compress | Write-Output
  exit 0
}

if (-not $Vm) { Write-Error "Vm required for $Action"; exit 2 }
if ($Vm -eq 'windows' -and -not (Get-VmPassword)) {
  # Fail fast with a clear message instead of vmrun hanging on a
  # password prompt nobody can see (session 0).
  Log "windows VM is encrypted and no password is stored on the PC yet - cannot $Action"
  Write-Error "Windows VM is encrypted: store its password on FREEHPGAMER first (see vm-stream README)"
  exit 3
}
$target = $vms[$Vm]
$extra = Get-VmrunArgs $Vm
$running = Get-Running
$isRunning = $running -contains $target.vmx

switch ($Action) {
  'start' {
    if ($isRunning) { Log "$Vm already running"; break }
    Log "starting $Vm ($($target.vmx)) nogui via WMI"
    $cmd = "powershell -NoProfile -ExecutionPolicy Bypass -File C:\AI\vm-stream\vmrun-start.ps1 -Vm $Vm"
    $proc = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd }
    Log "WMI create return=$($proc.ReturnValue) pid=$($proc.ProcessId)"
    if ($proc.ReturnValue -ne 0) { Write-Error "WMI create failed: $($proc.ReturnValue)"; exit 1 }
    $deadline = (Get-Date).AddSeconds(180)
    while ((Get-Date) -lt $deadline) {
      Start-Sleep -Seconds 3
      $running = Get-Running
      if (($running -contains $target.vmx) -and (Test-VncPort $target.port)) {
        Log "$Vm running, VNC listening on $($target.port)"
        break
      }
    }
    $running = Get-Running
    if (-not ($running -contains $target.vmx)) { Log "$Vm FAILED to start within 180s"; exit 1 }
    if (-not (Test-VncPort $target.port)) { Log "$Vm running but VNC port $($target.port) not listening yet" }
  }
  'stop' {
    if (-not $isRunning) { Log "$Vm not running"; break }
    Log "soft-stopping $Vm"
    & $vmrun -T ws @extra stop $target.vmx soft
    Log "vmrun stop soft exit=$LASTEXITCODE"
  }
  'suspend' {
    if (-not $isRunning) { Log "$Vm not running"; break }
    Log "suspending $Vm"
    & $vmrun -T ws @extra suspend $target.vmx soft
    Log "vmrun suspend exit=$LASTEXITCODE"
  }
  'hardstop' {
    if (-not $isRunning) { Log "$Vm not running"; break }
    Log "HARD-stopping $Vm"
    & $vmrun -T ws @extra stop $target.vmx hard
    Log "vmrun stop hard exit=$LASTEXITCODE"
  }
}
