// node:test suite for the reusable release-announcement builder. Run with:
//   node --test .github/actions/build-release-announcement/announcement.test.mjs
// Dependency-free like the scripts themselves — no vitest/jest harness.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { splitSections, extractEntries, sectionsInRange } from './changelog.mjs';
import { aggregateChangelogs } from './aggregate.mjs';
import { waitForWebLive, buildSurfaceMatrix } from './matrix.mjs';
import {
  buildPrompt,
  validateArtifact,
  isEmptyArtifact,
  parseModelJson,
  editorial,
} from './editorial.mjs';
import { fetchLastSentVersion, tagVersions, resolveRange } from './range.mjs';

const CHANGESETS_MD = `# @dispatchr/web

## 0.4.2

### Patch Changes

- d67ff98f: Fix a feed crash when a boosted post is deleted mid-scroll; the
  timeline now tombstones it instead.
- 595c78cb: Fix avatar uploads over 5 MB silently failing.
- Updated dependencies [ac8f7e4f]
  - @dispatchr/ui@0.4.2

## 0.4.1

### Patch Changes

- 9f664974: Faster timeline hydration on slow connections.
`;

const EMPTY_ROOT_MD = `# Changelog

## 0.4.2

## 0.4.1
`;

test('splitSections maps versions to bodies', () => {
  const sections = splitSections(CHANGESETS_MD);
  assert.deepEqual([...sections.keys()], ['0.4.2', '0.4.1']);
  assert.match(sections.get('0.4.1'), /hydration/);
});

test('extractEntries strips hashes, folds continuations, drops dependency noise', () => {
  const entries = extractEntries(splitSections(CHANGESETS_MD).get('0.4.2'));
  assert.equal(entries.length, 2);
  assert.match(entries[0], /^Fix a feed crash/);
  assert.match(entries[0], /tombstones it instead\.$/); // continuation folded
  assert.ok(!entries.some(e => /Updated dependencies/i.test(e)));
});

// @changesets/changelog-github format — what the single-package brand repos
// (jlshaw, blue-sky, coreyalan) produce for their root CHANGELOG.
const GITHUB_FORMAT_MD = `# Changelog

## 0.13.3

### Patch Changes

- [#105](https://github.com/o/r/pull/105) [\`d065488\`](https://github.com/o/r/commit/d065488) Thanks [@NX211](https://github.com/NX211)! - Publish Persistence Pays episodes 2, 3, and 4.

- [#105](https://github.com/o/r/pull/105) [\`d065488\`](https://github.com/o/r/commit/d065488) Thanks [@NX211](https://github.com/NX211)! - Resolve Trivy image vulnerabilities.
  - **Migration image**: patch OS packages and upgrade npm to 11.x.
`;

test('extractEntries strips the changelog-github preamble and keeps the message', () => {
  const entries = extractEntries(splitSections(GITHUB_FORMAT_MD).get('0.13.3'));
  assert.equal(entries.length, 2);
  assert.equal(entries[0], 'Publish Persistence Pays episodes 2, 3, and 4.');
  assert.match(entries[1], /^Resolve Trivy image vulnerabilities\./);
  assert.match(entries[1], /Migration image/); // sub-bullet folded in
  assert.ok(!entries.some(e => /Thanks \[@/.test(e)));
});

test('aggregateChangelogs includes a single-package repo root as the app package', () => {
  const root = mkdtempSync(join(tmpdir(), 'ra-root-'));
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ name: 'jlshaw-link', version: '0.13.3' })
  );
  writeFileSync(join(root, 'CHANGELOG.md'), GITHUB_FORMAT_MD);
  const { packages } = aggregateChangelogs(root, { version: '0.13.3', baseRef: null });
  assert.equal(packages.length, 1);
  assert.equal(packages[0].name, 'jlshaw-link');
  assert.equal(packages[0].entries.length, 2);
});

