"""Publish-mode steps of release.yml, run out of the workflow file.

The steps are executed against a throwaway git workspace with stub `pnpm`,
`npm` and `gh` binaries that model the registry and GitHub Releases. The cases
replay the 2026-11-02 platform release, where a publish that failed partway
needed tags and Releases deleted by hand before a re-run could finish it, and
runs that went green without pushing a tag or cutting the app Release.
"""

import copy
import json
import os
import subprocess
import tempfile
import textwrap
import unittest

import yaml

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WORKFLOW = os.path.join(ROOT, ".github/workflows/release.yml")

TAGS_REMOTE = "Verify release tags reached the remote"
PLAN = "Plan npm publishes"
PUBLISH = "Publish changed packages to npm (OIDC)"
RELEASES = "Create GitHub Releases"
PARITY = "Verify every package version reached the registry"


def load_steps():
    with open(WORKFLOW) as f:
        wf = yaml.safe_load(f)
    return {s["name"]: s for s in wf["jobs"]["release"]["steps"] if "name" in s}


STEPS = load_steps()

PNPM = r'''#!/usr/bin/env python3
import json, os, sys
a = sys.argv[1:]
ws = os.environ["STUB_WS"]
if a[:1] == ["list"]:
    out = []
    for rel in json.load(open(os.path.join(ws, ".stub-pkgs.json"))):
        d = os.path.join(ws, rel) if rel != "." else ws
        m = json.load(open(os.path.join(d, "package.json")))
        out.append({"name": m["name"], "version": m["version"], "path": d})
    print(json.dumps(out))
elif a[:1] == ["pack"]:
    m = json.load(open("package.json"))
    open(a[a.index("--out") + 1], "w").write(m["name"] + "\n" + m["version"] + "\n")
else:
    sys.exit(f"unmodelled pnpm {a}")
'''

NPM = r'''#!/usr/bin/env python3
import json, os, sys
state = os.environ["STUB_STATE"]
reg_path = os.path.join(state, "registry.json")
reg = json.load(open(reg_path))
cfg = json.load(open(os.path.join(state, "config.json")))
a = sys.argv[1:]
if a == ["install", "-g", "npm@latest"]:
    pass
elif a[0] == "view":
    spec, field = a[1], a[2]
    name, _, ver = spec[1:].partition("@")
    name = spec[0] + name
    if name in cfg["unreadable"] or name not in reg:
        sys.exit(1)
    if field == "version":
        if ver not in reg[name]:
            sys.exit(1)
        print(ver)
    else:
        print(name)
elif a[0] == "publish":
    name, ver = open(a[1]).read().split()
    with open(os.path.join(state, "publish.log"), "a") as f:
        f.write(f"{name}@{ver}\n")
    if name in cfg["fail_publish"]:
        print(f"npm error 404 Not Found - PUT https://registry.npmjs.org/{name}")
        sys.exit(1)
    if ver in reg.get(name, []):
        print("npm error 403 403 Forbidden - PUT https://registry.npmjs.org/x - "
              f"You cannot publish over the previously published versions: {ver}.")
        sys.exit(1)
    reg.setdefault(name, []).append(ver)
    json.dump(reg, open(reg_path, "w"))
    # An explicit --access re-sets the visibility of an existing package.
    vis_path = os.path.join(state, "visibility.json")
    vis = json.load(open(vis_path))
    vis[name] = a[a.index("--access") + 1]
    json.dump(vis, open(vis_path, "w"))
else:
    sys.exit(f"unmodelled npm {a}")
'''

CURL = r'''#!/usr/bin/env python3
import json, os, sys, urllib.parse
state = os.environ["STUB_STATE"]
reg = json.load(open(os.path.join(state, "registry.json")))
vis = json.load(open(os.path.join(state, "visibility.json")))
name = urllib.parse.unquote(sys.argv[-1].rsplit("/", 1)[1])
print("200" if name in reg and vis.get(name) == "public" else "404", end="")
'''

