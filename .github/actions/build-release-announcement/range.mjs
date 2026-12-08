// Which releases one announcement covers: everything after the last
// announcement that was actually SENT, up to and including the target.
// Announcing only the target lost every version whose announcement was
// skipped, rejected, or never built (gatherbee 0.7.0 and 0.8.1 among them).
// Because the base is the last send, a skipped release rolls into the next
// announcement on its own, as long as the base is never guessed. So every
// lookup failure throws: a re-run is cheap, a wrong base is not.

import { execFileSync } from 'node:child_process';
import { compareVersions, inSpan, SEMVER_PATTERN } from './changelog.mjs';

const SEMVER = new RegExp(`^${SEMVER_PATTERN}$`);

// The feed is ordered by sentAt, not version; the route caps limit at 50.
const FEED_LIMIT = 50;

const getJson = async (fetchImpl, url, init, what, timeoutMs) => {
  let res;
  try {
    res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw new Error(`${what} failed: ${err.message}`);
  }
  if (!res.ok) throw new Error(`${what} returned HTTP ${res.status}`);
  try {
    return await res.json();
  } catch (err) {
    throw new Error(`${what} returned invalid JSON: ${err.message}`);
  }
};

/**
 * Highest SENT version for the release key's tenant: /api/v1/me names the
 * tenant source, the public changelog feed holds its sends.
 * @returns {Promise<{ version: string | null, source: string }>} `version` is
 *          null only when the feed answered with no sends at all
 * @throws on any transport, status, or shape failure
 */
export async function fetchLastSentVersion({ apiUrl, apiKey, fetchImpl = fetch, timeoutMs = 10_000 }) {
  const me = await getJson(
    fetchImpl,
    `${apiUrl}/api/v1/me`,
    { headers: { 'x-api-key': apiKey } },
    'release key lookup (/api/v1/me)',
    timeoutMs
  );
  const source = me?.data?.source;
  if (typeof source !== 'string' || !source) {
    throw new Error('release key lookup (/api/v1/me) returned no tenant source');
  }

  // The feed is CDN-cached for minutes; a cached response would miss a send
  // that just happened and re-announce it.
  const feed = await getJson(
    fetchImpl,
    `${apiUrl}/api/public/release-announcements?source=${encodeURIComponent(source)}&limit=${FEED_LIMIT}&_=${Date.now()}`,
    {},
    `announcement feed (${source})`,
    timeoutMs
  );
  if (!Array.isArray(feed?.announcements)) {
    throw new Error(`announcement feed (${source}) has no announcements list`);
  }
  const versions = feed.announcements.map(a => a?.version);
  const bad = versions.find(v => typeof v !== 'string' || !SEMVER.test(v));
  if (bad !== undefined) {
    throw new Error(`announcement feed (${source}) has a non-semver version: ${JSON.stringify(bad)}`);
  }
  return { version: versions.sort(compareVersions).at(-1) ?? null, source };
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
 * @param {{ target: string, lastSent: { version: string | null, source: string }, versions: string[] }} args
 *        `versions` are the released tag versions, ascending
 * @returns {{ skip: string } | { base: string | null, baseTag: string | null, basis: string, versions: string[] }}
 *          `versions` = the releases in (base, target], ascending; `baseTag` =
 *          the newest tagged version at or below `base`, the ref to diff from
 * @throws when the target is not tagged, or the last sent version has no tag
 */
export function resolveRange({ target, lastSent, versions }) {
  if (!versions.includes(target)) {
    throw new Error(
      `release ${target} is not among the ${versions.length} release tags in the checkout ` +
        '(tag_prefix mismatch, or tags not fetched)'
    );
  }
  const span = base => versions.filter(v => inSpan(v, base, target));
  const sent = lastSent.version;

  if (sent === null) {
    const previous = versions.filter(v => compareVersions(v, target) < 0).at(-1) ?? null;
    return {
      base: previous,
      baseTag: previous,
      basis: `first announcement for ${lastSent.source}, ${previous ? 'previous release tag' : 'first release'}`,
      versions: span(previous),
    };
  }
  if (compareVersions(sent, target) >= 0) {
    return { skip: `${target} is already covered: the last sent announcement is ${sent}` };
  }
  // Every announcement is built from a release tag. Without the sent tag there
  // is no tree to diff package versions from, and a guess re-announces or drops.
  if (!versions.includes(sent)) {
    throw new Error(`last sent ${sent} has no release tag in the checkout to diff from`);
  }
  return {
    base: sent,
    baseTag: sent,
    basis: `last sent announcement (${lastSent.source})`,
    versions: span(sent),
  };
}

/** One line for the Port approval card and the step summary. */
export function describeRange({ base, basis, versions }, changed) {
  const pkgs = changed.map(c => `${c.name} ${c.from ?? 'new'}→${c.version}`).join(', ');
  return `${base ?? 'first release'} → ${versions.at(-1)} (releases: ${versions.join(', ')}; base: ${basis}; packages: ${pkgs})`;
}
