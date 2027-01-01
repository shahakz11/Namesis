# AGENTS.md

Instructions for coding agents and maintainers working on **Namesis**. For human contributor onboarding, PR/issue templates, and auto-merge opt-out labels, see [CONTRIBUTING.md](CONTRIBUTING.md); for shipped milestones since `v1.0.0`, see [CHANGELOG.md](CHANGELOG.md). See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for system topology, module layer boundaries, file-size ratchets, internal-export checks, custom Biome catch rules, and dual TypeScript compilation targets, and [docs/adr/README.md](docs/adr/README.md) for Architecture Decision Records (ADRs) capturing the rationale and tradeoffs behind core subsystems.

## Runtime & Environment

- **Node.js 22 LTS** (`>=22.22.2`), matching `.nvmrc`, `package.json` (`engines.node`), `.github/workflows/ci.yml`, `.github/workflows/deploy.yml`, and `@types/node` `^22.20.8` in `package.json`.

## Local Verification (CI Parity)

Before pushing changes or opening a pull request, run the exact same verification sequence from the repository root as executed by `.github/workflows/ci.yml`, `.github/workflows/lint.yml`, `.github/workflows/deploy.yml`, `.github/workflows/sync_monitoring.yml`, and `.github/workflows/dependency-audit.yml`:

```bash
npm ci
npm run audit:prod
npm run audit
npm run typecheck
npm run check:exports
npm run check:arch
npm run check
pre-commit run --all-files
actionlint
node scripts/sync-monitoring.mjs --validate-only
npm test
npm run test:coverage
npm run build
npm run smoke:server
npm run test:e2e
npm run build:deploy
```

Command details:

- `npm ci` — installs dependencies from `package-lock.json` and runs `"prepare": "husky"` to configure `.husky/` git hooks.
- `npm run audit:prod` — runs `npm audit --omit=dev --audit-level=high` against production dependencies (blocking check in `.github/workflows/dependency-audit.yml`).
- `npm run audit` — runs `npm audit --audit-level=high` across all dependencies, blocking on high or critical advisories in production or `devDependencies` (blocking check in `.github/workflows/dependency-audit.yml`).
- `npm run typecheck` — runs `tsc --noEmit && tsc --noEmit -p tsconfig.server.json` against both the root `tsconfig.json` and `tsconfig.server.json`.
- `npm run check:exports` — runs `node scripts/check-internal-exports.mjs` to verify no `src/` or `server/` module exports symbols with zero external callers (blocking check in `.github/workflows/lint.yml`).
- `npm run check:arch` — runs `node scripts/check-architecture.mjs` to enforce layer import boundaries, acyclic module dependencies, and the ratcheted file-size ceilings (800 lines for production files in `src/` and `server/`, 1,500 lines for test files across `src/`, `server/`, `shared/`, `tests/`, and `e2e/`; see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)) (blocking check in `.github/workflows/lint.yml`).
- `npm run check` — runs unified strict Biome linting, formatting, and import-order checks with warnings treated as errors (`biome check --error-on-warnings .`). Use `npm run lint` or `npm run format:check` for ad-hoc checks and `npm run format` to auto-format.
- `pre-commit run --all-files` — runs the repository file hygiene hooks defined in `.pre-commit-config.yaml` (`trailing-whitespace`, `end-of-file-fixer`, `check-yaml`, `check-json`, `check-toml`, `check-merge-conflict`, and `check-added-large-files`), matching the `pre-commit` job in `.github/workflows/lint.yml` (pass `SKIP=actionlint pre-commit run --all-files` when running `actionlint` separately).
- `actionlint` — validates `.github/workflows/*.{yml,yaml}` files against GitHub Actions schemas and shellcheck rules (blocking check in `.github/workflows/lint.yml`).
- `node scripts/sync-monitoring.mjs --validate-only` — validates declarative Cloud Monitoring definitions in `monitoring/` offline without GCP credentials (matching the read-only `validate-monitoring` job in `.github/workflows/sync_monitoring.yml`).
- `npm test` — runs the Vitest unit test suite (`vitest run`).
- `npm run test:coverage` — runs the Vitest unit test suite with V8 coverage reporting (`vitest run --coverage`), generating `coverage/coverage-summary.json` and `coverage/lcov.info` and enforcing the configured baseline thresholds (blocking check in `.github/workflows/ci.yml`).
- `npm run build` — runs `tsc --noEmit && vite build && tsc -p tsconfig.server.json` (used for local bundling and Google Cloud Run deployments in `.github/workflows/deploy.yml`).
- `npm run smoke:server` — runs `node scripts/smoke-check-server.mjs`, booting the compiled server (`dist-server/server/index.js`) on an ephemeral port and verifying HTTP 200 responses on `GET /api/health`, `GET /api/ready` (`ok: true`, `status: "ok"`, `store.ready: true`), and `HEAD /` (`text/html`), matching the runtime smoke check in `.github/workflows/deploy.yml`.
- `npm run test:e2e:install` — installs the Playwright Chromium browser binary once locally (`playwright install chromium`) if it is not already cached under `~/.cache/ms-playwright`.
- `npm run test:e2e` — runs the Chromium Playwright E2E suite (`playwright test`) in `e2e/` against the compiled server (`dist-server/server/index.js`, auto-started by `playwright.config.ts` after `npm run build`).
- `npm run build:deploy` — runs `npm test && npm run build` (the test-gated deployment command configured in `.github/workflows/deploy.yml` and `vercel.json`; `vercel.json` also strips hidden `.map` files from `dist/` after `npm run build:deploy`).
- `npx lint-staged` — runs the configured pre-commit checks against currently staged files (`lint-staged.config.mjs`).

