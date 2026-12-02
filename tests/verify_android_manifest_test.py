"""verify-android-manifest (manifest and bundle) and android-build-setup scripts, and android-pr-build.yml's input check."""

import os
import subprocess
import tempfile
import textwrap
import unittest
import zipfile

import yaml

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ACTION = os.path.join(ROOT, ".github/actions/verify-android-manifest")
CHECK = os.path.join(ACTION, "check-manifest.py")
DUMP = os.path.join(ACTION, "dump-manifest.sh")
BUNDLE = os.path.join(ACTION, "check-bundle.sh")
PR_BUILD = os.path.join(ROOT, ".github/workflows/android-pr-build.yml")
RELEASE = os.path.join(ROOT, ".github/workflows/android-release.yml")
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


SDK = '<uses-sdk android:minSdkVersion="24" android:targetSdkVersion="36" />'


def manifest(app_attrs=NO_BACKUP, body=PERMS, root_attrs='android:versionCode="26120201"'):
    return (f'<?xml version="1.0" encoding="utf-8"?>\n'
            f'<manifest {NS} {root_attrs} package="com.example.app">\n'
            f'{SDK}\n{body}\n<application {app_attrs}>\n</application>\n</manifest>\n')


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

    def test_version_code_mismatch_fails(self):
        self.assertEqual(self.run_check(manifest(), "--version-code", "26120201").returncode, 0)
        r = self.run_check(manifest(), "--version-code", "26120202")
        self.assertEqual(r.returncode, 1)
        self.assertIn("versionCode is '26120201', expected '26120202'", r.stdout)

    def test_target_sdk_floor(self):
        self.assertEqual(self.run_check(manifest(), "--min-target-sdk", "36").returncode, 0)
        r = self.run_check(manifest(), "--min-target-sdk", "37")
        self.assertEqual(r.returncode, 1)
        self.assertIn("targetSdkVersion is 36, below the required 37", r.stdout)

    def test_missing_version_code_fails(self):
        r = self.run_check(manifest(root_attrs=""), "--version-code", "26120201")
        self.assertEqual(r.returncode, 1)
        self.assertIn("versionCode is None, expected '26120201'", r.stdout)

    def test_non_numeric_target_sdk_fails(self):
        text = manifest().replace('targetSdkVersion="36"', 'targetSdkVersion="Baklava"')
        r = self.run_check(text, "--min-target-sdk", "36")
        self.assertEqual(r.returncode, 1)
        self.assertIn("no numeric targetSdkVersion in <uses-sdk> (found 'Baklava')", r.stdout)

    def test_bad_min_target_sdk_is_an_annotated_error(self):
        r = self.run_check(manifest(), "--min-target-sdk", "36 ")
        self.assertEqual(r.returncode, 1)
        self.assertIn("::error::min-target-sdk must be a whole number", r.stdout)

    def test_missing_target_sdk_fails(self):
        r = self.run_check(manifest().replace(SDK, ""), "--min-target-sdk", "36")
        self.assertEqual(r.returncode, 1)
        self.assertIn("no numeric targetSdkVersion", r.stdout)

    def test_release_refuses_debuggable_and_cleartext(self):
        self.assertEqual(self.run_check(manifest(), "--release").returncode, 0)
        attrs = NO_BACKUP + ' android:debuggable="true" android:usesCleartextTraffic="true"'
        r = self.run_check(manifest(app_attrs=attrs), "--release")
        self.assertEqual(r.returncode, 1)
        self.assertIn('android:debuggable="true"', r.stdout)
        self.assertIn('android:usesCleartextTraffic="true"', r.stdout)
        self.assertEqual(self.run_check(manifest(app_attrs=attrs)).returncode, 0)

    def test_release_checks_each_flag(self):
        for attrs, needle in (
            ('android:debuggable="true"', 'android:debuggable="true"'),
            ('android:usesCleartextTraffic="true"', 'android:usesCleartextTraffic="true"'),
            # A resource reference can't be resolved here, so it isn't trusted.
            ('android:usesCleartextTraffic="@bool/cleartext"', '"@bool/cleartext"'),
        ):
            r = self.run_check(manifest(app_attrs=f"{NO_BACKUP} {attrs}"), "--release")
            self.assertEqual(r.returncode, 1, attrs)
            self.assertIn(needle, r.stdout)
        explicit = f'{NO_BACKUP} android:debuggable="false" android:usesCleartextTraffic="false"'
        self.assertEqual(self.run_check(manifest(app_attrs=explicit), "--release").returncode, 0)

    def test_network_security_config_is_flagged(self):
        attrs = f'{NO_BACKUP} android:networkSecurityConfig="@xml/network_security_config"'
        r = self.run_check(manifest(app_attrs=attrs), "--release")
        self.assertEqual(r.returncode, 0, r.stdout)
        self.assertIn("::warning::android:networkSecurityConfig=@xml/network_security_config", r.stdout)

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


