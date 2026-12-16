"""Skip propagation in workflow job conditions.

A job whose `if:` has no status function gets an implicit `success()`, which is
false whenever any ancestor job was SKIPPED, not only when one failed. So a
caller passing `enable_test: false` silently skipped the post-push image scan
(no Trivy gate, no SARIF, no vuln attestation) on every release.

The rule: a job downstream of a job that can be skipped must say `always()` or
`!cancelled()`, and must then compare each direct need's `needs.<dep>.result`
with `== 'success'` or `!= 'failure'` so it still stops after a failure. Run: python3 -m unittest discover -s tests -p '*_test.py'
"""
import glob
import os
import re
import textwrap
import unittest

import yaml

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STATUS_OVERRIDE = re.compile(r"\balways\(\)|!\s*cancelled\(\)")


def needs_of(job):
    needs = job.get("needs", [])
    return [needs] if isinstance(needs, str) else needs


def violations(jobs):
    skippable = {}

    def can_skip(name):
        if name not in skippable:
            job = jobs[name]
            skippable[name] = "if" in job or any(can_skip(n) for n in needs_of(job))
        return skippable[name]

    found = []
    for name, job in jobs.items():
        needs = needs_of(job)
        if not any(can_skip(n) for n in needs):
            continue
        cond = str(job.get("if", ""))
        if not STATUS_OVERRIDE.search(cond):
            found.append(f"{name}: an ancestor can be skipped, so `if:` needs always() or !cancelled()")
            continue
        for dep in needs:
            stops = rf"needs\.{re.escape(dep)}\.result\s*(==\s*'success'|!=\s*'failure')"
            if not re.search(stops, cond):
                found.append(f"{name}: status override without a needs.{dep}.result check runs after {dep} fails")
    return found


def parse(text):
    return yaml.safe_load(textwrap.dedent(text))["jobs"]


class RuleTest(unittest.TestCase):
    def test_implicit_success_below_a_skippable_job(self):
        jobs = parse("""
            jobs:
              test: {if: inputs.enable_test}
              build: {needs: test, if: "always() && needs.test.result != 'failure'"}
              scan: {needs: build, if: inputs.scan}
        """)
        (found,) = violations(jobs)
        self.assertTrue(found.startswith("scan:"))

    def test_always_must_check_every_direct_need(self):
        jobs = parse("""
            jobs:
              a: {if: inputs.a}
              b: {}
              c: {needs: [a, b], if: "always() && needs.a.result == 'success'"}
        """)
        self.assertEqual(violations(jobs), ["c: status override without a needs.b.result check runs after b fails"])

    def test_unskippable_chain_needs_no_override(self):
        jobs = parse("""
            jobs:
              guard: {}
              build: {needs: guard}
              scan: {needs: build, if: inputs.scan}
        """)
        self.assertEqual(violations(jobs), [])

    def test_result_must_be_a_stopping_comparison(self):
        jobs = parse("""
            jobs:
              a: {if: inputs.a}
              b: {needs: a, if: "always() && needs.a.result != 'skipped'"}
        """)
        self.assertEqual(violations(jobs), ["b: status override without a needs.a.result check runs after a fails"])

    def test_not_cancelled_counts(self):
        jobs = parse("""
            jobs:
              a: {if: inputs.a}
              b: {needs: a, if: "!cancelled() && needs.a.result == 'success'"}
        """)
        self.assertEqual(violations(jobs), [])


class WorkflowsTest(unittest.TestCase):
    def test_every_workflow(self):
        paths = sorted(glob.glob(os.path.join(ROOT, ".github/workflows/*.y*ml")))
        self.assertTrue(paths)
        for path in paths:
            with open(path) as f:
                jobs = yaml.safe_load(f).get("jobs", {})
            with self.subTest(workflow=os.path.basename(path)):
                self.assertEqual(violations(jobs), [])


if __name__ == "__main__":
    unittest.main()