Both `npm run typecheck` and `npm run build` typecheck `src`, `server`, `shared`, `netlify`, `tests`, `e2e`, `vite.config.ts`, and `playwright.config.ts` with root `tsconfig.json`, and check `server/**/*.ts` and `shared/**/*.ts` (excluding `server/**/*.test.ts` and `shared/**/*.test.ts`) against `tsconfig.server.json`. All blocking commands (`npm run audit:prod`, `npm run audit`, `npm run typecheck`, `npm run check:exports`, `npm run check:arch`, `npm run check`, `pre-commit run --all-files`, `actionlint`, `node scripts/sync-monitoring.mjs --validate-only`, `npm test`, `npm run test:coverage`, `npm run build`, `npm run smoke:server`, `npm run test:e2e`, and `npm run build:deploy`) must exit with status `0`.

## Pre-Commit Hooks

Running `npm install` (or `npm ci`) automatically runs `"prepare": "husky"` and activates `.husky/pre-commit`.

- On `git commit`, `.husky/pre-commit` executes `npx lint-staged` first using `lint-staged.config.mjs`:
  - When Biome-supported files (`*.{js,jsx,mjs,cjs,ts,tsx,mts,cts,json,jsonc,css,html}`) are staged, `lint-staged` runs `biome check --error-on-warnings --no-errors-on-unmatched` (non-mutating strict lint, formatting, and import-order verification matching CI; files excluded by `biome.json` pass cleanly). If formatting checks fail, run `npm run format` to auto-format before committing.
  - When `.ts` or `.tsx` files are staged, `lint-staged` runs `npm run typecheck` (full strict `tsc --noEmit` using both `tsconfig.json` and `tsconfig.server.json`) and `vitest related --run --passWithNoTests` on the staged files.
  - When `scripts/**/*.mjs` files are staged, `lint-staged` runs `vitest related --run --passWithNoTests`; when `scripts/**/*.d.mts` files are staged, it runs `npm run typecheck`.
  - When `src/**/*.{ts,tsx}`, `server/**/*.{ts,tsx}`, or `scripts/check-internal-exports.mjs` are staged, `lint-staged` runs `npm run check:exports`.
  - When `src/**/*.{ts,tsx}`, `server/**/*.{ts,tsx}`, `shared/**/*.{ts,tsx}`, `scripts/check-architecture.mjs`, or `scripts/architecture-baseline.json` are staged, `lint-staged` runs `npm run check:arch`.
  - When `biome-plugins/*.grit` files are staged, `lint-staged` runs `npm run check`.
- After `lint-staged`, `.husky/pre-commit` runs staged-file hygiene and workflow checks without requiring Python `pre-commit` or Go `actionlint` binaries as hard prerequisites:
  - If `pre-commit` is installed on `PATH`, it runs `SKIP=actionlint pre-commit run --files` on staged files (matching `.github/workflows/lint.yml`).
  - If `pre-commit` is not installed, it runs the read-only Node fallback helper (`node scripts/check-staged-hygiene.mjs --staged --hint`) enforcing trailing whitespace (with `--markdown-linebreak-ext=md`), end-of-file newline (excluding `src/data/*Data.json`), merge conflict markers, JSON syntax (excluding `tsconfig*.json`), and the 1500 KB max file size limit, and prints an install hint for optional `pre-commit` tooling.
  - When staged files include `.github/workflows/*.{yml,yaml}`, it runs `actionlint` on those staged workflow files if installed on `PATH`, or prints a short reminder without aborting valid commits when `actionlint` is absent.
