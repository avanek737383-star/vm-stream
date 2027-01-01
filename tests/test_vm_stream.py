import os
import socket
import struct
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import server  # noqa: E402


def masked_frame(payload, opcode=0x2, fin=True):
    mask = b"\x01\x02\x03\x04"
    header = bytearray()
    header.append((0x80 if fin else 0) | opcode)
    length = len(payload)
    if length < 126:
        header.append(0x80 | length)
    elif length <= 0xFFFF:
        header.append(0x80 | 126)
        header += struct.pack("!H", length)
    else:
        header.append(0x80 | 127)
        header += struct.pack("!Q", length)
    header += mask
    return bytes(header) + bytes(b ^ mask[i % 4] for i, b in enumerate(payload))


class WebSocketCodecTest(unittest.TestCase):
    def test_accept_key_rfc6455_example(self):
        # RFC 6455 section 1.3 worked example
        self.assertEqual(
            server.ws_accept_key("dGhlIHNhbXBsZSBub25jZQ=="),
            "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=")

    def test_encode_frame_lengths(self):
        self.assertEqual(server.ws_encode_frame(b"hi")[:2], b"\x82\x02")
        frame = server.ws_encode_frame(b"x" * 200)
        self.assertEqual(frame[1], 126)
        self.assertEqual(struct.unpack("!H", frame[2:4])[0], 200)
        frame = server.ws_encode_frame(b"x" * 70000)
        self.assertEqual(frame[1], 127)
        self.assertEqual(struct.unpack("!Q", frame[2:10])[0], 70000)

    def test_read_masked_frames_over_socketpair(self):
        a, b = socket.socketpair()
        try:
            payload = bytes(range(256)) * 3  # 768 bytes, 126-length form
            a.sendall(masked_frame(b"hello") + masked_frame(payload))
            fin, opcode, data, buf = server.ws_read_frame(b, b"")
            self.assertTrue(fin)
            self.assertEqual(opcode, 0x2)
            self.assertEqual(data, b"hello")
            fin, opcode, data, buf = server.ws_read_frame(b, buf)
            self.assertEqual(data, payload)
            self.assertEqual(buf, b"")
        finally:
            a.close()
            b.close()

    def test_read_fragment_and_ping(self):
        a, b = socket.socketpair()
        try:
            a.sendall(masked_frame(b"part1", fin=False)
                      + masked_frame(b"", opcode=0x9)
                      + masked_frame(b"part2", opcode=0x0))
            fin, opcode, data, buf = server.ws_read_frame(b, b"")
            self.assertFalse(fin)
            self.assertEqual(data, b"part1")
            fin, opcode, data, buf = server.ws_read_frame(b, buf)
            self.assertEqual(opcode, 0x9)
            fin, opcode, data, buf = server.ws_read_frame(b, buf)
            self.assertTrue(fin)
            self.assertEqual(opcode, 0x0)
            self.assertEqual(data, b"part2")
        finally:
            a.close()
            b.close()


class ConfigTest(unittest.TestCase):
    def test_vms_and_ports(self):
        self.assertEqual(server.VMS["windows"]["vnc_port"], 5901)
        self.assertNotIn("macos", server.VMS)  # VM deleted Dec 16, 2026

    def test_actions_whitelist(self):
        self.assertEqual(server.ACTIONS,
                         {"start", "stop", "suspend", "hardstop"})

    def test_version_present(self):
        self.assertRegex(server.VERSION, r"^\d+\.\d+\.\d+$")


class LayoutTest(unittest.TestCase):
    """v1.0.3 Aero layout + v1.0.5 screen-space/orientation overhaul."""

    def _read(self, *parts):
        path = os.path.join(os.path.dirname(__file__), "..", *parts)
        with open(path, encoding="utf-8") as fh:
            return fh.read()

    def test_no_name_header_and_controls_kept(self):
        html = self._read("public", "index.html")
        self.assertNotIn('<div class="title">', html)
        self.assertNotIn("VM Stream</div>", html)
        for keep in ('id="tab-windows"', 'id="btn-start"', 'id="btn-snapshot"', 'id="btn-restore"',
                     'id="btn-stop"', 'id="btn-connect"', 'id="screen"',
                     'id="toolbar"', 'id="hint"', 'screen-placeholder'):
            self.assertIn(keep, html)

    def test_panel_fills_and_tip_phone_only(self):
        css = self._read("public", "style.css")
        self.assertNotIn("max-width: 1100px", css)
        self.assertIn("height: 100dvh", css)
        self.assertIn("flex: 1 1 auto; min-height: 0", css)
        self.assertIn("@media (min-width: 701px)", css)
        self.assertIn("prefers-color-scheme: dark", css)



