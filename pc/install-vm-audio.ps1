# Install the VM Stream audio agent on FREEHPGAMER (run once, as Owner).
# Captures the Headphones endpoint (VMware guest sound lands there;
# the jack leads nowhere) and streams PCM to the NUC only.
$ErrorActionPreference = 'Stop'
$dir = 'C:\AI\vm-stream'
New-Item -ItemType Directory -Force $dir | Out-Null

python -m pip install --user PyAudioWPatch

# Shared token: NUC reads the same value from
# ~/.config/vm-stream/audio-token. Generated once, never printed.
$tokenFile = Join-Path $dir 'audio-token.txt'
if (-not (Test-Path $tokenFile)) {
    $bytes = New-Object byte[] 24
    [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    [Convert]::ToBase64String($bytes) | Out-File -Encoding ascii $tokenFile
}

# Firewall: tailnet audio port reachable from the NUC only,
# same shape as the VNC rule.
if (-not (Get-NetFirewallRule -DisplayName 'VM Stream Audio from NUC only' -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -DisplayName 'VM Stream Audio from NUC only' `
        -Direction Inbound -Action Allow -Protocol TCP -LocalPort 5902 `
        -RemoteAddress 100.87.81.52 | Out-Null
}

# Logon task: audio capture needs the interactive session's
# endpoints, and the listener must be ready before Andrew opens
# Aero (the VM itself still only starts when he asks).
$pythonw = (Get-Command pythonw -ErrorAction SilentlyContinue).Source
if (-not $pythonw) { $pythonw = (Get-Command python).Source }
$action = New-ScheduledTaskAction -Execute $pythonw `
    -Argument "`"$dir\vm-audio-agent.py`"" -WorkingDirectory $dir
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -RestartCount 999 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit (New-TimeSpan -Seconds 0)
Register-ScheduledTask -TaskName 'VmStreamAudio' -Action $action `
    -Trigger $trigger -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName 'VmStreamAudio'
Write-Host 'VmStreamAudio installed and started.'