GH = r'''#!/usr/bin/env python3
import json, os, subprocess, sys
state = os.environ["STUB_STATE"]
path = os.path.join(state, "releases.json")
rels = json.load(open(path))
a = sys.argv[1:]
assert a[0] == "release", a
tag = a[2]
if a[1] == "view":
    sys.exit(0 if tag in rels else 1)
if a[1] == "create":
    assert "--verify-tag" in a, "a Release must never create its tag"
    # Like GitHub, the tag must be on the remote.
    if subprocess.run(["git", "ls-remote", "--exit-code", "origin", "refs/tags/" + tag],
                      capture_output=True).returncode:
        sys.exit("tag not found")
    if tag in rels:
        sys.exit('Validation Failed: {"resource":"Release","code":"already_exists"}')
    rels.append(tag)
    json.dump(rels, open(path, "w"))
'''


class Harness:
    """A workspace, its registry and its Releases, persisted across runs."""

    def __init__(self, d, packages, registry, releases=(), unreadable=(), app="", public=()):
        self.d = d
        self.ws = os.path.join(d, "ws")
        self.state = os.path.join(d, "state")
        self.bin = os.path.join(d, "bin")
        self.app = app
        for p in (self.ws, self.state, self.bin):
            os.makedirs(p)
        for name, body in (("pnpm", PNPM), ("npm", NPM), ("gh", GH), ("curl", CURL)):
            path = os.path.join(self.bin, name)
            with open(path, "w") as f:
                f.write(body)
            os.chmod(path, 0o755)
        rels = []
        for rel, manifest in packages.items():
            d2 = os.path.join(self.ws, rel)
            os.makedirs(d2, exist_ok=True)
            with open(os.path.join(d2, "package.json"), "w") as f:
                json.dump(manifest, f)
            with open(os.path.join(d2, "CHANGELOG.md"), "w") as f:
                f.write(f"# {manifest['name']}\n\n## {manifest['version']}\n\n- a change\n\n## 0.0.1\n\n- old\n")
            rels.append(rel)
        with open(os.path.join(self.ws, ".stub-pkgs.json"), "w") as f:
            json.dump(rels, f)
        self.git("init", "-q")
        self.git("add", "-A")
        self.commit("-m", "release")
        origin = os.path.join(d, "origin.git")
        subprocess.run(["git", "init", "-q", "--bare", origin], check=True)
        self.git("remote", "add", "origin", origin)
        self.write("registry.json", registry)
        self.write("releases.json", list(releases))
        self.write("visibility.json", {n: "public" for n in public})
        self.configure(unreadable=list(unreadable), fail_publish=[])

    def git(self, *args):
        return subprocess.run(["git", "-C", self.ws, "-c", "user.name=t", "-c", "user.email=t@t",
                               *args], check=True, capture_output=True, text=True).stdout

    def commit(self, *args):
        self.git("commit", "-q", *args)
        self.sha = self.git("rev-parse", "HEAD").strip()

    def write(self, name, data):
        with open(os.path.join(self.state, name), "w") as f:
            json.dump(data, f)

    def read(self, name):
        with open(os.path.join(self.state, name)) as f:
            return json.load(f)

    def configure(self, **cfg):
        self.write("config.json", {"unreadable": [], "fail_publish": [], **cfg})

    def tag(self, *tags, at=None, push=True):
        """Tag like `changeset tag`; push=False models a push that was lost."""
        for t in tags:
            self.git("tag", "-a", t, "-m", t, at or self.sha)
        if push:
            self.git("push", "-q", "origin", *(f"refs/tags/{t}" for t in tags))

    def advance(self):
        """A later push to main that changes no version."""
        self.commit("--allow-empty", "-m", "docs")

    def bump(self, versions):
        """A merged version PR: one commit setting {package dir: version}."""
        for rel, version in versions.items():
            path = os.path.join(self.ws, rel, "package.json")
            with open(path) as f:
                m = json.load(f)
            m["version"] = version
            with open(path, "w") as f:
                json.dump(m, f)
        self.commit("-am", "bump")

    def publishes(self):
        p = os.path.join(self.state, "publish.log")
        if not os.path.exists(p):
            return []
        with open(p) as f:
            out = f.read().split()
        os.remove(p)
        return out

    def step(self, name, extra_env=None):
        tmp = tempfile.mkdtemp(dir=self.d)
        out = os.path.join(tmp, "output")
        open(out, "w").close()
        env = {
            "PATH": self.bin + os.pathsep + os.environ["PATH"],
            "HOME": self.d,
            "GITHUB_SHA": self.sha,
            "GITHUB_WORKSPACE": self.ws,
            "RUNNER_TEMP": self.runner_temp,
            "GITHUB_OUTPUT": out,
            "STUB_WS": self.ws,
            "STUB_STATE": self.state,
            **(extra_env or {}),
        }
        p = subprocess.run(
            ["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", STEPS[name]["run"]],
            cwd=self.ws, env=env, capture_output=True, text=True,
        )
        with open(out) as f:
            outputs = dict(l.split("=", 1) for l in f.read().splitlines() if "=" in l)
        return p.returncode, p.stdout + p.stderr, outputs

    def run(self, published=False, build_fails=False):
        """One attempt of the publish-mode tail, honouring each step's `if:`.

        published = the changesets action's `published` output: true when
        `changeset tag` created tags in this checkout.
        """
        self.runner_temp = tempfile.mkdtemp(dir=self.d)
        r = {"log": "", "plan": None}
        r["tags"], log, _ = self.step(TAGS_REMOTE, {"PUBLISHED": str(published).lower()})
        r["log"] += log
        if r["tags"] == 0:
            r["plan"], log, outputs = self.step(PLAN, {"APP_PACKAGE": self.app})
            r["log"] += log
        publish = "skipped"
        if r["plan"] == 0 and outputs.get("publish-count", "0") != "0" and not build_fails:
            rc2, log, _ = self.step(PUBLISH)
            r["log"] += log
            publish = "success" if rc2 == 0 else "failure"
        r["publish"] = publish
        if r["plan"] == 0:
            rc3, log, _ = self.step(RELEASES, {"APP_PACKAGE": self.app,
                                               "PUBLISH_OUTCOME": publish,
                                               "PUBLISH_COUNT": outputs.get("publish-count", ""),
                                               "GH_TOKEN": "x"})
            r["log"] += log
            r["releases"] = rc3
        rc4, log, _ = self.step(PARITY, {"NODE_AUTH_TOKEN": ""})
        r["log"] += log
        r["parity"] = rc4
        r["ok"] = (r["plan"] == 0 and publish != "failure" and not build_fails
                   and r.get("releases") == 0 and rc4 == 0)
        r["published"] = self.publishes()
        return r


