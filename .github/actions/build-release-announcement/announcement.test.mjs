// node:test suite for the reusable release-announcement builder. Run with:
//   node --test .github/actions/build-release-announcement/announcement.test.mjs
// Dependency-free like the scripts themselves — no vitest/jest harness.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { splitSections, extractEntries, sectionsInRange, compareVersions } from './changelog.mjs';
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

test('a base ref that does not resolve throws instead of treating every package as new', () => {
  const root = dispatchrRepo();
  assert.throws(
    () => aggregateChangelogs(root, { version: '0.4.18', baseRef: 'dispatchr-social@0.4.99' }),
    /does not resolve/
  );
});

test('a package added after the base counts as new with all its sections; others are unaffected', () => {
  const root = tagRepo('v', [
    ['0.1.0', { 'apps/web': ['web', '0.1.0', [['0.1.0', ['Launch.']]]] }],
    [
      '0.2.0',
      {
        'apps/web': ['web', '0.2.0', [['0.2.0', ['Add search.']], ['0.1.0', ['Launch.']]]],
        'packages/maps': ['maps', '1.1.0', [['1.1.0', ['Add tiles.']], ['1.0.0', ['Add maps.']]]],
      },
    ],
  ]);
  const { packages } = aggregateChangelogs(root, { version: '0.2.0', baseRef: 'v0.1.0' });
  assert.deepEqual(packages, [
    { name: 'web', from: '0.1.0', version: '0.2.0', entries: ['Add search.'] },
    { name: 'maps', from: null, version: '1.1.0', entries: ['Add tiles.', 'Add maps.'] },
  ]);
});

test('a repo whose only package has no CHANGELOG.md throws: nothing moved is a builder bug', () => {
  const root = mkdtempSync(join(tmpdir(), 'ra-nocl-'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'x', version: '0.1.0' }));
  assert.throws(() => aggregateChangelogs(root, { version: '0.1.0', baseRef: null }), /builder bug/);
});

test('a root without a changelog does not stop apps/web from aggregating', () => {
  const root = mkdtempSync(join(tmpdir(), 'ra-rootless-'));
  mkdirSync(join(root, 'apps/web'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'mono', version: '0.4.2' }));
  writeFileSync(join(root, 'apps/web/package.json'), JSON.stringify({ name: '@dispatchr/web', version: '0.4.2' }));
  writeFileSync(join(root, 'apps/web/CHANGELOG.md'), CHANGESETS_MD);
  const { packages } = aggregateChangelogs(root, { version: '0.4.2', baseRef: null });
  assert.deepEqual(packages.map(p => p.name), ['@dispatchr/web']);
});

test('a moved package at another version cannot stand in for the release section', () => {
  const root = mkdtempSync(join(tmpdir(), 'ra-norel-'));
  mkdirSync(join(root, 'packages/ui'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'app', version: '0.5.0' }));
  writeFileSync(join(root, 'CHANGELOG.md'), changelog('app', [['0.4.0', ['Old.']]]));
  writeFileSync(join(root, 'packages/ui/package.json'), JSON.stringify({ name: 'ui', version: '2.0.0' }));
  writeFileSync(join(root, 'packages/ui/CHANGELOG.md'), changelog('ui', [['2.0.0', ['New button.']]]));
  assert.throws(() => aggregateChangelogs(root, { version: '0.5.0', baseRef: null }), /builder bug/);
});

