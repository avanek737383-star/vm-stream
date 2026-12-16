# vmrun-start.ps1 - WMI-detached VM starter for vmctl.ps1.
# Exists so the Windows VM encryption password is read from DPAPI inside
# this process instead of appearing in a WMI command line.
param([Parameter(Mandatory=$true)][ValidateSet('windows','macos')][string]$Vm)
$vmrun = 'C:\Program Files\VMware\VMware Workstation\vmrun.exe'
$vms = @{
  windows = 'Y:\VMware Virtual Machines\WIn11\Windows 11 x64.vmx'
  macos   = 'Y:\VMware Virtual Machines\macOS 26\macOS 26.vmx'
}
$args = @('-T', 'ws')
if ($Vm -eq 'windows') {
  $file = 'C:\AI\vm-stream\vm-encryption-password.dpapi'
  $secure = Get-Content -LiteralPath $file -Raw | ConvertTo-SecureString
  $pw = [System.Net.NetworkCredential]::new('', $secure).Password
  $args += @('-vp', $pw)
}
$args += @('start', $vms[$Vm], 'nogui')
& $vmrun @args
exit $LASTEXITCODE