def pkg(name, version, private=False, access=None):
    m = {"name": name, "version": version}
    if private:
        m["private"] = True
    if access:
        m["publishConfig"] = {"access": access}
    return m


A, B, C = "@s/alpha", "@s/bravo", "@s/charlie"
LIBS = {
    "packages/alpha": pkg(A, "1.1.0"),
    "packages/bravo": pkg(B, "0.2.1"),
    "packages/charlie": pkg(C, "2.0.0"),
}
OLD = {A: ["1.0.0"], B: ["0.2.0"], C: ["1.9.0"]}
TAGS = (f"{A}@1.1.0", f"{B}@0.2.1", f"{C}@2.0.0")


class HarnessCase(unittest.TestCase):
    def setUp(self):
        self._d = tempfile.TemporaryDirectory()
        self.addCleanup(self._d.cleanup)

    def harness(self, **kw):
        kw.setdefault("packages", LIBS)
        kw.setdefault("registry", copy.deepcopy(OLD))
        return Harness(self._d.name, **kw)


class PartialReleaseRecovers(HarnessCase):

    def test_one_failure_does_not_strand_the_rest_and_a_rerun_finishes(self):
        h = self.harness()
        h.tag(*TAGS)
        h.configure(fail_publish=[B])

        first = h.run()
        self.assertFalse(first["ok"])
        self.assertEqual(first["publish"], "failure")
        self.assertEqual(sorted(first["published"]), sorted(TAGS))
        self.assertEqual(sorted(h.read("releases.json")), [f"{A}@1.1.0", f"{C}@2.0.0"])
        self.assertIn("MISSING   @s/bravo@0.2.1", first["log"])

        h.configure()  # trusted publisher fixed
        second = h.run()
        self.assertTrue(second["ok"], second["log"])
        self.assertEqual(second["published"], [f"{B}@0.2.1"])
        self.assertEqual(sorted(h.read("releases.json")), sorted(TAGS))

        third = h.run()
        self.assertTrue(third["ok"], third["log"])
        self.assertEqual(third["published"], [])

    def test_releases_left_by_an_old_run_do_not_block_the_publish(self):
        # Attempt 3: tags and Releases exist, the versions are not on npm.
        h = self.harness(releases=list(TAGS))
        h.tag(*TAGS)
        r = h.run()
        self.assertTrue(r["ok"], r["log"])
        self.assertEqual(sorted(r["published"]), sorted(TAGS))
        self.assertEqual(sorted(h.read("releases.json")), sorted(TAGS))

    def test_old_tags_on_an_earlier_commit_still_publish_when_readable(self):
        # A version committed on main but missing from npm is published on any
        # publish-mode run, regardless of where (or whether) its tag is.
        h = self.harness()
        h.tag(*TAGS)
        h.advance()
        r = h.run()
        self.assertTrue(r["ok"], r["log"])
        self.assertEqual(sorted(r["published"]), sorted(TAGS))
        # ...but a later commit never cuts Releases for older versions.
        self.assertEqual(h.read("releases.json"), [])

    def test_unreadable_registry_publishes_on_the_tagging_commit_only(self):
        registry = copy.deepcopy(OLD)
        registry[A].append("1.1.0")  # already published; npm will refuse it
        h = self.harness(registry=registry, unreadable=[A, B, C])
        h.tag(*TAGS)
        r = h.run()
        self.assertTrue(r["ok"], r["log"])
        self.assertIn("is already on the registry", r["log"])
        self.assertEqual(sorted(h.read("releases.json")), sorted(TAGS))
        self.assertIn("Registry parity unverified", r["log"])

        h.advance()
        later = h.run()
        self.assertTrue(later["ok"], later["log"])
        self.assertEqual(later["published"], [])

    def test_nothing_to_do_publishes_nothing(self):
        registry = {A: ["1.1.0"], B: ["0.2.1"], C: ["2.0.0"]}
        h = self.harness(registry=registry, releases=list(TAGS))
        h.tag(*TAGS)
        r = h.run()
        self.assertTrue(r["ok"], r["log"])
        self.assertEqual(r["published"], [])
        self.assertIn("0 package(s) to publish", r["log"])

    def test_private_packages_are_released_but_never_published(self):
        pkgs = dict(LIBS)
        pkgs["apps/site"] = pkg("site", "3.0.0", private=True)
        registry = {A: ["1.1.0"], B: ["0.2.1"], C: ["2.0.0"]}
        h = self.harness(packages=pkgs, registry=registry)
        h.tag(*TAGS, "site@3.0.0")
        r = h.run()
        self.assertTrue(r["ok"], r["log"])
        self.assertEqual(r["published"], [])
        self.assertIn("site@3.0.0", h.read("releases.json"))

    def test_uncommitted_version_is_never_published(self):
        h = self.harness()
        h.tag(*TAGS)
        with open(os.path.join(h.ws, "packages/alpha/package.json"), "w") as f:
            json.dump(pkg(A, "9.9.9"), f)
        r = h.run()
        self.assertNotEqual(r["plan"], 0)
        self.assertIn("Version drift", r["log"])
        self.assertEqual(r["published"], [])