test('sectionsInRange takes (from, to], newest first', () => {
  assert.deepEqual(
    sectionsInRange(CHANGESETS_MD, null, '0.4.2').map(s => s.version),
    ['0.4.2', '0.4.1']
  );
  assert.deepEqual(sectionsInRange(CHANGESETS_MD, '0.4.1', '0.4.2').map(s => s.version), ['0.4.2']);
  assert.deepEqual(sectionsInRange(CHANGESETS_MD, '0.4.2', '9.9.9').map(s => s.version), []);
  // An empty root changelog has the section but no entries (the original bug).
  assert.deepEqual(sectionsInRange(EMPTY_ROOT_MD, '0.4.1', '0.4.2'), [{ version: '0.4.2', entries: [] }]);
});

const scaffoldRepo = ({ webChangelog, rootChangelog }) => {
  const root = mkdtempSync(join(tmpdir(), 'ra-test-'));
  mkdirSync(join(root, 'apps/web'), { recursive: true });
  writeFileSync(
    join(root, 'apps/web/package.json'),
    JSON.stringify({ name: '@dispatchr/web', version: '0.4.2' })
  );
  writeFileSync(join(root, 'apps/web/CHANGELOG.md'), webChangelog);
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ name: 'dispatchr', version: '0.4.2' })
  );
  writeFileSync(join(root, 'CHANGELOG.md'), rootChangelog);
  return root;
};

test('aggregateChangelogs collects per-package entries despite an empty root', () => {
  const root = scaffoldRepo({ webChangelog: CHANGESETS_MD, rootChangelog: EMPTY_ROOT_MD });
  const { packages } = aggregateChangelogs(root, { version: '0.4.2', baseRef: null });
  assert.equal(packages.length, 1);
  assert.equal(packages[0].name, '@dispatchr/web');
  assert.equal(packages[0].entries.length, 3); // no base: 0.4.2 and 0.4.1
});

test('aggregateChangelogs hard-fails when no changed package has a section for the release', () => {
  const root = scaffoldRepo({ webChangelog: '# none\n', rootChangelog: '# none\n' });
  assert.throws(() => aggregateChangelogs(root, { version: '0.4.2', baseRef: null }), /builder bug/);
});

test('waitForWebLive (version mode) resolves once prod serves the version', async () => {
  let calls = 0;
  const fetchImpl = async () => ({
    ok: true,
    json: async () =>
      ++calls < 3
        ? { version: '0.4.1', status: 'healthy' }
        : { version: '0.4.2', status: 'healthy' },
  });
  await waitForWebLive({
    version: '0.4.2',
    healthUrl: 'https://example.com/api/health',
    mode: 'version',
    fetchImpl,
    timeoutMs: 10_000,
    intervalMs: 1,
    sleep: () => Promise.resolve(),
  });
  assert.equal(calls, 3);
});

test('waitForWebLive (status mode) resolves on any 2xx without reading a body', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    return calls < 2 ? { ok: false, status: 503 } : { ok: true };
  };
  await waitForWebLive({
    version: '0.4.2',
    healthUrl: 'https://example.com/',
    mode: 'status',
    fetchImpl,
    timeoutMs: 10_000,
    intervalMs: 1,
    sleep: () => Promise.resolve(),
  });
  assert.equal(calls, 2);
});

test('waitForWebLive throws at the deadline instead of announcing a dead release', async () => {
  const fetchImpl = async () => ({
    ok: true,
    json: async () => ({ version: '0.4.1', status: 'healthy' }),
  });
  await assert.rejects(
    waitForWebLive({
      version: '0.4.2',
      healthUrl: 'https://example.com/api/health',
      mode: 'version',
      fetchImpl,
      timeoutMs: 0,
      intervalMs: 1,
      sleep: () => Promise.resolve(),
    }),
    /refusing to announce/
  );
});

test('waitForWebLive skip mode returns immediately without a URL', async () => {
  await waitForWebLive({ version: '0.4.2', mode: 'skip' });
});

