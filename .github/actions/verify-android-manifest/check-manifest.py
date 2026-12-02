#!/usr/bin/env python3
"""Policy checks on a decoded Android manifest (XML text).

The input is the merged AndroidManifest.xml from Gradle, `bundletool dump
manifest` of an AAB, or `apkanalyzer manifest print` of an APK. Resource
references print as `@xml/name` from the first two and `@ref/0x...` from
apkanalyzer, so a reference is checked by name only when it has one.

Every failure is reported as a GitHub `::error::` line; exit 1 if any.
"""

import argparse
import re
import sys
import xml.etree.ElementTree as ET

ANDROID = "{http://schemas.android.com/apk/res/android}"

# Resource names written by withNoBackup (@corey-alan-consulting/expo-config-plugins).
NO_BACKUP_RULES = {
    "fullBackupContent": "@xml/no_backup_rules",
    "dataExtractionRules": "@xml/no_data_extraction_rules",
}


def check_forbidden(text, pattern):
    """grep -E semantics: any line matching the pattern fails."""
    try:
        regex = re.compile(pattern)
    except re.error as e:
        return [f"forbidden-manifest-permissions is not a valid regex: {e}"]
    hits = [line.strip() for line in text.splitlines() if regex.search(line)]
    return [f"policy-sensitive permission in the manifest: {h}" for h in hits]


def check_no_backup(app):
    errors = []
    allow = app.get(f"{ANDROID}allowBackup")
    if allow != "false":
        errors.append(f'<application> must set android:allowBackup="false", found {allow!r}')
    for attr, expected in NO_BACKUP_RULES.items():
        value = app.get(f"{ANDROID}{attr}")
        if not value:
            errors.append(f"<application> has no android:{attr}; apply withNoBackup")
        elif value.startswith("@xml/") and value != expected:
            errors.append(f"android:{attr} is {value}, not withNoBackup's {expected}")
    return errors


def check_release(app):
    """A store build must not be debuggable or allow cleartext HTTP.

    Anything but absent or a literal "false" fails: a resource reference
    (@bool/...) can't be resolved from the manifest alone.
    """
    errors = []
    for attr in ("debuggable", "usesCleartextTraffic"):
        value = app.get(f"{ANDROID}{attr}")
        if value not in (None, "false"):
            errors.append(f'<application> sets android:{attr}="{value}" in a release build')
    return errors


def release_warnings(app):
    """What --release can't decide from the manifest."""
    config = app.get(f"{ANDROID}networkSecurityConfig")
    if config:
        return [f"android:networkSecurityConfig={config} is not decoded; check it doesn't "
                "set cleartextTrafficPermitted=\"true\""]
    return []


def check_target_sdk(root, minimum):
    sdk = root.find("uses-sdk")
    raw = sdk.get(f"{ANDROID}targetSdkVersion") if sdk is not None else None
    if raw is None or not raw.isdigit():
        return [f"no numeric targetSdkVersion in <uses-sdk> (found {raw!r})"]
    if int(raw) < minimum:
        return [f"targetSdkVersion is {raw}, below the required {minimum}"]
    return []


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("manifest")
    p.add_argument("--forbidden", default="", help="regex; a matching line fails")
    p.add_argument("--require-no-backup", action="store_true")
    p.add_argument("--package", default="", help="applicationId the manifest must declare")
    p.add_argument("--version-code", default="", help="android:versionCode the manifest must declare")
    p.add_argument("--min-target-sdk", default="", help="lowest allowed targetSdkVersion")
    p.add_argument("--release", action="store_true", help="refuse debuggable and cleartext")
    args = p.parse_args(argv)

    with open(args.manifest, "rb") as f:
        raw = f.read()
    try:
        root = ET.fromstring(raw)
    except ET.ParseError as e:
        print(f"::error::{args.manifest} is not XML: {e}")
        return 1
    if root.tag != "manifest":
        print(f"::error::{args.manifest}: root element is <{root.tag}>, not <manifest>")
        return 1
    app = root.find("application")
    if app is None:
        print(f"::error::{args.manifest} has no <application>")
        return 1

    if args.min_target_sdk and not args.min_target_sdk.isdigit():
        print(f"::error::min-target-sdk must be a whole number, got {args.min_target_sdk!r}")
        return 1

    errors = []
    if args.package and root.get("package") != args.package:
        errors.append(f"package is {root.get('package')!r}, expected {args.package!r}")
    version_code = root.get(f"{ANDROID}versionCode")
    if args.version_code and version_code != args.version_code:
        errors.append(f"versionCode is {version_code!r}, expected {args.version_code!r}")
    if args.min_target_sdk:
        errors += check_target_sdk(root, int(args.min_target_sdk))
    if args.release:
        errors += check_release(app)
        for w in release_warnings(app):
            print(f"::warning::{w}")
    if args.forbidden:
        errors += check_forbidden(raw.decode("utf-8", "replace"), args.forbidden)
    if args.require_no_backup:
        errors += check_no_backup(app)

    for e in errors:
        print(f"::error::{e}")
    if errors:
        return 1
    print(f"{args.manifest}: manifest checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
