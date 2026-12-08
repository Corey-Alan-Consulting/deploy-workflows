// Changesets-changelog parsing for the release-announcement builder.
// Dependency-free on purpose: the builder workflow runs on a bare tag
// checkout without pnpm install, and the changesets format is stable
// ("## <version>" sections, "### Patch/Minor/Major Changes" headings,
// "- <hash>: message" bullets).

export const SEMVER_PATTERN = String.raw`\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?`;

const VERSION_HEADING = new RegExp(`^## (${SEMVER_PATTERN})\\s*$`);

// Bullets that carry no reader-facing information. "Updated dependencies"
// blocks are changesets' fixed-group bookkeeping; bare version bumps say
// nothing a human needs; Renovate's "Dependency update: chore(deps): …"
// changesets and hand-folded "Dependency updates folded from Renovate …"
// are internal upkeep the editor used to pad otherwise-empty releases with.
// fix(deps) stays: those carry security fixes, so the editor judges them.
const BOILERPLATE = [
  /^updated dependencies\b/i,
  /^@?[\w/.-]+@\d+\.\d+\.\d+$/,
  /^dependency updates?\b/i,
  /^(?:chore|build)\(deps(?:-dev)?\)/i,
];

/** Split a CHANGELOG.md into { version -> raw section body }. */
export function splitSections(markdown) {
  const sections = new Map();
  let current = null;
  let buf = [];
  for (const line of markdown.split(/\r?\n/)) {
    const m = line.match(VERSION_HEADING);
    if (m) {
      if (current) sections.set(current, buf.join('\n'));
      current = m[1];
      buf = [];
    } else if (current) {
      buf.push(line);
    }
  }
  if (current) sections.set(current, buf.join('\n'));
  return sections;
}

/**
 * Extract reader-facing entries from one version's section body.
 * Returns strings with the commit-hash prefix stripped; continuation
 * lines (indented) are folded into their bullet.
 */
export function extractEntries(sectionBody) {
  const entries = [];
  let current = null;
  for (const line of sectionBody.split('\n')) {
    const bullet = line.match(/^- (.*)$/);
    if (bullet) {
      if (current !== null) entries.push(current);
      current = bullet[1].trim();
    } else if (current !== null && /^ {2,}\S/.test(line)) {
      current += ' ' + line.trim();
    } else if (current !== null && line.trim() === '') {
      entries.push(current);
      current = null;
    }
  }
  if (current !== null) entries.push(current);

  return entries
    .map(e => e.replace(/^[0-9a-f]{7,40}: /, '').trim())
    // @changesets/changelog-github preamble: "[#105](url) [`hash`](url)
    // Thanks [@user](url)! - message" — strip everything before the message.
    .map(e =>
      e
        .replace(/^(?:\[[^\]]*\]\([^)]*\)\s*)+(?:Thanks \[@[^\]]+\]\([^)]*\)!\s*)?-\s*/, '')
        .trim()
    )
    .filter(e => e.length > 0 && !BOILERPLATE.some(re => re.test(e)))
    // A dependency-bump list rendered as one bullet with children
    // ("Updated dependencies [abc]: - @capturly/x@1.2.3") also matches
    // nothing useful after stripping — drop anything that is now only
    // package@version fragments.
    .filter(e => !/^\[?[0-9a-f]{7,40}\]?$/.test(e));
}

// Build metadata (+…) never affects order (semver §10).
const parseVersion = v => {
  const [, core, pre] = v.split('+', 1)[0].match(/^([^-]*)(?:-(.*))?$/);
  return { nums: core.split('.').map(Number), pre: pre === undefined ? null : pre.split('.') };
};

const NUMERIC = /^\d+$/;

// Semver §11: identifiers left to right, numeric ones numerically and below
// alphanumeric ones; a shorter prefix sorts first.
const comparePre = (a, b) => {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const [x, y] = [a[i], b[i]];
    if (x === y) continue;
    const [nx, ny] = [NUMERIC.test(x), NUMERIC.test(y)];
    if (nx && ny) return Number(x) - Number(y);
    if (nx !== ny) return nx ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return a.length - b.length;
};

/** Semver order: numeric x.y.z, then a prerelease sorts before its release. */
export function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  for (let i = 0; i < 3; i++) {
    if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] - pb.nums[i];
  }
  if (pa.pre === null || pb.pre === null) return (pa.pre === null) - (pb.pre === null);
  return comparePre(pa.pre, pb.pre);
}

/** `v` in (from, to]; `from` null means no lower bound. */
export const inSpan = (v, from, to) =>
  compareVersions(v, to) <= 0 && (from === null || compareVersions(v, from) > 0);

/**
 * Every section in (from, to], newest first, as { version, entries }.
 * `from` null means the package is new: every section up to `to`.
 */
export function sectionsInRange(markdown, from, to) {
  return [...splitSections(markdown)]
    .filter(([v]) => inSpan(v, from, to))
    .sort(([a], [b]) => compareVersions(b, a))
    .map(([version, body]) => ({ version, entries: extractEntries(body) }));
}
