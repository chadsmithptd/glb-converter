"""Run: python3 -m unittest packet_expand/test_expand_zip.py (from the repo root)."""
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "expand_zip.py")


def make_zip(path, entries):
    """entries: list of (name, bytes) or (ZipInfo, bytes)."""
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as zf:
        for name, data in entries:
            zf.writestr(name, data)


def zip_bytes(entries):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for name, data in entries:
            zf.writestr(name, data)
    return buf.getvalue()


class ExpandZipTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.zip = os.path.join(self.tmp.name, "in.zip")
        self.out = os.path.join(self.tmp.name, "out")

    def tearDown(self):
        self.tmp.cleanup()

    def run_script(self):
        proc = subprocess.run([sys.executable, "-I", "-S", "-B", SCRIPT, self.zip, self.out],
                              capture_output=True, text=True, check=True)
        result = json.loads(proc.stdout.strip().splitlines()[-1])
        with open(os.path.join(self.out, "manifest.json")) as fh:
            self.assertEqual(json.load(fh), result)
        return result

    def test_members_folders_junk_and_nested(self):
        inner = zip_bytes([("sub/C1.pdf", b"child"), ("deeper.zip", zip_bytes([("x.pdf", b"x")]))])
        make_zip(self.zip, [
            ("TOP/", b""),
            ("TOP/A100.pdf", b"assembly"),
            ("TOP/A100.SLDASM", b"asm"),
            ("__MACOSX/TOP/._A100.pdf", b"junk"),
            ("TOP/.DS_Store", b"junk"),
            ("TOP/kids.zip", inner),
        ])
        result = self.run_script()
        self.assertTrue(result["ok"])
        self.assertEqual([m["name"] for m in result["members"]],
                         ["TOP/A100.pdf", "TOP/A100.SLDASM", "TOP/kids.zip/sub/C1.pdf"])
        self.assertEqual([m["index"] for m in result["members"]], [0, 1, 2])
        self.assertEqual(result["skipped"], [{"name": "TOP/kids.zip/deeper.zip", "reason": "zip nested deeper than 2 levels"}])
        with open(os.path.join(self.out, "2"), "rb") as fh:
            self.assertEqual(fh.read(), b"child")
        self.assertEqual(sorted(os.listdir(self.out)), ["0", "1", "2", "manifest.json"])

    def test_path_traversal_rejects_whole_zip(self):
        make_zip(self.zip, [("ok.pdf", b"1"), ("../evil.pdf", b"2")])
        result = self.run_script()
        self.assertEqual(result["error"], "path_traversal")
        self.assertEqual(os.listdir(self.out), ["manifest.json"])

    def test_absolute_and_backslash_names(self):
        make_zip(self.zip, [("/etc/passwd", b"1")])
        self.assertEqual(self.run_script()["error"], "path_traversal")
        make_zip(self.zip, [("..\\evil.pdf", b"1")])
        self.assertEqual(self.run_script()["error"], "path_traversal")

    def test_symlink_rejected(self):
        info = zipfile.ZipInfo("link.pdf")
        info.external_attr = (0o120777 << 16)
        with zipfile.ZipFile(self.zip, "w") as zf:
            zf.writestr(info, "/etc/passwd")
        self.assertEqual(self.run_script()["error"], "symlink")

    def test_compression_ratio_rejected(self):
        make_zip(self.zip, [("bomb.bin", b"\0" * (5 * 1024 * 1024))])
        self.assertEqual(self.run_script()["error"], "compression_ratio")

    def test_too_many_entries(self):
        make_zip(self.zip, [("f%d.txt" % i, b"x") for i in range(2001)])
        self.assertEqual(self.run_script()["error"], "too_many_entries")

    def test_not_a_zip(self):
        with open(self.zip, "wb") as fh:
            fh.write(b"%PDF-1.7 not a zip")
        self.assertEqual(self.run_script()["error"], "not_a_zip")


if __name__ == "__main__":
    unittest.main()
