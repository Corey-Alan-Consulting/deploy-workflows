// Which releases one announcement covers: everything after the last
// announcement that was actually SENT, up to and including the target.
// Announcing only the target lost every version whose announcement was
// skipped, rejected, or never built (gatherbee 0.7.0 and 0.8.1 among them).

import { execFileSync } from 'node:child_process';
import { compareVersions } from './changelog.mjs';

const SEMVER = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

/**
 * Last SENT version for a tenant, from the public changelog feed. Never
 * throws: a feed outage degrades the range to the previous tag, it does not
 * cost the release its announcement.
 * @returns {Promise<{ version: string | null, note: string }>}
 */
export async function fetchLastSentVersion({ apiUrl, source, fetchImpl = fetch, timeoutMs = 10_000 }) {
  if (!source) return { version: null, note: 'no announcement source configured' };
  const url = `${apiUrl}/api/public/release-announcements?source=${encodeURIComponent(source)}&limit=1`;
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { version: null, note: `announcement feed returned HTTP ${res.status}` };
    const version = (await res.json())?.announcements?.[0]?.version;
    if (typeof version !== 'string' || !SEMVER.test(version)) {
      return { version: null, note: `no sent announcement for source "${source}"` };
    }
    return { version, note: `last sent announcement (${source})` };
  } catch (err) {
    return { version: null, note: `announcement feed unreachable (${err.message})` };
  }
}

/** Released versions, ascending, from the `<prefix><version>` tags in the checkout. */
export function tagVersions(repoRoot, prefix) {
  const out = execFileSync('git', ['-C', repoRoot, 'tag', '--list', `${prefix}*`], { encoding: 'utf8' });
  return out
    .split('\n')
    .map(t => t.slice(prefix.length))
    .filter(v => SEMVER.test(v))
    .sort(compareVersions);
}

/**
 * @param {{ target: string, lastSent: { version: string | null, note: string }, versions: string[] }} args
 *        `versions` are the released tag versions, ascending
 * @returns {{ skip: string } | { base: string | null, basis: string, versions: string[] }}
 *          `versions` = the releases in (base, target], ascending
 */
export function resolveRange({ target, lastSent, versions }) {
  let basis = lastSent.note;
  if (lastSent.version !== null) {
    if (compareVersions(lastSent.version, target) >= 0) {
      return { skip: `${target} is already covered: the last sent announcement is ${lastSent.version}` };
    }
    if (versions.includes(lastSent.version)) {
      return { base: lastSent.version, basis, versions: inRange(versions, lastSent.version, target) };
    }
    basis = `last sent ${lastSent.version} has no release tag`;
  }
  const previous = versions.filter(v => compareVersions(v, target) < 0).at(-1) ?? null;
  return {
    base: previous,
    basis: `previous release tag — ${basis}`,
    versions: inRange(versions, previous, target),
  };
}

const inRange = (versions, base, target) => {
  const span = versions.filter(
    v => compareVersions(v, target) <= 0 && (base === null || compareVersions(v, base) > 0)
  );
  return span.includes(target) ? span : [...span, target];
};

/** One line for the Port approval card and the step summary. */
export function describeRange({ base, basis, versions }, changed) {
  const pkgs = changed.map(c => `${c.name} ${c.from ?? 'new'}→${c.version}`).join(', ') || 'none';
  return `${base ?? 'first release'} → ${versions.at(-1)} (releases: ${versions.join(', ')}; base: ${basis}; packages: ${pkgs})`;
}