// The coreyalan API as the builder sees it: /api/v1/me names the release
// key's tenant, the public feed returns its SENT announcements by sentAt.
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
const sentFeed = (source, ...versions) => ({ source, announcements: versions.map(version => ({ version })) });
const lastSentFrom = api => fetchLastSentVersion({ apiUrl: 'https://x', apiKey: 'sk_live_k', fetchImpl: api.fetchImpl });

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
  const api = coreyalanApi({ me: { data: { source: 'gatherbee' } }, feed: sentFeed('gatherbee', '0.8.0') });
  const lastSent = await lastSentFrom(api);
  const range = resolveRange({ target: '0.8.2', lastSent, versions: tagVersions(root, 'gatherbee@') });
  // The tenant comes from the release key, and the CDN-cached feed is busted.
  assert.equal(api.calls[0].init.headers['x-api-key'], 'sk_live_k');
  const feedUrl = new URL(api.calls[1].url);
  assert.equal(feedUrl.searchParams.get('source'), 'gatherbee');
  assert.equal(feedUrl.searchParams.get('limit'), '50');
  assert.ok(feedUrl.searchParams.has('_'));
  assert.equal(range.base, '0.8.0');
  assert.equal(range.baseTag, '0.8.0');
  assert.deepEqual(range.versions, ['0.8.1', '0.8.2']);
  const { packages } = aggregateChangelogs(root, { version: '0.8.2', baseRef: `gatherbee@${range.baseTag}` });
  assert.deepEqual(packages[0].entries, ['Fix sync.', 'Add swarm alerts.']);
});

test('the highest sent version is the base, not the most recently sent one', async () => {
  // A late send of an older draft lands first in a sentAt-ordered feed.
  const api = coreyalanApi({ me: { data: { source: 'capturly' } }, feed: sentFeed('capturly', '2.9.0', '2.11.0', '2.10.0') });
  assert.equal((await lastSentFrom(api)).version, '2.11.0');
  const range = resolveRange({
    target: '2.12.0',
    lastSent: await lastSentFrom(api),
    versions: ['2.9.0', '2.10.0', '2.11.0', '2.12.0'],
  });
  assert.deepEqual(range.versions, ['2.12.0']);
});

test('a /me or feed failure throws instead of guessing a base', async () => {
  const refused = () => {
    throw new Error('ECONNREFUSED');
  };
  const badJson = () => ({ ok: true, json: async () => JSON.parse('<html>') });
  const me = { data: { source: 'coreyalan' } };
  const feed = sentFeed('coreyalan', '0.16.0');
  const cases = [
    [{ me: () => ({ ok: false, status: 401 }), feed }, /\/api\/v1\/me.*HTTP 401/],
    [{ me: refused, feed }, /\/api\/v1\/me.*ECONNREFUSED/],
    [{ me: badJson, feed }, /\/api\/v1\/me.*invalid JSON/],
    [{ me: { data: {} }, feed }, /no tenant source/],
    [{ me, feed: () => ({ ok: false, status: 503 }) }, /feed.*HTTP 503/],
    [{ me, feed: refused }, /feed.*ECONNREFUSED/],
    [{ me, feed: badJson }, /feed.*invalid JSON/],
    [{ me, feed: { source: 'coreyalan' } }, /no announcements list/],
    [{ me, feed: { announcements: [{ version: 'latest' }] } }, /non-semver/],
  ];
  for (const [api, message] of cases) {
    await assert.rejects(lastSentFrom(coreyalanApi(api)), message);
  }
});

test('an empty sent list is the first announcement: the base is the previous tag', async () => {
  const lastSent = await lastSentFrom(coreyalanApi({ me: { data: { source: 'blue-sky' } }, feed: sentFeed('blue-sky') }));
  assert.deepEqual(lastSent, { version: null, source: 'blue-sky' });
  const range = resolveRange({ target: '0.1.1', lastSent, versions: ['0.1.0', '0.1.1'] });
  assert.equal(range.base, '0.1.0');
  assert.equal(range.baseTag, '0.1.0');
  assert.deepEqual(range.versions, ['0.1.1']);
  assert.match(range.basis, /first announcement for blue-sky, previous release tag/);
  const first = resolveRange({ target: '0.1.0', lastSent, versions: ['0.1.0', '0.1.1'] });
  assert.equal(first.base, null);
  assert.deepEqual(first.versions, ['0.1.0']);
});

