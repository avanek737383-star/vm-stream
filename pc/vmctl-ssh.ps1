# vmctl-ssh.ps1 - forced-command wrapper for the NUC vm-stream SSH key.
# The key in administrators_authorized_keys can ONLY run this script;
# it whitelists exactly: status | start|stop|suspend|hardstop windows|macos
$cmd = $env:SSH_ORIGINAL_COMMAND
if (-not $cmd) { Write-Error 'no command'; exit 2 }
$cmd = $cmd.Trim()
if ($cmd -eq 'status') {
  & 'C:\AI\vm-stream\vmctl.ps1' -Action status
  exit $LASTEXITCODE
}
if ($cmd -match '^(start|stop|suspend|hardstop) (windows|macos)$') {
  & 'C:\AI\vm-stream\vmctl.ps1' -Action $Matches[1] -Vm $Matches[2]
  exit $LASTEXITCODE
}
Write-Error "command not allowed: $cmd"
exit 2
