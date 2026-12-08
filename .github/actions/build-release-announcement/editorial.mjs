// AI editorial pass: raw per-package changelog entries → the structured
// announcement artifact the coreyalan platform validates and renders.
// Dependency-free (plain fetch against the Anthropic Messages API); the
// hard schema gate lives server-side in the upsert endpoint — on a 400 the
// caller feeds the validation errors back for one retry.

const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const MODEL = 'claude-sonnet-5';
// 4096 truncated coreyalan 0.16.1 (a three-batch security release) mid-JSON on both attempts.
const MAX_TOKENS = 16000;
const SHORTER =
  '\n\nYour previous draft was too long and was cut off. Merge related entries into one, give each entry a title only unless a body adds something, and keep the whole artifact compact.';

export function buildPrompt({
  productName,
  productDescription,
  version,
  releases = [version],
  packages,
  surfaces,
  changelogUrl,
}) {
  const raw = packages
    .map(p => `${p.name}@${p.version}:\n${p.entries.map(e => `- ${e}`).join('\n')}`)
    .join('\n\n');
  const surfaceText = surfaces.map(s => `- ${s.name}: ${s.status}`).join('\n');
  const changelogField = changelogUrl
    ? `\n  "changelogUrl": ${JSON.stringify(changelogUrl)},`
    : '';
  return `You are the release-notes editor for ${productName}, ${productDescription}.
Turn the raw changelog entries below into a release announcement artifact.
It covers every release since the last announcement: ${releases.join(', ')}.

Rules:
- Classify every reader-relevant entry as added (new capability), improved, or fixed.
- DROP internal-only noise entirely: CI/workflow changes, dependency bumps, refactors, test-only changes, release chores.
- If nothing reader-relevant remains, return all three sections as empty arrays. Never pad them with internal items; an empty artifact means no announcement is sent.
- Rewrite each entry benefit-first and plain-language; keep technical precision, drop commit jargon and package names.
- Merge duplicates that describe the same change from different packages.
- "highlights" = the 1-5 most user-visible items, one line each.
- "summary" = 1-3 sentences a subscriber actually wants to read.
- Keep it compact: group related entries into one, and give a "body" of at most one sentence only when the title needs it.
- title must be exactly "${productName} ${version}".
- audience is "internal".

Respond with ONLY a JSON object (no markdown fence, no commentary) of this exact shape:
{
  "title": string,
  "summary": string,
  "highlights": string[],
  "sections": {
    "added":    [{"title": string, "body"?: string}],
    "improved": [{"title": string, "body"?: string}],
    "fixed":    [{"title": string, "body"?: string}]
  },${changelogField}
  "audience": "internal"
}

Shipped surfaces (context only — do not include in sections):
${surfaceText}

Raw changelog entries:
${raw}`;
}

const SECTION_KEYS = ['added', 'improved', 'fixed'];

/** Structural pre-flight so obviously-broken output never leaves the runner. */
export function validateArtifact(artifact) {
  const errors = [];
  if (typeof artifact !== 'object' || artifact === null) return ['not an object'];
  if (typeof artifact.title !== 'string' || artifact.title.length === 0)
    errors.push('title missing');
  if (typeof artifact.summary !== 'string' || artifact.summary.length === 0)
    errors.push('summary missing');
  const sections = artifact.sections;
  if (typeof sections !== 'object' || sections === null) {
    errors.push('sections missing');
  } else {
    for (const key of SECTION_KEYS) {
      const list = sections[key];
      if (!Array.isArray(list)) {
        errors.push(`sections.${key} not an array`);
        continue;
      }
      for (const entry of list) {
        if (typeof entry?.title !== 'string' || entry.title.length === 0) {
          errors.push(`sections.${key} entry without title`);
        }
      }
    }
  }
  return errors;
}

/** The editor found nothing reader-facing: skip, never send. Empty sections
 *  are not a validation error, because retrying them pressured the model into
 *  padding the release with internal items. */
export const isEmptyArtifact = artifact =>
  SECTION_KEYS.every(key => artifact.sections[key].length === 0);

export function parseModelJson(text) {
  // Models occasionally fence the JSON despite instructions; unwrap it.
  const unfenced = text.replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
  return JSON.parse(unfenced);
}

export async function draftArtifact({
  token,
  prompt,
  feedback = null,
  fetchImpl = fetch,
}) {
  const messages = [{ role: 'user', content: prompt }];
  if (feedback) {
    messages.push(
      { role: 'assistant', content: feedback.previous },
      {
        role: 'user',
        content: `That response failed validation:\n${feedback.errors.join('\n')}\nRespond again with ONLY the corrected JSON object.`,
      }
    );
  }
  const res = await fetchImpl(ANTHROPIC_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({ model: MODEL, max_tokens: MAX_TOKENS, messages }),
  });
  if (!res.ok) {
    throw new Error(`Anthropic API ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
  const body = await res.json();
  const text = body.content?.map(block => block.text ?? '').join('') ?? '';

  // A malformed draft is reported like any other bad draft rather than thrown.
  // Throwing here jumped over the retry below, so a model that closed a string
  // with a raw newline killed the release announcement outright — which is how
  // Capturly 2.11.0 shipped without one. The very next attempt parsed fine.
  try {
    return { text, artifact: parseModelJson(text), errors: [], truncated: false };
  } catch (err) {
    // A response cut off at max_tokens ends mid-string, and JSON.parse reports
    // that as an unterminated string — the same words a complete-but-malformed
    // response produces. Distinguish them, because only one is worth retrying
    // unchanged and the raw SyntaxError sent us hunting a broken release.
    const detail =
      body.stop_reason === 'max_tokens'
        ? `stop_reason=max_tokens: the draft hit the ${MAX_TOKENS}-token ceiling and stops mid-JSON (${err.message})`
        : `response was not valid JSON: ${err.message}`;
    return { text, artifact: null, errors: [detail], truncated: body.stop_reason === 'max_tokens' };
  }
}

/** Draft with one retry, covering a malformed response as well as a
 *  well-formed one that misses the contract. */
export async function editorial(opts) {
  const first = await draftArtifact(opts);
  // A draft that never parsed has no artifact to validate; its own error is
  // the feedback.
  let errors = first.errors.length > 0 ? first.errors : validateArtifact(first.artifact);
  if (errors.length === 0) return first.artifact;

  // A cut-off draft can't be corrected in place, and repeating it truncates again: ask afresh for a shorter one.
  const second = first.truncated
    ? await draftArtifact({ ...opts, prompt: opts.prompt + SHORTER })
    : await draftArtifact({ ...opts, feedback: { previous: first.text, errors } });
  errors = second.errors.length > 0 ? second.errors : validateArtifact(second.artifact);
  if (errors.length > 0) {
    throw new Error(`AI artifact failed validation after retry: ${errors.join('; ')}`);
  }
  return second.artifact;
}
