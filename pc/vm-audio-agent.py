#!/usr/bin/env python3
"""VM Stream audio agent (runs on FREEHPGAMER).

VMware's virtual HD Audio card renders the guest's sound into the
host's default playback endpoint -- the Realtek Headphones jack,
which Andrew keeps plugged into nothing. This agent captures that
endpoint with WASAPI loopback (PyAudioWPatch) and streams raw PCM
to the NUC, which bridges it into the Aero page over WebSocket.
VNC itself carries no audio; this is the separate Aero-only path.
Windows App / RDP audio redirection is untouched: RDP renders to
the RDP client's endpoint, not this one.

Protocol: client connects, sends the shared token + "\n", server
replies one JSON header line, then s16le stereo PCM at 48 kHz
forever (silence frames included, so the browser clock never
starves). One client at a time; a new client replaces the old.
Binds the PC's Tailscale IP only, firewalled to the NUC, and the
token must match -- same trust shape as the VNC port.
"""
import json
import os
import queue
import socket
import sys
import threading
import time

BIND = os.environ.get("VM_AUDIO_BIND", "100.64.20.50")
PORT = int(os.environ.get("VM_AUDIO_PORT", "5902"))
TOKEN_FILE = os.environ.get(
    "VM_AUDIO_TOKEN_FILE", r"C:\AI\vm-stream\audio-token.txt")
SAMPLE_RATE = 48000
CHANNELS = 2
FRAMES = 480  # 10 ms per chunk: low latency, still cheap
SILENCE = b"\x00" * FRAMES * CHANNELS * 2


def log(msg):
    print(time.strftime("%Y-%m-%d %H:%M:%S"), msg, flush=True)


def choose_loopback(devices):
    """Pick the Headphones loopback (the dead-end jack) over
    Speakers, so VM sound can never come out of the laptop
    speakers. Pure function, unit-tested on the NUC."""
    loopbacks = [d for d in devices if d.get("isLoopbackDevice")]
    for d in loopbacks:
        if "headphone" in d.get("name", "").lower():
            return d
    return loopbacks[0] if loopbacks else None


def read_token():
    try:
        with open(TOKEN_FILE, encoding="utf-8") as fh:
            return fh.read().strip()
    except OSError:
        return ""


class Capture:
    """One WASAPI loopback stream feeding a queue; started lazily
    on first client, stopped when the last client leaves so the
    endpoint is only tapped while Andrew is listening in Aero."""

    def __init__(self):
        self.q = queue.Queue(maxsize=200)  # ~2 s ceiling
        self.stream = None
        self.pa = None
        self.device_name = ""
        self.lock = threading.Lock()

    def start(self):
        with self.lock:
            if self.stream is not None:
                return True
            import pyaudiowpatch as pyaudio
            self.pa = pyaudio.PyAudio()
            devices = [self.pa.get_device_info_by_index(i)
                       for i in range(self.pa.get_device_count())]
            device = choose_loopback(devices)
            if device is None:
                log("no WASAPI loopback device found")
                self.pa.terminate()
                self.pa = None
                return False
            self.device_name = device["name"]

            def callback(in_data, frame_count, time_info, status):
                try:
                    self.q.put_nowait(in_data)
                except queue.Full:
                    pass  # drop: live audio beats complete audio
                return (None, pyaudio.paContinue)

            self.stream = self.pa.open(
                format=pyaudio.paInt16, channels=CHANNELS,
                rate=SAMPLE_RATE, input=True,
                input_device_index=device["index"],
                frames_per_buffer=FRAMES, stream_callback=callback)
            self.stream.start_stream()
            log("capturing %s" % self.device_name)
            return True

    def stop(self):
        with self.lock:
            if self.stream is not None:
                try:
                    self.stream.stop_stream()
                    self.stream.close()
                except Exception:
                    pass
                self.stream = None
            if self.pa is not None:
                try:
                    self.pa.terminate()
                except Exception:
                    pass
                self.pa = None
            while not self.q.empty():
                try:
                    self.q.get_nowait()
                except queue.Empty:
                    break
            log("capture stopped")

    def read_chunk(self, timeout=0.01):  # 10 ms chunk = 10 ms wait
        try:
            return self.q.get(timeout=timeout)
        except queue.Empty:
            return SILENCE


def serve_client(conn, capture, token):
    conn.settimeout(10)
    buf = b""
    while b"\n" not in buf and len(buf) < 512:
        chunk = conn.recv(512)
        if not chunk:
            return
        buf += chunk
    given = buf.split(b"\n", 1)[0].decode("utf-8", "replace").strip()
    if not token or given != token:
        log("rejected client with bad token from %s" % (conn.getpeername(),))
        return
    if not capture.start():
        return
    header = json.dumps({
        "ok": True, "sampleRate": SAMPLE_RATE, "channels": CHANNELS,
        "format": "s16le", "device": capture.device_name,
    }).encode() + b"\n"
    conn.settimeout(None)
    conn.sendall(header)
    log("streaming to %s" % (conn.getpeername(),))
    try:
        # Deadline pacing: WASAPI loopback goes quiet when the
        # guest is silent, so silence must be synthesized at
        # exactly real-time rate or the browser clock starves.
        next_t = time.monotonic()
        while True:
            conn.sendall(capture.read_chunk(timeout=0))
            next_t += FRAMES / SAMPLE_RATE
            delay = next_t - time.monotonic()
            if delay > 0:
                time.sleep(delay)
            elif delay < -0.1:
                next_t = time.monotonic()
    except OSError:
        pass
    finally:
        log("client left %s" % (conn.getpeername(),))


def main():
    token = read_token()
    if not token:
        log("no token at %s -- refusing to serve" % TOKEN_FILE)
        return 1
    capture = Capture()
    server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    server.bind((BIND, PORT))
    server.listen(2)
    log("VM audio agent on %s:%d" % (BIND, PORT))
    current = None
    while True:
        conn, _addr = server.accept()
        try:
            conn.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except OSError:
            pass
        if current is not None:
            try:
                current.shutdown(socket.SHUT_RDWR)
                current.close()
            except OSError:
                pass
        current = conn

        def run(c=conn):
            try:
                serve_client(c, capture, token)
            except Exception as exc:  # keep the agent alive
                log("client error: %r" % (exc,))
            finally:
                try:
                    c.close()
                except OSError:
                    pass
                capture.stop()

        threading.Thread(target=run, daemon=True).start()


if __name__ == "__main__":
    sys.exit(main())