test('waitForWebLive demands a URL for polling modes', async () => {
  await assert.rejects(
    waitForWebLive({ version: '0.4.2', mode: 'status' }),
    /healthUrl is required/
  );
});

test('buildSurfaceMatrix with no channels is the bare Web row', async () => {
  const surfaces = await buildSurfaceMatrix({
    version: '0.4.2',
    repo: 'o/r',
    ghToken: 't',
    fetchImpl: async () => {
      throw new Error('must not be called');
    },
  });
  assert.deepEqual(surfaces, [{ name: 'Web', status: 'live' }]);
});

test('buildSurfaceMatrix maps run conclusions and degrades per-channel', async () => {
  const channels = [
    { name: 'Desktop', workflow: 'release-desktop.yml', tagPrefix: 'app@' },
    { name: 'Android', workflow: 'release-android.yml', tagPrefix: 'mobile@' },
    { name: 'Extension', workflow: 'release-extension.yml', tagPrefix: 'ext@' },
  ];
  const fetchImpl = async url => {
    if (url.includes('release-desktop')) {
      return {
        ok: true,
        json: async () => ({
          workflow_runs: [{ head_branch: 'app@0.4.2', conclusion: 'success' }],
        }),
      };
    }
    if (url.includes('release-android')) {
      return {
        ok: true,
        json: async () => ({
          workflow_runs: [{ head_branch: 'mobile@0.4.2', conclusion: null }],
        }),
      };
    }
    throw new Error('boom');
  };
  const surfaces = await buildSurfaceMatrix({
    version: '0.4.2',
    repo: 'o/r',
    ghToken: 't',
    channels,
    fetchImpl,
  });
  assert.deepEqual(surfaces[0], { name: 'Web', status: 'live' });
  assert.equal(surfaces.find(s => s.name === 'Desktop').status, 'released');
  assert.equal(surfaces.find(s => s.name === 'Android').status, 'in progress');
  assert.equal(surfaces.find(s => s.name === 'Extension').status, 'unknown');
});

const GOOD_ARTIFACT = {
  title: 'Dispatchr 0.4.2',
  summary: 'Fixes.',
  highlights: ['x'],
  sections: { added: [], improved: [], fixed: [{ title: 'Feed stability' }] },
  audience: 'internal',
};

const EMPTY_ARTIFACT = { ...GOOD_ARTIFACT, sections: { added: [], improved: [], fixed: [] } };

test('validateArtifact accepts the contract, and empty sections as "nothing to announce"', () => {
  assert.deepEqual(validateArtifact(GOOD_ARTIFACT), []);
  assert.deepEqual(validateArtifact(EMPTY_ARTIFACT), []);
  assert.equal(isEmptyArtifact(EMPTY_ARTIFACT), true);
  assert.equal(isEmptyArtifact(GOOD_ARTIFACT), false);
});

test('editorial returns an empty draft as-is instead of retrying it into padding', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    return { ok: true, json: async () => ({ content: [{ text: JSON.stringify(EMPTY_ARTIFACT) }] }) };
  };
  const artifact = await editorial({ token: 'sk-ant-oat01-k', prompt: 'p', fetchImpl });
  assert.equal(calls, 1);
  assert.equal(isEmptyArtifact(artifact), true);
});

test('parseModelJson unwraps fenced output', () => {
  const parsed = parseModelJson('```json\n{"a":1}\n```');
  assert.deepEqual(parsed, { a: 1 });
});

test('editorial retries once with validation feedback, then succeeds', async () => {
  let calls = 0;
  const fetchImpl = async (_url, init) => {
    calls++;
    const body = JSON.parse(init.body);
    if (calls === 1) {
      return {
        ok: true,
        json: async () => ({ content: [{ text: '{"title":"broken"}' }] }),
      };
    }
    // The retry must carry the failure feedback back to the model.
    assert.match(JSON.stringify(body.messages), /failed validation/);
    return {
      ok: true,
      json: async () => ({ content: [{ text: JSON.stringify(GOOD_ARTIFACT) }] }),
    };
  };
  const artifact = await editorial({ token: 'sk-ant-oat01-k', prompt: 'p', fetchImpl });
  assert.equal(calls, 2);
  assert.equal(artifact.title, 'Dispatchr 0.4.2');
});

