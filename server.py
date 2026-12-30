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
import http.server
import json
import os
import socket
import struct
import subprocess
import threading
import time
import urllib.parse

ROOT = os.path.dirname(os.path.abspath(__file__))
PUBLIC = os.path.join(ROOT, "public")
PORT = int(os.environ.get("VM_STREAM_PORT", "8494"))
PC_HOST = os.environ.get("VM_STREAM_PC_HOST", "100.64.20.50")  # FREEHPGAMER tailnet IP
SSH_KEY = os.environ.get(
    "VM_STREAM_SSH_KEY", os.path.expanduser("~/.ssh/vm_stream_ed25519"))
PASSWORD_FILE = os.environ.get(
    "VM_STREAM_PASSWORD_FILE",
    os.path.expanduser("~/.config/vm-stream/vnc-password"))

with open(os.path.join(ROOT, "VERSION"), encoding="utf-8") as fh:
    VERSION = fh.read().strip()

VMS = {
    "windows": {"name": "Windows 11 x64", "label": "Windows VM", "vnc_port": 5901},
}
ACTIONS = {"start", "stop", "suspend", "hardstop"}
ACTION_TIMEOUTS = {"start": 210, "stop": 150, "suspend": 150, "hardstop": 60}

_status_cache = {"at": 0.0, "data": None}
_status_lock = threading.Lock()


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
        "-o", "ConnectTimeout=8",
        "-o", "StrictHostKeyChecking=accept-new",
        "-o", "LogLevel=ERROR",
        "owner@" + PC_HOST,
        command,
    ]
    proc = subprocess.run(argv, capture_output=True, text=True, timeout=timeout)
    return proc.returncode, (proc.stdout or "").strip(), (proc.stderr or "").strip()


def vnc_reachable(port, timeout=1.5):
    try:
        with socket.create_connection((PC_HOST, port), timeout=timeout):
            return True
    except OSError:
        return False


def get_status():
    now = time.time()
    with _status_lock:
        if _status_cache["data"] is not None and now - _status_cache["at"] < 4:
            return _status_cache["data"]
    data = {"ok": True, "version": VERSION, "pc": PC_HOST, "vms": {}, "error": None}
    try:
        rc, out, err = ssh_vmctl("status", timeout=25)
        parsed = json.loads(out) if rc == 0 and out else None
        if not isinstance(parsed, dict):
            raise ValueError(err or out or "empty status from PC")
        for key, meta in VMS.items():
            entry = parsed.get(key, {})
            data["vms"][key] = {
                "name": meta["name"],
                "label": meta["label"],
                "running": bool(entry.get("running")),
                "vncListening": bool(entry.get("vncListening")),
                "needsPassword": bool(entry.get("needsPassword")),
                "vmxExists": bool(entry.get("vmxExists", True)),
                "ssdPresent": bool(entry.get("ssdPresent", True)),
            }
    except Exception as exc:  # SSH down: keep last good, VNC can upgrade
        with _status_lock:
            last = _status_cache["data"]
        if last and last.get("vms"):
            data = json.loads(json.dumps(last))
            data["error"] = "PC control channel hiccup — showing last known status"
            for key, meta in VMS.items():
                if vnc_reachable(meta["vnc_port"]):
                    data["vms"][key]["running"] = True
                    data["vms"][key]["vncListening"] = True
        else:
            data["error"] = "PC control channel: %s" % exc
            for key, meta in VMS.items():
                reachable = vnc_reachable(meta["vnc_port"])
                data["vms"][key] = {
                    "name": meta["name"],
                    "label": meta["label"],
                    "running": reachable,
                    "vncListening": reachable,
                }
    with _status_lock:
        _status_cache["at"] = now
        _status_cache["data"] = data
    return data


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
    upstream.settimeout(None)
    client.settimeout(None)
    for sock in (client, upstream):
        try:
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except OSError:
            pass
    send_lock = threading.Lock()
    closed = threading.Event()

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
    buf = b""
    fragments = bytearray()
    try:
        while not closed.is_set():
            fin, opcode, payload, buf = ws_read_frame(client, buf)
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
        if path == "/api/session":
            # Tailnet-only door (Tailscale Serve); password never leaves it.
            self.send_json({"ok": True, "password": vnc_password()})
            return
        if path == "/websockify":
            self.handle_websocket(parsed)
            return
        if path == "/":
            self.path = "/index.html"
        super().do_GET()

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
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
        try:
            rc, out, err = ssh_vmctl(
                "%s %s" % (action, vm), timeout=ACTION_TIMEOUTS[action])
        except subprocess.TimeoutExpired:
            self.send_json({
                "ok": False,
                "error": "%s %s timed out after %ss - check the PC"
                         % (action, vm, ACTION_TIMEOUTS[action]),
            }, status=504)
            return
        with _status_lock:
            _status_cache["data"] = None  # force fresh status next poll
        self.send_json({
            "ok": rc == 0,
            "vm": vm,
            "action": action,
            "output": out,
            "error": err if rc != 0 else None,
        }, status=200 if rc == 0 else 502)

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


def main():
    server = http.server.ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    server.daemon_threads = True
    print("VM Stream v%s on 127.0.0.1:%d (PC %s)" % (VERSION, PORT, PC_HOST),
          flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
