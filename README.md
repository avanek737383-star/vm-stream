# VM Stream

Andrew's Windows 11 VMware VM — living on the Windows PC (FREEHPGAMER) —
streamed to his iPhone through a Tailscale webpage. The PC does the
computing; the phone is just a window with touch. (The macOS 26 VM that
used to share this page was deleted Dec 16, 2026 — 224 GB reclaimed on
Y:, redundant with Andrew's real Mac; its tab/card/control paths were
removed in v1.0.2.)

## History

- v1.3.5 (Jan 1, 2027): startup progress creeps gradually inside
  each stage (powering on -> VM running -> display up -> connecting)
  from wherever the bar is, monotonic, instead of jumping to 50%
  and sitting there; type-paste sends Shift+base-key for shifted
  characters ($ arrived as 4, : as ; in typed PowerShell); one
  paste delivers once (no doubled text); guest clipboard agent
  installs from pc/install-clip.ps1 fetched as a file into the
  guest Startup folder, never typed through the VNC keyboard.

- v1.3.4 (Jan 1, 2027): shared clipboard (Clip rail tile toggles): VMware VNC carries
  no clipboard channel and Tools was not running, so paste into
  the VM types the text, and pc/clip-agent.ps1 + /api/clipboard
  bridge guest copy back once the agent is installed in the guest; VM sound no longer drops ~50s in
  (audio bridge never updated its keepalive timestamp) and
  auto-retries silently while the window is open; focus return
  no longer full-repaints/flashes the desktop (incremental update,
  debounced, rescale only on real size change); volume slider
  track fills to the actual end at max.

- v1.3.2 (Jan 1, 2027): Sound tile gets its full rail row (icon/label no longer clipped); volume slider is a popover left of the rail shown only while sound is on, instead of a blank oval squeezed under the tile.
- v1.3.1 (Dec 31, 2026): short-landscape rail goes two columns
  so tiles keep labels and the Sound slider is usable.
- v1.3.0 (Dec 31 2026): Touch vs Trackpad input modes (rail Pad/Touch
  tile, persisted; trackpad is the phone default). Trackpad is Chrome
  Remote Desktop style: finger pans a ring cursor, tap clicks, double
  tap double-clicks, double-tap-hold drags, two-finger tap / long
  press right-clicks, two-finger slide scrolls, pinch zooms 1-3.5x
  with the display panning under the cursor. Touch keeps noVNC
  direct gestures plus pinch zoom. Edge-to-edge Full: Aero floats
  its Recents/Home nav translucent over the app (postMessage
  aero-edge; home-indicator space reclaimed) and the VM rail floats
  over the desktop. Guest keep-awake while a viewer is connected
  (F15 every 40s; Windows display-sleep was turning the screen off
  after 1-2 min away) + viewer heartbeat so idle-unload counts only
  true disconnect/no viewer; dead half-open sockets are pinged out.
  Layout: progress text wraps instead of clipping, rail is a grid
  (Sound slider no longer overlaps neighbours), rail reserves top
  space for Aero's Awake sun, landscape labels stay visible.

- v1.2.1 (Dec 30 2026): VMware Tools 13.1.5 installed in guest
  (checkToolsState=running after reboot); idle unload -- VM
  auto-suspends 5 minutes after last viewer disconnects so FAH
  resumes; auto-reconnect no longer re-claims Android (stray
  "could not check Android" toast over healthy Windows window).
  Note: VMware VNC display stays 1024x768 fixed -- Tools dynamic
  resize does not apply over VNC, canvas scales to window.
- v1.2.0 (Dec 30 2026): VM sound in Aero. VNC carries no audio,
  so guest sound rides a separate Aero-only stream: VMware renders
  into FREEHPGAMER's Headphones endpoint (jack plugged into
  nothing), `pc/vm-audio-agent.py` WASAPI-loopback-captures that
  endpoint (never Speakers), and this service bridges raw 48 kHz
  stereo PCM to the browser's WebAudio with a ~120 ms jitter
  buffer. Sound tile + vertical volume slider in the right rail;
  off by default, tap to enable. Windows App/RDP audio is a
  separate endpoint and untouched. Honest scope: anything else
  routed to that same Headphones endpoint would also be heard;
  in practice that is the VM. Agent binds the tailnet IP only,
  firewalled to the NUC, shared-token authenticated, captures
  only while a browser is listening.