- `.husky/pre-commit` does not auto-mutate staged files during Biome or Node fallback checks—violations are reported and exit non-zero so contributors can inspect and stage fixes explicitly. Any non-zero exit code aborts the commit. Do not bypass hooks or suppress check errors.

## Branch Protection & PR Automation Secrets

Declarative branch protection for `main` is defined in `.github/rulesets/main-branch-protection.json` (corresponding to live GitHub ruleset `30523556`). It enforces `strict_required_status_checks_policy: true` alongside all four required status checks (`CI Gate (All Tests & Builds)`, `Lint Gate (All Checks)`, `Deploy PR Verification Gate`, and `npm Audit`).

Both governance workflows keep least-privilege `GITHUB_TOKEN` permissions (`permissions: contents: read`). Never commit tokens or credentials to the repository; store them only under **Settings -> Secrets and variables -> Actions**.

- `.github/workflows/sync_branch_protection.yml` uses `GITHUB_TOKEN` by default for read-only drift audits (`schedule` and `workflow_dispatch` with `dry_run: true`) and for initial drift detection on apply runs (`push` and `dry_run: false`). `ADMIN_RULESET_TOKEN` is required only for automated write reconciliation (`PUT`/`POST`) when drift exists on an apply run. If drift exists during a dry run—or during an apply run when `ADMIN_RULESET_TOKEN` is unset—the workflow prints the exact field-level diff and fails closed (exit `1` with an `::error::` annotation and `GITHUB_STEP_SUMMARY` note).
- `.github/workflows/auto-update-prs.yml` and `.github/workflows/auto-merge-prs.yml` require `PR_AUTO_UPDATE_TOKEN` and fail closed (exit `1` with an `::error::` annotation and `GITHUB_STEP_SUMMARY` note) whenever the secret is unset.

| Secret | Workflow | Fine-Grained PAT Repository Permissions (`shahakz11/Namesis`) | Purpose |
| --- | --- | --- | --- |
| `ADMIN_RULESET_TOKEN` | `.github/workflows/sync_branch_protection.yml` | **Administration: Read and write** | Optional for scheduled/`dry_run: true` read-only audits (which run on `GITHUB_TOKEN`); required only for automated write reconciliation (`PUT`/`POST`) on `push` or `workflow_dispatch` (`dry_run: false`) when live ruleset `30523556` drifts from `.github/rulesets/main-branch-protection.json`. |
| `PR_AUTO_UPDATE_TOKEN` | `.github/workflows/auto-update-prs.yml`, `.github/workflows/auto-merge-prs.yml` | **Contents: Read and write**, **Pull requests: Read and write** | Automatically enables GitHub auto-merge on eligible same-repo non-draft PRs (unless labeled `no-auto-merge` or `do-not-merge`) and actively disables auto-merge whenever `no-auto-merge` or `do-not-merge` is applied, so eligible PRs merge once all required checks pass with no merge conflicts; also updates eligible open PRs (excluding those labeled `no-auto-merge` or `do-not-merge`) after pushes to `main` so required status checks re-run. |

Note: `PR_AUTO_UPDATE_TOKEN` intentionally omits `Workflows: Read and write` to preserve least privilege; PRs that modify `.github/workflows/*` are logged with a warning and skipped for manual update.

### Provisioning Tokens & Manual Drift Remediation

