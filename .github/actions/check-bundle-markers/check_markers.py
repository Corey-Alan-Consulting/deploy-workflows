"""Fail when PATTERN matches inside the ENTRIES globs of the zip ARCHIVE."""

import fnmatch
import os
import re
import sys
import zipfile


def decodings(data):
    """The entry as Latin-1 text, plus UTF-16LE at both alignments (binary AXML manifests)."""
    yield data.decode("latin-1")
    for offset in (0, 1):
        yield data[offset:].decode("utf-16-le", "ignore")


def find_markers(archive, entry_globs, pattern):
    """Return (missing globs, [(entry, matched text)])."""
    regex = re.compile(pattern)
    missing, hits = [], []
    with zipfile.ZipFile(archive) as bundle:
        names = bundle.namelist()
        for glob in entry_globs:
            matched = [name for name in names if fnmatch.fnmatchcase(name, glob)]
            if not matched:
                missing.append(glob)
            for name in matched:
                data = bundle.read(name)
                match = next(filter(None, (regex.search(text) for text in decodings(data))), None)
                if match:
                    hits.append((name, match.group(0)[:80]))
    return missing, hits


def main():
    archive = os.environ["ARCHIVE"]
    pattern = os.environ["PATTERN"]
    globs = [line.strip() for line in os.environ["ENTRIES"].splitlines() if line.strip()]
    if not pattern or not globs:
        print("::error::pattern and entries must both be set")
        return 1
    if not os.path.isfile(archive):
        print(f"::error::{archive} not found")
        return 1
    try:
        missing, hits = find_markers(archive, globs, pattern)
    except re.error as error:
        print(f"::error::pattern is not a valid Python regex: {error}")
        return 1
    except zipfile.BadZipFile:
        print(f"::error::{archive} is not a zip archive")
        return 1
    for glob in missing:
        print(f"::error::{archive} has no entry matching {glob}, so it cannot be checked")
    for name, text in hits:
        print(f"::error::{archive}!{name} contains a forbidden marker: {text!r}")
    if missing or hits:
        return 1
    print(f"No forbidden markers in {len(globs)} entry pattern(s) of {archive}.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