class RailAndRotationTest(unittest.TestCase):
    """v1.0.5: right tile rail always, landscape desktop always."""

    def _read(self, *parts):
        path = os.path.join(os.path.dirname(__file__), "..", *parts)
        with open(path, encoding="utf-8") as fh:
            return fh.read()

    def test_rail_tiles_present(self):
        html = self._read("public", "index.html")
        for tile in ('id="toolbar" class="rail"', 'id="btn-keyboard"',
                     'id="btn-fullscreen"', 'id="btn-esc"', 'id="btn-tab"',
                     'id="btn-super"', 'id="btn-cad"', 'id="btn-rail-snapshot"',
                     'id="btn-rail-restore"', 'id="btn-rail-stop"',
                     'id="btn-disconnect"', 'id="status-chip"'):
            self.assertIn(tile, html)
        # Symbol tiles, not wide text buttons.
        self.assertIn('class="sym"', html)
        self.assertNotIn("Ctrl+Alt+Del</button>", html)
        self.assertNotIn(">Disconnect</button>", html)

    def test_live_hides_panel_and_rotates_portrait_stage(self):
        css = self._read("public", "style.css")
        self.assertIn("body.live .panel { display: none; }", css)
        self.assertIn(".tabs { display: none; }", css)
        self.assertIn("@media (orientation: portrait)", css)
        self.assertIn("rotate(90deg)", css)
        self.assertIn("width: 100cqh; height: 100cqw", css)
        self.assertIn("--rail: 54px", css)
        self.assertIn("flex-direction: column", css)  # rail tiles stack

    def test_orientation_lock_and_rescale_wired(self):
        js = self._read("public", "app.js")
        self.assertIn('screen.orientation.lock("landscape")', js)
        self.assertIn("document.documentElement.requestFullscreen", js)
        self.assertNotIn("wrap.requestFullscreen", js)
        self.assertIn("orientationchange", js)
        self.assertIn("visualViewport", js)
        self.assertIn('classList.toggle("live", live)', js)

    def test_novnc_rotation_patches(self):
        element = self._read("public", "novnc", "core", "util", "element.js")
        self.assertIn("offsetWidth", element)
        self.assertIn("DOMMatrix", element)
        rfb = self._read("public", "novnc", "core", "rfb.js")
        self.assertIn("this._screen.clientWidth", rfb)

    def test_version_105(self):
        self.assertEqual(server.VERSION, "1.3.5")


class ProgressTest(unittest.TestCase):
    """v1.0.7: no silent black screen / silent 180s start wait."""

    def _read(self, *parts):
        path = os.path.join(os.path.dirname(__file__), "..", *parts)
        with open(path, encoding="utf-8") as fh:
            return fh.read()

    def test_progress_bar_and_elapsed(self):
        html = self._read("public", "index.html")
        self.assertIn('id="progress"', html)
        self.assertIn('id="progress-text"', html)
        js = self._read("public", "app.js")
        self.assertIn("loadProgress", js)  # short progress text, wraps not clips
        self.assertIn("loadProgress", js)  # stage-calibrated, not 180s-linear
        self.assertIn("busyTimer = setInterval", js)
        self.assertIn("lastError", js)  # sticky failure, not just a toast

    def test_connect_timeout_and_autoconnect_after_start(self):
        js = self._read("public", "app.js")
        self.assertIn("Connect timed out after 20s", js)
        self.assertIn('action === "start" && !lastError', js)

    def test_unfocused_keepalive(self):
        # v1.0.7 (Andrew Dec 30): unfocused Safari window looked frozen
        js = self._read("public", "app.js")
        self.assertIn("requestFramebufferUpdate(true)", js)
        self.assertIn("refreshOnReturn", js)
        rfb = self._read("public", "novnc", "core", "rfb.js")
        self.assertIn("requestFramebufferUpdate(incremental = true)", rfb)

    def test_vmctl_fail_fast(self):
        ps = self._read("pc", "vmctl.ps1")
        self.assertIn("Fail fast", ps)
        self.assertIn("noslotavail", ps)




