// Which releases one announcement covers: everything after the last
// announcement that was actually SENT, up to and including the target.
// Announcing only the target lost every version whose announcement was
// skipped, rejected, or never built (gatherbee 0.7.0 and 0.8.1 among them).

import { execFileSync } from 'node:child_process';
import { compareVersions, inSpan, SEMVER_PATTERN } from './changelog.mjs';

const SEMVER = new RegExp(`^${SEMVER_PATTERN}$`);

/**
 * Last SENT version for the release key's tenant: /api/v1/me names the
 * tenant source, the public changelog feed holds its sends. Never throws: an
 * outage degrades the range to the previous tag, it does not cost the release
 * its announcement.
 * @returns {Promise<{ version: string | null, note: string }>}
 */
export async function fetchLastSentVersion({ apiUrl, apiKey, fetchImpl = fetch, timeoutMs = 10_000 }) {
  let source;
  try {
    const res = await fetchImpl(`${apiUrl}/api/v1/me`, {
      headers: { 'x-api-key': apiKey },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { version: null, note: `release key lookup (/api/v1/me) returned HTTP ${res.status}` };
    source = (await res.json())?.data?.source;
  } catch (err) {
    return { version: null, note: `release key lookup (/api/v1/me) failed (${err.message})` };
  }
  if (typeof source !== 'string' || !source) return { version: null, note: 'release key has no tenant source' };

  // The feed is CDN-cached for minutes; a cached response would miss a send
  // that just happened and re-announce it.
  const url =
    `${apiUrl}/api/public/release-announcements?source=${encodeURIComponent(source)}&limit=1&_=${Date.now()}`;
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
 *        `versions` are the released tag versions, ascending, target included
 * @returns {{ skip: string } | { base: string | null, basis: string, fallback: boolean, versions: string[] }}
 *          `versions` = the releases in (base, target], ascending; `fallback`
 *          = the base is the previous tag because the last send is unknown
 */
export function resolveRange({ target, lastSent, versions }) {
  const span = base => versions.filter(v => inSpan(v, base, target));
  let basis = lastSent.note;
  if (lastSent.version !== null) {
    if (compareVersions(lastSent.version, target) >= 0) {
      return { skip: `${target} is already covered: the last sent announcement is ${lastSent.version}` };
    }
    if (versions.includes(lastSent.version)) {
      return { base: lastSent.version, basis, fallback: false, versions: span(lastSent.version) };
    }
    basis = `last sent ${lastSent.version} has no release tag`;
  }
  const previous = versions.filter(v => compareVersions(v, target) < 0).at(-1) ?? null;
  return { base: previous, basis: `previous release tag — ${basis}`, fallback: true, versions: span(previous) };
}

/** One line for the Port approval card and the step summary. */
export function describeRange({ base, basis, versions }, changed) {
  const pkgs = changed.map(c => `${c.name} ${c.from ?? 'new'}→${c.version}`).join(', ') || 'none';
  return `${base ?? 'first release'} → ${versions.at(-1)} (releases: ${versions.join(', ')}; base: ${basis}; packages: ${pkgs})`;
}
