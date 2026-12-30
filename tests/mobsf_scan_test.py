"""mobsf-scan: the upload, scan and scorecard calls against a fake MobSF, and the high-severity gate."""

import http.server
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.parse

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPT = os.path.join(ROOT, ".github/actions/mobsf-scan/mobsf_scan.py")
KEY = "test-key"
SCAN_HASH = "0" * 32


def fake_mobsf(scorecard, upload=None):
    calls = []

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def reply(self, payload, status=200):
            body = json.dumps(payload).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            calls.append(("GET", self.path, None))
            self.reply({"content": []} if self.headers.get("X-Mobsf-Api-Key") == KEY else {}, 200)

        def do_POST(self):
            if self.headers.get("X-Mobsf-Api-Key") != KEY:
                return self.reply({"error": "unauthorised"}, 401)
            body = self.rfile.read(int(self.headers["Content-Length"]))
            calls.append(("POST", self.path, body))
            if self.path == "/api/v1/upload":
                return self.reply(upload or {"hash": SCAN_HASH, "scan_type": "apk", "file_name": "app.apk"})
            if self.path == "/api/v1/scan":
                return self.reply({"app_name": "Example"})
            if self.path == "/api/v1/scorecard":
                return self.reply(scorecard)
            self.reply({"error": "not found"}, 404)

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, calls


class MobsfScanTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.binary = os.path.join(self.tmp.name, "app.apk")
        with open(self.binary, "wb") as f:
            f.write(b"PK\x03\x04 fake apk")

    def run_scan(self, scorecard, fail_on_high, upload=None):
        server, calls = fake_mobsf(scorecard, upload)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        env = {**os.environ, "MOBSF_URL": f"http://127.0.0.1:{server.server_port}", "MOBSF_API_KEY": KEY,
               "BINARY": self.binary, "REPORT_DIR": os.path.join(self.tmp.name, "reports"),
               "FAIL_ON_HIGH": "true" if fail_on_high else "false", "STARTUP_SECONDS": "5"}
        result = subprocess.run([sys.executable, SCRIPT], env=env, capture_output=True, text=True)
        return result, calls

    def test_clean_scorecard_passes_and_writes_reports(self):
        result, calls = self.run_scan({"security_score": 80, "high": [], "warning": [{"title": "w"}]}, True)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual([path for _, path, _ in calls],
                         ["/api/v1/scans", "/api/v1/upload", "/api/v1/scan", "/api/v1/scorecard"])
        self.assertIn(b'filename="app.apk"', calls[1][2])
        self.assertIn(b"fake apk", calls[1][2])
        for _, _, body in calls[2:]:
            self.assertEqual(urllib.parse.parse_qs(body.decode())["hash"], [SCAN_HASH])
        reports = os.listdir(os.path.join(self.tmp.name, "reports"))
        self.assertEqual(sorted(reports), ["mobsf-report.json", "mobsf-scorecard.json"])
        self.assertIn("0 high, 1 warning", result.stdout)

    def test_high_finding_fails_when_fail_on_high(self):
        result, _ = self.run_scan({"security_score": 40, "high": [{"title": "Debug enabled"}], "warning": []}, True)
        self.assertEqual(result.returncode, 1)
        self.assertIn("::error::high: Debug enabled", result.stdout)

    def test_high_finding_reported_but_passes_without_fail_on_high(self):
        result, _ = self.run_scan({"security_score": 40, "high": [{"title": "Debug enabled"}], "warning": []}, False)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("high: Debug enabled", result.stdout)
        self.assertNotIn("::error::", result.stdout)

    def test_unreadable_scorecard_fails_even_without_fail_on_high(self):
        for scorecard in ({}, {"error": "Invalid scan hash"}, {"security_score": 50, "high": None}):
            result, _ = self.run_scan(scorecard, False)
            self.assertEqual(result.returncode, 1, scorecard)
            self.assertIn("unreadable MobSF scorecard", result.stdout)

    def test_rejected_upload_fails(self):
        result, calls = self.run_scan({}, False, upload={"error": "File format not Supported!"})
        self.assertEqual(result.returncode, 1)
        self.assertIn("MobSF rejected the upload", result.stdout)
        self.assertNotIn("/api/v1/scan", [path for _, path, _ in calls])

    def test_unreachable_server_fails(self):
        env = {**os.environ, "MOBSF_URL": "http://127.0.0.1:9", "MOBSF_API_KEY": KEY, "BINARY": self.binary,
               "REPORT_DIR": self.tmp.name, "STARTUP_SECONDS": "0"}
        result = subprocess.run([sys.executable, SCRIPT], env=env, capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("MobSF did not answer", result.stderr)


if __name__ == "__main__":
    unittest.main()