class StatusFlapTest(unittest.TestCase):
    """v1.0.9: status must not flap or hammer sshd (Andrew Dec 30)."""

    def _read(self, *parts):
        path = os.path.join(os.path.dirname(__file__), "..", *parts)
        with open(path, encoding="utf-8") as fh:
            return fh.read()

    def test_single_flight_stale_while_revalidate(self):
        src = self._read("server.py")
        self.assertIn("single-flight", src)
        self.assertIn("STATUS_SSH_RETRY", src)
        self.assertIn("_apply_vnc_truth", src)
        self.assertIn("PC is busy", src)
        # Raw SSH internals must never be formatted into the UI error.
        self.assertNotIn('PC control channel: %s', src)
        self.assertIn('"ServerAliveInterval=3"', src)

    def test_connect_fills_and_cursor_visible(self):
        js = self._read("public", "app.js")
        self.assertIn("rfb.resizeSession = true", js)
        self.assertIn("rfb.showDotCursor = true", js)
        self.assertIn("waiting for the first picture", js)
        css = self._read("public", "style.css")
        self.assertIn("outline: 1px solid rgba(255,255,255,.45)", css)

class MutualExclusionTest(unittest.TestCase):
    """v1.0.10: switching to Windows stops Android (Andrew Dec 30)."""

    def test_claim_stops_android(self):
        calls = []
        def fake(path, payload=None, timeout=10):
            calls.append(path)
            if path == "/android-state":
                return {"running": "android/android16",
                        "android_health": {"state": "running"}}
            return {"ok": True}
        orig = server._agent_json
        server._agent_json = fake
        try:
            ok, detail = server.claim_pc()
        finally:
            server._agent_json = orig
        self.assertTrue(ok)
        self.assertEqual(calls, ["/android-state", "/stop"])
        src = open(os.path.join(os.path.dirname(__file__), "..",
                                "server.py"), encoding="utf-8").read()
        self.assertIn('action == "start"', src)
        self.assertIn("/api/claim", src)
        js = open(os.path.join(os.path.dirname(__file__), "..",
                               "public", "app.js"),
                  encoding="utf-8").read()
        self.assertIn("api/claim", js)


class AgentDnsFallbackTest(unittest.TestCase):
    """v1.0.11: MagicDNS loss must not block Windows start."""

    def test_ip_sni_fallback_and_hover(self):
        src = open(os.path.join(os.path.dirname(__file__), "..",
                                "server.py"), encoding="utf-8").read()
        self.assertIn("socket.gaierror", src)
        self.assertIn("server_hostname=parts.hostname", src)
        self.assertIn("PC_HOST, parts.port or 443", src)
        css = open(os.path.join(os.path.dirname(__file__), "..",
                                "public", "style.css"),
                   encoding="utf-8").read()
        self.assertIn("@media (hover: hover)", css)
        self.assertIn(".btn:not(:disabled):hover", css)
        self.assertIn(".rail-btn:not(:disabled):hover", css)


if __name__ == "__main__":
    unittest.main()

class ConnectInteractionTest(unittest.TestCase):
    def test_connect_never_silent(self):
        js=open("public/app.js",encoding="utf-8").read()
        self.assertIn("connectBusy",js)
        self.assertIn("Could not verify Android is stopped within 20s",js)
        self.assertIn("Connection dropped — reconnecting",js)
        html=open("public/index.html",encoding="utf-8").read()
        self.assertIn("app.js?v=1.3.4",html)