test('editorial authenticates with the federated token as a Bearer', async () => {
  const seen = [];
  const fetchImpl = async (_url, init) => {
    seen.push(init.headers);
    return { ok: true, json: async () => ({ content: [{ text: JSON.stringify(GOOD_ARTIFACT) }] }) };
  };
  await editorial({ token: 'sk-ant-oat01-abc', prompt: 'p', fetchImpl });
  assert.equal(seen[0].authorization, 'Bearer sk-ant-oat01-abc');
  assert.equal(seen[0]['x-api-key'], undefined);
});

test('editorial fails loudly when the retry is still invalid', async () => {
  const fetchImpl = async () => ({
    ok: true,
    json: async () => ({ content: [{ text: '{"title":"still broken"}' }] }),
  });
  await assert.rejects(editorial({ token: 'sk-ant-oat01-k', prompt: 'p', fetchImpl }), /after retry/);
});

test('buildPrompt pins the branded title and embeds every raw entry', () => {
  const prompt = buildPrompt({
    productName: 'Dispatchr',
    productDescription: 'a social dispatching platform',
    version: '0.4.2',
    packages: [{ name: '@dispatchr/web', version: '0.4.2', entries: ['Fix the thing'] }],
    surfaces: [{ name: 'Web', status: 'live' }],
    changelogUrl: 'https://example.com/changelog',
  });
  assert.match(prompt, /Dispatchr 0\.4\.2/);
  assert.match(prompt, /a social dispatching platform/);
  assert.match(prompt, /Fix the thing/);
  assert.match(prompt, /"changelogUrl": "https:\/\/example\.com\/changelog"/);
});

test('buildPrompt omits changelogUrl from the contract when none is configured', () => {
  const prompt = buildPrompt({
    productName: 'Dispatchr',
    productDescription: 'a social dispatching platform',
    version: '0.4.2',
    packages: [{ name: '@dispatchr/web', version: '0.4.2', entries: ['Fix the thing'] }],
    surfaces: [{ name: 'Web', status: 'live' }],
  });
  assert.ok(!prompt.includes('changelogUrl'));
});

// Capturly 2.11.0 did not announce: the model closed a string with a raw
// newline, JSON.parse threw out of draftArtifact, and the action died. The
// retry that exists for a structurally wrong artifact never ran, because it
// sits behind the parse. A re-run then succeeded on the first attempt, which
// is what makes this worth retrying rather than failing.
const UNTERMINATED = '{"title":"Capturly 2.11.0","body":"Fixed macOS stop/save\n';

test('editorial retries when the model returns unparseable JSON', async () => {
  let calls = 0;
  const fetchImpl = async (_url, init) => {
    calls++;
    if (calls === 1) {
      return { ok: true, json: async () => ({ content: [{ text: UNTERMINATED }] }) };
    }
    // Assert the FEEDBACK turn, not the whole array — the prompt itself says
    // "JSON", so matching the array proves nothing about what we sent back.
    const messages = JSON.parse(init.body).messages;
    assert.match(messages.at(-1).content, /not valid JSON/);
    return { ok: true, json: async () => ({ content: [{ text: JSON.stringify(GOOD_ARTIFACT) }] }) };
  };

  const artifact = await editorial({ token: 'sk-ant-oat01-k', prompt: 'p', fetchImpl });

  assert.equal(calls, 2);
  assert.equal(artifact.title, 'Dispatchr 0.4.2');
});

test('editorial reports the parse failure when the retry is also unparseable', async () => {
  const fetchImpl = async () => ({
    ok: true,
    json: async () => ({ content: [{ text: UNTERMINATED }] }),
  });

  // Naming the cause matters: the raw SyntaxError sent us looking for a
  // broken release rather than a flaky draft.
  await assert.rejects(
    editorial({ token: 'sk-ant-oat01-k', prompt: 'p', fetchImpl }),
    /after retry/
  );
});

