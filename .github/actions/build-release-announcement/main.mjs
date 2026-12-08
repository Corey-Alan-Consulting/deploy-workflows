#!/usr/bin/env node
// Release-announcement builder entrypoint (multi-brand). Run from a checkout
// of the release tag with env:
//   VERSION                     released app version (e.g. 0.4.2)
//   TAG_PREFIX                  app release tag prefix (e.g. gatherbee@)
//   ANNOUNCE_SOURCE             optional tenant source key; the public feed's
//                               last SENT version for it is the range base
//   PRODUCT_NAME                brand name for the title/prompt (e.g. Dispatchr)
//   PRODUCT_DESCRIPTION         one clause for the prompt (e.g. "a social
//                               dispatching platform")
//   HEALTH_URL                  prod endpoint to verify before announcing
//   HEALTH_MODE                 version | status | skip (see matrix.mjs)
//   CHANGELOG_URL               optional public changelog link for the email
//   CHANNELS_JSON               optional JSON array of extra release channels
//                               [{name, workflow, tagPrefix}]
//   GITHUB_REPOSITORY           owner/repo (provided by Actions)
//   GITHUB_TOKEN                for channel-run lookups
//   ANTHROPIC_OAUTH_TOKEN       editorial pass — short-lived federated token
//   COREYALAN_API_URL           e.g. https://coreyalan.com
//   COREYALAN_RELEASE_API_KEY   sk_live_* with release-announcements scopes;
//                               its source binding selects the tenant
//   GITHUB_OUTPUT / GITHUB_STEP_SUMMARY  standard Actions files
//
// Exit codes are load-bearing: any failure must fail the workflow loudly —
// a silently skipped announcement is how the old system rotted. A deliberate
// skip (nothing reader-facing, or already announced) exits 0 with no
// announcement_id output and says why in the step summary.

import { appendFileSync } from 'node:fs';
import { aggregateChangelogs } from './aggregate.mjs';
import { waitForWebLive, buildSurfaceMatrix } from './matrix.mjs';
import { buildPrompt, editorial, isEmptyArtifact } from './editorial.mjs';
import { fetchLastSentVersion, tagVersions, resolveRange, describeRange } from './range.mjs';

const env = name => {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env: ${name}`);
  return v;
};

const anthropicAuth = () => ({ token: env('ANTHROPIC_OAUTH_TOKEN') });

const version = env('VERSION');
const productName = env('PRODUCT_NAME');
const productDescription = env('PRODUCT_DESCRIPTION');
const repo = env('GITHUB_REPOSITORY');
const apiUrl = env('COREYALAN_API_URL').replace(/\/$/, '');
const releaseKey = env('COREYALAN_RELEASE_API_KEY');
const changelogUrl = process.env.CHANGELOG_URL || undefined;
const channels = process.env.CHANNELS_JSON ? JSON.parse(process.env.CHANNELS_JSON) : [];

const tagPrefix = env('TAG_PREFIX');
const source = process.env.ANNOUNCE_SOURCE || '';

const output = line => process.env.GITHUB_OUTPUT && appendFileSync(process.env.GITHUB_OUTPUT, `${line}\n`);
const summarize = md => process.env.GITHUB_STEP_SUMMARY && appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);

let rangeText = '';
const skip = reason => {
  console.log(`Skipping announcement for ${version}: ${reason}`);
  output(`skip_reason=${reason.replace(/\n/g, ' ')}`);
  summarize(
    `## Release announcement — ${productName} ${version}\n\nSkipped: ${reason}\n` +
      (rangeText ? `\nRange: ${rangeText}\n` : '')
  );
  process.exit(0);
};

console.log(`Building release announcement for ${productName} ${version}`);

const lastSent = await fetchLastSentVersion({ apiUrl, source });
if (lastSent.version === null) {
  console.log(`::warning::Range base falls back to the previous release tag: ${lastSent.note}`);
}
const range = resolveRange({ target: version, lastSent, versions: tagVersions(process.cwd(), tagPrefix) });
if ('skip' in range) skip(range.skip);

