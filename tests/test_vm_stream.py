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


if __name__ == "__main__":
    unittest.main()
