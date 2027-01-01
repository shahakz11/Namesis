# 0006: Declarative Monitoring, SLSA Provenance & Canary Deploy

- **Status:** Accepted *(retroactive record of shipped architecture)*
- **Date:** 2027-01-01
- **Scope:** `.github/workflows/deploy.yml`, `.github/workflows/sync_monitoring.yml`, `monitoring/`, `docs/runbooks/`, `scripts/sync-monitoring.mjs`, `scripts/smoke-check-server.mjs`

## Context

Namesis runs its Node.js static and multiplayer relay server (`namesis`) on Google Cloud Run (`famous-continuum-5c43l` / `europe-west3`) with a 99.5% 28-day availability SLO (`monitoring/slos/cloud-run-availability.json`). Direct `gcloud run deploy` pushes that immediately route 100% of production traffic risk exposing broken revisions, leaking source maps, deploying unverified build artifacts, or letting Cloud Monitoring alerts and incident runbooks drift out of sync with live infrastructure.

## Decision Drivers

- **Zero-downtime release verification:** Verify every new Cloud Run revision against live startup/readiness/liveness probes before routing user traffic to it.
- **Supply-chain integrity & sourcemap privacy:** Cryptographically attest the exact compiled release bundle while keeping hidden `.map` files out of public `dist/`.
- **Least-privilege CI & Workload Identity Federation (WIF):** Avoid long-lived GCP JSON keys and isolate production secrets strictly to `main` in the GitHub `production` environment.
- **Drift-free observability and actionable alerts:** Manage Cloud Monitoring resources as version-controlled JSON with mandatory linked runbooks under `docs/runbooks/`.

## Considered Options

1. **Declarative monitoring sync + SHA-256/SLSA attestation + `--no-traffic` Cloud Run canary deploy (Chosen):** Validate monitoring JSON and runbooks offline on PRs, reconcile via WIF on `main`, attest deterministic SHA-256 checksums with `actions/attest-build-provenance`, and smoke-test a tagged `--no-traffic` revision before shifting 100% traffic.
2. **Direct 100%-traffic `gcloud run deploy` on every push to `main`:** Simpler workflow, but sends live traffic to unverified revisions and skips build provenance attestation.
3. **Terraform / Pulumi for Cloud Monitoring:** Industry-standard IaC, but requires remote state storage, provider version upgrades, and heavier CI tooling for a compact set of Cloud Monitoring JSON definitions.
4. **Console-managed Cloud Monitoring alerts:** Quick to click together, but impossible to review in PRs, prone to silent drift, and disconnected from repository runbooks.

## Decision Outcome

Chosen option: **Declarative Cloud Monitoring sync with validated runbooks, SHA-256 release manifests with SLSA build provenance, and staged `--no-traffic` Cloud Run canary rollouts**.

- **Declarative monitoring & runbook validation (`monitoring/`, `docs/runbooks/`, `scripts/sync-monitoring.mjs`, `.github/workflows/sync_monitoring.yml`):**
  - `monitoring/config.json` scopes managed resources (`[Namesis]`, `managed_by=namesis-monitoring-sync`, `namesis_`) so sync never modifies unmanaged resources and never deletes resources.
  - `monitoring/` declares uptime checks, log-based metrics, the 28-day availability SLO, and 5 alert policies; every alert policy must reference an existing runbook in `docs/runbooks/` (`fatal-server-events.md`, `high-room-utilization.md`, `ready-503-failures.md`, `telemetry-client-crash-spike.md`, `uptime-ready-failure.md`), verified offline by `node scripts/sync-monitoring.mjs --validate-only` on PRs.
  - Scheduled runs (`15 6 * * *`) and `dry_run: true` dispatches audit drift read-only (`DRY_RUN=true`); pushes to `main` or `dry_run: false` reconcile live Cloud Monitoring resources via WIF in the `production` environment.
- **SLSA provenance & staged canary deploy (`.github/workflows/deploy.yml`, `scripts/smoke-check-server.mjs`):**
  - PRs run the read-only `deploy-pr-verification` gate (`contents: read`) verifying build, hidden sourcemap stripping, `npm prune --omit=dev`, and local `npm run smoke:server`.
  - Production deploys (`deploy-production`) require manual `workflow_dispatch` on `refs/heads/main` bound to the `production` environment with fail-closed WIF secret preflight (`GCP_WORKLOAD_IDENTITY_PROVIDER`, `GCP_SERVICE_ACCOUNT`).
  - After `npm run check` and `npm run build:deploy`, the workflow archives `dist/**/*.map` as a private CI artifact, verifies zero `sourceMappingURL=` references remain in `dist/assets/*.js`, strips `.map` files, generates a deterministic SHA-256 manifest (`LC_ALL=C sort` + `sha256sum`) over `dist/` and `dist-server/`, uploads it (`retention-days: 30`), and signs an SLSA build provenance attestation via commit-SHA-pinned `actions/attest-build-provenance`.
  - `gcloud alpha run deploy` stages the revision with `--no-traffic` and a run-scoped tag (`canary-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}`), resolves the revision and tagged URL, runs `scripts/smoke-check-server.mjs --url "${TAGGED_URL}"`, promotes `--to-revisions="${NEW_REVISION}=100"` only on success, and removes the temporary canary tag in an `if: always()` step.

## Consequences

### Positive

- Broken revisions fail at the tagged `--no-traffic` smoke check without impacting live users, and rollback is a single `gcloud run services update-traffic` command.
- Every production release has an immutable SHA-256 manifest and verifiable SLSA provenance attestation (`gh attestation verify`), while hidden sourcemaps remain private.
- Alert policies cannot merge without a matching incident runbook under `docs/runbooks/`, and daily dry-run audits detect console drift automatically.

### Negative

- Production releases require manual `workflow_dispatch` execution and take longer than a direct deploy due to checksum generation, attestation, canary staging, and remote smoke-check retries.
- `scripts/sync-monitoring.mjs` is custom glue code maintained in-repo (covered by `tests/sync-monitoring.test.ts`), and the non-destructive guardrail means retiring a managed Cloud Monitoring resource requires explicit manual cleanup in GCP.

## Code References

- `.github/workflows/deploy.yml` — PR deploy verification gate, hidden sourcemap handling, SHA-256 manifest, `actions/attest-build-provenance`, and `--no-traffic` Cloud Run canary rollout
- `.github/workflows/sync_monitoring.yml` — Offline monitoring validation on PRs and WIF-authenticated drift audit / live reconciliation on `main`
- `monitoring/config.json` — Cloud Run project/region/service scope and managed resource prefixes/labels
- `scripts/sync-monitoring.mjs` — Offline validator (`--validate-only`), canonical diffing, and Cloud Monitoring/Logging sync engine
- `scripts/smoke-check-server.mjs` — Local and remote canary smoke checker (`/api/health`, `/api/ready`, `HEAD /`)
- `docs/runbooks/README.md` — Operational alert runbook index and Cloud Run rollback procedures