const { packages, changed } = aggregateChangelogs(process.cwd(), {
  version,
  baseRef: range.base === null ? null : `${tagPrefix}${range.base}`,
});
rangeText = describeRange(range, changed);
console.log(`Range: ${rangeText}`);
console.log(
  `Aggregated ${packages.reduce((n, p) => n + p.entries.length, 0)} entries from ${packages.length} packages.`
);
if (packages.length === 0) skip('no reader-facing changelog entries in the range (only dependency updates and bookkeeping)');

const healthMode = process.env.HEALTH_MODE || 'version';
if (healthMode !== 'skip') {
  console.log(`Waiting for prod (${healthMode} gate)…`);
  await waitForWebLive({ version, healthUrl: env('HEALTH_URL'), mode: healthMode });
  console.log('Prod is live.');
}

const surfaces = await buildSurfaceMatrix({
  version,
  repo,
  ghToken: env('GITHUB_TOKEN'),
  channels,
});

const promptArgs = {
  productName,
  productDescription,
  version,
  releases: range.versions,
  packages,
  surfaces,
  changelogUrl,
};
const draft = async prompt => {
  const artifact = await editorial({ ...anthropicAuth(), prompt });
  if (isEmptyArtifact(artifact)) skip('the editor found nothing reader-facing in the range');
  return artifact;
};
const artifact = await draft(buildPrompt(promptArgs));

// Rollup: supersede the unsent drafts of every other release in the range.
// The server only touches DRAFT rows and caps the list at 10.
const supersedes = range.versions.filter(v => v !== version).slice(-10);

// Idempotency scope: replays of THIS workflow run reuse the key, while a
// regeneration (new run, same version) gets a fresh one — the editorial
// pass is non-deterministic, so a version-only key 409s IDEMPOTENCY_CONFLICT
// on every re-draft. Cross-run dedup is the (source, version) upsert itself.
const runScope = process.env.GITHUB_RUN_ID
  ? `-${process.env.GITHUB_RUN_ID}.${process.env.GITHUB_RUN_ATTEMPT ?? 1}`
  : '';

const upsert = async (content, idempotencySuffix = '') => {
  const res = await fetch(`${apiUrl}/api/v1/release-announcements`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': releaseKey,
      'idempotency-key': `release-announce-${version}${runScope}${idempotencySuffix}`,
    },
    body: JSON.stringify({ version, content, surfaces, supersedes }),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

// coreyalan's v1 API nests validation errors under `error.details.errors`;
// the top-level `details` path is kept for any server that returns it flat.
const validationErrors = (body) => body?.error?.details?.errors ?? body?.details?.errors;

let result = await upsert(artifact);
if (result.status === 400 && validationErrors(result.body)) {
  // Server-side schema is the hard gate; give the model its errors once.
  console.warn('Server rejected artifact, retrying editorial with feedback…');
  const retried = await draft(
    buildPrompt(promptArgs) +
      `\n\nA previous attempt failed server validation with:\n${JSON.stringify(validationErrors(result.body))}`
  );
  result = await upsert(retried, '-retry');
}

// A late duplicate dispatch, or a re-run after the send: nothing went wrong.
if (result.status === 409 && result.body?.error?.code === 'ALREADY_SENT') {
  skip(`the announcement for ${version} was already sent`);
}

if (result.status !== 200) {
  throw new Error(
    `Draft upsert failed: HTTP ${result.status} ${JSON.stringify(result.body).slice(0, 500)}`
  );
}

const { summary, superseded } = result.body.data;
console.log(`Draft ${summary.id} created (superseded: ${superseded.join(', ') || 'none'}).`);

output(`announcement_id=${summary.id}`);
output(`announcement_version=${summary.version}`);
output(`release_range=${rangeText}`);
summarize(
  `## Release announcement draft — ${productName} ${summary.version}\n\n` +
    `Announcement \`${summary.id}\` (supersedes: ${superseded.join(', ') || 'none'})\n\n` +
    `Range: ${rangeText}\n\n` +
    `**${artifact.title}** — ${artifact.summary}\n\n` +
    surfaces.map(s => `- ${s.name}: ${s.status}`).join('\n') +
    '\n\nApprove the send in Port (Announce Release run).\n'
);