// A response cut off at max_tokens produces the identical "Unterminated
// string" SyntaxError, so without this the two are indistinguishable and the
// retry burns an API call on a request that will truncate again.
test('editorial says so when the response was truncated at max_tokens', async () => {
  const fetchImpl = async () => ({
    ok: true,
    json: async () => ({ content: [{ text: UNTERMINATED }], stop_reason: 'max_tokens' }),
  });

  await assert.rejects(
    editorial({ token: 'sk-ant-oat01-k', prompt: 'p', fetchImpl }),
    /max_tokens/
  );
});

test('editorial retries a truncated draft with a fresh, shorter request', async () => {
  const requests = [];
  const fetchImpl = async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return requests.length === 1
      ? { ok: true, json: async () => ({ content: [{ text: UNTERMINATED }], stop_reason: 'max_tokens' }) }
      : { ok: true, json: async () => ({ content: [{ text: JSON.stringify(GOOD_ARTIFACT) }], stop_reason: 'end_turn' }) };
  };

  const artifact = await editorial({ token: 'sk-ant-oat01-k', prompt: 'p', fetchImpl });
  assert.deepEqual(artifact, GOOD_ARTIFACT);
  // The cut-off text is not replayed; the retry is a single user turn asking for less.
  assert.equal(requests[1].messages.length, 1);
  assert.match(requests[1].messages[0].content, /^p\n\n.*cut off/s);
});

// --- Announcement range: everything since the last SENT announcement --------

const git = (cwd, ...args) =>
  execFileSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args],
    { cwd, stdio: ['ignore', 'pipe', 'pipe'] }
  );

const changelog = (name, sections) =>
  `# ${name}\n\n` +
  sections
    .map(([v, entries]) => `## ${v}\n\n### Patch Changes\n\n${entries.map(e => `- abc1234: ${e}`).join('\n')}\n`)
    .join('\n');

// A workspace repo with one tagged commit per release. Each release maps a
// package dir to [version, changelog sections newest-first].
const tagRepo = (prefix, releases) => {
  const root = mkdtempSync(join(tmpdir(), 'ra-range-'));
  git(root, 'init', '-q');
  for (const [tag, pkgs] of releases) {
    for (const [dir, [name, version, sections]] of Object.entries(pkgs)) {
      mkdirSync(join(root, dir), { recursive: true });
      writeFileSync(join(root, dir, 'package.json'), JSON.stringify({ name, version }));
      writeFileSync(join(root, dir, 'CHANGELOG.md'), changelog(name, sections));
    }
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', tag);
    git(root, 'tag', `${prefix}${tag}`);
  }
  return root;
};

// dispatchr's shape: @dispatchr/db is an independent package that released
// 0.2.0 once and never moved; web releases every time.
const DB_SECTIONS = [['0.2.0', ['Add the audit-log table.']]];
const webAt = (version, sections) => ['@dispatchr/web', version, sections];
const WEB = [
  ['0.4.18', ['Fix push notifications on iOS.']],
  ['0.4.17', ['Add saved searches.']],
  ['0.4.16', ['Faster timeline paging.']],
  ['0.4.15', ['Fix login redirect loop.']],
];
const dispatchrRepo = () =>
  tagRepo('dispatchr-social@', [
    ['0.4.15', { 'apps/web': webAt('0.4.15', WEB.slice(3)), 'packages/db': ['@dispatchr/db', '0.2.0', DB_SECTIONS] }],
    ['0.4.16', { 'apps/web': webAt('0.4.16', WEB.slice(2)) }],
    ['0.4.17', { 'apps/web': webAt('0.4.17', WEB.slice(1)) }],
    ['0.4.18', { 'apps/web': webAt('0.4.18', WEB) }],
  ]);