class AppRelease(HarnessCase):

    def test_app_release_waits_for_publishes_then_a_rerun_cuts_it(self):
        pkgs = {".": pkg("app", "0.5.0", private=True), "packages/sdk": pkg("@s/sdk", "0.3.0")}
        h = Harness(self._d.name, packages=pkgs, registry={"@s/sdk": ["0.2.0"]}, app="app")
        h.tag("app@0.5.0", "@s/sdk@0.3.0")
        h.configure(fail_publish=["@s/sdk"])
        first = h.run()
        self.assertFalse(first["ok"])
        self.assertEqual(h.read("releases.json"), [])

        h.configure()
        second = h.run()
        self.assertTrue(second["ok"], second["log"])
        # Only the app gets a Release in app mode.
        self.assertEqual(h.read("releases.json"), ["app@0.5.0"])

    def test_single_package_repo_uses_v_tags(self):
        h = Harness(self._d.name, packages={".": pkg("app", "1.2.0", private=True)},
                    registry={}, app="app")
        h.tag("v1.2.0")
        r = h.run()
        self.assertTrue(r["ok"], r["log"])
        self.assertEqual(h.read("releases.json"), ["v1.2.0"])

    def test_single_package_bump_needs_its_v_tag(self):
        h = Harness(self._d.name, packages={".": pkg("app", "1.2.0", private=True)},
                    registry={}, releases=["v1.2.0"], app="app")
        h.tag("v1.2.0")
        h.bump({".": "1.3.0"})
        r = h.run()
        self.assertNotEqual(r["plan"], 0)
        self.assertIn("Release not tagged::This commit releases versions whose tag is not on it: v1.3.0",
                      r["log"])

        h.tag("v1.3.0")
        again = h.run(published=True)
        self.assertTrue(again["ok"], again["log"])
        self.assertEqual(h.read("releases.json"), ["v1.2.0", "v1.3.0"])

    def test_all_private_parity_says_skipped_not_verified(self):
        h = Harness(self._d.name, packages={".": pkg("app", "1.2.0", private=True)},
                    registry={}, app="app")
        h.tag("v1.2.0")
        r = h.run()
        self.assertTrue(r["ok"], r["log"])
        self.assertIn("Registry parity skipped: no public packages.", r["log"])
        self.assertNotIn("verified for 0", r["log"])