1. **Automated reconciliation (recommended):** Create or rotate the fine-grained PATs scoped only to `shahakz11/Namesis` with the permissions listed above and save them as repository Actions secrets (`ADMIN_RULESET_TOKEN` and `PR_AUTO_UPDATE_TOKEN`), then open **Actions -> Sync Branch Protection -> Run workflow**, set `dry_run` to `false`, and run it to synchronize live ruleset `30523556` with `.github/rulesets/main-branch-protection.json`.
2. **Manual remediation for live ruleset `30523556` (without provisioning `ADMIN_RULESET_TOKEN`):** Open **Settings -> Rules -> Rulesets -> Main Branch Protection** (`30523556`) on `shahakz11/Namesis`, enable **Require branches to be up to date before merging** (`strict_required_status_checks_policy: true`), and ensure all four required status checks are listed (`CI Gate (All Tests & Builds)`, `Lint Gate (All Checks)`, `Deploy PR Verification Gate`, and `npm Audit`), then save changes.
3. Confirm zero drift by running **Sync Branch Protection** with `dry_run: true` (works with `GITHUB_TOKEN` alone) or verifying the next scheduled `06:00 UTC` audit exits `0`.
4. Confirm automatic PR updates by pushing to `main` (or running **Actions -> Auto-Update PRs -> Run workflow**) and verifying eligible open non-draft PRs update and re-run `CI Gate (All Tests & Builds)`, `Lint Gate (All Checks)`, `Deploy PR Verification Gate`, and `npm Audit`.

### Google Cloud Run Production Deployment & Monitoring Secrets

Production deployments in `.github/workflows/deploy.yml` (`deploy-production`) are restricted to `refs/heads/main` (blocking manual `workflow_dispatch` runs from non-`main` branches), bound to the GitHub `production` environment, and authenticate via Workload Identity Federation (`permissions: contents: read`, `id-token: write`, `attestations: write` scoped strictly to `deploy-production`; top-level workflow permissions and `deploy-pr-verification` remain read-only `contents: read`). Before `actions/checkout`, `deploy-production` runs a fail-closed secret preflight step (`Verify GCP deployment secrets`) that checks both `GCP_WORKLOAD_IDENTITY_PROVIDER` and `GCP_SERVICE_ACCOUNT`, emitting an `::error::` annotation and `GITHUB_STEP_SUMMARY` note listing every missing secret and exiting `1` if either is unset.

Cloud Monitoring synchronization in `.github/workflows/sync_monitoring.yml` follows the same isolation pattern: top-level workflow permissions remain `contents: read`, the read-only `validate-monitoring` job runs `node scripts/sync-monitoring.mjs --validate-only` on all configured triggers (`pull_request`, `push`, `schedule`, and `workflow_dispatch`) with `contents: read` only (no `id-token`, no `environment`, and no GCP secrets), and the `sync-monitoring` job is gated behind `needs: validate-monitoring`, `if: github.ref == 'refs/heads/main' && github.event_name != 'pull_request'`, `environment: production`, and `permissions: contents: read` + `id-token: write`. Before `actions/checkout`, `sync-monitoring` runs a fail-closed secret preflight step (`Verify GCP monitoring secrets`) checking `GCP_WORKLOAD_IDENTITY_PROVIDER` and `GCP_SERVICE_ACCOUNT` and writing an `::error::` annotation and `GITHUB_STEP_SUMMARY` note referencing the `production` environment if either is missing. On `schedule` or `workflow_dispatch` with `dry_run: true`, it audits drift in read-only mode (`DRY_RUN=true`); on `push` to `main` or `workflow_dispatch` with `dry_run: false`, it reconciles live Cloud Monitoring resources (`DRY_RUN=false`).

After archiving hidden sourcemaps (`sourcemaps-${{ github.sha }}-${{ github.run_id }}-${{ github.run_attempt }}`), verifying no `dist/assets/*.js` file contains `sourceMappingURL=`, and stripping `.map` files from `dist/`, `deploy-production` generates a deterministic SHA-256 checksum manifest (`LC_ALL=C sort` + `sha256sum`) for all compiled files in `dist/` and `dist-server/` at `${{ runner.temp }}/release-checksums.sha256` (failing closed if no compiled files are found or the manifest is empty), uploads it as the `release-checksums-${{ github.sha }}-${{ github.run_id }}-${{ github.run_attempt }}` CI artifact (30-day retention, `overwrite: false`), and publishes a signed SLSA build provenance attestation via commit-SHA-pinned `actions/attest-build-provenance` so Cloud Run never deploys an unattested bundle. Next, it runs `npm prune --omit=dev` followed by a local `npm run smoke:server` check before authenticating to GCP. During deployment, `gcloud alpha run deploy` stages the new revision with `--no-traffic` and a run-scoped tag (`canary-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}`), resolves the new revision name and tagged URL from `gcloud run services describe` (failing closed if either is empty), runs `scripts/smoke-check-server.mjs` against the tagged URL, promotes `${NEW_REVISION}=100` via `gcloud run services update-traffic` only after smoke checks pass, and removes the temporary canary tag in an `if: always()` cleanup step.

