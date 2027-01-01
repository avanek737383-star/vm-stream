#!/usr/bin/env python3
"""VM Stream - Andrew's Windows 11 VMware VM on FREEHPGAMER,
streamed to his iPhone through a Tailscale webpage.

How it works (the one-lane-highway version): each VM already speaks VNC at
the hypervisor level (VMware RemoteDisplay), bound to the PC's Tailscale IP
and firewalled so only this NUC can reach it. This service is the translator
in the middle: it serves a touch-friendly page, bridges the browser's
WebSocket to the VM's VNC socket (noVNC does the RFB talking in the
browser), and asks the PC to start/stop/suspend VMs over a restricted SSH
key whose forced command can only run vmctl.ps1 with whitelisted verbs.

Binds 127.0.0.1 only; Tailscale Serve (:8494, tailnet-only) is the door.
Stdlib only, no dependencies.
"""
import base64
import hashlib
import http.client
import http.server
import json
import os
import re
import socket
import ssl
import struct
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

ROOT = os.path.dirname(os.path.abspath(__file__))
PUBLIC = os.path.join(ROOT, "public")
PORT = int(os.environ.get("VM_STREAM_PORT", "8494"))
PC_HOST = os.environ.get("VM_STREAM_PC_HOST", "100.64.20.50")  # FREEHPGAMER tailnet IP
SSH_KEY = os.environ.get(
    "VM_STREAM_SSH_KEY", os.path.expanduser("~/.ssh/vm_stream_ed25519"))
PASSWORD_FILE = os.environ.get(
    "VM_STREAM_PASSWORD_FILE",
    os.path.expanduser("~/.config/vm-stream/vnc-password"))
# Audio (Andrew Dec 30, 2026): VNC carries no sound, so guest audio
# rides a separate Aero-only stream -- PC agent captures the
# Headphones endpoint VMware renders into, this service bridges it
# to the browser. RDP/Windows App audio is a different endpoint
# and is not touched.
AUDIO_PORT = int(os.environ.get("VM_STREAM_AUDIO_PORT", "5902"))
AUDIO_TOKEN_FILE = os.environ.get(
    "VM_STREAM_AUDIO_TOKEN_FILE",
    os.path.expanduser("~/.config/vm-stream/audio-token"))
# Idle unload (Andrew Dec 30, 2026): 5 minutes after the last viewer
# disconnects, suspend the VM so FREEHPGAMER/FAH get the machine back.
IDLE_SUSPEND_SECONDS = int(os.environ.get("VM_STREAM_IDLE_SECONDS", "300"))

with open(os.path.join(ROOT, "VERSION"), encoding="utf-8") as fh:
    VERSION = fh.read().strip()

VMS = {
    "windows": {"name": "Windows 11 x64", "label": "Windows VM", "vnc_port": 5901},
}
ACTIONS = {"start", "stop", "suspend", "hardstop"}
# Snapshots (Andrew Dec 30, 2026): Suspend tile became Take Snapshot /
# Restore. Suspend stays a backend verb (Android switching uses it);
# only the UI tiles changed. Names are whitelisted end to end
# (browser -> here -> forced-command wrapper -> vmctl) so a name can
# never smuggle a second command through SSH.
SNAPSHOT_OPS = {"create": "snapshot-create", "revert": "snapshot-revert",
                "delete": "snapshot-delete"}
SNAPSHOT_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 _.\-]{0,63}$")
SNAPSHOT_TIMEOUTS = {"create": 900, "revert": 900, "delete": 600}
AGENT_URL = os.environ.get(
    "VM_STREAM_AGENT_URL", "https://freehpgamer.taile72a68.ts.net:8491")


