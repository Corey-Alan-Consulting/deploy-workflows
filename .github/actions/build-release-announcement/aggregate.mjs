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
import { join } from 'node:path';
import { sectionsInRange } from './changelog.mjs';

const WORKSPACE_GLOBS = ['apps', 'packages'];

const versionAtRef = (repoRoot, ref, relPath) => {
  try {
    const text = execFileSync('git', ['-C', repoRoot, 'show', `${ref}:${relPath}`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return JSON.parse(text).version ?? null;
  } catch {
    return null; // package did not exist at the base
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

/**
 * @param {string} repoRoot checkout of the release tag, with its tags fetched
 * @param {{ version: string, baseRef: string | null }} range the release
 *        version, and the git ref of the last announced release (null when
 *        there is none: every package counts as new)
 * @returns {{
 *   packages: Array<{name: string, from: string | null, version: string, entries: string[]}>,
 *   changed: Array<{name: string, from: string | null, version: string}>,
 * }} `changed` lists every package whose version moved; `packages` only those
 *    with reader-facing entries left after filtering. An empty `packages` is
 *    a legitimate "nothing to announce".
 * @throws when packages moved but none has a changelog section for its
 *         current version: the release is missing from every changelog,
 *         which is a pipeline bug, not "no changes".
 */
export function aggregateChangelogs(repoRoot, { version, baseRef }) {
  const packages = [];
  const changed = [];
  let sectioned = false;
  for (const dir of packageDirs(repoRoot)) {
    const pkgJsonPath = join(repoRoot, dir, 'package.json');
    const changelogPath = join(repoRoot, dir, 'CHANGELOG.md');
    if (!existsSync(pkgJsonPath) || !existsSync(changelogPath)) continue;
    const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
    if (!pkg.version) continue;

    const from = baseRef ? versionAtRef(repoRoot, baseRef, `${dir}/package.json`) : null;
    if (from === pkg.version) continue;

    const name = pkg.name ?? (dir === '.' ? 'root' : dir);
    changed.push({ name, from, version: pkg.version });
    const sections = sectionsInRange(readFileSync(changelogPath, 'utf8'), from, pkg.version);
    if (sections.some(s => s.version === pkg.version)) sectioned = true;
    const entries = sections.flatMap(s => s.entries);
    if (entries.length > 0) packages.push({ name, from, version: pkg.version, entries });
  }

  if (changed.length > 0 && !sectioned) {
    throw new Error(
      `No changelog has a section for ${version} in any changed package ` +
        `(${changed.map(c => c.name).join(', ')}) — a changeset is required for release, ` +
        'so this is a builder bug, not "no changes".'
    );
  }
  return { packages, changed };
}