| Secret / Variable | Scope | Purpose |
| --- | --- | --- |
| `GCP_WORKLOAD_IDENTITY_PROVIDER` | Repository / `production` environment secret | Workload Identity Provider resource name used by `google-github-actions/auth` in `.github/workflows/deploy.yml` and `.github/workflows/sync_monitoring.yml`. |
| `GCP_SERVICE_ACCOUNT` | Repository / `production` environment secret | Service account email authorized to deploy the `namesis` Cloud Run service (`famous-continuum-5c43l` / `europe-west3`) and reconcile Cloud Monitoring resources in `.github/workflows/sync_monitoring.yml`. |
| `MONITORING_SERVICE_HOST` | Optional repository / `production` environment variable | Optional hostname or HTTPS URL override for the `/api/ready` uptime check in `.github/workflows/sync_monitoring.yml`; when unset, the workflow falls back to `gcloud run services describe` (`status.url`). |
| `MONITORING_NOTIFICATION_CHANNELS` | Optional repository / `production` environment secret or variable | Optional comma-separated Cloud Monitoring notification channel resource names (`projects/famous-continuum-5c43l/notificationChannels/...`) attached to alert policies in `.github/workflows/sync_monitoring.yml` (secret takes precedence over variable when both are set). |

#### Provisioning & Manual Verification

1. Under **Settings -> Environments**, open or create the `production` environment and configure **Deployment branches and tags** to **Selected branches and tags**, adding a branch rule for `main` only (defense-in-depth alongside the `github.ref == 'refs/heads/main'` job guard so `workflow_dispatch` runs from non-`main` branches cannot access production secrets).
2. Configure `GCP_WORKLOAD_IDENTITY_PROVIDER` and `GCP_SERVICE_ACCOUNT` in `production` environment secrets (or repository Actions secrets), and optionally configure `MONITORING_SERVICE_HOST` (variable) and `MONITORING_NOTIFICATION_CHANNELS` (secret or variable) in the `production` environment. Never commit these values to the repository.
3. Open **Actions -> Deploy -> Run workflow** (`workflow_dispatch`) targeting `main` and confirm `Build & Deploy to Cloud Run` completes `Verify GCP deployment secrets`, `npm run check`, `npm run build:deploy`, `Archive hidden sourcemaps as private CI artifact`, `Verify hidden sourcemaps and strip from deployed dist bundle`, `Generate SHA-256 release checksum manifest`, `Upload SHA-256 release checksum manifest`, `Attest build provenance for release checksum manifest`, `npm prune --omit=dev`, `npm run smoke:server`, staged `--no-traffic` `gcloud alpha run deploy` (`--tag="canary-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"`), tagged URL/revision resolution, remote `scripts/smoke-check-server.mjs` against the tagged URL, `gcloud run services update-traffic` (`--to-revisions="${NEW_REVISION}=100"`), and temporary canary tag cleanup with a green run.
4. Confirm the `sourcemaps-<sha>-<run_id>-<run_attempt>` and `release-checksums-<sha>-<run_id>-<run_attempt>` artifacts are attached to the workflow run, verify the SLSA build provenance attestation (under **Actions -> Attestations** or via `gh attestation verify release-checksums.sha256 --repo shahakz11/Namesis`), and confirm a deployment entry is recorded under the repository's **Deployments** view for the `production` environment.
5. Open **Actions -> Sync Cloud Monitoring -> Run workflow** (`workflow_dispatch`) targeting `main` (with `dry_run: true` for a read-only drift audit or `dry_run: false` to reconcile live resources) and confirm `Validate Monitoring Definitions` runs read-only offline validation first, followed by `Sync & Audit Cloud Monitoring` bound to the `production` environment.

## Guardrails

- Keep strict TypeScript compiler options in `tsconfig.json` and `tsconfig.server.json` intact.
- Do not remove, skip, or weaken existing Vitest unit tests or Biome lint rules to mask failures.
- Keep `.github/workflows/ci.yml` least-privilege (`permissions: contents: read`) and free of deployment secrets (Google Cloud Run deployment lives in `.github/workflows/deploy.yml`), and keep all workflows passing `actionlint`.
- Keep required branch-protection check names in `.github/rulesets/main-branch-protection.json` aligned with the workflow check jobs (`CI Gate (All Tests & Builds)`, `Lint Gate (All Checks)`, `Deploy PR Verification Gate`, and `npm Audit`).