test('a last send with no tag bounds the span by its number and diffs from the tag below it', () => {
  const lastSent = { version: '0.4.16', source: 'dispatchr' };
  const range = resolveRange({ target: '0.4.18', lastSent, versions: ['0.4.15', '0.4.17', '0.4.18'] });
  assert.equal(range.base, '0.4.16');
  assert.equal(range.baseTag, '0.4.15');
  assert.deepEqual(range.versions, ['0.4.17', '0.4.18']);
  assert.match(range.basis, /0\.4\.16 is untagged, diffed from tag 0\.4\.15/);

  // The app package's sections at or below the send stay out.
  const root = dispatchrRepo();
  const { packages } = aggregateChangelogs(root, {
    version: '0.4.18',
    baseRef: `dispatchr-social@${range.baseTag}`,
    since: range.base,
  });
  assert.deepEqual(packages[0].entries, ['Fix push notifications on iOS.', 'Add saved searches.']);

  assert.throws(
    () => resolveRange({ target: '0.4.18', lastSent: { version: '0.4.10', source: 'd' }, versions: ['0.4.15', '0.4.18'] }),
    /no release tag at or below/
  );
});

test('a target missing from the tags, or no tags at all, throws', () => {
  const lastSent = { version: null, source: 'x' };
  assert.throws(() => resolveRange({ target: '0.2.0', lastSent, versions: [] }), /not among the 0 release tags/);
  assert.throws(() => resolveRange({ target: '0.2.0', lastSent, versions: ['0.1.0'] }), /tag_prefix mismatch/);
});

test('a release at or below the last sent announcement is skipped, not re-announced', () => {
  const versions = ['0.4.17', '0.4.18'];
  const lastSent = { version: '0.4.18', source: 'dispatchr' };
  assert.match(resolveRange({ target: '0.4.18', lastSent, versions }).skip, /already covered/);
  assert.ok('skip' in resolveRange({ target: '0.4.17', lastSent, versions }));
});

test('tagVersions orders releases numerically, not lexically', () => {
  const root = tagRepo('x@', [
    ['0.9.0', { '.': ['x', '0.9.0', [['0.9.0', ['a']]]] }],
    ['0.10.0', { '.': ['x', '0.10.0', [['0.10.0', ['b']]]] }],
  ]);
  assert.deepEqual(tagVersions(root, 'x@'), ['0.9.0', '0.10.0']);
});

test('tagVersions reads only its own prefix', () => {
  const root = mkdtempSync(join(tmpdir(), 'ra-tags-'));
  git(root, 'init', '-q');
  git(root, 'commit', '-q', '--allow-empty', '-m', 'init');
  for (const tag of ['v0.1.0', 'v0.2.0', 'vendor-1.0.0', 'gatherbee@0.3.0', 'gatherbee-mobile@9.9.9']) {
    git(root, 'tag', tag);
  }
  assert.deepEqual(tagVersions(root, 'v'), ['0.1.0', '0.2.0']);
  assert.deepEqual(tagVersions(root, 'gatherbee@'), ['0.3.0']);
});

test('compareVersions orders prerelease identifiers numerically and ignores build metadata', () => {
  assert.ok(compareVersions('1.0.0-rc.9', '1.0.0-rc.10') < 0);
  assert.ok(compareVersions('1.0.0-rc.10', '1.0.0') < 0);
  assert.ok(compareVersions('1.0.0-alpha', '1.0.0-alpha.1') < 0);
  assert.ok(compareVersions('1.0.0-1', '1.0.0-alpha') < 0);
  assert.equal(compareVersions('1.0.0+b', '1.0.0'), 0);
  assert.equal(compareVersions('1.0.0-rc.1+b', '1.0.0-rc.1'), 0);
});

