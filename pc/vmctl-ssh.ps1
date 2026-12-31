# vmctl-ssh.ps1 - forced-command wrapper for the NUC vm-stream SSH key.
# The key in administrators_authorized_keys can ONLY run this script;
# it whitelists exactly: status | start|stop|suspend|hardstop windows |
# snapshots windows | snapshot-(create|revert|delete) windows "<name>"
# (name charset whitelisted here too, so it cannot smuggle a command)
$cmd = $env:SSH_ORIGINAL_COMMAND
if (-not $cmd) { Write-Error 'no command'; exit 2 }
$cmd = $cmd.Trim()
if ($cmd -eq 'status') {
  & 'C:\AI\vm-stream\vmctl.ps1' -Action status
  exit $LASTEXITCODE
}
if ($cmd -match '^(start|stop|suspend|hardstop|snapshots) (windows)$') {
  & 'C:\AI\vm-stream\vmctl.ps1' -Action $Matches[1] -Vm $Matches[2]
  exit $LASTEXITCODE
}
if ($cmd -match '^(snapshot-create|snapshot-revert|snapshot-delete) (windows) "([A-Za-z0-9][A-Za-z0-9 _.\-]{0,63})"$') {
  & 'C:\AI\vm-stream\vmctl.ps1' -Action $Matches[1] -Vm $Matches[2] -Name $Matches[3]
  exit $LASTEXITCODE
}
Write-Error "command not allowed: $cmd"
exit 2
