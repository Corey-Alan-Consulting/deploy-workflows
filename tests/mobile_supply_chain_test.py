"""Wiring of the mobile supply-chain workflows: permissions, secret isolation, gate inputs and artifact names."""

import fnmatch
import json
import os
import re
import unittest

import yaml

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WORKFLOWS = os.path.join(ROOT, ".github/workflows")
SECRET = re.compile(r"secrets\.([A-Za-z0-9_-]+)")


def load(name):
    with open(os.path.join(WORKFLOWS, name)) as f:
        return yaml.safe_load(f)


def call_inputs(workflow):
    return (workflow.get("on") or workflow[True])["workflow_call"]["inputs"]


def step(job, uses=None, name=None):
    matches = [s for s in job["steps"] if (uses and uses in s.get("uses", "")) or (name and s.get("name") == name)]
    assert len(matches) == 1, (uses, name, matches)
    return matches[0]


def index(job, wanted):
    return job["steps"].index(wanted)


class AndroidReleaseTest(unittest.TestCase):
    def setUp(self):
        self.workflow = load("android-release.yml")
        self.jobs = self.workflow["jobs"]

    def test_never_asks_more_than_callers_grant(self):
        # A reusable workflow cannot request more than its caller grants, even behind an `if:`;
        # callers grant contents: read and id-token: write, so attestations live in mobile-attest.yml.
        allowed = {"contents": "read", "id-token": "write"}
        grants = [self.workflow.get("permissions") or {}]
        grants += [job.get("permissions") or {} for job in self.jobs.values()]
        for grant in grants:
            self.assertLessEqual(grant.items(), allowed.items(), grant)

    def test_sbom_job_is_isolated_from_signing(self):
        sbom = self.jobs["sbom"]
        self.assertEqual(sbom["permissions"], {"contents": "read"})
        self.assertNotIn("environment", sbom)
        self.assertEqual(sbom["needs"], "ref-guard")
        self.assertIn("inputs.sbom", sbom["if"])
        self.assertEqual(set(SECRET.findall(yaml.safe_dump(sbom))), {"npm-token"})
        uses = " ".join(s.get("uses", "") for s in sbom["steps"])
        for signing in ("bitwarden/sm-action", "google-github-actions/auth", "verify-signing-cert", "play-publish"):
            self.assertNotIn(signing, uses)

    def test_marker_checks_run_before_any_upload(self):
        build = self.jobs["build-release"]
        aab = step(build, name="Check the AAB for forbidden markers")
        apk = step(build, name="Check the APK for forbidden markers")
        for check in (aab, apk):
            self.assertIn("inputs.forbidden-bundle-markers != ''", check["if"])
            self.assertEqual(check["with"]["pattern"], "${{ inputs.forbidden-bundle-markers }}")
        self.assertIn("inputs.aab-path", aab["with"]["archive"])
        self.assertEqual(aab["with"]["entries"], "${{ inputs.forbidden-bundle-marker-entries }}")
        self.assertIn("inputs.apk-path != ''", apk["if"])
        self.assertIn("inputs.apk-path", apk["with"]["archive"])
        first_upload = min(index(build, step(build, name=n)) for n in ("Upload AAB artifact", "Upload APK artifact"))
        self.assertLess(max(index(build, aab), index(build, apk)), first_upload)

    def test_marker_defaults_name_the_rn_bundle_and_manifest(self):
        default = call_inputs(self.workflow)["forbidden-bundle-marker-entries"]["default"].split()
        self.assertEqual(default, ["base/assets/index.android.bundle", "base/manifest/AndroidManifest.xml"])
        self.assertEqual(call_inputs(self.workflow)["forbidden-bundle-markers"]["default"], "")
        self.assertIs(call_inputs(self.workflow)["sbom"]["default"], False)


class ReusableMobileWorkflowsTest(unittest.TestCase):
    def test_attest_jobs_hold_exactly_the_attestation_grants(self):
        workflow = load("mobile-attest.yml")
        self.assertEqual(workflow["permissions"], {"contents": "read"})
        for job in workflow["jobs"].values():
            self.assertEqual(job["permissions"], {"contents": "read", "id-token": "write", "attestations": "write"})
        sbom = workflow["jobs"]["sbom"]
        self.assertIn("needs.provenance.outputs.sboms", sbom["if"])
        self.assertIn("fromJSON(needs.provenance.outputs.sboms)", sbom["strategy"]["matrix"]["sbom"])

    def test_scan_and_sbom_are_read_only_and_secretless(self):
        for name in ("mobile-scan.yml", "mobile-sbom.yml"):
            workflow = load(name)
            self.assertEqual(workflow["permissions"], {"contents": "read"}, name)
            for job in workflow["jobs"].values():
                self.assertLessEqual((job.get("permissions") or {}).items(), {"contents": "read"}.items(), name)
            self.assertEqual(SECRET.findall(yaml.safe_dump(workflow)), [], name)

    def test_scan_passes_its_gates_through(self):
        jobs = load("mobile-scan.yml")["jobs"]
        mobsf = jobs["mobsf"]
        self.assertEqual(step(mobsf, uses="/mobsf-scan")["with"]["fail-on-high"], "${{ inputs.fail-on-high }}")
        self.assertEqual(mobsf["env"]["MOBSF_API_KEY"], mobsf["services"]["mobsf"]["env"]["MOBSF_API_KEY"])
        scan = step(jobs["dependencies"], name="Scan the SBOMs")
        self.assertIn("'CRITICAL,HIGH'", scan["env"]["SEVERITY"])
        self.assertIn("'CRITICAL'", scan["env"]["SEVERITY"])
        for flag in ("--exit-code 2", "--ignore-unfixed", "--list-all-pkgs"):
            self.assertIn(flag, scan["run"])

    def test_artifact_names_line_up(self):
        release = load("android-release.yml")["jobs"]
        self.assertEqual(step(release["build-release"], name="Upload AAB artifact")["with"]["name"], "app-release-aab")
        sbom_upload = step(release["sbom"], name="Upload the SBOM artifact")
        self.assertEqual(sbom_upload["with"]["name"], "app-release-sbom")
        self.assertTrue(step(release["sbom"], uses="/gradle-sbom")["with"]["output"].endswith(".cdx.json"))
        lockfile_default = call_inputs(load("mobile-sbom.yml"))["artifact-name"]["default"]
        for name in ("app-release-sbom", lockfile_default):
            self.assertTrue(fnmatch.fnmatch(name, "*sbom*"), name)

    def test_mirrored_images_are_listed(self):
        with open(os.path.join(ROOT, "mirror-images.json")) as f:
            targets = {image["target"] for image in json.load(f)["images"]}
        prefix = "ghcr.io/corey-alan-consulting/mirror/"
        for name in os.listdir(WORKFLOWS):
            with open(os.path.join(WORKFLOWS, name)) as f:
                for ref in re.findall(re.escape(prefix) + r"([^@\s'\"]+)", f.read()):
                    self.assertIn(ref, targets, f"{name} pulls {ref}, which mirror-images.json does not mirror")

    def test_local_actions_exist(self):
        actions = os.path.join(ROOT, ".github/actions")
        for directory in (WORKFLOWS, actions):
            for path, _, files in os.walk(directory):
                for file in files:
                    if not file.endswith((".yml", ".yaml")):
                        continue
                    with open(os.path.join(path, file)) as f:
                        for name in re.findall(r"uses:\s*\$/\.github/actions/([\w-]+)", f.read()):
                            self.assertTrue(os.path.isfile(os.path.join(actions, name, "action.yml")), name)


if __name__ == "__main__":
    unittest.main()