def _agent_json(path, payload=None, timeout=10):
    """Ask the cloud agent on FREEHPGAMER. The NUC's resolv.conf can
    lose MagicDNS (Andrew Dec 30: "Name does not resolve" blocked
    Windows start even though the agent auto-started fine after the
    PC reboot), so on a DNS failure dial the PC's tailnet IP
    directly while keeping the agent hostname for TLS SNI + cert
    verification -- same server, no DNS needed."""
    body = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(
        AGENT_URL + path, data=body,
        headers={"Content-Type": "application/json"},
        method="POST" if payload is not None else "GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read() or b"{}")
    except urllib.error.URLError as exc:
        if not isinstance(exc.reason, socket.gaierror):
            raise
    parts = urllib.parse.urlsplit(AGENT_URL)
    if parts.scheme != "https" or not parts.hostname:
        raise
    conn = http.client.HTTPSConnection(
        PC_HOST, parts.port or 443, timeout=timeout,
        context=ssl.create_default_context())
    # Dial the IP, verify/present the hostname.
    conn._context = ssl.create_default_context()
    raw = socket.create_connection((PC_HOST, parts.port or 443),
                                   timeout=timeout)
    conn.sock = conn._context.wrap_socket(
        raw, server_hostname=parts.hostname)
    try:
        conn.request("POST" if payload is not None else "GET",
                     path, body=body,
                     headers={"Content-Type": "application/json",
                              "Host": parts.netloc})
        resp = conn.getresponse()
        data = resp.read()
        if resp.status >= 400:
            raise urllib.error.HTTPError(
                AGENT_URL + path, resp.status, resp.reason, {}, None)
        return json.loads(data or b"{}")
    finally:
        conn.close()


def claim_pc():
    """Mutual exclusion (Andrew Dec 30, 2026): switching to Windows
    stops Android immediately, whatever stage it is at; the
    5-minute idle rule only governs whichever tenant is left
    living. Fails closed so emulator + VM never stack and wedge
    FREEHPGAMER. Returns (ok, detail)."""
    try:
        # Lightweight probe first: full /status scans GPU/Steam/
        # displays and timed out under load (Andrew Dec 30).
        try:
            status = _agent_json("/android-state", timeout=15)
        except urllib.error.HTTPError as exc:
            if exc.code != 404:
                raise
            status = _agent_json("/status", timeout=30)
    except Exception as exc:
        return False, f"could not check Android ({exc})"
    health = status.get("android_health") or {}
    if (not status.get("running") and not status.get("qemu_running")
            and health.get("state") != "running"):
        return True, "Android already stopped"
    try:
        result = _agent_json("/stop", {}, timeout=90)
    except Exception as exc:
        return False, f"could not stop Android ({exc})"
    if result.get("ok"):
        return True, "Android stopped"
    return False, "Android would not stop: " + ", ".join(
        result.get("still_running") or ["unknown"])

ACTION_TIMEOUTS = {"start": 210, "stop": 150, "suspend": 150, "hardstop": 60}
# Single-flight control (Andrew Dec 30, 2026): repeated Launch clicks
# stacked concurrent vmrun suspend attempts on FREEHPGAMER. One control
# action at a time; concurrent callers get a truthful 409, not a queue.
_control_lock = threading.Lock()

# Status is stale-while-revalidate + single-flight. Andrew Dec 30 2026:
# the browser aborted a 12s poll while the server's SSH status could run
# 25s, the next poll launched another SSH session, and the pile-up made
# FREEHPGAMER's sshd answer with banner/kex resets -- which the page then
# displayed raw while flipping Running/Stopped. Now /api/status answers
# instantly from cache, at most ONE background refresh ever runs, the
# VNC display socket is the primary "running" truth, SSH metadata is
# asked for rarely (and with backoff), and raw SSH errors never reach UI.
_status_cache = {"at": 0.0, "data": None, "refreshing": False,
                 "next_try": 0.0, "failures": 0, "ssh_at": 0.0}
_status_lock = threading.Lock()
STATUS_REFRESH_AFTER = 10.0     # serve cache; refresh in background past this
STATUS_SSH_EVERY = 300.0        # metadata cadence while display is up
STATUS_SSH_RETRY = (20.0, 45.0, 90.0, 180.0)  # backoff while it is not

# Idle-unload state: VNC viewer count + last activity per VM. Server
# start counts as activity, so a VM left running with nobody watching
# suspends one idle window after this service (re)starts.
_idle_lock = threading.Lock()
_idle = {k: {"clients": 0, "last_activity": time.time(),
             "heartbeat": 0.0} for k in VMS}


def note_activity(vm):
    with _idle_lock:
        _idle[vm]["last_activity"] = time.time()


def note_heartbeat(vm):
    """A viewer page is open with a live session (Andrew Dec 31, 2026:
    the VM slept after 1-2 min away despite the awake period). The
    idle timer counts only true disconnect / no viewer: while any
    page heartbeats, the VM stays up regardless of input silence."""
    with _idle_lock:
        _idle[vm]["heartbeat"] = time.time()
        _idle[vm]["last_activity"] = time.time()


def client_connected(vm):
    with _idle_lock:
        _idle[vm]["clients"] += 1
        _idle[vm]["last_activity"] = time.time()


def client_disconnected(vm):
    with _idle_lock:
        _idle[vm]["clients"] = max(0, _idle[vm]["clients"] - 1)
        _idle[vm]["last_activity"] = time.time()


def idle_due(vm, now=None):
    """True when nobody is watching and the idle window has elapsed."""
    now = time.time() if now is None else now
    with _idle_lock:
        st = dict(_idle[vm])
    return (st["clients"] == 0
            and now - st.get("heartbeat", 0.0) >= IDLE_SUSPEND_SECONDS
            and now - st["last_activity"] >= IDLE_SUSPEND_SECONDS)


def idle_watchdog():
    while True:
        time.sleep(15)
        for vm, meta in VMS.items():
            if not idle_due(vm):
                continue
            if not vnc_reachable(meta["vnc_port"]):
                note_activity(vm)  # already off; re-check next window
                continue
            if not _control_lock.acquire(blocking=False):
                continue  # snapshot/control in flight; try next tick
            try:
                if not idle_due(vm):
                    continue
                print("idle-unload: suspending %s after %ds unwatched"
                      % (vm, IDLE_SUSPEND_SECONDS), flush=True)
                rc, out, err = ssh_vmctl("suspend %s" % vm,
                                         timeout=ACTION_TIMEOUTS["suspend"])
                print("idle-unload suspend rc=%s %s %s" % (rc, out, err),
                      flush=True)
                note_activity(vm)
                force_status_refresh()
            except Exception as exc:
                print("idle-unload failed: %s" % exc, flush=True)
                note_activity(vm)
            finally:
                _control_lock.release()


def audio_token():
    try:
        with open(AUDIO_TOKEN_FILE, encoding="utf-8") as fh:
            return fh.read().strip()
    except OSError:
        return ""


def vnc_password():
    try:
        with open(PASSWORD_FILE, encoding="utf-8") as fh:
            return fh.read().strip()
    except OSError:
        return ""


def ssh_vmctl(command, timeout):
    """Run one whitelisted vmctl verb on the PC via the restricted key."""
    argv = [
        "ssh", "-i", SSH_KEY,
        "-o", "BatchMode=yes",
        "-o", "ConnectTimeout=5",
        "-o", "ConnectionAttempts=1",
        "-o", "ServerAliveInterval=3",
        "-o", "ServerAliveCountMax=2",
        "-o", "StrictHostKeyChecking=accept-new",
        "-o", "LogLevel=ERROR",
        "owner@" + PC_HOST,
        command,
    ]
    proc = subprocess.run(argv, capture_output=True, text=True, timeout=timeout)
    return proc.returncode, (proc.stdout or "").strip(), (proc.stderr or "").strip()


def vnc_reachable(port, timeout=4.0):  # PC under install load answers in seconds
    try:
        with socket.create_connection((PC_HOST, port), timeout=timeout):
            return True
    except OSError:
        return False


def _blank_status(error=None):
    return {"ok": True, "version": VERSION, "pc": PC_HOST, "vms": {},
            "error": error}


def _apply_vnc_truth(data):
    """The display socket outranks SSH: if VNC answers, the VM is up,
    whatever a delayed control channel last claimed."""
    for key, meta in VMS.items():
        entry = data["vms"].setdefault(key, {
            "name": meta["name"], "label": meta["label"],
            "running": False, "vncListening": False,
            "needsPassword": False, "vmxExists": True, "ssdPresent": True})
        if vnc_reachable(meta["vnc_port"]) or vnc_reachable(meta["vnc_port"]):
            entry["running"] = True
            entry["vncListening"] = True
            data["error"] = None
        else:
            # Display socket is truth both ways (Jan 1 2027: Windows was
            # suspended by an Android claim while Andrew watched, but
            # stale vncListening=true kept the page reconnecting into a
            # dead display forever, flashing 89-91%). Never keep a
            # listening claim the socket no longer backs.
            entry["vncListening"] = False
    return data


def _refresh_status():
    """One refresh at a time (guarded by _status_cache['refreshing']).
    VNC first; SSH only when metadata is due or the display is down."""
    try:
        with _status_lock:
            last = _status_cache["data"]
            ssh_at = _status_cache["ssh_at"]
        data = (json.loads(json.dumps(last)) if last and last.get("vms")
                else _blank_status())
        data["version"] = VERSION
        _apply_vnc_truth(data)
        display_up = any(v.get("vncListening") for v in data["vms"].values())
        now = time.time()
        ssh_due = now >= _status_cache["next_try"] and (
            not display_up or now - ssh_at >= STATUS_SSH_EVERY)
        if display_up and ssh_at == 0.0:
            # Display truth is enough to answer; metadata can wait for
            # the next background cycle instead of blocking first paint.
            with _status_lock:
                _status_cache["ssh_at"] = now
            ssh_due = False
        if ssh_due:
            try:
                rc, out, err = ssh_vmctl("status", timeout=15)
                parsed = json.loads(out) if rc == 0 and out else None
                if not isinstance(parsed, dict):
                    raise ValueError("status unavailable")
                for key, meta in VMS.items():
                    entry = parsed.get(key, {})
                    data["vms"][key] = {
                        "name": meta["name"], "label": meta["label"],
                        "running": bool(entry.get("running")),
                        "vncListening": bool(entry.get("vncListening")),
                        "needsPassword": bool(entry.get("needsPassword")),
                        "vmxExists": bool(entry.get("vmxExists", True)),
                        "ssdPresent": bool(entry.get("ssdPresent", True)),
                    }
                data["error"] = None
                with _status_lock:
                    _status_cache["failures"] = 0
                    _status_cache["ssh_at"] = time.time()
                    _status_cache["next_try"] = 0.0
                _apply_vnc_truth(data)  # display still outranks metadata
            except Exception:
                # Never surface banner/kex/SSH internals; never let a
                # failed check overwrite a known-good running VM.
                with _status_lock:
                    fails = _status_cache["failures"] + 1
                    _status_cache["failures"] = fails
                    delay = STATUS_SSH_RETRY[
                        min(fails - 1, len(STATUS_SSH_RETRY) - 1)]
                    _status_cache["next_try"] = time.time() + delay
                if not display_up:
                    data["error"] = ("PC is busy — control channel delayed, "
                                     "retrying automatically")
        with _status_lock:
            _status_cache["at"] = time.time()  # completion, not start
            _status_cache["data"] = data
        return data
    finally:
        with _status_lock:
            _status_cache["refreshing"] = False


def get_status():
    """Instant answer from cache; refresh happens in the background.
    Even the first call answers instantly ("Checking…"); the client
    re-polls quickly until the first refresh lands."""
    with _status_lock:
        data = _status_cache["data"]
        age = time.time() - _status_cache["at"]
        refreshing = _status_cache["refreshing"]
        if refreshing:
            return data if data is not None else _blank_status(
                "Checking VM status…")
        if data is not None and age < STATUS_REFRESH_AFTER:
            return data
        _status_cache["refreshing"] = True
    threading.Thread(target=_refresh_status, daemon=True).start()
    return data if data is not None else _blank_status("Checking VM status…")


def force_status_refresh():
    with _status_lock:
        _status_cache["at"] = 0.0
        _status_cache["next_try"] = 0.0
        _status_cache["ssh_at"] = 0.0


# --- WebSocket <-> VNC bridge -------------------------------------------------

WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"


def ws_accept_key(key):
    digest = hashlib.sha1((key + WS_GUID).encode("ascii")).digest()
    return base64.b64encode(digest).decode("ascii")


def ws_encode_frame(payload, opcode=0x2):
    header = bytearray()
    header.append(0x80 | opcode)
    length = len(payload)
    if length < 126:
        header.append(length)
    elif length <= 0xFFFF:
        header.append(126)
        header += struct.pack("!H", length)
    else:
        header.append(127)
        header += struct.pack("!Q", length)
    return bytes(header) + payload


def ws_read_exact(sock, count, buf):
    while len(buf) < count:
        chunk = sock.recv(65536)
        if not chunk:
            raise ConnectionError("websocket closed")
        buf += chunk
    return buf[:count], buf[count:]


def ws_read_frame(sock, buf):
    """Return (fin, opcode, payload, remaining_buf). Client frames are masked."""
    head, buf = ws_read_exact(sock, 2, buf)
    fin = bool(head[0] & 0x80)
    opcode = head[0] & 0x0F
    masked = bool(head[1] & 0x80)
    length = head[1] & 0x7F
    if length == 126:
        ext, buf = ws_read_exact(sock, 2, buf)
        length = struct.unpack("!H", ext)[0]
    elif length == 127:
        ext, buf = ws_read_exact(sock, 8, buf)
        length = struct.unpack("!Q", ext)[0]
    mask = b""
    if masked:
        mask, buf = ws_read_exact(sock, 4, buf)
    payload, buf = ws_read_exact(sock, length, buf)
    if masked:
        payload = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
    return fin, opcode, payload, buf


def bridge_websocket(client, vm_key):
    """Proxy one browser WebSocket to the VM's VNC TCP socket."""
    port = VMS[vm_key]["vnc_port"]
    upstream = socket.create_connection((PC_HOST, port), timeout=8)
    client_connected(vm_key)
    upstream.settimeout(None)
    client.settimeout(None)
    for sock in (client, upstream):
        try:
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except OSError:
            pass
    send_lock = threading.Lock()
    closed = threading.Event()
    last_rx = [time.time()]  # any frame (pong counts) proves viewer alive

    def send_ws(payload, opcode=0x2):
        with send_lock:
            client.sendall(ws_encode_frame(payload, opcode))

    def tcp_to_ws():
        try:
            while not closed.is_set():
                data = upstream.recv(65536)
                if not data:
                    break
                send_ws(data)
        except OSError:
            pass
        finally:
            closed.set()
            try:
                client.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass

    thread = threading.Thread(target=tcp_to_ws, daemon=True)
    thread.start()

    def ping_loop():
        # Browsers auto-pong. A phone that walked away / got killed
        # leaves a half-open socket that would otherwise count as a
        # viewer forever and block idle-unload; a live-but-quiet
        # viewer keeps ponging, so it is never cut (Dec 31, 2026).
        while not closed.wait(20):
            if time.time() - last_rx[0] > 50:
                closed.set()
                try:
                    client.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass
                return
            try:
                send_ws(b"vm-stream", opcode=0x9)
            except OSError:
                return

    threading.Thread(target=ping_loop, daemon=True).start()
    buf = b""
    fragments = bytearray()
    try:
        while not closed.is_set():
            fin, opcode, payload, buf = ws_read_frame(client, buf)
            last_rx[0] = time.time()
            if opcode == 0x8:  # close
                try:
                    send_ws(b"", opcode=0x8)
                except OSError:
                    pass
                break
            if opcode == 0x9:  # ping -> pong
                send_ws(payload, opcode=0xA)
                continue
            if opcode == 0xA:  # pong
                continue
            fragments += payload
            if fin:
                if fragments:
                    upstream.sendall(bytes(fragments))
                fragments = bytearray()
    except (ConnectionError, OSError):
        pass
    finally:
        closed.set()
        for sock in (upstream, client):
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            try:
                sock.close()
            except OSError:
                pass
        thread.join(timeout=2)
        client_disconnected(vm_key)


def bridge_audio(client):
    """Proxy one browser WebSocket to the PC audio agent.

    Wire shape: agent sends one JSON header line (sample rate /
    channels / device), forwarded as a WebSocket text frame; after
    that, raw s16le PCM binary frames. The browser schedules them
    on WebAudio with a small jitter buffer (~120 ms), so latency
    stays conversational without crackling on tailnet hiccups."""
    token = audio_token()
    if not token:
        raise OSError("audio token not configured on the NUC")
    upstream = socket.create_connection((PC_HOST, AUDIO_PORT), timeout=8)
    upstream.settimeout(10)
    upstream.sendall(token.encode() + b"\n")
    header = b""
    while b"\n" not in header and len(header) < 4096:
        chunk = upstream.recv(4096)
        if not chunk:
            raise OSError("audio agent closed before header")
        header += chunk
    line, _, rest = header.partition(b"\n")
    meta = json.loads(line.decode("utf-8"))
    if not meta.get("ok"):
        raise OSError("audio agent refused")
    upstream.settimeout(None)
    client.settimeout(None)
    for sock in (client, upstream):
        try:
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except OSError:
            pass
    send_lock = threading.Lock()
    closed = threading.Event()
    last_rx = [time.time()]  # any frame (pong counts) proves viewer alive

    def send_ws(payload, opcode=0x2):
        with send_lock:
            client.sendall(ws_encode_frame(payload, opcode))

    send_ws(json.dumps(meta).encode(), opcode=0x1)
    if rest:
        send_ws(rest)

    def tcp_to_ws():
        try:
            while not closed.is_set():
                data = upstream.recv(19200)  # 100 ms of 48k stereo s16
                if not data:
                    break
                send_ws(data)
        except OSError:
            pass
        finally:
            closed.set()
            try:
                client.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass

    thread = threading.Thread(target=tcp_to_ws, daemon=True)
    thread.start()

    def ping_loop():
        # Browsers auto-pong. A phone that walked away / got killed
        # leaves a half-open socket that would otherwise count as a
        # viewer forever and block idle-unload; a live-but-quiet
        # viewer keeps ponging, so it is never cut (Dec 31, 2026).
        while not closed.wait(20):
            if time.time() - last_rx[0] > 50:
                closed.set()
                try:
                    client.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass
                return
            try:
                send_ws(b"vm-stream", opcode=0x9)
            except OSError:
                return

    threading.Thread(target=ping_loop, daemon=True).start()
    buf = b""
    try:
        while not closed.is_set():
            _fin, opcode, payload, buf = ws_read_frame(client, buf)
            # Pongs prove the viewer is alive (Jan 1 2027: this was
            # never updated in the audio bridge, so the ping loop
            # killed VM sound ~50s in even with the window open).
            last_rx[0] = time.time()
            if opcode == 0x8:
                try:
                    send_ws(b"", opcode=0x8)
                except OSError:
                    pass
                break
            if opcode == 0x9:
                send_ws(payload, opcode=0xA)
    except (ConnectionError, OSError):
        pass
    finally:
        closed.set()
        for sock in (upstream, client):
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            try:
                sock.close()
            except OSError:
                pass
        thread.join(timeout=2)


# Shared clipboard bridge (Andrew Jan 1, 2027): VMware's VNC server
# carries no clipboard channel and Tools was not running, so a tiny
# guest agent (pc/clip-agent.ps1) syncs the guest clipboard through
# here. In-memory only, tailnet-only door, latest text wins.
_clip_lock = threading.Lock()
_clip = {"text": "", "source": "", "seq": 0, "guest_seen": 0.0}

def clip_get(source=""):
    with _clip_lock:
        if source == "guest":
            _clip["guest_seen"] = time.time()
        return dict(_clip, guest_alive=time.time() - _clip["guest_seen"] < 10)

def clip_post(text, source):
    with _clip_lock:
        if source == "guest":
            _clip["guest_seen"] = time.time()
        if text != _clip["text"]:
            _clip.update(text=text[:100000], source=source)
            _clip["seq"] += 1
        return dict(_clip, guest_alive=time.time() - _clip["guest_seen"] < 10)


# --- HTTP handler -------------------------------------------------------------

class Handler(http.server.SimpleHTTPRequestHandler):
    server_version = "VMStream/" + VERSION
    protocol_version = "HTTP/1.1"

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=PUBLIC, **kwargs)

    def log_message(self, format, *args):  # noqa: A002 - stdlib signature
        pass

    def end_headers(self):
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        if self.path.split("?")[0].endswith((".html", ".js", ".css")) or self.path.startswith("/?"):
            self.send_header("Cache-Control", "no-cache, no-store, must-revalidate")
        self.send_header(
            "Content-Security-Policy",
            "default-src 'self'; script-src 'self'; style-src 'self'; "
            "img-src 'self' data: blob:; connect-src 'self' ws: wss:; "
            "base-uri 'none'; form-action 'none'",
        )
        super().end_headers()

    def send_json(self, obj, status=200):
        body = json.dumps(obj).encode()
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass  # client went away mid-poll; nothing to fix

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        if path == "/api/health":
            self.send_json({"ok": True, "name": "VM Stream", "version": VERSION})
            return
        if path == "/api/status":
            self.send_json(get_status())
            return
        if path == "/api/snapshots":
            self._snapshots_list()
            return
        if path == "/api/clipboard":
            q = urllib.parse.parse_qs(parsed.query)
            self.send_json({"ok": True, **clip_get(q.get("source", [""])[0])})
            return
        if path in ("/clip-agent.ps1", "/install-clip.ps1"):
            body = open(os.path.join(os.path.dirname(__file__),
                                     "pc", path[1:]), "rb").read()
            self.send_response(200)
            self.send_header("Content-Type", "text/plain")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if path == "/api/session":
            # Tailnet-only door (Tailscale Serve); password never leaves it.
            self.send_json({"ok": True, "password": vnc_password()})
            return
        if path == "/websockify":
            self.handle_websocket(parsed)
            return
        if path == "/api/audio":
            self.handle_audio_websocket()
            return
        if path == "/":
            self.path = "/index.html"
        super().do_GET()

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path == "/api/claim":
            ok, detail = claim_pc()
            self.send_json({"ok": ok, "detail": detail},
                           status=200 if ok else 409)
            return
        if parsed.path == "/api/heartbeat":
            try:
                length = int(self.headers.get("Content-Length") or 0)
                payload = json.loads(self.rfile.read(length) or b"{}")
            except (ValueError, json.JSONDecodeError):
                payload = {}
            vm = payload.get("vm", "windows")
            if vm in VMS:
                note_heartbeat(vm)
            self.send_json({"ok": True})
            return
        if parsed.path == "/api/clipboard":
            try:
                length = int(self.headers.get("Content-Length") or 0)
                payload = json.loads(self.rfile.read(length) or b"{}")
            except (ValueError, json.JSONDecodeError):
                payload = {}
            source = payload.get("source", "browser")
            if source not in ("browser", "guest"):
                source = "browser"
            self.send_json({"ok": True,
                            **clip_post(str(payload.get("text", "")), source)})
            return
        if parsed.path == "/api/snapshot":
            self._snapshot_post()
            return
        if parsed.path != "/api/control":
            self.send_json({"ok": False, "error": "not found"}, status=404)
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
            payload = json.loads(self.rfile.read(length) or b"{}")
        except (ValueError, json.JSONDecodeError):
            self.send_json({"ok": False, "error": "bad JSON"}, status=400)
            return
        vm = payload.get("vm")
        action = payload.get("action")
        if vm not in VMS or action not in ACTIONS:
            self.send_json({"ok": False, "error": "unknown vm/action"}, status=400)
            return
        if not _control_lock.acquire(blocking=False):
            self.send_json({"ok": False, "vm": vm, "action": action,
                            "error": "another VM control action is already "
                                     "in progress — wait for it to finish"},
                           status=409)
            return
        try:
            self._control_locked(vm, action)
        finally:
            _control_lock.release()
        return


    def _snapshots_list(self):
        if not _control_lock.acquire(blocking=False):
            self.send_json({"ok": False, "error": "another VM control "
                            "action is already in progress"}, status=409)
            return
        try:
            rc, out, err = ssh_vmctl("snapshots windows", timeout=60)
        except subprocess.TimeoutExpired:
            self.send_json({"ok": False, "error": "snapshot list timed out"},
                           status=504)
            return
        finally:
            _control_lock.release()
        names = []
        if rc == 0:
            try:
                names = json.loads(out).get("snapshots", [])
            except (ValueError, AttributeError):
                names = []
        self.send_json({"ok": rc == 0, "snapshots": names,
                        "error": None if rc == 0 else
                        "PC is busy — could not list snapshots, try again"},
                       status=200 if rc == 0 else 502)

    def _snapshot_post(self):
        try:
            length = int(self.headers.get("Content-Length") or 0)
            payload = json.loads(self.rfile.read(length) or b"{}")
        except (ValueError, json.JSONDecodeError):
            self.send_json({"ok": False, "error": "bad JSON"}, status=400)
            return
        op = payload.get("op")
        name = (payload.get("name") or "").strip()
        if op not in SNAPSHOT_OPS or not SNAPSHOT_NAME_RE.match(name):
            self.send_json({"ok": False, "error": "snapshot name must be "
                            "1-64 letters, numbers, spaces, dots, "
                            "dashes or underscores"}, status=400)
            return
        if not _control_lock.acquire(blocking=False):
            self.send_json({"ok": False, "error": "another VM control "
                            "action is already in progress — wait for "
                            "it to finish"}, status=409)
            return
        try:
            if op == "revert":
                # Restoring takes the PC back: Android must not be
                # living on it when Windows comes back (same mutual
                # exclusion as start/connect).
                ok, detail = claim_pc()
                if not ok:
                    self.send_json({"ok": False, "error": detail +
                                    " — snapshot was not restored"},
                                   status=409)
                    return
            rc, out, err = ssh_vmctl(
                '%s windows "%s"' % (SNAPSHOT_OPS[op], name),
                timeout=SNAPSHOT_TIMEOUTS[op])
        except subprocess.TimeoutExpired:
            self.send_json({"ok": False, "error": "snapshot %s timed "
                            "out — check the PC" % op}, status=504)
            return
        finally:
            _control_lock.release()
        force_status_refresh()
        self.send_json({"ok": rc == 0, "op": op, "name": name,
                        "output": out,
                        "error": None if rc == 0 else
                        (err or "snapshot %s failed" % op)},
                       status=200 if rc == 0 else 502)

    def _control_locked(self, vm, action):
        note_activity(vm)
        if action == "start":
            ok, detail = claim_pc()
            if not ok:
                self.send_json({
                    "ok": False, "vm": vm, "action": action,
                    "error": detail + " — Windows was not started on "
                             "top of it."}, status=409)
                return
        try:
            # One retry when SSH itself never got in (banner/kex reset
            # under load): start/stop/suspend are idempotent, and a
            # start that secretly landed reports "already running".
            rc, out, err = 255, "", ""
            for attempt in range(2):
                started = time.time()
                rc, out, err = ssh_vmctl(
                    "%s %s" % (action, vm), timeout=ACTION_TIMEOUTS[action])
                if rc != 255 or time.time() - started > 30:
                    break
                time.sleep(2)
        except subprocess.TimeoutExpired:
            self.send_json({
                "ok": False,
                "error": "%s %s timed out after %ss - check the PC"
                         % (action, vm, ACTION_TIMEOUTS[action]),
            }, status=504)
            return
        force_status_refresh()
        self.send_json({
            "ok": rc == 0,
            "vm": vm,
            "action": action,
            "output": out,
            "error": (err if rc not in (0, 255) else
                      "PC is busy — control channel delayed, try again"
                      if rc == 255 else None),
        }, status=200 if rc == 0 else 502)

    def handle_audio_websocket(self):
        key = self.headers.get("Sec-WebSocket-Key")
        upgrade = (self.headers.get("Upgrade") or "").lower()
        if not key or upgrade != "websocket":
            self.send_json({"ok": False, "error": "bad websocket request"},
                           status=400)
            return
        self.send_response(101, "Switching Protocols")
        self.send_header("Upgrade", "websocket")
        self.send_header("Connection", "Upgrade")
        self.send_header("Sec-WebSocket-Accept", ws_accept_key(key))
        self.end_headers()
        self.close_connection = True
        try:
            bridge_audio(self.connection)
        except (OSError, ValueError) as exc:
            print("audio bridge failed: %s" % exc, flush=True)

    def handle_websocket(self, parsed):
        params = urllib.parse.parse_qs(parsed.query)
        vm = (params.get("vm") or [""])[0]
        key = self.headers.get("Sec-WebSocket-Key")
        upgrade = (self.headers.get("Upgrade") or "").lower()
        if vm not in VMS or not key or upgrade != "websocket":
            self.send_json({"ok": False, "error": "bad websocket request"}, status=400)
            return
        protocols = [p.strip() for p in
                     (self.headers.get("Sec-WebSocket-Protocol") or "").split(",")]
        self.send_response(101, "Switching Protocols")
        self.send_header("Upgrade", "websocket")
        self.send_header("Connection", "Upgrade")
        self.send_header("Sec-WebSocket-Accept", ws_accept_key(key))
        if "binary" in protocols:
            self.send_header("Sec-WebSocket-Protocol", "binary")
        self.end_headers()
        self.close_connection = True
        try:
            bridge_websocket(self.connection, vm)
        except OSError as exc:
            # Handshake already sent; nothing useful left to say on the wire.
            print("websockify %s failed: %s" % (vm, exc), flush=True)