APP_PKGS = {".": pkg("app", "0.4.0", private=True), "packages/sdk": pkg("@s/sdk", "0.3.0")}


class AppReleaseIsNeverSilentlySkipped(HarnessCase):
    def harness(self, app="app"):
        h = super().harness(packages=APP_PKGS, registry={"@s/sdk": ["0.3.0"]},
                            releases=["app@0.4.0"], app=app)
        h.tag("app@0.4.0", "@s/sdk@0.3.0")
        return h

    def test_release_commit_that_did_not_tag_the_app_fails_before_publishing(self):
        h = self.harness()
        h.bump({".": "0.5.0", "packages/sdk": "0.4.0"})
        h.tag("@s/sdk@0.4.0")
        h.tag("app@0.5.0", at="HEAD~1")  # a stale tag: `changeset tag` skips it
        for published in (True, False):  # the re-run's `published` is false
            r = h.run(published=published)
            self.assertFalse(r["ok"])
            self.assertNotEqual(r["plan"], 0)
            self.assertIn("Release not tagged", r["log"])
            self.assertIn(" app@0.5.0", r["log"])
            self.assertEqual(r["published"], [])
            self.assertEqual(h.read("releases.json"), ["app@0.4.0"])

    def test_library_only_release_leaves_the_app_alone(self):
        # coreyalan v1-sdk@0.2.4 shipped without an app bump.
        h = self.harness()
        h.bump({"packages/sdk": "0.4.0"})
        h.tag("@s/sdk@0.4.0")
        r = h.run(published=True)
        self.assertTrue(r["ok"], r["log"])
        self.assertIn("::notice title=No app release::app@0.4.0", r["log"])
        self.assertNotIn("No app release::@s/sdk", r["log"])
        self.assertEqual(r["published"], ["@s/sdk@0.4.0"])

    def test_ordinary_push_logs_a_notice_and_passes(self):
        h = self.harness()
        h.advance()
        r = h.run()
        self.assertTrue(r["ok"], r["log"])
        self.assertIn("::notice title=No app release::app@0.4.0", r["log"])

    def test_unknown_app_package_fails(self):
        h = self.harness(app="ap")
        h.advance()
        r = h.run()
        self.assertFalse(r["ok"])
        self.assertIn("app-release-package 'ap' is not a workspace package", r["log"])

    def test_untagged_private_library_is_allowed(self):
        # pos-platform: privatePackages.tag false.
        pkgs = dict(APP_PKGS, **{"packages/ui": pkg("@s/ui", "0.1.0", private=True)})
        h = super().harness(packages=pkgs, registry={"@s/sdk": ["0.3.0"]},
                            releases=["app@0.4.0"], app="app")
        h.tag("app@0.4.0", "@s/sdk@0.3.0")
        h.bump({"packages/ui": "0.2.0"})
        r = h.run()
        self.assertTrue(r["ok"], r["log"])

    def test_app_version_stranded_on_an_earlier_commit_keeps_failing(self):
        h = self.harness()
        h.bump({".": "0.5.0"})
        h.tag("app@0.5.0")
        h.configure(fail_publish=["@s/sdk"])  # irrelevant: nothing to publish
        h.advance()  # the release run was never finished; a later push
        r = h.run()
        self.assertFalse(r["ok"])
        self.assertIn("App version never released::app is at 0.5.0", r["log"])

    def test_failed_build_holds_the_app_release(self):
        h = self.harness()
        h.bump({".": "0.5.0", "packages/sdk": "0.4.0"})
        h.tag("app@0.5.0", "@s/sdk@0.4.0")
        r = h.run(published=True, build_fails=True)
        self.assertIn("Holding the app@0.5.0 Release", r["log"])
        self.assertEqual(h.read("releases.json"), ["app@0.4.0"])