test('dependency chores are dropped; fix(deps) is left for the editor to judge', () => {
  const LAUNCH = ['0.1.0', ['Launch the site.']];
  const CHORES = [
    'Dependency update: chore(deps): update dependency next to v15.5.28 [security] ([#102](https://x/102)).',
    'Dependency updates folded from Renovate [#530](https://x/530): next-intl 4.15.1.',
    'chore(deps): update actions/checkout digest',
    'build(deps-dev): bump vitest',
  ];
  const FIX = 'fix(deps): update dependency next to v15.5.29 [security]';
  const releaseWith = entries =>
    tagRepo('v', [
      ['0.1.0', { '.': ['blue-sky', '0.1.0', [LAUNCH]] }],
      ['0.1.1', { '.': ['blue-sky', '0.1.1', [['0.1.1', entries], LAUNCH]] }],
    ]);
  const chores = aggregateChangelogs(releaseWith(CHORES), { version: '0.1.1', baseRef: 'v0.1.0' });
  assert.deepEqual(chores.changed.map(c => c.name), ['blue-sky']);
  assert.deepEqual(chores.packages, []);
  const fix = aggregateChangelogs(releaseWith([...CHORES, FIX]), { version: '0.1.1', baseRef: 'v0.1.0' });
  assert.deepEqual(fix.packages[0].entries, [FIX]);
});

// --- main.mjs output contract ------------------------------------------------

const MAIN = join(dirname(fileURLToPath(import.meta.url)), 'main.mjs');

const runMain = async ({ cwd, me, feed }) => {
  const server = createServer((req, res) => {
    const body = req.url.startsWith('/api/v1/me') ? me : feed;
    res.writeHead(body.status ?? 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body.json ?? body));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const tmp = mkdtempSync(join(tmpdir(), 'ra-main-'));
  const files = { GITHUB_OUTPUT: join(tmp, 'output'), GITHUB_STEP_SUMMARY: join(tmp, 'summary') };
  for (const f of Object.values(files)) writeFileSync(f, '');
  try {
    const child = spawn(process.execPath, [MAIN], {
      cwd,
      env: {
        PATH: process.env.PATH,
        VERSION: '0.8.2',
        TAG_PREFIX: 'gatherbee@',
        PRODUCT_NAME: 'GatherBee',
        PRODUCT_DESCRIPTION: 'a beekeeping app',
        GITHUB_REPOSITORY: 'o/r',
        COREYALAN_API_URL: `http://127.0.0.1:${server.address().port}`,
        COREYALAN_RELEASE_API_KEY: 'sk_live_k',
        HEALTH_MODE: 'skip',
        ...files,
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => (stdout += d));
    child.stderr.on('data', d => (stderr += d));
    const code = await new Promise(resolve => child.on('close', resolve));
    return { code, stdout, stderr, output: readFileSync(files.GITHUB_OUTPUT, 'utf8') };
  } finally {
    server.close();
  }
};

const gatherbeeRepo = () =>
  tagRepo('gatherbee@', [
    ['0.8.1', { '.': gbAt('0.8.1', GB.slice(1)) }],
    ['0.8.2', { '.': gbAt('0.8.2', GB) }],
  ]);

test('main.mjs exits 0 with a skip_reason and no draft when the release was already sent', async () => {
  const run = await runMain({
    cwd: gatherbeeRepo(),
    me: { data: { source: 'gatherbee' } },
    feed: sentFeed('gatherbee', '0.8.2'),
  });
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.output, /^skip_reason=0\.8\.2 is already covered/m);
  assert.doesNotMatch(run.output, /announcement_id=/);
  assert.match(run.stdout, /::notice::Skipping announcement for 0\.8\.2/);
});

test('main.mjs fails loudly with no outputs when the feed is down', async () => {
  const run = await runMain({
    cwd: gatherbeeRepo(),
    me: { data: { source: 'gatherbee' } },
    feed: { status: 503, json: { error: 'down' } },
  });
  assert.notEqual(run.code, 0);
  assert.match(run.stderr, /announcement feed \(gatherbee\) returned HTTP 503/);
  assert.equal(run.output, '');
});