class SnapshotTest(unittest.TestCase):
    """v1.1.0: Take Snapshot / Restore replace Suspend tiles."""

    def _read(self, *parts):
        path = os.path.join(os.path.dirname(__file__), "..", *parts)
        with open(path, encoding="utf-8") as fh:
            return fh.read()

    def test_snapshot_tiles_and_dialog(self):
        html = self._read("public", "index.html")
        for keep in ('id="btn-snapshot"', 'id="btn-restore"',
                     'id="btn-rail-snapshot"', 'id="btn-rail-restore"',
                     'id="dialog-backdrop"', 'id="restore-menu"'):
            self.assertIn(keep, html)
        self.assertNotIn("Suspend", html)
        js = self._read("public", "app.js")
        self.assertIn("openSnapshotDialog", js)
        self.assertIn("confirmRestore", js)
        self.assertIn('matchMedia("(hover: hover)")', js)

    def test_snapshot_backend_whitelist(self):
        self.assertTrue(server.SNAPSHOT_NAME_RE.match("OOBE Dec 30"))
        self.assertFalse(server.SNAPSHOT_NAME_RE.match('x"; rm -rf'))
        self.assertFalse(server.SNAPSHOT_NAME_RE.match(""))
        src = self._read("server.py")
        self.assertIn("/api/snapshots", src)
        self.assertIn("/api/snapshot", src)
        ps = self._read("pc", "vmctl.ps1")
        for verb in ("listSnapshots", "revertToSnapshot", "deleteSnapshot",
                     "gpu-busy.flag", "suspend $target.vmx hard"):
            self.assertIn(verb, ps)
        wrapper = self._read("pc", "vmctl-ssh.ps1")
        self.assertIn("snapshot-create|snapshot-revert|snapshot-delete",
                      wrapper)


