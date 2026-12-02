"""verify-android-manifest and android-build-setup scripts, and android-pr-build.yml's input check."""

import os
import subprocess
import tempfile
import textwrap
import unittest

import yaml

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ACTION = os.path.join(ROOT, ".github/actions/verify-android-manifest")
CHECK = os.path.join(ACTION, "check-manifest.py")
DUMP = os.path.join(ACTION, "dump-manifest.sh")
PR_BUILD = os.path.join(ROOT, ".github/workflows/android-pr-build.yml")
EXPORT_ENV = os.path.join(ROOT, ".github/actions/android-build-setup/export-env.sh")

NS = 'xmlns:android="http://schemas.android.com/apk/res/android"'
NO_BACKUP = ('android:allowBackup="false" '
             'android:fullBackupContent="@xml/no_backup_rules" '
             'android:dataExtractionRules="@xml/no_data_extraction_rules"')
# apkanalyzer prints resource references by id.
NO_BACKUP_REF = ('android:allowBackup="false"\n        '
                 'android:fullBackupContent="@ref/0x7f150005"\n        '
                 'android:dataExtractionRules="@ref/0x7f150006"')
PERMS = ('<uses-permission android:name="android.permission.INTERNET" />\n'
         '<uses-permission android:name="android.permission.BLUETOOTH_SCAN" />')
POLICY = r'android\.permission\.(RECORD_AUDIO|BLUETOOTH)"'


def manifest(app_attrs=NO_BACKUP, body=PERMS):
    return (f'<?xml version="1.0" encoding="utf-8"?>\n<manifest {NS} package="com.example.app">\n'
            f'{body}\n<application {app_attrs}>\n</application>\n</manifest>\n')


class CheckManifestTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)

    def run_check(self, text, *args):
        path = os.path.join(self.tmp.name, "AndroidManifest.xml")
        with open(path, "w") as f:
            f.write(text)
        return subprocess.run(["python3", CHECK, path, *args], capture_output=True, text=True)

    def test_clean_manifest_passes(self):
        r = self.run_check(manifest(), "--forbidden", POLICY, "--require-no-backup")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)

    def test_closing_quote_stops_prefix_match(self):
        # BLUETOOTH_SCAN is present; the policy names BLUETOOTH alone.
        r = self.run_check(manifest(), "--forbidden", POLICY)
        self.assertEqual(r.returncode, 0, r.stdout)

    def test_forbidden_permission_fails(self):
        body = PERMS + '\n<uses-permission android:name="com.google.android.gms.permission.AD_ID" />'
        r = self.run_check(manifest(body=body), "--forbidden", r"AD_ID|RECORD_AUDIO")
        self.assertEqual(r.returncode, 1)
        self.assertIn("::error::policy-sensitive permission in the manifest:", r.stdout)
        self.assertIn("AD_ID", r.stdout)

    def test_invalid_regex_fails(self):
        r = self.run_check(manifest(), "--forbidden", "(AD_ID")
        self.assertEqual(r.returncode, 1)
        self.assertIn("not a valid regex", r.stdout)

    def test_no_backup_by_reference_id_passes(self):
        r = self.run_check(manifest(NO_BACKUP_REF), "--require-no-backup")
        self.assertEqual(r.returncode, 0, r.stdout)

    def test_allow_backup_true_fails(self):
        r = self.run_check(manifest(NO_BACKUP.replace('"false"', '"true"')), "--require-no-backup")
        self.assertEqual(r.returncode, 1)
        self.assertIn('android:allowBackup="false"', r.stdout)

    def test_missing_extraction_rules_fails(self):
        attrs = 'android:allowBackup="false" android:fullBackupContent="@xml/no_backup_rules"'
        r = self.run_check(manifest(attrs), "--require-no-backup")
        self.assertEqual(r.returncode, 1)
        self.assertIn("no android:dataExtractionRules", r.stdout)

    def test_other_rules_file_fails(self):
        attrs = NO_BACKUP.replace("no_backup_rules", "secure_store_backup_rules")
        r = self.run_check(manifest(attrs), "--require-no-backup")
        self.assertEqual(r.returncode, 1)
        self.assertIn("not withNoBackup's @xml/no_backup_rules", r.stdout)

    def test_backup_unchecked_without_flag(self):
        r = self.run_check(manifest('android:allowBackup="true"'))
        self.assertEqual(r.returncode, 0, r.stdout)

    def test_package_mismatch_fails(self):
        self.assertEqual(self.run_check(manifest(), "--package", "com.example.app").returncode, 0)
        r = self.run_check(manifest(), "--package", "com.example.other")
        self.assertEqual(r.returncode, 1)
        self.assertIn("package is 'com.example.app', expected 'com.example.other'", r.stdout)

    def test_not_xml_fails(self):
        r = self.run_check("E: AndroidManifest.xml (line=2)\n")
        self.assertEqual(r.returncode, 1)
        self.assertIn("is not XML", r.stdout)

    def test_no_application_fails(self):
        r = self.run_check(f"<manifest {NS} package=\"a.b\"></manifest>")
        self.assertEqual(r.returncode, 1)
        self.assertIn("has no <application>", r.stdout)


class DumpManifestTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.bin = os.path.join(self.tmp.name, "bin")
        self.temp = os.path.join(self.tmp.name, "runner-temp")
        self.output = os.path.join(self.tmp.name, "output")
        os.makedirs(self.bin)
        os.makedirs(self.temp)
        open(self.output, "w").close()

    def stub(self, name, script):
        path = os.path.join(self.bin, name)
        with open(path, "w") as f:
            f.write("#!/bin/sh\n" + script)
        os.chmod(path, 0o755)

    def touch(self, name, content="x"):
        path = os.path.join(self.tmp.name, name)
        with open(path, "w") as f:
            f.write(content)
        return path

    def run_dump(self, artifact):
        env = {**os.environ, "PATH": f"{self.bin}:{os.environ['PATH']}",
               "ARTIFACT": artifact, "RUNNER_TEMP": self.temp,
               "GITHUB_OUTPUT": self.output, "ANDROID_HOME": "",
               "BUNDLETOOL_VERSION": "9.9.9", "BUNDLETOOL_SHA256": "0" * 64}
        return subprocess.run(["bash", DUMP], env=env, capture_output=True, text=True)

    def dumped(self):
        with open(self.output) as f:
            path = f.read().strip().removeprefix("manifest=")
        with open(path) as f:
            return f.read()

    def test_xml_is_used_as_is(self):
        path = self.touch("AndroidManifest.xml", "<manifest/>")
        r = self.run_dump(path)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        with open(self.output) as f:
            self.assertEqual(f.read().strip(), f"manifest={path}")

    def test_apk_uses_apkanalyzer(self):
        self.stub("apkanalyzer", 'test "$1 $2" = "manifest print" && echo "<manifest apk=\'$3\'/>"\n')
        apk = self.touch("app-release.apk")
        r = self.run_dump(apk)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(self.dumped().strip(), f"<manifest apk='{apk}'/>")

    def test_aab_uses_cached_bundletool(self):
        open(os.path.join(self.temp, "bundletool-9.9.9.jar"), "w").close()
        self.stub("java", 'test "$3 $4 $5" = "dump manifest --bundle" && echo "<manifest aab=\'$6\'/>"\n')
        aab = self.touch("app-release.aab")
        r = self.run_dump(aab)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(self.dumped().strip(), f"<manifest aab='{aab}'/>")

    def test_empty_dump_fails(self):
        self.stub("apkanalyzer", "exit 0\n")
        r = self.run_dump(self.touch("app-release.apk"))
        self.assertEqual(r.returncode, 1)
        self.assertIn("is empty", r.stdout)

    def test_missing_artifact_fails(self):
        r = self.run_dump(os.path.join(self.tmp.name, "nope.aab"))
        self.assertEqual(r.returncode, 1)
        self.assertIn("not found", r.stdout)

    def test_unknown_extension_fails(self):
        r = self.run_dump(self.touch("app.zip"))
        self.assertEqual(r.returncode, 1)
        self.assertIn("expected an .aab, .apk or .xml", r.stdout)


class ExportEnvTest(unittest.TestCase):
    """android-build-setup's export-env.sh."""

    def run_script(self, build_env):
        with tempfile.NamedTemporaryFile("r", suffix=".env") as env_file:
            env = {**os.environ, "BUILD_ENV": build_env, "GITHUB_ENV": env_file.name}
            r = subprocess.run(["bash", EXPORT_ENV], env=env, capture_output=True, text=True)
            return r, env_file.read()

    def test_lines_are_exported(self):
        r, out = self.run_script(textwrap.dedent("""\
            APP_ENV=production

            APP_URL=https://example.com/a=b
        """))
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(out.splitlines(), ["CI=true", "EXPO_NO_TELEMETRY=1",
                                            "APP_ENV=production", "APP_URL=https://example.com/a=b"])

    def test_empty_env_exports_defaults(self):
        r, out = self.run_script("")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(out.splitlines(), ["CI=true", "EXPO_NO_TELEMETRY=1"])

    def test_line_without_equals_fails_and_writes_nothing(self):
        r, out = self.run_script("APP_ENV=production\nAPP_URL https://example.com")
        self.assertEqual(r.returncode, 1)
        self.assertIn("not KEY=VALUE", r.stdout)
        self.assertEqual(out, "")

    def test_reserved_key_fails(self):
        for key in ("PATH", "NODE_OPTIONS", "GITHUB_TOKEN", "ANDROID_KEYSTORE_PATH", "BASH_ENV"):
            r, _ = self.run_script(f"{key}=x")
            self.assertEqual(r.returncode, 1, key)
            self.assertIn(f"may not set {key}", r.stdout)


class PrBuildArchitecturesTest(unittest.TestCase):
    """android-pr-build.yml's 'Check architectures' step, run out of the file."""

    @classmethod
    def setUpClass(cls):
        with open(PR_BUILD) as f:
            steps = yaml.safe_load(f)["jobs"]["build"]["steps"]
        cls.script = next(s["run"] for s in steps if s.get("name") == "Check architectures")

    def run_step(self, architectures):
        env = {**os.environ, "ARCHITECTURES": architectures}
        return subprocess.run(["bash", "-c", self.script], env=env, capture_output=True, text=True)

    def test_abi_list_passes(self):
        self.assertEqual(self.run_step("arm64-v8a").returncode, 0)
        self.assertEqual(self.run_step("arm64-v8a,x86_64").returncode, 0)

    def test_bad_architectures_fail(self):
        r = self.run_step("arm64-v8a; rm -rf /")
        self.assertEqual(r.returncode, 1)
        self.assertIn("comma-separated ABI list", r.stdout)


if __name__ == "__main__":
    unittest.main()
