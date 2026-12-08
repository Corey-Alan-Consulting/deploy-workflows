// Aggregate reader-facing changelog entries across every workspace package
// for one announcement range (base tag, release tag]. In a changesets fixed
// group the root package's changelog is empty by construction (changesets
// never targets the root), so the real content lives per-package.
//
// A package contributes only when its version moved between the base and the
// release, and then with EVERY section in that span. Reading only the section
// for its current version resent an independent package's old notes on every
// release (dispatchr's @dispatchr/db 0.2.0 from July rode along in 0.4.15
// through 0.4.18) and dropped versions that were never announced.

import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, posix } from 'node:path';
import { compareVersions, sectionsInRange } from './changelog.mjs';

const WORKSPACE_GLOBS = ['apps', 'packages'];

const git = (repoRoot, ...args) =>
  execFileSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

const verifyRef = (repoRoot, ref) => {
  try {
    git(repoRoot, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`);
  } catch {
    throw new Error(`base ref ${ref} does not resolve to a commit in the checkout`);
  }
};

// `ref` is verified first, so an empty ls-tree means only "not in the tree":
// the package is new since the base. Anything else is a real failure.
const versionAtRef = (repoRoot, ref, relPath) => {
  if (git(repoRoot, 'ls-tree', '--full-tree', '--name-only', ref, '--', relPath).trim() === '') {
    console.log(`${relPath} is not in ${ref}: new package since the base`);
    return null;
  }
  const text = git(repoRoot, 'show', `${ref}:${relPath}`);
  try {
    return JSON.parse(text).version ?? null;
  } catch (err) {
    throw new Error(`${relPath} at ${ref} is not valid JSON: ${err.message}`);
  }
};

// Root first: single-package repos (jlshaw, blue-sky, coreyalan) keep the real
// entries there; in monorepos it is cascade boilerplate the filter drops.
const packageDirs = repoRoot => {
  const dirs = ['.'];
  for (const dir of WORKSPACE_GLOBS) {
    const base = join(repoRoot, dir);
    if (!existsSync(base)) continue;
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (entry.isDirectory()) dirs.push(`${dir}/${entry.name}`);
    }
  }
  return dirs;
};

const later = (a, b) => (a === null ? b : b === null ? a : compareVersions(a, b) >= 0 ? a : b);

/**
 * @param {string} repoRoot checkout of the release tag, with its tags fetched
 * @param {{ version: string, baseRef: string | null, since?: string | null }} range
 *        the release version; the git ref to diff package versions from (null
 *        when there is none: every package counts as new); and `since`, the
 *        last announced app version when it is newer than `baseRef` (an
 *        untagged send). Packages released in lockstep with the app (version
 *        equal to the release) take no section at or below it.
 * @returns {{
 *   packages: Array<{name: string, from: string | null, version: string, entries: string[]}>,
 *   changed: Array<{name: string, from: string | null, version: string}>,
 * }} `changed` lists every package whose version moved; `packages` only those
 *    with reader-facing entries left after filtering. An empty `packages` is
 *    a legitimate "nothing to announce".
 * @throws when nothing moved, or no package at the release version has a
 *         section for it: a real release always moves the app package and
 *         writes its changelog, so either is a pipeline bug, not "no changes".
 */
export function aggregateChangelogs(repoRoot, { version, baseRef, since = null }) {
  if (baseRef) verifyRef(repoRoot, baseRef);
  const packages = [];
  const changed = [];
  let released = false;
  for (const dir of packageDirs(repoRoot)) {
    const pkgJsonPath = join(repoRoot, dir, 'package.json');
    const changelogPath = join(repoRoot, dir, 'CHANGELOG.md');
    if (!existsSync(pkgJsonPath) || !existsSync(changelogPath)) continue;
    const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
    if (!pkg.version) continue;

    const atBase = baseRef ? versionAtRef(repoRoot, baseRef, posix.join(dir, 'package.json')) : null;
    if (atBase === pkg.version) continue;

    const name = pkg.name ?? (dir === '.' ? 'root' : dir);
    const from = pkg.version === version ? later(atBase, since) : atBase;
    changed.push({ name, from, version: pkg.version });
    const sections = sectionsInRange(readFileSync(changelogPath, 'utf8'), from, pkg.version);
    if (pkg.version === version && sections.some(s => s.version === version)) released = true;
    const entries = sections.flatMap(s => s.entries);
    if (entries.length > 0) packages.push({ name, from, version: pkg.version, entries });
  }

  if (changed.length === 0) {
    throw new Error(
      `No package moved between ${baseRef ?? 'the start'} and ${version}: a release always moves ` +
        'the app package, so this is a builder bug, not "no changes".'
    );
  }
  if (!released) {
    throw new Error(
      `No changed package at ${version} has a changelog section for it ` +
        `(changed: ${changed.map(c => `${c.name}@${c.version}`).join(', ')}). A changeset is required ` +
        'for release, so this is a builder bug, not "no changes".'
    );
  }
  return { packages, changed };
}