class AudioTest(unittest.TestCase):
    """v1.2.1: Aero-only VM sound via PC loopback agent."""

    def _read(self, *parts):
        path = os.path.join(os.path.dirname(__file__), "..", *parts)
        with open(path, encoding="utf-8") as fh:
            return fh.read()

    def test_audio_rail_controls(self):
        html = self._read("public", "index.html")
        for keep in ('id="btn-audio"', 'id="audio-volume"',
                     'id="audio-sym"'):
            self.assertIn(keep, html)
        js = self._read("public", "app.js")
        for keep in ("/api/audio", "AudioContext", "audioStart",
                     "audioStop", "vmAudioVolume"):
            self.assertIn(keep, js)

    def test_audio_bridge_and_agent(self):
        src = self._read("server.py")
        for keep in ("/api/audio", "bridge_audio", "AUDIO_PORT",
                     "audio_token"):
            self.assertIn(keep, src)
        agent = self._read("pc", "vm-audio-agent.py")
        for keep in ("choose_loopback", "isLoopbackDevice",
                     "headphone", "SILENCE"):
            self.assertIn(keep, agent)
        install = self._read("pc", "install-vm-audio.ps1")
        for keep in ("VmStreamAudio", "5902", "100.87.81.52",
                     "PyAudioWPatch"):
            self.assertIn(keep, install)

    def test_choose_loopback_prefers_headphones(self):
        import importlib.util
        path = os.path.join(os.path.dirname(__file__), "..",
                            "pc", "vm-audio-agent.py")
        spec = importlib.util.spec_from_file_location("vm_audio", path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        devices = [
            {"name": "Speakers (Realtek) [Loopback]",
             "isLoopbackDevice": True},
            {"name": "Headphones (Realtek) [Loopback]",
             "isLoopbackDevice": True},
            {"name": "Microphone Array", "isLoopbackDevice": False},
        ]
        self.assertIn("Headphones", mod.choose_loopback(devices)["name"])
        self.assertIsNone(mod.choose_loopback([]))

class IdleUnloadTest(unittest.TestCase):
    def test_idle_due_only_unwatched_after_window(self):
        import time as _t
        server.client_disconnected("windows")
        with server._idle_lock:
            server._idle["windows"]["clients"] = 0
            server._idle["windows"]["last_activity"] = _t.time()
        self.assertFalse(server.idle_due("windows"))
        later = _t.time() + server.IDLE_SUSPEND_SECONDS + 1
        self.assertTrue(server.idle_due("windows", now=later))
        server.client_connected("windows")
        self.assertFalse(server.idle_due("windows", now=later))
        server.client_disconnected("windows")

    def test_claim_not_repeated_on_reconnect(self):
        with open(os.path.join(os.path.dirname(__file__), "..",
                               "public", "app.js")) as fh:
            src = fh.read()
        self.assertIn("claimDone", src)
        self.assertIn("Could not verify Android is stopped", src)


class InputModeTest(unittest.TestCase):
    """v1.3.1: Touch vs Trackpad, pinch zoom, edge-to-edge, keep-awake."""

    def _read(self, *parts):
        path = os.path.join(os.path.dirname(__file__), "..", *parts)
        with open(path, encoding="utf-8") as fh:
            return fh.read()

    def test_trackpad_gestures(self):
        html = self._read("public", "index.html")
        for keep in ('id="btn-input-mode"', 'id="gesture-layer"',
                     'id="cursor-ring"'):
            self.assertIn(keep, html)
        js = self._read("public", "app.js")
        for keep in ("vmInputMode", "setInputMode", "fingerToStage",
                     "panToCursor", "clickAt(4)", "clickAt(16)",
                     "view.zoom", "double-click", "long press"):
            self.assertIn(keep, js)

    def test_edge_and_keepawake(self):
        js = self._read("public", "app.js")
        for keep in ("aero-edge", "setEdgeMode", "/api/heartbeat",
                     "0xffcc"):  # F15 guest keep-awake
            self.assertIn(keep, js)
        css = self._read("public", "style.css")
        self.assertIn("body.edge .rail", css)
        self.assertIn("body.trackpad #gesture-layer", css)

    def test_progress_wraps_and_rail_grid(self):
        css = self._read("public", "style.css")
        self.assertIn("overflow-wrap: anywhere", css)
        self.assertIn("grid-auto-rows: minmax(0, 1fr)", css)
        self.assertIn("max(58px, env(safe-area-inset-top))", css)

    def test_heartbeat_blocks_idle(self):
        import time as _t
        with server._idle_lock:
            server._idle["windows"]["clients"] = 0
            server._idle["windows"]["last_activity"] = 0
            server._idle["windows"]["heartbeat"] = _t.time()
        self.assertFalse(server.idle_due("windows"))
        server.note_heartbeat("windows")
        self.assertFalse(server.idle_due(
            "windows", now=_t.time() + 60))
        with server._idle_lock:
            server._idle["windows"]["heartbeat"] = 0
            server._idle["windows"]["last_activity"] = _t.time()


class Jan1ReconnectTest(unittest.TestCase):
    def test_stale_vnc_truth_clears(self):
        import unittest.mock as mock
        data = {"vms": {"windows": {"running": True, "vncListening": True}},
                "error": None}
        with mock.patch.object(server, "vnc_reachable", return_value=False):
            out = server._apply_vnc_truth(data)
        self.assertFalse(out["vms"]["windows"]["vncListening"])

    def test_calm_reconnect_markers(self):
        src = open(os.path.join(os.path.dirname(__file__), "..",
                                "public", "app.js")).read()
        for keep in ("reconnecting", "pctFloor", "Resumed saved session",
                     "autoConnectTries < 5"):
            self.assertIn(keep, src)


class Jan1ClipboardAudioTest(unittest.TestCase):
    def test_audio_bridge_updates_last_rx(self):
        src = open(os.path.join(os.path.dirname(__file__), "..",
                                "server.py")).read()
        audio = src.split("def bridge_audio")[1]
        self.assertIn("last_rx[0] = time.time()", audio)

    def test_clipboard_and_calm_focus_markers(self):
        src = open(os.path.join(os.path.dirname(__file__), "..",
                                "public", "app.js")).read()
        for keep in ("clipboardPasteFrom", "btn-clipboard",
                     "requestFramebufferUpdate(true)",
                     "audioRetries < 6", "--fill"):
            self.assertIn(keep, src)
        self.assertNotIn("requestFramebufferUpdate(false)", src)


class V135Test(unittest.TestCase):
    """Jan 1 2027: gradual progress, shift typing, single paste."""

    def _read(self, *parts):
        path = os.path.join(os.path.dirname(__file__), "..", *parts)
        with open(path, encoding="utf-8") as fh:
            return fh.read()

    def test_gradual_progress_and_shift_typing(self):
        js = self._read("public", "app.js")
        # Phase-local creep: no total-elapsed 50% saturation.
        self.assertIn("progPhaseBase", js)
        self.assertIn('stage: "powering on"', js)
        self.assertNotIn("creep(12, 50", js)
        # Shifted chars send Shift+base ($ must not arrive as 4).
        self.assertIn('"$": "4"', js)
        self.assertIn('"ShiftLeft"', js)
        # One paste, one delivery; no double clipboardPasteFrom.
        self.assertIn("clipLastPasteText", js)
        self.assertNotIn("rfb.clipboardPasteFrom(text)", js)
        # Guest install is a fetched file, never typed PowerShell.
        srv = self._read("server.py")
        self.assertIn("/install-clip.ps1", srv)