- v1.1.0 (Dec 30 2026): Take Snapshot / Restore replace the Suspend
  tiles (snapshot where Start was on the rail, turn-arrow Restore
  where Suspend was; panel gets both too). In-window dialog overlay
  for naming/confirming with elapsed progress; hovering Restore on
  desktop opens the snapshot picker (tap on mobile), with delete.
  Backend: vmrun listSnapshots/snapshot/revertToSnapshot/
  deleteSnapshot through the whitelisted forced command (name charset
  checked in browser, server, wrapper, and vmctl), single-flight
  with other control actions, Folding@home yields via gpu-busy.flag
  during snapshot churn, restore claims the PC from Android first
  and restarts the VM if the snapshot was powered off. Suspend stays
  a backend verb for Android switching. Load progress is now
  stage-calibrated (powering on -> VM running -> display up ->
  connecting -> first picture) instead of filling toward 180s, so a
  fast boot no longer sits at 5-10% then jumps to done. Also synced
  the PC's hard-suspend fix into pc/vmctl.ps1.

- v1.0.12 (Dec 30 2026): claim uses agent /android-state
  lightweight probe (one tasklist check) instead of full /status,
  which timed out scanning GPU/Steam/displays under load.

- v1.0.11 (Dec 30 2026): claim check survives MagicDNS loss. The
  cloud agent auto-starts on FREEHPGAMER boot (CloudGamingAgent
  task; no VM/Android starts with it), but the NUC resolv.conf lost
  tailnet DNS, so "could not check Android (Name does not resolve)"
  blocked Windows start. Agent calls now fall back to dialing the
  PC tailnet IP with hostname TLS SNI/verification. Start/Suspend/
  Shut down (and rail tiles) lighten on hover, never when disabled.

- v1.0.10 (Dec 30 2026): Android/Windows mutual exclusion. Starting
  or connecting to Windows stops Android first (cloud agent /stop);
  switching to Android suspends Windows (Modern Android v1.0.5 claim).
  The 5-minute idle rule only applies to the last tenant living.
  Claim failure fails closed — never stack both and wedge the PC.

- v1.0.9 (Dec 30 2026): status stopped flapping Running/Stopped with
  raw SSH banner/kex errors. Root cause was a pile-up loop: browser
  polls aborted at 12s while server SSH status ran up to 25s, each new
  poll launched another SSH session, and FREEHPGAMER's sshd started
  resetting banners under load. /api/status now answers instantly from
  cache (stale-while-revalidate, single-flight background refresh),
  the VNC display socket is the primary running truth, SSH metadata
  is rare with backoff, control actions retry once on SSH-never-got-in,
  and errors are human ("PC is busy…"). Connect: guest resizeSession
  on so the desktop fills the window minus the right rail instead of
  letterboxing in an invisible black border; visible canvas edge,
  dot-cursor fallback so the mouse never vanishes, and the overlay
  holds until the first picture actually lands.

- v1.0.5 (Dec 30 2026): screen space/orientation overhaul (Andrew's
  video: portrait header ate the top, landscape side controls left a
  narrow screen). Connected/connecting, the desktop fills the whole
  window left of a slim right-side tiled symbol rail (Keys/Full/Esc/
  Tab/Win/C+A+D/Start/Susp/Off/Exit) that stays upright on the right
  in both orientations; tabs/panel/power/connect rows hide while live,
  status shrinks to an overlay chip. Desktop is landscape regardless
  of phone orientation: screen.orientation.lock('landscape') is tried
  on connect/fullscreen (Android), and in portrait the stage is
  CSS-rotated 90deg at full size (iOS Safari rejects the lock), with
  rotation-aware touch mapping + layout-box autoscale patched into
  vendored noVNC (core/util/element.js, core/rfb.js). Fullscreen now
  takes the whole page so the rail stays. Disconnected: compact
  controls, placeholder fills the rest.

- v1.0.4 (Dec 29 2026): fresh Windows 11 VM on external SSD
  (Y:\VMware Virtual Machines\Win11-Fresh, 256 GB growable disk) after
  the old encrypted VM password was lost; old VM deleted (50.3 GB
  reclaimed). New VM starts unencrypted (TPM bypass in unattended
  install) so Aero Start works without a password wall; VNC 5901
  pre-enabled in .vmx for install-through-Aero. vmctl status now
  reports vmxExists/ssdPresent truthfully when the SSD is unplugged,
  and needsPassword only when the VM is actually encrypted.

