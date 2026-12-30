# deploy-workflows

Reusable GitHub Actions workflows for building and deploying containerized applications to GCP Artifact Registry.

**Zero secrets required in your app repo.** Authentication is handled via GCP Workload Identity Federation (WIF), which is set up by Terraform in [platform-infra](https://github.com/Corey-Alan-Consulting/platform-infra).

## Quick Start — Next.js App (pnpm)

```yaml
# .github/workflows/deploy.yml
name: Deploy
on:
  push:
    branches: [main]
    tags: ['v*']

jobs:
  deploy:
    uses: Corey-Alan-Consulting/deploy-workflows/.github/workflows/build-push-nextjs.yml@<release-sha> # v1.x.y
    with:
      app_name: my-app
      gcp_project_id: my-gcp-project
      gcp_project_number: "123456789"
      ar_repository: my-app/my-web
    permissions:
      contents: read
      id-token: write
      security-events: write
```

## Quick Start — npm/yarn App

```yaml
jobs:
  deploy:
    uses: Corey-Alan-Consulting/deploy-workflows/.github/workflows/build-push-nextjs.yml@<release-sha> # v1.x.y
    with:
      app_name: my-app
      gcp_project_id: my-gcp-project
      gcp_project_number: "123456789"
      ar_repository: my-app/my-web
      package_manager: npm
      dockerfile: Dockerfile
      build_mode: dockerfile
    permissions:
      contents: read
      id-token: write
      security-events: write
```

## Quick Start — Generic Docker App

```yaml
# .github/workflows/deploy.yml
name: Deploy
on:
  push:
    branches: [main]
    tags: ['v*']

jobs:
  deploy:
    uses: Corey-Alan-Consulting/deploy-workflows/.github/workflows/build-push-generic.yml@<release-sha> # v1.x.y
    with:
      app_name: my-service
      gcp_project_id: my-gcp-project
      gcp_project_number: "123456789"
      ar_repository: my-service/my-image
    permissions:
      contents: read
      id-token: write
```

## How It Works

1. Your app repo calls a reusable workflow from this repo
2. The workflow authenticates to GCP using Workload Identity Federation (OIDC — no service account keys)
3. Builds your Docker image and pushes to Artifact Registry
4. Signs the image with Cosign (keyless, using GitHub OIDC)
5. Optionally scans for vulnerabilities with Trivy
6. Cleans up old images from Artifact Registry

The image push to Artifact Registry triggers the GitOps pipeline in platform-infra, which updates the Helm values and lets Argo CD deploy.

## Prerequisites

Before using these workflows, the following must be set up via Terraform in platform-infra:

- GCP Workload Identity Federation pool and provider for your GitHub repo
- `github-actions` service account in your GCP project
- Artifact Registry repository
- IAM bindings for image push and GKE image pull

Run the onboarding process in platform-infra to set all of this up automatically.

## Authentication Convention

WIF values are derived from your inputs automatically:

| Input | Derived Value |
|-------|--------------|
| `gcp_project_number` | `projects/{number}/locations/global/workloadIdentityPools/github-pool/providers/github-provider` |
| `gcp_project_id` | `github-actions@{project_id}.iam.gserviceaccount.com` |

If your project uses non-standard naming, use `wif_provider_override` and `wif_sa_override`.

## Workflow Reference — build-push-nextjs.yml

Full CI/CD pipeline: test, security scan, build, Docker push, image sign, image scan, cleanup. Supports pnpm, npm, and yarn. Supports prebuilt and self-contained Dockerfile modes.

### Required Inputs

| Input | Description |
|-------|-------------|
| `app_name` | Application name |
| `gcp_project_id` | GCP project ID |
| `gcp_project_number` | GCP project number |
| `ar_repository` | Artifact Registry repo/image path |

### Optional Inputs

| Input | Default | Description |
|-------|---------|-------------|
| `node_version` | `24` | Node.js version |
| `package_manager` | `pnpm` | Package manager: `pnpm`, `npm`, or `yarn` |
| `pnpm_version` | `""` | pnpm version (only for `package_manager: pnpm`) |
| `dockerfile` | `Dockerfile.prebuilt` | Path to Dockerfile |
| `build_context` | `.` | Docker build context |
| `build_mode` | `prebuilt` | `prebuilt` (build on runner) or `dockerfile` (multi-stage Docker) |
| `build_output_paths` | `.next/standalone/`, `.next/static/`, `public/`, `prisma/` | Paths to upload as build artifacts (prebuilt mode only) |
| `preserve_artifact_paths` | `false` | Preserve full directory paths in artifacts (prevents prefix stripping) |
| `pre_build_commands` | `""` | Commands before build (e.g. `npx prisma generate`) |
| `build_command` | `""` | Override build command (empty = auto from `package_manager`) |
| `install_command` | `""` | Override install command (empty = auto, `skip` to skip) |
| `lint_command` | `""` | Override lint command (empty = auto, `skip` to skip) |
| `test_command` | `""` | Override test command (empty = auto, `skip` to skip) |
| `enable_lint` | `true` | Run linting |
| `enable_test` | `true` | Run tests |
| `enable_security_scan` | `true` | Run Trivy scanning |
| `image_cache_guard` | `warn` | `warn` annotates a pushed image that ships `/root/.npm` or `/root/.cache`; `fail` fails the scan job. Needs `enable_security_scan` |
| `enable_image_cleanup` | `true` | Clean old images |
| `images_to_keep` | `10` | Images to retain during cleanup |
| `registry` | `us-central1-docker.pkg.dev` | AR hostname |
| `wif_provider_override` | `""` | Override WIF provider path |
| `wif_sa_override` | `""` | Override service account email |
| `turbo_team` | `""` | Per-app Turborepo remote-cache namespace (defaults to `app_name`) |

### Optional Secrets

| Secret | Description |
|--------|-------------|
| `bws_access_token` | Bitwarden Secrets Manager token (for build-time secrets) |
| `build_secrets` | Bitwarden secret mappings (bitwarden/sm-action format) |
| `npm_auth_token` | npmjs.org token for installing private scoped packages |
| `turbo_token` | Bearer token for the shared Turborepo remote cache. Empty → local cache only |
| `turbo_signature_key` | HMAC key for Turbo cache artifact signing (needs `remoteCache.signature` in `turbo.json`). Empty → local cache only |

> **Remote cache:** the cache base URL comes from the org variable `vars.TURBO_API`.
> This workflow runs only on tag / default-branch pushes, so passing `turbo_token`
> keeps cache **writes** confined to trusted release builds (Tier 1). Both secrets
> are optional — without them the build falls back to the local cache and never
> blocks on a cache outage.

### Build Modes

**`prebuilt` (default):** Builds the app on the runner, uploads build artifacts, then a lightweight Dockerfile copies the pre-built output into the image. Best for Next.js standalone builds where you want fast Docker layer caching.

**`dockerfile`:** Skips the build job entirely. Docker builds directly from the repo using a self-contained multi-stage Dockerfile. The test and security scan jobs still run. Best for apps with their own Dockerfile that handles everything.

### Package Manager Auto-Detection

When commands are left empty (the default), they are auto-detected from `package_manager`:

| Command | pnpm | npm | yarn |
|---------|------|-----|------|
| Install | `pnpm install --frozen-lockfile` | `npm ci` | `yarn install --frozen-lockfile` |
| Build | `pnpm build` | `npm run build` | `yarn build` |
| Lint | `pnpm lint` | `npm run lint` | `yarn lint` |
| Test | `pnpm test -- --passWithNoTests` | `npm test -- --passWithNoTests` | `yarn test --passWithNoTests` |
| Audit | `pnpm audit --audit-level=moderate` | `npm audit --audit-level=moderate` | `yarn audit --level moderate` |

Set any command to `skip` to skip that step entirely.

## Workflow Reference — build-push-generic.yml

Simpler workflow for non-Node.js Docker applications: build, push, sign, cleanup.

### Required Inputs

Same as Next.js workflow: `app_name`, `gcp_project_id`, `gcp_project_number`, `ar_repository`.

### Optional Inputs

| Input | Default | Description |
|-------|---------|-------------|
| `dockerfile` | `Dockerfile` | Path to Dockerfile |
| `build_context` | `.` | Docker build context |
| `build_args` | `""` | Docker build args (newline-separated KEY=VALUE) |
| `enable_image_cleanup` | `true` | Clean old images |
| `images_to_keep` | `10` | Images to retain |
| `registry` | `us-central1-docker.pkg.dev` | AR hostname |
| `runner` | `ubuntu-latest` | Build-job runner label. Default is GitHub-hosted (also the break-glass fallback). Pass a homelab ARC scale-set label to build on the staging cluster — the caller flips back to `ubuntu-latest` to fall back (manual break-glass). A container build needs a dind-capable staging runner. |

## Versioning

| Trigger | Image Tags | Behavior |
|---------|-----------|----------|
| Push to `main` or manual run | `{sha}` | Build only |
| Release tag (`v1.2.3` or `<pkg>@1.2.3`) | `{sha}`, `v1.2.3` | Versioned release |

No `latest` tag is pushed: Kyverno blocks it, and it would prevent immutable tags in Artifact Registry.

Rollback: update the Helm values in platform-infra to a previous image digest.

## Releases & pinning

This repo ships immutable release tags (`v1.0.0`, `v1.1.0`, …) plus a moving
major tag (`v1`). Callers must **not** reference `@main` — a push here executes
with every caller's secrets and cloud identity on their next release.

- **Callers:** pin `uses:` to the release commit SHA with a version comment
  (`@<sha> # v1.0.0`). Renovate bumps the pin when a new tag is cut.
- **Inside this repo:** reference the composite actions only as
  `$/.github/actions/<name>`, never by tag. It resolves to the running commit,
  so a caller's SHA pin covers them too. actionlint needs the suppression in
  `.github/actionlint.yaml`.

Cutting a release from `main`:

```bash
git tag v1.x.y && git tag -f v1 && git push origin v1.x.y && git push -f origin v1
```

Majors (breaking input/behavior changes) get a new `v2` line; leave `v1`
pointing at the last v1 release.

## Examples

### Next.js with Prisma and build-time secrets (pnpm)

```yaml
jobs:
  deploy:
    uses: Corey-Alan-Consulting/deploy-workflows/.github/workflows/build-push-nextjs.yml@<release-sha> # v1.x.y
    with:
      app_name: coreyalan
      gcp_project_id: corey-alan-prod
      gcp_project_number: "718603937762"
      ar_repository: coreyalan/coreyalan-web
      pre_build_commands: "npx prisma generate"
    secrets:
      bws_access_token: ${{ secrets.BWS_ACCESS_TOKEN }}
      build_secrets: |
        abc123 > NEXT_PUBLIC_STRIPE_KEY
        def456 > NEXT_PUBLIC_APP_URL
    permissions:
      contents: read
      id-token: write
      security-events: write
```

### Monorepo with preserved artifact paths

```yaml
jobs:
  deploy:
    uses: Corey-Alan-Consulting/deploy-workflows/.github/workflows/build-push-nextjs.yml@<release-sha> # v1.x.y
    with:
      app_name: dispatchr-web
      gcp_project_id: dispatchr-social
      gcp_project_number: "949337891045"
      ar_repository: dispatchr-social/dispatchr-web
      dockerfile: apps/web/Dockerfile.prebuilt
      build_command: "pnpm --filter @dispatchr/web build"
      pre_build_commands: "pnpm --filter @dispatchr/db db:generate && pnpm --filter @dispatchr/db build && pnpm --filter @dispatchr/shared build && pnpm --filter @dispatchr/core build"
      preserve_artifact_paths: true
      build_output_paths: |
        apps/web/.next/standalone/
        apps/web/.next/static/
        apps/web/public/
    permissions:
      contents: read
      id-token: write
      security-events: write
```

### npm app with self-contained Dockerfile

```yaml
jobs:
  deploy:
    uses: Corey-Alan-Consulting/deploy-workflows/.github/workflows/build-push-nextjs.yml@<release-sha> # v1.x.y
    with:
      app_name: my-npm-app
      gcp_project_id: my-project
      gcp_project_number: "123456789"
      ar_repository: my-app/my-web
      package_manager: npm
      build_mode: dockerfile
      dockerfile: Dockerfile
    permissions:
      contents: read
      id-token: write
      security-events: write
```

### Skip lint and tests (handled by separate PR workflow)

```yaml
jobs:
  deploy:
    uses: Corey-Alan-Consulting/deploy-workflows/.github/workflows/build-push-nextjs.yml@<release-sha> # v1.x.y
    with:
      app_name: my-app
      gcp_project_id: my-project
      gcp_project_number: "123456789"
      ar_repository: my-app/my-web
      enable_lint: false
      enable_test: false
    permissions:
      contents: read
      id-token: write
      security-events: write
```

### Custom test runner (e.g., Nx, Turbo)

```yaml
jobs:
  deploy:
    uses: Corey-Alan-Consulting/deploy-workflows/.github/workflows/build-push-nextjs.yml@<release-sha> # v1.x.y
    with:
      app_name: my-app
      gcp_project_id: my-project
      gcp_project_number: "123456789"
      ar_repository: my-app/my-web
      lint_command: "npx nx run-many --target=lint"
      test_command: "npx nx run-many --target=test"
      build_command: "npx nx run web:build"
    permissions:
      contents: read
      id-token: write
      security-events: write
```

## Reusable Workflow — release.yml (Changesets + npm publish)

For repos that **publish npm packages** (e.g. `platform`), not container images.
One run either opens a "chore: release packages" version PR or, when that PR is
merged, tags versions and publishes each changed package to npm over Trusted
Publishing (OIDC — no `NPM_TOKEN`).

**A release that fails partway is fixed by re-running it** — never by deleting
tags or Releases. Publishing is driven by state, not by which tags the run
created: every non-private package whose version committed at the run's SHA is
missing from npm gets published, one failing package does not stop the rest,
and GitHub Releases are cut by this workflow *after* the publish, skipping any
that already exist (`changesets/action` no longer creates them). Fix the cause
(e.g. a package with no Trusted Publisher answers `404` on publish), then
**Re-run jobs** on the same run. If `NPM_TOKEN` is not passed, npm cannot tell
"unpublished" from "unauthorised", so an unreadable package is only published
on the commit that tagged it, and a version npm already has is treated as done.

The run fails rather than going green with nothing to deploy. A tag on the
commit that is not on `origin`, a version this commit bumped whose tag is not on
it (public packages and the `app-release-package`), or an `app-release-package`
that names no workspace package fails it before anything publishes. In app
repos, a push that does not release the app logs a notice, or fails if the
app's current version never got its Release.

```yaml
# .github/workflows/release.yml  (in the package repo)
name: Release
on:
  push:
    branches: [main]

concurrency:
  group: release-${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: false

jobs:
  release:
    uses: Corey-Alan-Consulting/deploy-workflows/.github/workflows/release.yml@<release-sha> # v1.x.y
    secrets:
      GITOPS_APP_ID: ${{ secrets.GITOPS_APP_ID }}
      GITOPS_APP_PRIVATE_KEY: ${{ secrets.GITOPS_APP_PRIVATE_KEY }}
```

### Caller requirements

- pnpm workspace with a `version-packages` script. Use the retry wrapper
  (`node scripts/changeset-version-retry.mjs && pnpm install --lockfile-only`)
  rather than a bare `changeset version` — `@changesets/changelog-github` makes a
  GitHub GraphQL call per changeset that intermittently fails with
  `ERR_STREAM_PREMATURE_CLOSE`; the wrapper retries it.
- `.changeset/config.json` present.
- `GITOPS_APP_ID` / `GITOPS_APP_PRIVATE_KEY` available to the repo (org secrets
  scoped to it), and the GitHub App installed on the repo.
- Each **publishable** (non-private) package registers an npm Trusted Publisher
  and builds from its `build` script under `packages/` (the workflow runs it
  before publishing; tarball publishes skip `prepublishOnly`). Private packages are versioned, and tagged
  when `privatePackages.tag` is on, but never published.
- A package publishes with its own `publishConfig.access` (default
  `restricted`), and the parity check fails if one marked `public` is not
  readable anonymously.

### Inputs / secrets

| Input | Default | Description |
|-------|---------|-------------|
| `node-version` | `24` | Node version (22+ required for npm OIDC) |
| `app-release-package` | `''` | Optional workspace package (e.g. a private deployable app). When set, only that package gets a GitHub Release (its tag, `<name>@<version>` or `v<version>` in a single-package repo; notes from its `CHANGELOG.md`; cut on the commit that tagged it and only once every npm publish has landed) so a `release: published` workflow (e.g. release-email) fires. An unknown name, or a current version with no Release, fails the run. Empty = every tagged package gets a Release |

| Secret | Required | Description |
|--------|----------|-------------|
| `GITOPS_APP_ID` | yes | GitHub App id; pushes version commit/tags past branch protection |
| `GITOPS_APP_PRIVATE_KEY` | yes | Paired App private key |
| `NPM_TOKEN` | no | npm **read** token to install restricted `@scope/*` deps during `pnpm install`. Step-scoped, never used to publish (publishing is OIDC). Pass only from repos that consume a private package |

> **⚠️ Trusted Publishing + reusable workflows.** The OIDC token's `workflow`
> claim is the **caller's** `release.yml`, so keep that filename and point each
> npm Trusted Publisher at the **package repo** + `release.yml` (unchanged from a
> non-reusable setup). Reusable workflows also expose a `job_workflow_ref` claim;
> if a publish is ever rejected with an OIDC mismatch, add a publisher entry for
> `deploy-workflows` / `release.yml`. **Verify the publish on one repo before
> rolling this out fleet-wide.**

## Composite Actions — native & mobile release primitives

Building blocks for cross-platform (desktop / mobile) release pipelines. These
are the shared leaves the forthcoming reusable native-release workflows call;
they can also be used directly from an app repo today. Each is pinned the same
way as the reusable workflows (`@<sha> # v1.x.y`, or `@v1` inside this repo).

| Action | Purpose |
|--------|---------|
| `desktop-build-setup` | The shared front half of every desktop release: checkout → Bitwarden secrets (two-project pattern) → pnpm + Node with the private registry → install-with-retry → Turbo remote cache → build → an app-specific `prebuild-command` hook (e.g. FFmpeg). A desktop workflow calls this, then does only its own signing + electron-builder + publish. |
| `publish-desktop-feed` | Publish freshly built electron-builder artifacts to the **beta** channel of a Cloudflare R2 update feed (versioned binaries immutable at bucket root; `latest*.yml` renamed to `beta*.yml` no-cache; website installer staged for later promotion). Stable files are never touched — promotion is a separate approval-gated workflow. |
| `play-publish` | Upload a signed AAB to a Google Play track (`mode: upload`) or promote a closed track to production (`mode: promote`). Auth is keyless Application Default Credentials — run `google-github-actions/auth` first. |
| `verify-android-manifest` | Policy checks on the manifest an app ships, decoded from an AAB (bundletool), an APK (`apkanalyzer`) or a merged `AndroidManifest.xml`: package name, versionCode, a targetSdk floor, not debuggable and no cleartext HTTP (`release`, on by default; a `networkSecurityConfig` is flagged as not decoded), forbidden permissions (a regex, grep-style) and, with `require-no-backup`, `allowBackup="false"` plus withNoBackup's rules. On an AAB it can also require a non-empty R8 mapping and native debug symbols for every ABI shipped. A check whose input is empty is skipped with a notice. Shared by `android-release.yml` and `android-pr-build.yml`. |
| `verify-aab-alignment` | Fail the build if any `arm64-v8a` `.so` in an AAB/APK lacks 16 KB-aligned LOAD segments (Play targetSdk 35+ hard gate). Pure stdlib. |
| `asc-submit` | Attach a processed TestFlight build to an App Store version and submit for App Review via the App Store Connect API. The iOS build itself is produced elsewhere (e.g. Xcode Cloud). |

Signing **identities** stay per-app: pass them in (R2 creds, Play package + WIF
service account, App Store Connect key). The actions carry only the shared
**mechanism**, never an app's credentials or identifiers.

```yaml
# Android: build → verify → upload to the alpha track, then (gated) promote
- uses: google-github-actions/auth@… # keyless WIF; no SA key
  with:
    workload_identity_provider: ${{ inputs.wif_provider }}
    service_account: ${{ inputs.wif_sa }}
- uses: Corey-Alan-Consulting/deploy-workflows/.github/actions/verify-aab-alignment@<release-sha> # v1.x.y
  with:
    bundle: android/app/build/outputs/bundle/release/app-release.aab
- uses: Corey-Alan-Consulting/deploy-workflows/.github/actions/play-publish@<release-sha> # v1.x.y
  with:
    mode: upload
    package: com.example.app
    aab: android/app/build/outputs/bundle/release/app-release.aab
    track: alpha
```

```yaml
# Desktop: after electron-builder --mac/--win --publish never
- uses: Corey-Alan-Consulting/deploy-workflows/.github/actions/publish-desktop-feed@<release-sha> # v1.x.y
  with:
    platform: mac              # or win
    bucket: example-updates
    installer-basename: Example
    r2-account-id: ${{ env.R2_ACCOUNT_ID }}
    r2-access-key-id: ${{ env.R2_ACCESS_KEY_ID }}
    r2-secret-access-key: ${{ env.R2_SECRET_ACCESS_KEY }}
```

## Reusable Workflows — desktop release

`desktop-release-macos.yml`, `desktop-release-windows.yml`, and
`desktop-release-linux.yml` build, sign, and publish an electron app to a
Cloudflare R2 update feed (mac/win) or the Snap Store (linux). Each sits on the
`desktop-build-setup` action and adds only its platform's signing + packaging.

**Signing identities stay per-app.** You pass them as a `bitwarden/sm-action`
mapping in `signing-secret-ids`, using these canonical env NAMEs:

| Platform | Required `signing-secret-ids` NAMEs |
|----------|--------------------------------------|
| macOS | `APPLE_API_KEY_B64`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`, `CSC_LINK`, `CSC_KEY_PASSWORD`, `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` |
| Windows | `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_ENDPOINT`, `AZURE_CODE_SIGNING_NAME`, `AZURE_CERT_PROFILE_NAME`, `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` |
| Linux | `SNAPCRAFT_STORE_CREDENTIALS` |

App-specific prebuild work (e.g. downloading FFmpeg) goes in `prebuild-command`;
app-specific build-time env can be exported from there via `>> $GITHUB_ENV`.

```yaml
# .github/workflows/release-macos.yml  (in the app repo)
name: Release macOS
on:
  push:
    tags: ['myapp@*']
  workflow_dispatch:

jobs:
  macos:
    uses: Corey-Alan-Consulting/deploy-workflows/.github/workflows/desktop-release-macos.yml@<release-sha> # v1.x.y
    with:
      turbo-team: myapp
      turbo-api: ${{ vars.TURBO_API }}
      r2-bucket: myapp-updates
      installer-basename: MyApp
      signing-secret-ids: |
        11111111-1111-1111-1111-111111111111 > APPLE_API_KEY_B64
        22222222-2222-2222-2222-222222222222 > APPLE_API_KEY_ID
        33333333-3333-3333-3333-333333333333 > APPLE_API_ISSUER
        44444444-4444-4444-4444-444444444444 > CSC_LINK
        55555555-5555-5555-5555-555555555555 > CSC_KEY_PASSWORD
        66666666-6666-6666-6666-666666666666 > R2_ACCOUNT_ID
        77777777-7777-7777-7777-777777777777 > R2_ACCESS_KEY_ID
        88888888-8888-8888-8888-888888888888 > R2_SECRET_ACCESS_KEY
      build-secret-ids: |
        99999999-9999-9999-9999-999999999999 > LICENSE_JWKS
      prebuild-command: ./scripts/prepare-desktop-mac.sh
      publish: ${{ startsWith(github.ref, 'refs/tags/') }}
    secrets:
      bws-token-signing: ${{ secrets.BWS_TOKEN_SIGNING }}
      bws-token-build: ${{ secrets.BWS_TOKEN_BUILD }}
      npm-token: ${{ secrets.NPM_TOKEN }}
      turbo-token: ${{ secrets.TURBO_TOKEN }}
      turbo-signature-key: ${{ secrets.TURBO_CACHE_SIGNATURE_KEY }}
```

Windows adds `publisher-name` + `azure-subscription-id` and needs
`id-token: write` (keyless Authenticode via Azure Trusted Signing). Linux takes a
required `version` (stamped into `snapcraft.yaml`) and a `snap-channel`. Set
`publish` from the tag check so PR/dispatch dry-runs build without publishing.

## Reusable Workflows — mobile release

`android-release.yml` builds a signed AAB and uploads it to a Google Play track
(keyless WIF). `ios-submit.yml` is the App Store submit gate — the iOS build
itself is produced by Xcode Cloud and delivered to TestFlight; this workflow
graduates a TestFlight build to App Review, **actor-locked to the Port GitHub
App** so it runs only after a Port approval.

`signing-secret-ids` NAMEs:

| Workflow | Required NAMEs |
|----------|----------------|
| Android | `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD` |
| iOS submit | `ASC_SUBMIT_ISSUER_ID`, `ASC_SUBMIT_KEY_ID`, `ASC_SUBMIT_PRIVATE_KEY_B64` |

Android release builds are slow. `gradle-cache` (default on) restores the
Gradle dependency and wrapper cache keyed on the lockfile; a tag or dispatch run
reads the default branch's cache, but native compilation still runs every time,
so each release recompiles the RN C++ core, reanimated and worklets for each ABI
in `reactNativeArchitectures` (build one ABI where the hardware is known). Size `build-timeout-minutes` (default
`90`) well above the observed build time: the Play upload is the last step, so a
build that merely runs long otherwise burns a good AAB. Note GitHub forbids
`timeout-minutes` on a job that calls a reusable workflow — this input is the only
way for a caller to control it.

```yaml
# .github/workflows/release-android.yml  (in the app repo)
name: Release Android
on:
  push:
    tags: ['@example/mobile@*']

jobs:
  android:
    uses: Corey-Alan-Consulting/deploy-workflows/.github/workflows/android-release.yml@<release-sha> # v1.x.y
    with:
      package-name: com.example.app
      gcp-project: example-app
      wif-provider: projects/123/locations/global/workloadIdentityPools/github-actions/providers/github
      wif-service-account: play-publisher-ci@example-app.iam.gserviceaccount.com
      workspace-build-filter: '@example/mobile^...'
      forbidden-manifest-permissions: 'AD_ID|READ_MEDIA_IMAGES|READ_MEDIA_VIDEO'
      track: alpha
      signing-secret-ids: |
        aaaaaaaa-... > ANDROID_KEYSTORE_BASE64
        bbbbbbbb-... > ANDROID_KEYSTORE_PASSWORD
        cccccccc-... > ANDROID_KEY_ALIAS
        dddddddd-... > ANDROID_KEY_PASSWORD
      build-secret-ids: |
        eeeeeeee-... > SENTRY_AUTH_TOKEN
    secrets:
      bws-token-signing: ${{ secrets.BWS_TOKEN_SIGNING }}
      bws-token-build: ${{ secrets.BWS_TOKEN_BUILD }}
      npm-token: ${{ secrets.NPM_TOKEN }}
```

**Expo (continuous native generation).** An app that does not commit `android/`
passes `prebuild-command`, which runs in `app-directory` before Gradle. For a
sideloaded device, also build a signed APK and turn off the Play upload:

```yaml
    with:
      prebuild-command: pnpm exec expo prebuild -p android --clean --no-install
      gradle-command: ./gradlew assembleRelease bundleRelease --no-daemon
      apk-path: android/app/build/outputs/apk/release/app-release.apk
      publish: false
```

`env` takes non-secret `KEY=VALUE` lines (e.g. the variant selection) and
exports them to prebuild and Gradle, the same way as `android-pr-build.yml`, so a
PR build and the release build the same variant.

The app's config plugin must sign the release build from the canonical env
NAMEs above (`ANDROID_KEYSTORE_PATH`, set by this workflow, plus the
password, alias and key password); Expo's generated project otherwise signs
release with the debug key.

**Signing-key gate.** Two optional inputs harden the signing step:

- `signing-environment` (also on `desktop-release-*`, `ios-submit`,
  `promote-desktop`, `extension-release`) runs the signing job in that
  caller-repo Environment and fails if `BWS_TOKEN_SIGNING`, a secret of it, is
  missing. Org standard (ADR-0025): reviewer required, admin bypass off, `main`
  plus release tags only; a desktop build's environment also holds the Turbo
  secrets.
- `expected-cert-sha256` pins the signing certificate's SHA-256 (hex; colons
  and case are ignored). The AAB's certificates (`keytool -printcert -jarfile`)
  and, when `apk-path` is set, the APK's signers (`apksigner verify
  --print-certs`) must all match, or the job fails before anything is uploaded.

**AAB checks.** Before anything is uploaded, the AAB's own manifest (decoded
with bundletool) must declare `package-name`, must not be debuggable or allow
cleartext HTTP, and must target at least `min-target-sdk` (default `36`, Play's
floor since 31 Aug 2026). Opt-in checks on the same AAB:

- `expected-version-code`: the exact `versionCode` this release was planned for.
- `forbidden-manifest-permissions`: a regex; any matching manifest line fails.
- `require-no-backup`: `allowBackup="false"` plus the withNoBackup rules.
- `require-mapping` / `require-native-symbols`: the R8 mapping and native debug
  symbols (`withNativeDebugSymbols`) in `BUNDLE-METADATA`, which Play uses to
  make crash and ANR reports readable.

`merged-manifest-path` is gone: the shipped AAB is checked instead of Gradle's
intermediates.

```yaml
    with:
      signing-environment: android-signing
      expected-cert-sha256: '15:2F:BD:…:0C:5A'
    secrets:
      bws-token-signing: ${{ secrets.BWS_TOKEN_SIGNING }} # environment secret
```

```yaml
# .github/workflows/submit-ios.yml  (dispatched by the Port submit action)
name: Submit iOS to App Store
on:
  workflow_dispatch:
    inputs:
      version: { required: true, type: string }
      build_number: { required: false, type: string }

jobs:
  submit:
    uses: Corey-Alan-Consulting/deploy-workflows/.github/workflows/ios-submit.yml@<release-sha> # v1.x.y
    with:
      app-id: '6757610356'
      version: ${{ inputs.version }}
      build-number: ${{ inputs.build_number }}
      port-actor-id: '310211542'   # port-corey-alan-consulting[bot]
      signing-secret-ids: |
        ffffffff-... > ASC_SUBMIT_ISSUER_ID
        11111111-... > ASC_SUBMIT_KEY_ID
        22222222-... > ASC_SUBMIT_PRIVATE_KEY_B64
    secrets:
      bws-token-signing: ${{ secrets.BWS_TOKEN_SIGNING }}
```

### Android PR build

`android-pr-build.yml` builds the release variant on a pull request, so a
broken R8 keep rule, `lintVital`, the release Metro bundle or a leaked
permission fails the PR rather than the store upload: `expo prebuild` with the
caller's `env` lines, a keystore generated in the job (`withReleaseSigning`
refuses a debug-signed release in CI), `./gradlew assembleRelease` for one ABI
(`architectures`, default `arm64-v8a`), then `verify-android-manifest` on the
APK. `env` takes non-secret `KEY=VALUE` lines; it may not set `PATH`,
`NODE_OPTIONS`, `ANDROID_*`, `GITHUB_*` and the like. `require-no-backup`
defaults to `true`. The APK also gets the release checks (not debuggable, no
cleartext HTTP) and a targetSdk floor of `min-target-sdk` (default 36; empty
skips it).

```yaml
# .github/workflows/pr-checks.yml  (in the app repo)
  android-build:
    needs: changes # path filter on apps/mobile/**
    if: needs.changes.outputs.mobile == 'true'
    permissions:
      contents: read
    uses: Corey-Alan-Consulting/deploy-workflows/.github/workflows/android-pr-build.yml@<sha> # v1.21.0
    with:
      app-directory: apps/mobile
      package-name: com.example.app
      workspace-build-filter: '@example/mobile^...'
      env: |
        APP_ENV=production
      forbidden-manifest-permissions: '(android\.permission\.RECORD_AUDIO|com\.google\.android\.gms\.permission\.AD_ID)"'
    secrets:
      npm-token: ${{ secrets.NPM_TOKEN }}
```

## Reusable Workflows — mobile supply chain

Five opt-in inputs and workflows give a mobile build an SBOM, signed
provenance, a binary scan and a test-build check. Callers that use none of
them see no change.

- `android-release.yml` `sbom: true` writes a CycloneDX SBOM of the Gradle
  release dependencies (`releaseRuntimeClasspath`, from the CycloneDX Gradle
  plugin applied by an init script, so the app's build files are untouched)
  and uploads it as the `app-release-sbom` artifact. It runs in its own job,
  beside the build, with no signing secrets or WIF token, because the plugin
  comes from the Gradle Plugin Portal. It is resolved again in that job, not
  read from the build, so it describes the release dependency graph rather
  than the exact bytes of the AAB.
- `android-release.yml` `forbidden-bundle-markers` is a Python regex that must
  not appear in the AAB's `base/assets/index.android.bundle` or its manifest
  (`forbidden-bundle-marker-entries` changes the list), and, when `apk-path`
  is set, the APK's `assets/index.android.bundle` and `AndroidManifest.xml`.
  Use a bare string literal, for example a flag that only a test build sets:
  the manifests and Hermes bundles are binary, so XML-shaped patterns never
  match. The check runs before the upload, and a missing entry fails it.
- `mobile-sbom.yml` writes one CycloneDX SBOM from the lockfiles at the commit
  (`pnpm-lock.yaml`, `Podfile.lock`, `Package.resolved`, `gradle.lockfile`)
  with Trivy on Linux, uploaded as the `<artifact-name>` artifact (default
  `mobile-sbom`) holding `<artifact-name>.cdx.json`. It covers the JS closure
  and the iOS build, which Xcode Cloud runs off-workflow, and lists the
  lockfiles it found in the run summary. With the default `scan-path` of the
  repo root, the pnpm lockfile is the whole workspace's, so a monorepo SBOM
  also lists the other apps' packages; a subdirectory without its own
  lockfile gets no JS packages.
- `mobile-attest.yml` attests a binary artifact from the same run with SLSA
  build provenance and binds each SBOM to it (`actions/attest`). It is a
  separate workflow so that `android-release.yml` callers need not grant
  `attestations: write`; its own caller grants that and `id-token: write`.
  Verify the provenance with `gh attestation verify app-release.aab --repo
  <owner>/<repo>`, and an SBOM by adding `--predicate-type
  https://cyclonedx.org/bom`.
- `mobile-scan.yml` runs, in parallel, a MobSF static scan of the binary
  (MobSF as a service container from the org mirror) and a Trivy scan of the
  SBOM artifacts. A fixable CRITICAL vulnerability fails it; `fail-on-high:
  true` also fails on a fixable HIGH and on any MobSF high-severity finding,
  which otherwise are only listed in the run summary. An SBOM in which Trivy
  recognises no packages fails, because nothing in it was checked; Trivy has
  advisory data for npm, Maven and Swift packages but not CocoaPods. The
  caller's `.trivyignore.yaml` applies. Reports are uploaded as
  `mobile-scan-mobsf` and `mobile-scan-vulns`.

```yaml
# .github/workflows/release-android.yml  (in the app repo)
jobs:
  android:
    permissions:
      contents: read
      id-token: write
    uses: Corey-Alan-Consulting/deploy-workflows/.github/workflows/android-release.yml@<sha> # v1.x.y
    with:
      sbom: true
      forbidden-bundle-markers: 'STORIES_BUILD|stories-test-key'
      # …the usual inputs above
  sbom:
    permissions:
      contents: read
    uses: Corey-Alan-Consulting/deploy-workflows/.github/workflows/mobile-sbom.yml@<sha> # v1.x.y
  attest:
    needs: [android, sbom]
    permissions:
      contents: read
      id-token: write
      attestations: write
    uses: Corey-Alan-Consulting/deploy-workflows/.github/workflows/mobile-attest.yml@<sha> # v1.x.y
    with:
      binary-artifact: app-release-aab
      sbom-artifacts: '*sbom*'
  scan:
    needs: [android, sbom]
    permissions:
      contents: read
    uses: Corey-Alan-Consulting/deploy-workflows/.github/workflows/mobile-scan.yml@<sha> # v1.x.y
    with:
      binary-artifact: app-release-aab
      sbom-artifacts: '*sbom*'
      fail-on-high: true
```

The Play upload to the closed track happens inside `android-release.yml`,
before `scan` and `attest` run. Gate the production promotion
(`promote-android.yml`, approved in Port) on both being green for that run.

## Reusable Workflows — promotion gates

`promote-desktop.yml` and `promote-android.yml` graduate an already-published build
to everyone — the desktop/Android analogs of merging the prod digest PR. Both do
**no rebuild** and are **actor-locked to the Port GitHub App** (`port-actor-id`)
with a `dispatch-guard`, so they run only after a Port approval; direct dispatch is
refused.

- **`promote-desktop`** rewrites the stable R2 manifests (`latest.yml` /
  `latest-mac.yml`) to the promoted version and refreshes the website download
  aliases. Rollback = re-run with the previous version; ramp = re-run at a higher
  `staging-percentage`. Needs `R2_ACCOUNT_ID` / `R2_ACCESS_KEY_ID` /
  `R2_SECRET_ACCESS_KEY` in `signing-secret-ids`.
- **`promote-android`** re-releases the versionCodes on a closed track to
  production via `play-publish` (promote mode), keyless WIF. Optional
  `expect-version` asserts the source release name before promoting.

```yaml
# dispatched by the Port promote_desktop_release action, after approval
jobs:
  promote:
    uses: Corey-Alan-Consulting/deploy-workflows/.github/workflows/promote-desktop.yml@<release-sha> # v1.x.y
    with:
      version: ${{ inputs.version }}
      staging-percentage: ${{ inputs.staging_percentage }}
      r2-bucket: example-updates
      installer-basename: Example
      port-actor-id: '310211542'
      signing-secret-ids: |
        66666666-... > R2_ACCOUNT_ID
        77777777-... > R2_ACCESS_KEY_ID
        88888888-... > R2_SECRET_ACCESS_KEY
    secrets:
      bws-token-signing: ${{ secrets.BWS_TOKEN_SIGNING }}
```

## Reusable Workflows — extension release

`extension-release.yml` builds, signs a Verified CRX, and publishes a Chrome
extension to the Web Store (keyless WIF; CRX signing key from Bitwarden). Firefox
(AMO) is not covered — no reusable AMO publish exists to generalize yet.

Chrome `signing-secret-ids` NAME: `CHROME_CRX_SIGNING_KEY_B64`.

The store-state sync (Play + App Store → Port `mobileRelease`) is a platform job
in platform-infra with read-only store identities (ADR-0025 section 7), not a
reusable workflow.

## Reusable Workflows — release announcements

The replacement for the retired `send-release-email` action (which fired at
tag-publish, pre-verification, and rendered the root package's always-empty
changelog). Two reusable workflows, both consumed by thin callers in each
brand repo:

- **`release-announce.yml` (build)** — dispatched by the brand's Port
  automation after its `promote_to_production` run succeeds. Announces the
  `version` input (the promoted release; blank = newest `tag_prefix` tag).
  The range starts after the highest SENT announcement for the release key's
  tenant (`/api/v1/me` names it, the public feed holds its sends) and takes
  every CHANGELOG section in that span from each package whose version moved.
  The base is never guessed: a failed lookup, a release missing from the
  tags, or a base ref that does not resolve fails the build, and only an
  empty send history falls back to the previous release tag. Dependency
  chores (`chore(deps)`, `build(deps)`, Renovate rollups) are dropped;
  `fix(deps)` stays for the editor. When nothing reader-facing remains the
  build skips with a `::notice::`, no draft and no approval; an editor that
  drops every entry also warns and lists them in the step summary. A
  skipped release rolls into the next announcement, since the base stays at
  the last send. Otherwise it waits for prod to be live
  (`health_mode: version | status | skip`), drafts the
  announcement via a keyless federated Anthropic editorial pass, upserts the
  draft on the coreyalan platform (the brand's `sk_live_*` release key
  selects the tenant), and files an `announce` release request through the
  app's own signed Port webhook (ADR-0025 section 5), with the range on the
  approval card. One request per announcement per build run; a build that
  arrives after the send exits cleanly on `ALREADY_SENT`.
- **`release-announce-send.yml` (send)** — dispatched by Port's
  `release_request_wf` when a human approves the request; actor-locked to the
  Port GitHub App. POSTs the idempotent send (`Idempotency-Key` = the request
  id). Nothing sends at tag time, ever.

**Pinning:** callers pin these two workflows to a release commit SHA like
every other workflow in this repo. The Anthropic federation rule matches
`job_workflow_ref` by CEL prefix (`…/release-announce.yml@` + owner check),
so the ref a caller names — SHA, tag, or branch — does not affect the token
exchange. (Historical note: the rule originally exact-matched
`@refs/heads/main`, which forced callers onto the mutable branch head and
broke announcements twice when hardening sweeps pinned them — see issue #76.)

Per-brand wiring: a `sk_live_*` release key in Bitwarden
(`release_key_secret_id`), `BWS_TOKEN_BUILD`, the app's
`RELEASE_REQUEST_WEBHOOK_SECRET` secret and `RELEASE_REQUEST_WEBHOOK_URL`
variable (passed as `release_request_url`), and the brand's enrolment in
`platform-infra` (announce automation and release requests). No Port
credentials.

## Reusable Workflow — app-pr-checks.yml

The org's standard PR gate for app repos (conventional commit, lint,
type-check, build, test, advisory audit, base-layer lint, gitleaks, CI-gates
guard). The caller contract and every input are documented in the header of
`.github/workflows/app-pr-checks.yml`.

### Format check (opt-in, since v1.16.0)

`format-check: true` adds a **Format check** step to Test & Quality, right
after Lint, running `format-check-command` (default `pnpm format:check`, i.e.
`prettier --check .` in every app repo). It is a step rather than a job so it
costs no extra billed minute.

```yaml
    uses: Corey-Alan-Consulting/deploy-workflows/.github/workflows/app-pr-checks.yml@<sha> # v1.16.0
    with:
      format-check: true
```

Turn it on in the same PR that reformats the repo, and list that formatting
commit in `.git-blame-ignore-revs` so `git blame` skips it.

## Org conformance

`conformance.yml` runs as the required **Workflow conformance** check on app
repos through the org ruleset, which reads it at `@main`: a change here applies
fleet-wide on merge, with no release. Its rules are tested by the
`conformance rules` PR check (`tests/`).

### Trivy ignore files

Accepted Trivy findings go in `.trivyignore.yaml`, one entry per finding, each
with a reason and an expiry:

```yaml
vulnerabilities:          # or misconfigurations, secrets, licenses, crypto
  - id: CVE-2026-12345
    paths: [package.json]   # optional; or purls
    statement: Why this is acceptable, and what ends it.
    expired_at: 2027-01-15  # unquoted YYYY-MM-DD, at most 90 days out
```

The check fails a PR when, in any tracked `.trivyignore.yaml`/`.yml`:

- an entry's `statement` is missing or under 20 characters;
- `expired_at` is missing, not an unquoted `YYYY-MM-DD` date (Trivy rejects a
  quoted one), already past, or more than 90 days from today;
- an entry or section uses a key Trivy does not know (`expiredAt`, `expires`, …),
  since Trivy drops it silently.

A plain `.trivyignore` may not hold entries: it has no statement field and Trivy
applies it to every scan with no flag. These are the same terms as the
dependency-review exceptions read by `security-gate.yml`. An entry that lapses fails
every PR in the repo until it is renewed with a fresh review or removed.

## Org PR security gate

`.github/workflows/security-gate.yml` runs on every PR in every app repo as an
org-ruleset required workflow (ruleset "PR security gate"), the same way
conformance does. It runs dependency review and fails on HIGH or CRITICAL
advisories in dependencies the PR adds or changes, in any scope. Findings
already on main belong to the daily `trivy-main-scan.yml`.

Exceptions live in the app repo's `.github/dependency-review-exceptions.yml`:

```yaml
exceptions:
  - ghsa: GHSA-xxxx-xxxx-xxxx
    statement: Why this is acceptable, and what ends it.
    expires: 2026-12-31   # at most 90 days out
```

A malformed or expired entry fails the gate. Since v1.15.0, `app-pr-checks.yml`
no longer runs its own dependency review; its "Security Scan" job keeps the
advisory `pnpm audit` and the base-layer update lint.

## Renovate Preset

Shared dependency-update policy for all repos. Reference it from each repo's
`renovate.json`:

```json
{ "extends": ["github>Corey-Alan-Consulting/deploy-workflows:renovate-config"] }
```

It provides:

- **Private-registry auth** for restricted `@corey-alan-consulting/*` packages via
  a read-only `NPM_READ_TOKEN` injected by the Renovate runner (never committed —
  the preset is public and holds no secret).
- **Automerge of first-party packages** (`@corey-alan-consulting/**`) on green CI
  after a 1-day release age, so internal package bumps flow with no manual work.
- **Grouped Auth.js bumps** (`next-auth`, `@auth/*`) so the beta convergence stays
  coordinated across repos.
- **Majors on request**: non-Actions majors open only when ticked on the
  Dependency Dashboard; security fixes still open on their own.
- **Dockerfile pins**: exact `pkg@x.y.z` pins on `npm install`/`pnpm add` lines in
  `Dockerfile.prebuilt`, `.migrate` and `.worker` move in the same branch as
  `package.json`.
- **Holds** (`allowedVersions`, which also hide security fixes for that package):
  see the `HOLD:` rules in `renovate-config.json`.
- **Monthly schedule** for the low-traffic repos listed in `matchRepositories`.

Run **one** bot: standardize on Renovate and disable Dependabot *version* updates
(keep its security alerts). The same read-only token serves local installs
(`~/.npmrc`), CI installs, and Renovate — rotate it in one place.
