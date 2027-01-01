# Runbook: Client Crash Rate Spike (telemetry.error)

## Alert Summary

- **Alert Policy**: `[Namesis] Client Crash Rate Spike (telemetry.error)` (`monitoring/alert-policies/telemetry-client-crash-spike.json`)
- **Log-Based Metric**: `namesis_telemetry_client_crashes` (`monitoring/log-metrics/telemetry-client-crashes.json`, label `kind`)
- **Severity**: `warning`
- **Condition**: Sum of fatal client `telemetry.error` logs (`severity="ERROR"`) `> 10` in a 5-minute window (`alignmentPeriod: 300s`, `duration: 60s`, `autoClose: 1800s`)
- **Service**: Cloud Run `namesis` (`europe-west3`, project `famous-continuum-5c43l`)
- **Fatal Client Crash Kinds** (`server/telemetry.ts`):
  - `mount_error`
  - `boot_timeout`
  - `error`
  - `unhandledrejection`
  - `preload_error`
  - `diagnostic` with `level: "error"` (logged as `diagnosticLevel: "error"`)

## Impact and SLO

- **User Impact**: Players experience blank screens, failed app boot (`mount_error`, `boot_timeout`, `preload_error`), or runtime exceptions (`error`, `unhandledrejection`) in the browser.
- **SLO Impact**: Client-side crashes may not produce HTTP 5xx responses on Cloud Run, so they can degrade user experience even while the **99.5% 28-day availability SLO** (`namesis-availability-28d`, `monitoring/slos/cloud-run-availability.json`) remains green.

## Triage Steps

### 1. Query `telemetry.error` logs at `ERROR` severity

Cloud Logging filter:

```text
resource.type="cloud_run_revision"
resource.labels.service_name="namesis"
resource.labels.location="europe-west3"
jsonPayload.event="telemetry.error"
severity="ERROR"
```

Fetch recent crash records grouped visually by `kind`, `release`, `phase`, and `message`:

```bash
gcloud logging read \
  'resource.type="cloud_run_revision" AND resource.labels.service_name="namesis" AND resource.labels.location="europe-west3" AND jsonPayload.event="telemetry.error" AND severity="ERROR"' \
  --project=famous-continuum-5c43l \
  --limit=50 \
  --format='table(timestamp,jsonPayload.kind,jsonPayload.release,jsonPayload.phase,jsonPayload.path,jsonPayload.name,jsonPayload.message)'
```

### 2. Group and isolate the regression

- **Group by `release`**: Check whether crashes are concentrated on the newest deployed `release` SHA or spread across older cached PWA clients.
- **Group by `kind` and `phase`**:
  - `preload_error` / `boot_timeout` / `mount_error`: Usually caused by missing/mismatched hashed Vite assets, stale Service Worker cache after a deploy, or broken boot script initialization.
  - `error` / `unhandledrejection`: Inspect `jsonPayload.name`, `jsonPayload.message`, `jsonPayload.path`, and `jsonPayload.stack`.
  - `diagnostic` (`diagnosticLevel="error"`): Inspect `jsonPayload.scope` and `jsonPayload.metadata` for subsystem failures.
- **Filter out single-client noise**: Check `jsonPayload.ipHash` and `jsonPayload.sessionId` to verify whether >10 errors came from one broken browser/extension or multiple distinct users.

### 3. Symbolicate minified stack traces (when needed)

Production builds strip `.map` files from `dist/` and archive hidden sourcemaps as a private GitHub Actions artifact (`sourcemaps-<sha>-<run_id>-<run_attempt>`) on the corresponding `.github/workflows/deploy.yml` run. Download that artifact for the affected `release` SHA to map minified frames back to TypeScript sources.

## Mitigation and Rollback

### 1. Roll back the client/server release on Cloud Run

If crashes affect multiple users on the latest `release`, immediately roll back Cloud Run traffic to the previous healthy revision (which serves both the backend and the static client bundle):

```bash
gcloud run revisions list \
  --service=namesis \
  --project=famous-continuum-5c43l \
  --region=europe-west3 \
  --limit=5

gcloud run services update-traffic namesis \
  --project=famous-continuum-5c43l \
  --region=europe-west3 \
  --to-revisions="<PREVIOUS_HEALTHY_REVISION>=100"
```

### 2. Verify crash rate subsides

Re-run the `gcloud logging read` query after 5 minutes to confirm `telemetry.error` (`severity="ERROR"`) volume returns to baseline (<= 10 per 5 minutes) and verify the live app boots cleanly in a browser.

## Escalation

- If crashes persist across multiple releases (e.g., third-party browser update or external PeerJS/network failure), open a high-priority GitHub issue in `shahakz11/Namesis` with the top `kind`, `release`, `phase`, sanitized stack trace, and affected user count.
- If `telemetry.error` spikes coincide with backend 5xx errors, also triage [ready-503-failures.md](./ready-503-failures.md) and [fatal-server-events.md](./fatal-server-events.md).