class UntaggedPublicRelease(HarnessCase):
    def harness(self, **kw):
        kw.setdefault("registry", {A: ["1.1.0"], B: ["0.2.1"], C: ["2.0.0"]})
        h = super().harness(**kw)
        h.tag(*TAGS)
        return h

    def test_bumped_public_package_without_its_tag_fails(self):
        h = self.harness()
        h.bump({"packages/charlie": "2.1.0"})
        r = h.run()
        self.assertNotEqual(r["plan"], 0)
        self.assertIn("Release not tagged::This commit releases versions whose tag is not on it: "
                      f"{C}@2.1.0", r["log"])
        self.assertEqual(r["published"], [])

    def test_unreadable_package_bumped_without_its_tag_fails_then_publishes_once_tagged(self):
        h = self.harness(unreadable=[A, B, C])
        h.bump({"packages/charlie": "2.1.0"})
        r = h.run()
        self.assertNotEqual(r["plan"], 0)
        self.assertIn(f" {C}@2.1.0", r["log"])
        self.assertEqual(r["published"], [])

        h.tag(f"{C}@2.1.0")
        again = h.run(published=True)
        self.assertEqual(again["published"], [f"{C}@2.1.0"])

    def test_moved_package_is_not_a_release(self):
        h = self.harness()
        h.git("mv", "packages/alpha", "packages/alpha2")
        with open(os.path.join(h.ws, ".stub-pkgs.json"), "w") as f:
            json.dump(["packages/alpha2", "packages/bravo", "packages/charlie"], f)
        h.commit("-am", "move")
        r = h.run()
        self.assertTrue(r["ok"], r["log"])

    def test_reverted_version_is_not_a_release(self):
        h = self.harness(registry={A: ["1.0.0", "1.1.0"], B: ["0.2.1"], C: ["2.0.0"]})
        h.bump({"packages/alpha": "1.0.0"})
        r = h.run()
        self.assertTrue(r["ok"], r["log"])