test('an unchanged independent package is not re-announced', () => {
  const root = dispatchrRepo();
  const { packages, changed } = aggregateChangelogs(root, {
    version: '0.4.18',
    baseRef: 'dispatchr-social@0.4.17',
  });
  assert.deepEqual(packages.map(p => p.name), ['@dispatchr/web']);
  assert.ok(!packages.flatMap(p => p.entries).some(e => /audit-log/.test(e)));
  assert.deepEqual(changed.map(c => c.name), ['@dispatchr/web']);
});

test('a multi-version range carries every section after the base, and none at or before it', () => {
  const root = dispatchrRepo();
  const { packages } = aggregateChangelogs(root, {
    version: '0.4.18',
    baseRef: 'dispatchr-social@0.4.15',
  });
  assert.equal(packages.length, 1);
  assert.equal(packages[0].from, '0.4.15');
  assert.deepEqual(packages[0].entries, [
    'Fix push notifications on iOS.',
    'Add saved searches.',
    'Faster timeline paging.',
  ]);
});

// The coreyalan API as the builder sees it: /api/v1/me names the release
// key's tenant, the public feed returns its newest SENT announcement.
const coreyalanApi = ({ me, feed }) => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    const { pathname } = new URL(url);
    const handler = pathname === '/api/v1/me' ? me : feed;
    if (typeof handler === 'function') return handler();
    return { ok: true, json: async () => handler };
  };
  return { calls, fetchImpl };
};
const sentFeed = (source, version) => ({ source, announcements: version ? [{ version }] : [] });

// gatherbee: 0.8.0 was sent, 0.8.1 never was, 0.8.2 is promoted now.
const GB = [
  ['0.8.2', ['Fix sync.']],
  ['0.8.1', ['Add swarm alerts.']],
  ['0.8.0', ['Add hive maps.']],
];
const gbAt = (version, sections) => ['gatherbee', version, sections];

test('a version whose announcement was never sent rolls into the next one', async () => {
  const root = tagRepo('gatherbee@', [
    ['0.8.0', { '.': gbAt('0.8.0', GB.slice(2)) }],
    ['0.8.1', { '.': gbAt('0.8.1', GB.slice(1)) }],
    ['0.8.2', { '.': gbAt('0.8.2', GB) }],
  ]);
  const { calls, fetchImpl } = coreyalanApi({
    me: { data: { source: 'gatherbee' } },
    feed: sentFeed('gatherbee', '0.8.0'),
  });
  const lastSent = await fetchLastSentVersion({ apiUrl: 'https://x', apiKey: 'sk_live_k', fetchImpl });
  const range = resolveRange({ target: '0.8.2', lastSent, versions: tagVersions(root, 'gatherbee@') });
  // The tenant comes from the release key, and the CDN-cached feed is busted.
  assert.equal(calls[0].init.headers['x-api-key'], 'sk_live_k');
  const feedUrl = new URL(calls[1].url);
  assert.equal(feedUrl.searchParams.get('source'), 'gatherbee');
  assert.ok(feedUrl.searchParams.has('_'));
  assert.equal(range.fallback, false);
  assert.equal(range.base, '0.8.0');
  assert.deepEqual(range.versions, ['0.8.1', '0.8.2']);
  const { packages } = aggregateChangelogs(root, { version: '0.8.2', baseRef: `gatherbee@${range.base}` });
  assert.deepEqual(packages[0].entries, ['Fix sync.', 'Add swarm alerts.']);
});

const DEP_LINES = [
  'Dependency update: chore(deps): update dependency next to v15.5.28 [security] ([#102](https://x/102)).',
  'Dependency updates folded from Renovate [#530](https://x/530): next-intl 4.15.1.',
  'fix(deps): update non-major dependencies',
];

