"""The Dockerfile pin customManager in renovate-config.json.

Replays Renovate's `recursive` strategy with Python's `re` (the patterns use
nothing RE2 and `re` disagree on): the first pattern selects an
`npm install`/`pnpm add` command with its `\\`-continued lines, the second
extracts each exact `pkg@x.y.z` pin, matching the apps' docker-pins.test.
"""

import json
import os
import re
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

DOCKERFILE = r"""
# the base image's npm-bundled tar@6.2.1 (CVE-2026-59873) is removed below
RUN npm install -g npm@11 && \
    npm install prisma@~6.19.0 && \
    npm pkg set 'overrides.tar=^7.5.21' && \
    npm install --save-exact next@15.5.28 react-dom@19.3.1 "sharp@${SHARP_VERSION}" client-only \
      @sentry/nextjs@10.78.0 \
      @opentelemetry/semantic-conventions@1.45.0 \ 
      pmtiles@4.5.0-beta.1 && \
    cp -r /tmp/pkg-install/node_modules/@next /app/node_modules/@next
RUN pnpm add -g tsx@4.23.15
"""


with open(os.path.join(ROOT, "renovate-config.json")) as f:
    (MANAGER,) = [m for m in json.load(f)["customManagers"] if "Dockerfile" in m["managerFilePatterns"][0]]
OUTER, INNER = (re.compile(p.replace("(?<", "(?P<")) for p in MANAGER["matchStrings"])


def extract(text):
    return sorted(
        f"{m['depName']}@{m['currentValue']}"
        for block in OUTER.finditer(text)
        for m in INNER.finditer(block.group(0))
    )


class DockerfilePinsTest(unittest.TestCase):
    def test_exact_pins_only(self):
        self.assertEqual(
            extract(DOCKERFILE),
            [
                "@opentelemetry/semantic-conventions@1.45.0",
                "@sentry/nextjs@10.78.0",
                "next@15.5.28",
                "pmtiles@4.5.0-beta.1",
                "react-dom@19.3.1",
                "tsx@4.23.15",
            ],
        )

    def test_file_patterns(self):
        (pattern,) = MANAGER["managerFilePatterns"]
        rx = re.compile(pattern.strip("/"))
        for path in ("Dockerfile.prebuilt", "apps/web/Dockerfile.prebuilt", "Dockerfile.migrate", "apps/web/Dockerfile.worker"):
            self.assertRegex(path, rx)
        for path in ("Dockerfile", ".devcontainer/Dockerfile", "Dockerfile.prebuilt.bak"):
            self.assertNotRegex(path, rx)


if __name__ == "__main__":
    unittest.main()
