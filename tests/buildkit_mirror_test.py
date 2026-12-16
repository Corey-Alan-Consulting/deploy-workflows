"""Every setup-buildx step pulls through mirror.gcr.io, and Renovate still reads the pin."""

import glob
import json
import os
import re
import unittest
import urllib.request

import yaml

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

with open(os.path.join(ROOT, "renovate-config.json")) as f:
    (MANAGER,) = [m for m in json.load(f)["customManagers"] if "driver-opts" in m["matchStrings"][0]]
(PATTERN,) = (re.compile(p.replace("(?<", "(?P<")) for p in MANAGER["matchStrings"])

TEXT, STEPS = {}, {}
for path in glob.glob(os.path.join(ROOT, ".github/workflows/*.y*ml")):
    rel = os.path.relpath(path, ROOT)
    with open(path) as f:
        TEXT[rel] = f.read()
    STEPS[rel] = [
        step.get("with", {})
        for job in yaml.safe_load(TEXT[rel]).get("jobs", {}).values()
        for step in job.get("steps", [])
        if step.get("uses", "").startswith("docker/setup-buildx-action@")
    ]


class BuildkitMirrorTest(unittest.TestCase):
    def test_every_builder_uses_the_cache(self):
        steps = [(path, w) for path, ws in STEPS.items() for w in ws]
        self.assertTrue(steps)
        for path, w in steps:
            with self.subTest(path=path):
                self.assertTrue(w.get("driver-opts", "").startswith("image=mirror.gcr.io/moby/buildkit:"))
                self.assertRegex(w.get("buildkitd-config-inline", ""), r'\[registry\."docker\.io"\]\s+mirrors = \["mirror\.gcr\.io"\]')

    def test_renovate_reads_every_pin(self):
        for path, steps in STEPS.items():
            with self.subTest(path=path):
                found = [m["depName"] for m in PATTERN.finditer(TEXT[path])]
                self.assertEqual(found, ["moby/buildkit"] * len(steps))

    def test_pinned_tag_is_cached(self):
        # The builder image has no Hub fallback, so a Renovate bump to a tag
        # the cache does not hold must fail here, not in every app build.
        (tag,) = {m["currentValue"] for text in TEXT.values() for m in PATTERN.finditer(text)}
        req = urllib.request.Request(
            f"https://mirror.gcr.io/v2/moby/buildkit/manifests/{tag}",
            method="HEAD",
            headers={"Accept": "application/vnd.oci.image.index.v1+json"},
        )
        with urllib.request.urlopen(req, timeout=30) as resp:
            self.assertEqual(resp.status, 200)


if __name__ == "__main__":
    unittest.main()
