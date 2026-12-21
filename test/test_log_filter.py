"""Exercise the standalone log writer without provisioning a Box."""

import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from urllib.parse import quote, quote_plus

from dashboard.log_filter import MAX_LINE, Redactor


class ServerLogs(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.settings = Path(temp.name) / "environment.json"
        self.replace({})
        self.filter = Redactor(self.settings)

    def replace(self, settings):
        new = self.settings.with_suffix(".new")
        new.write_text(json.dumps(settings))
        os.replace(new, self.settings)

    def output(self, data):
        return b"".join(self.filter.lines(io.BytesIO(data.encode()))).decode()

    def test_settings_rotation_and_fail_closed(self):
        self.replace({"PASSWORD": "p4ss", "DEBUG": "1"})
        self.assertEqual(self.output("p4ss on 3001"), "[redacted] on 3001\n")
        self.replace({"PASSWORD": "rotated"})
        self.assertEqual(self.output("p4ss rotated"), "[redacted] [redacted]\n")
        self.settings.write_text("not JSON")
        self.assertNotIn("rotated", self.output("rotated"))
        self.settings.unlink()
        self.assertNotIn("rotated", self.output("rotated"))
        self.replace({"PASSWORD": "new-pass"})
        self.assertEqual(self.output("running new-pass"), "running [redacted]\n")

    def test_encoded_and_multiline_values(self):
        value = 'päss"/ word'
        self.replace({"EXAMPLE": value, "KEY": "first-part\nsecond-part"})
        for text in (
            value,
            quote(value, safe=""),
            quote_plus(value, safe=""),
            json.dumps(value, ensure_ascii=False)[1:-1],
            json.dumps(value)[1:-1],
            "first-part",
            "second-part",
        ):
            self.assertEqual(self.output("info " + text), "info [redacted]\n")

    def test_credentials_outside_the_environment(self):
        for line in (
            "Proxy-Authorization: Basic private-value",
            'headers={"Authorization":"Bearer private-value"}',
            "Set-Cookie: id=hidden; sid=private-value",
            "Cookie: id=hidden; sid=private-value",
            "Bearer private-value",
            "https://user:private-value@localhost/path",
            "GET /?X-Amz-Signature=private-value&ok=1",
            '{"client_secret": "a \\"quoted\\" private-value"}',
            "X-API-Key: \x1b[32mprivate-value\x1b[0m",
            "#dashboard=" + "a" * 43,
        ):
            with self.subTest(line):
                self.assertEqual(self.output(line).count("[redacted]"), 1)
                self.assertNotRegex(self.output(line), "private|quoted|hidden|aaaa")
        self.assertEqual(
            self.output(
                "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\nok"
            ),
            "[redacted]\n" * 3 + "ok\n",
        )

    def test_quoted_pem_marker_does_not_hide_later_diagnostics(self):
        self.output("key must start with -----BEGIN PRIVATE KEY-----")
        self.assertEqual(
            self.output("InvalidConfigurationException on port 3000"),
            "InvalidConfigurationException on port 3000\n",
        )
        self.assertEqual(
            self.output("listening on port 3000"), "listening on port 3000\n"
        )
        self.assertEqual(
            self.output(
                "KEY=-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----\nready"
            ),
            "[redacted]\n" * 3 + "ready\n",
        )

    def test_embedded_pem_marker_still_masks_a_real_multiline_key(self):
        self.assertEqual(
            self.output(
                "log prefix -----BEGIN PRIVATE KEY-----\n"
                + "a" * 64
                + "\nsecret\n-----END PRIVATE KEY-----\nready"
            ),
            "[redacted]\n" * 4 + "ready\n",
        )
        self.output("Expected -----BEGIN PRIVATE KEY-----")
        self.assertEqual(self.output("connected"), "connected\n")

    def test_oversized_lines_cannot_leave_partial_secrets(self):
        output = self.output("x" * MAX_LINE + "sensitive tail\nlistening")
        self.assertEqual(output, "[oversized log line omitted]\nlistening\n")

    def test_build_merges_split_writes_and_preserves_failure(self):
        self.replace({"SETTING": "very-private-İ"})
        script = self.settings.with_name("log_filter.py")
        shutil.copyfile(
            Path(__file__).resolve().parents[1] / "dashboard" / script.name, script
        )
        result = subprocess.run(
            [
                sys.executable,
                "-I",
                "-S",
                script,
                "--build",
                sys.executable,
                "-c",
                (
                    "import os\n"
                    "os.write(1, b'building very-private-\\xc4')\n"
                    "os.write(2, b'\\xb0\\n')\n"
                    "os.write(2, b'failed with account-secret')\n"
                    "raise SystemExit(17)"
                ),
            ],
            env={"ACCOUNT_API_KEY": "account-secret"},
            capture_output=True,
            check=False,
            timeout=10,
        )
        self.assertEqual(result.returncode, 17)
        self.assertEqual(result.stderr, b"")
        self.assertEqual(
            result.stdout, b"building [redacted]\nfailed with [redacted]\n"
        )
