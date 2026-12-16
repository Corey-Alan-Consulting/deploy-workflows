"""Image cache guard step of build-push-nextjs.yml, run against a stub docker."""

import io
import os
import subprocess
import tarfile
import tempfile
import textwrap
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WORKFLOW = os.path.join(ROOT, ".github/workflows/build-push-nextjs.yml")
MB = 1 << 20


def guard_script():
    """The `run:` body of the guard step, exactly as Actions would execute it."""
    with open(WORKFLOW) as f:
        text = f.read()
    step = text.split("- name: Image cache guard\n", 1)[1]
    body = step.split("        run: |\n", 1)[1]
    lines = []
    for line in body.splitlines(keepends=True):
        if line.strip() and not line.startswith(" " * 10):
            break
        lines.append(line)
    return textwrap.dedent("".join(lines))


def image_tar(files):
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w") as tar:
        for name, size in files.items():
            info = tarfile.TarInfo(name)
            info.size = size
            tar.addfile(info, io.BytesIO(b"\0" * size))
        d = tarfile.TarInfo("root/.npm/_empty_dir")
        d.type = tarfile.DIRTYPE
        tar.addfile(d)
    return buf.getvalue()


STUB = """#!/bin/sh
case "$1" in
  pull) [ -z "$STUB_PULL_FAIL" ] ;;
  create) echo cid123 ;;
  export) cat "$STUB_TAR" ;;
  rm) : ;;
esac
"""


class ImageCacheGuardTest(unittest.TestCase):
    def run_guard(self, files=None, mode="warn", pull_fail=False, corrupt=False):
        with tempfile.TemporaryDirectory() as d:
            with open(os.path.join(d, "docker"), "w") as f:
                f.write(STUB)
            os.chmod(os.path.join(d, "docker"), 0o755)
            data = b"not a tar" * 100 if corrupt else image_tar(files or {})
            with open(os.path.join(d, "img.tar"), "wb") as f:
                f.write(data)
            env = {
                "PATH": d + ":" + os.environ["PATH"],
                "STUB_TAR": os.path.join(d, "img.tar"),
                "REF": "reg/proj/app@sha256:abc",
                "NAME": "migrate",
                "MODE": mode,
            }
            if pull_fail:
                env["STUB_PULL_FAIL"] = "1"
            p = subprocess.run(["bash", "--noprofile", "--norc", "-e", "-o", "pipefail", "-c", guard_script()], env=env,
                               capture_output=True, text=True)
            return p.returncode, p.stdout

    def test_clean_image_stays_quiet(self):
        rc, out = self.run_guard({"app/server.js": 5 * MB, "root/.bashrc": 10})
        self.assertEqual(rc, 0)
        self.assertNotIn("::", out)

    def test_cache_dirs_warn_with_paths_and_sizes(self):
        rc, out = self.run_guard({
            "root/.npm/_cacache/a": 300 * MB,
            "./root/.cache/prisma/engine": 40 * MB,
            "root/.cache/other/x": 2 * MB,
            "app/server.js": 1,
        })
        self.assertEqual(rc, 0)
        self.assertTrue(out.startswith("::warning title=Image ships package-manager caches::"))
        for want in ("/root/.npm (300 MB)", "/root/.cache/prisma (40 MB)", "/root/.cache/other (2 MB)"):
            self.assertIn(want, out)

    def test_fail_mode_errors_on_caches_only(self):
        rc, out = self.run_guard({"root/.npm/x": MB}, mode="fail")
        self.assertEqual(rc, 1)
        self.assertIn("::error title=Image ships package-manager caches::", out)
        self.assertEqual(self.run_guard({"app/x": 1}, mode="fail")[0], 0)

    def test_guard_error_is_visible_but_not_fatal_in_warn_mode(self):
        for kwargs in ({"pull_fail": True}, {"corrupt": True}):
            rc, out = self.run_guard(**kwargs)
            self.assertEqual(rc, 0)
            self.assertIn("::warning title=Image cache guard::could not inspect", out)

    def test_unknown_mode_warns_and_acts_as_warn(self):
        rc, out = self.run_guard({"root/.npm/x": MB}, mode="Fail")
        self.assertEqual(rc, 0)
        self.assertIn("unknown image_cache_guard value", out)
        self.assertIn("::warning title=Image ships package-manager caches::", out)

    def test_guard_error_fails_in_fail_mode(self):
        rc, out = self.run_guard(pull_fail=True, mode="fail")
        self.assertEqual(rc, 1)
        self.assertIn("::error title=Image cache guard::", out)


if __name__ == "__main__":
    unittest.main()