class CheckBundleTest(unittest.TestCase):
    MAPPING = "BUNDLE-METADATA/com.android.tools.build.obfuscation/proguard.map"
    SYMBOLS = "BUNDLE-METADATA/com.android.tools.build.debugsymbols/arm64-v8a/libapp.so.sym"

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)

    def bundle(self, *entries, name="app-release.aab", content="x"):
        path = os.path.join(self.tmp.name, name)
        with zipfile.ZipFile(path, "w") as z:
            z.writestr("base/manifest/AndroidManifest.xml", "x")
            for e in entries:
                z.writestr(e, content if e == self.MAPPING else "x")
        return path

    def run_bundle(self, artifact, mapping="true", symbols="true"):
        env = {**os.environ, "ARTIFACT": artifact, "REQUIRE_MAPPING": mapping,
               "REQUIRE_NATIVE_SYMBOLS": symbols}
        return subprocess.run(["bash", BUNDLE], env=env, capture_output=True, text=True)

    def test_complete_bundle_passes(self):
        r = self.run_bundle(self.bundle(self.MAPPING, self.SYMBOLS))
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)

    def test_missing_metadata_fails_with_both_reasons(self):
        r = self.run_bundle(self.bundle())
        self.assertEqual(r.returncode, 1)
        self.assertIn("has no R8 mapping", r.stdout)
        self.assertIn("has no native debug symbols", r.stdout)

    def test_only_requested_checks_run(self):
        r = self.run_bundle(self.bundle(self.MAPPING), symbols="false")
        self.assertEqual(r.returncode, 0, r.stdout)

    def test_symbols_needed_for_every_abi(self):
        libs = ("base/lib/arm64-v8a/libapp.so", "base/lib/x86_64/libapp.so")
        r = self.run_bundle(self.bundle(*libs, self.SYMBOLS), mapping="false")
        self.assertEqual(r.returncode, 1)
        self.assertIn("no native debug symbols for x86_64", r.stdout)
        self.assertNotIn("for arm64-v8a", r.stdout)
        x86 = self.SYMBOLS.replace("arm64-v8a", "x86_64")
        r = self.run_bundle(self.bundle(*libs, self.SYMBOLS, x86), mapping="false")
        self.assertEqual(r.returncode, 0, r.stdout)

    def test_symbols_only_needs_no_mapping(self):
        r = self.run_bundle(self.bundle(self.SYMBOLS), mapping="false")
        self.assertEqual(r.returncode, 0, r.stdout)

    def test_empty_mapping_fails(self):
        r = self.run_bundle(self.bundle(self.MAPPING, self.SYMBOLS, content=""))
        self.assertEqual(r.returncode, 1)
        self.assertIn("has an empty R8 mapping", r.stdout)

    def test_unreadable_zip_fails_with_annotation(self):
        path = os.path.join(self.tmp.name, "broken.aab")
        with open(path, "w") as f:
            f.write("not a zip")
        r = self.run_bundle(path)
        self.assertEqual(r.returncode, 1)
        self.assertIn("is not a readable zip", r.stdout)

    def test_not_an_aab_fails(self):
        r = self.run_bundle(self.bundle(name="app-release.apk"))
        self.assertEqual(r.returncode, 1)
        self.assertIn("need an .aab", r.stdout)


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


class WiringTest(unittest.TestCase):
    """The gates are only as good as the inputs the workflows pass them."""

    @classmethod
    def setUpClass(cls):
        with open(os.path.join(ACTION, "action.yml")) as f:
            cls.action = yaml.safe_load(f)
        with open(RELEASE) as f:
            cls.release = yaml.safe_load(f)
        with open(PR_BUILD) as f:
            cls.pr_build = yaml.safe_load(f)

    @staticmethod
    def verify_steps(workflow):
        return [s for job in workflow["jobs"].values() for s in job["steps"]
                if s.get("uses", "").endswith("/verify-android-manifest")]

    def test_release_checks_on_by_default(self):
        self.assertEqual(self.action["inputs"]["release"]["default"], "true")

    def test_release_workflow_passes_every_gate_to_the_aab(self):
        aab, apk = self.verify_steps(self.release)
        self.assertIn("inputs.aab-path", aab["with"]["artifact"])
        self.assertNotIn("release", aab["with"])  # left at its 'true' default
        for key, expr in {
            "package-name": "inputs.package-name",
            "version-code": "inputs.expected-version-code",
            "min-target-sdk": "inputs.min-target-sdk",
            "forbidden-permissions": "inputs.forbidden-manifest-permissions",
            "require-no-backup": "inputs.require-no-backup",
            "require-mapping": "inputs.require-mapping",
            "require-native-symbols": "inputs.require-native-symbols",
        }.items():
            self.assertEqual(aab["with"][key], "${{ %s }}" % expr, key)
        self.assertIn("inputs.apk-path", apk["with"]["artifact"])
        self.assertIn("inputs.apk-path != ''", apk["if"])

    def test_bundle_step_runs_when_either_check_is_requested(self):
        step = next(s for s in self.action["runs"]["steps"]
                    if s.get("name") == "Check the bundle's metadata")
        self.assertIn("inputs.require-mapping == 'true'", step["if"])
        self.assertIn("inputs.require-native-symbols == 'true'", step["if"])

    def test_pr_build_checks_its_apk(self):
        (step,) = self.verify_steps(self.pr_build)
        self.assertNotIn("release", step["with"])
        on = self.pr_build[True]  # YAML 1.1 reads the `on:` key as a boolean
        self.assertEqual(str(on["workflow_call"]["inputs"]["min-target-sdk"]["default"]), "36")


if __name__ == "__main__":
    unittest.main()