class GuestClipHandler(Handler):
    """Plain-HTTP door for the guest clipboard agent only.

    The guest is NAT'd behind FREEHPGAMER and not on the tailnet:
    it can reach the NUC's tailnet IP (host routes it) but cannot
    resolve MagicDNS, and :8494 there is Tailscale Serve HTTPS
    (plain HTTP gets a 400). So the agent talks HTTP to :8492 on
    the tailnet IP, clipboard/install paths only, and only from
    FREEHPGAMER's tailnet address (the guest's NAT source) or
    localhost. Nothing else is served here.
    """

    def _allowed(self):
        return self.client_address[0] in (PC_HOST, "127.0.0.1")

    def do_GET(self):
        if not self._allowed() or self.path.split("?")[0] not in (
                "/api/clipboard", "/clip-agent.ps1", "/install-clip.ps1"):
            self.send_json({"ok": False, "error": "not found"}, status=404)
            return
        super().do_GET()

    def do_POST(self):
        if not self._allowed() or self.path.split("?")[0] != "/api/clipboard":
            self.send_json({"ok": False, "error": "not found"}, status=404)
            return
        super().do_POST()


def main():
    threading.Thread(target=idle_watchdog, daemon=True).start()
    guest_bind = os.environ.get("VM_STREAM_GUEST_BIND", "100.87.81.52")
    guest_port = int(os.environ.get("VM_STREAM_GUEST_PORT", "8492"))
    try:
        guest = http.server.ThreadingHTTPServer(
            (guest_bind, guest_port), GuestClipHandler)
        guest.daemon_threads = True
        threading.Thread(target=guest.serve_forever, daemon=True).start()
        print("Guest clipboard door on %s:%d" % (guest_bind, guest_port),
              flush=True)
    except OSError as exc:
        print("guest clipboard door unavailable: %s" % exc, flush=True)
    server = http.server.ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    server.daemon_threads = True
    print("VM Stream v%s on 127.0.0.1:%d (PC %s)" % (VERSION, PORT, PC_HOST),
          flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