- v1.0.3 (Dec 27 2026): Aero app-ification layout only — in-app
  "VM Stream" name header removed (Aero title bar names the app),
  panel fills the whole window at desktop/maximized/phone sizes,
  connected screen owns the window with controls as a compact bar,
  phone rotate-to-landscape tip hidden on desktop, auto light/dark
  kept. Streaming/control code untouched.

## How it works

Think of it like a baby monitor for a computer in another room:

1. The VM speaks **VNC at the hypervisor level** (VMware
   `RemoteDisplay.vnc.*` in the `.vmx`), bound to the PC's Tailscale IP
   (`100.64.20.50:5901`) and firewalled so **only the NUC**
   (`100.87.81.52`) can reach that port. No LAN exposure.
2. This service runs on the **NUC**, binds `127.0.0.1:8494`, and is exposed
   tailnet-only via Tailscale Serve:
   `https://nucwol3-ssd.taile72a68.ts.net:8494/`
   (`?vm=windows&autoconnect=1` is the Service Launcher entry).
3. The browser runs **noVNC** (vendored under `public/novnc/`, MPL-2.0);
   `server.py` bridges its WebSocket to the VM's VNC socket with a small
   stdlib WebSocket proxy. Touch is the mouse; there's a software-keyboard
   capture, fullscreen, Esc/Tab/⊞⌘ and Ctrl+Alt+Del buttons.
4. Power control (start / suspend / shut down) goes over SSH with a
   dedicated key (`~/.ssh/vm_stream_ed25519` on the NUC) whose
   `authorized_keys` entry on the PC has a **forced command**:
   `C:\AI\vm-stream\vmctl-ssh.ps1` only accepts
   `status|start|stop|suspend|hardstop [windows]` and calls
   `C:\AI\vm-stream\vmctl.ps1`, which drives `vmrun` (starts are
   WMI-detached so they survive SSH disconnects).

## Honest limits

- VNC is changed-rectangles, not a video codec: great for desktop/admin,
  laggy for video/games. No audio over VNC (sound is the separate
  /api/audio stream above), no clipboard sync.
- The page asks the guest to resize to the stage (resizeSession); if
  VMware refuses, the framebuffer letterboxes with a visible edge.
- The VNC password (8 chars, RFB DES) lives in the `.vmx` files on the PC
  and in `~/.config/vm-stream/vnc-password` on the NUC (0600). It is only
  ever served over the tailnet. Treat the `.vmx` files as secrets.

## Files

- `server.py` — stdlib-only HTTP + WebSocket↔VNC bridge + control API
- `public/` — page, styles, app, vendored noVNC core
- `vm-stream.initd` — OpenRC service (installed to `/etc/init.d/vm-stream`)
- `tests/` — `python3 -m unittest discover -s tests`

## PC-side pieces (mirrored in `pc/`)

- `C:\AI\vm-stream\vmctl.ps1` / `vmctl-ssh.ps1` / `vmrun-start.ps1`
  (+ `vmctl.log`)
- Firewall rule **"VM Stream VNC from NUC only"** (TCP 5901 ← NUC IP)
- `.vmx` backups in `C:\AI\vm-stream-backups\`

## Windows VM encryption password

The Windows 11 VM is encrypted (vTPM partial encryption), so `vmrun`
refuses to open it without its password — and over SSH it hangs on a
prompt nobody can see. `vmctl.ps1` therefore fails fast until the
password is stored DPAPI-encrypted for the owner account. One time, in
PowerShell on FREEHPGAMER as owner:

```powershell
Read-Host -AsSecureString 'VM encryption password' |
  ConvertFrom-SecureString |
  Out-File C:\AI\vm-stream\vm-encryption-password.dpapi
```

Then run `pc/setup-windows-vnc.ps1` once (resume → clean shutdown →
enable VNC 5901 → start headless). After that, Start/Suspend/Shut down
from the webpage just work; the password never appears in a command
line, this repo, or the browser.

- v1.3.3 (Jan 1, 2027): stale display truth clears, calm capped reconnect (no flashing/percentage backward), heartbeat while reconnecting, resumed-session label.
