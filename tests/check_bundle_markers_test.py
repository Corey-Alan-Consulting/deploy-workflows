"""check-bundle-markers: a planted marker fails, a clean bundle passes, an unmatched entry fails."""

import os
import subprocess
import sys
import tempfile
import unittest
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPT = os.path.join(ROOT, ".github/actions/check-bundle-markers/check_markers.py")
AAB_ENTRIES = "base/assets/index.android.bundle\nbase/manifest/AndroidManifest.xml\n"
MARKERS = r"STORIES_BUILD|stories-test-key"


class CheckBundleMarkersTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)

    def archive(self, name, files):
        path = os.path.join(self.tmp.name, name)
        with zipfile.ZipFile(path, "w") as bundle:
            for entry, data in files.items():
                bundle.writestr(entry, data)
        return path

    def run_check(self, archive, entries=AAB_ENTRIES, pattern=MARKERS):
        env = {**os.environ, "ARCHIVE": archive, "ENTRIES": entries, "PATTERN": pattern}
        return subprocess.run([sys.executable, SCRIPT], env=env, capture_output=True, text=True)

    def aab(self, bundle=b"\xc6\x1f\xbc\x03hermes", manifest=b"\x0acom.example.app"):
        return self.archive("app.aab", {
            "base/assets/index.android.bundle": bundle,
            "base/manifest/AndroidManifest.xml": manifest,
            "base/dex/classes.dex": b"STORIES_BUILD outside the checked entries",
        })

    def test_clean_bundle_passes(self):
        result = self.run_check(self.aab())
        self.assertEqual(result.returncode, 0, result.stdout)
        self.assertIn("No forbidden markers", result.stdout)

    def test_marker_in_js_bundle_fails(self):
        result = self.run_check(self.aab(bundle=b"\x00\x01STORIES_BUILD\x00"))
        self.assertEqual(result.returncode, 1)
        self.assertIn("index.android.bundle contains a forbidden marker", result.stdout)

    def test_marker_in_manifest_fails(self):
        result = self.run_check(self.aab(manifest=b"\x12stories-test-key\x00"))
        self.assertEqual(result.returncode, 1)
        self.assertIn("AndroidManifest.xml contains a forbidden marker", result.stdout)

    def test_missing_entry_fails(self):
        path = self.archive("app.aab", {"base/manifest/AndroidManifest.xml": b"clean"})
        result = self.run_check(path)
        self.assertEqual(result.returncode, 1)
        self.assertIn("no entry matching base/assets/index.android.bundle", result.stdout)

    def test_ipa_globs(self):
        path = self.archive("app.ipa", {
            "Payload/Corey Alan.app/main.jsbundle": b"var x=1;",
            "Payload/Corey Alan.app/Info.plist": b"bplist00 STORIES_BUILD",
        })
        result = self.run_check(path, "Payload/*.app/main.jsbundle\nPayload/*.app/Info.plist")
        self.assertEqual(result.returncode, 1)
        self.assertIn("Info.plist contains a forbidden marker", result.stdout)

    def test_utf16_marker_in_apk_manifest_fails(self):
        path = self.archive("app.apk", {
            "assets/index.android.bundle": b"clean",
            "AndroidManifest.xml": b"\x03\x00\x08\x00" + "STORIES_BUILD".encode("utf-16-le"),
        })
        result = self.run_check(path, "assets/index.android.bundle\nAndroidManifest.xml")
        self.assertEqual(result.returncode, 1)
        self.assertIn("AndroidManifest.xml contains a forbidden marker", result.stdout)

    def test_glob_checks_every_matching_entry(self):
        path = self.archive("app.aab", {"base/assets/a.bundle": b"clean", "base/assets/b.bundle": b"STORIES_BUILD"})
        result = self.run_check(path, "base/assets/*")
        self.assertEqual(result.returncode, 1)
        self.assertIn("b.bundle contains a forbidden marker", result.stdout)

    def test_invalid_regex_fails(self):
        result = self.run_check(self.aab(), pattern="(unclosed")
        self.assertEqual(result.returncode, 1)
        self.assertIn("not a valid Python regex", result.stdout)

    def test_non_zip_fails(self):
        path = os.path.join(self.tmp.name, "app.aab")
        with open(path, "wb") as f:
            f.write(b"not a zip")
        result = self.run_check(path)
        self.assertEqual(result.returncode, 1)
        self.assertIn("is not a zip archive", result.stdout)

    def test_empty_pattern_refused(self):
        result = self.run_check(self.aab(), pattern="")
        self.assertEqual(result.returncode, 1)
        self.assertIn("pattern and entries must both be set", result.stdout)


if __name__ == "__main__":
    unittest.main()