class TagsMustReachTheRemote(HarnessCase):
    def test_unpushed_tag_fails_before_anything_publishes(self):
        h = self.harness()
        h.tag(*TAGS[:2])
        h.tag(TAGS[2], push=False)
        r = h.run(published=True)
        self.assertNotEqual(r["tags"], 0)
        self.assertFalse(r["ok"])
        self.assertIn(f"MISSING  {TAGS[2]}", r["log"])
        self.assertIn("Tag not on the remote", r["log"])
        self.assertEqual(r["published"], [])
        self.assertEqual(h.read("releases.json"), [])

        h.git("push", "-q", "origin", f"refs/tags/{TAGS[2]}")  # the re-run's push
        again = h.run(published=True)
        self.assertTrue(again["ok"], again["log"])
        self.assertEqual(sorted(again["published"]), sorted(TAGS))

    def test_unpushed_tag_fails_even_when_published_is_misreported(self):
        h = self.harness()
        h.tag(*TAGS[:2])
        h.tag(TAGS[2], push=False)
        r = h.run(published=False)
        self.assertNotEqual(r["tags"], 0)
        self.assertEqual(r["published"], [])

    def test_tag_origin_has_at_another_commit_fails(self):
        h = self.harness()
        h.tag(*TAGS)
        old = h.sha
        h.advance()
        h.git("tag", "-f", "-a", TAGS[0], "-m", "x", h.sha)  # local only
        r = h.run(published=True)
        self.assertNotEqual(r["tags"], 0)
        self.assertIn(f"MISSING  {TAGS[0]} (origin has it at {old})", r["log"])

    def test_unreadable_origin_fails(self):
        h = self.harness()
        h.tag(*TAGS)
        h.git("remote", "set-url", "origin", os.path.join(h.d, "missing.git"))
        r = h.run(published=True)
        self.assertNotEqual(r["tags"], 0)
        self.assertIn("Cannot read origin", r["log"])

    def test_published_with_no_tag_here_fails(self):
        r = self.harness().run(published=True)
        self.assertNotEqual(r["tags"], 0)
        self.assertIn("no tag points at HEAD", r["log"])

    def test_no_tags_and_nothing_published_passes(self):
        h = self.harness()
        h.tag(*TAGS)
        h.advance()
        self.assertEqual(h.run()["tags"], 0)


SDK = "@s/capture-sdk"


class PublishKeepsVisibility(HarnessCase):
    def harness(self, **kw):
        pkgs = {"packages/sdk": pkg(SDK, "1.1.0", access="public"),
                "packages/alpha": pkg(A, "1.1.0")}
        h = super().harness(packages=pkgs, registry={SDK: ["1.0.0"], A: ["1.0.0"]},
                            public=[SDK], **kw)
        h.tag(f"{SDK}@1.1.0", f"{A}@1.1.0")
        return h

    def test_public_package_stays_public_and_restricted_stays_restricted(self):
        h = self.harness()
        r = h.run(published=True)
        self.assertTrue(r["ok"], r["log"])
        self.assertEqual(h.read("visibility.json"), {SDK: "public", A: "restricted"})

    def test_parity_fails_when_a_public_package_is_private(self):
        h = self.harness()
        h.write("visibility.json", {})  # e.g. flipped by an earlier `--access restricted`
        h.write("registry.json", {SDK: ["1.0.0", "1.1.0"], A: ["1.0.0", "1.1.0"]})
        r = h.run()
        self.assertNotEqual(r["parity"], 0)
        self.assertIn(f"Public package is private::publishConfig.access is public but npm "
                      f"hides these from anonymous reads: {SDK}", r["log"])


class WorkflowWiring(unittest.TestCase):
    def test_action_never_creates_releases(self):
        cs = next(s for s in STEPS.values() if s.get("id") == "changesets")
        self.assertIs(cs["with"]["create-github-releases"], False)
        self.assertIs(cs["with"]["push-git-tags"], True)

    def test_publish_mode_only(self):
        self.assertIn("has-changesets == 'false'", STEPS[PLAN]["if"])
        for name in (PUBLISH, "Build library packages (topological)"):
            self.assertIn("steps.plan.outputs.publish-count", STEPS[name]["if"])

    def test_recovery_steps_survive_a_failed_publish(self):
        self.assertIn("!cancelled()", STEPS[RELEASES]["if"])
        self.assertIn("steps.plan.outcome == 'success'", STEPS[RELEASES]["if"])
        self.assertIn("!cancelled()", STEPS[PARITY]["if"])

    def test_tag_check_runs_in_publish_mode(self):
        self.assertEqual(STEPS[TAGS_REMOTE]["if"], "steps.changesets.outputs.has-changesets == 'false'")

    def test_npm_upgrade_only_when_something_publishes(self):
        self.assertNotIn("npm install -g", "".join(s.get("run", "") for s in STEPS.values()
                                                   if s is not STEPS[PUBLISH]))
        self.assertIn("npm install -g npm@latest", STEPS[PUBLISH]["run"])

    def test_publish_step_holds_no_registry_token(self):
        # OIDC only: an NODE_AUTH_TOKEN here would publish with the read token.
        self.assertNotIn("NODE_AUTH_TOKEN", STEPS[PUBLISH].get("env", {}))


if __name__ == "__main__":
    unittest.main()