test('a dependency-only release leaves nothing to announce, without failing', () => {
  const LAUNCH = ['0.1.0', ['Launch the site.']];
  const root = tagRepo('v', [
    ['0.1.0', { '.': ['blue-sky', '0.1.0', [LAUNCH]] }],
    ['0.1.1', { '.': ['blue-sky', '0.1.1', [['0.1.1', DEP_LINES], LAUNCH]] }],
  ]);
  const { packages, changed } = aggregateChangelogs(root, { version: '0.1.1', baseRef: 'v0.1.0' });
  assert.deepEqual(changed.map(c => c.name), ['blue-sky']);
  assert.deepEqual(packages, []);
});

test('a /me or feed failure falls back to the previous release tag and says why', async () => {
  const versions = ['0.15.0', '0.16.0', '0.16.1', '0.16.2'];
  const rangeFor = async api => {
    const lastSent = await fetchLastSentVersion({ apiUrl: 'https://x', apiKey: 'k', fetchImpl: api.fetchImpl });
    return resolveRange({ target: '0.16.2', lastSent, versions });
  };
  const refused = () => {
    throw new Error('ECONNREFUSED');
  };
  const me = { data: { source: 'coreyalan' } };

  const feed = sentFeed('coreyalan', '0.16.0');
  const meDown = await rangeFor(coreyalanApi({ me: () => ({ ok: false, status: 401 }), feed }));
  assert.equal(meDown.fallback, true);
  assert.equal(meDown.base, '0.16.1');
  assert.deepEqual(meDown.versions, ['0.16.2']);
  assert.match(meDown.basis, /previous release tag.*\/api\/v1\/me.*HTTP 401/);

  const meRefused = await rangeFor(coreyalanApi({ me: refused, feed }));
  assert.match(meRefused.basis, /\/api\/v1\/me.*ECONNREFUSED/);

  const noSource = await rangeFor(coreyalanApi({ me: { data: {} }, feed }));
  assert.equal(noSource.fallback, true);
  assert.match(noSource.basis, /no tenant source/);

  const feedDown = await rangeFor(coreyalanApi({ me, feed: refused }));
  assert.equal(feedDown.fallback, true);
  assert.match(feedDown.basis, /feed unreachable.*ECONNREFUSED/);

  const feedErroring = await rangeFor(coreyalanApi({ me, feed: () => ({ ok: false, status: 503 }) }));
  assert.match(feedErroring.basis, /HTTP 503/);
});

test('an empty feed or a sent version with no tag also falls back to the previous tag', () => {
  const versions = ['0.1.0', '0.1.1'];
  const empty = resolveRange({ target: '0.1.1', lastSent: { version: null, note: 'none sent' }, versions });
  assert.equal(empty.base, '0.1.0');
  assert.equal(empty.fallback, true);
  const untagged = resolveRange({ target: '0.1.1', lastSent: { version: '0.0.9', note: 'sent' }, versions });
  assert.equal(untagged.base, '0.1.0');
  assert.equal(untagged.fallback, true);
  assert.match(untagged.basis, /0\.0\.9 has no release tag/);
  const first = resolveRange({ target: '0.1.0', lastSent: { version: null, note: 'none' }, versions });
  assert.equal(first.base, null);
  assert.deepEqual(first.versions, ['0.1.0']);
});

test('a release at or below the last sent announcement is skipped, not re-announced', () => {
  const versions = ['0.4.17', '0.4.18'];
  assert.match(
    resolveRange({ target: '0.4.18', lastSent: { version: '0.4.18', note: 'sent' }, versions }).skip,
    /already covered/
  );
  assert.ok('skip' in resolveRange({ target: '0.4.17', lastSent: { version: '0.4.18', note: 'sent' }, versions }));
});

test('tagVersions orders releases numerically, not lexically', () => {
  const root = tagRepo('x@', [
    ['0.9.0', { '.': ['x', '0.9.0', [['0.9.0', ['a']]]] }],
    ['0.10.0', { '.': ['x', '0.10.0', [['0.10.0', ['b']]]] }],
  ]);
  assert.deepEqual(tagVersions(root, 'x@'), ['0.9.0', '0.10.0']);
});
