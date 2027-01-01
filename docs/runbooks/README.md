# Namesis Operational Alert Runbooks

Incident response index for the **Namesis** Cloud Run service (`namesis`) in region `europe-west3` (GCP project `famous-continuum-5c43l`).

## Service & SLO Overview

| Property | Value |
| --- | --- |
| Service | `namesis` (Cloud Run) |
| GCP Project | `famous-continuum-5c43l` |
| Region | `europe-west3` |
| Availability SLO | **99.5%** over a **28-day** rolling window (`2419200s`, ID: `namesis-availability-28d`) |
| 28-Day Error Budget | **0.5%** (~201.6 minutes / 3.36 hours of total 5xx unavailability per 28 days) |
| SLO Definition | `monitoring/slos/cloud-run-availability.json` |
| SLI Formula | Good requests (`run.googleapis.com/request_count` with `response_code_class != "5xx"`) / Total requests |

## Alert Policy Directory

| Alert Policy | Severity | Trigger Condition | Source Definition | Runbook |
| --- | --- | --- | --- | --- |
| `[Namesis] Fatal Server Events` | `critical` | Fatal server log count `> 0` in 1m (`duration: 0s`) | `monitoring/alert-policies/fatal-server-events.json` | [fatal-server-events.md](./fatal-server-events.md) |
| `[Namesis] Readiness Check HTTP 503 Failures` | `critical` | `ready.check` HTTP 503 count `> 0` for 2m | `monitoring/alert-policies/ready-503-failures.json` | [ready-503-failures.md](./ready-503-failures.md) |
| `[Namesis] Uptime Check Failure (/api/ready)` | `critical` | Multi-region `/api/ready` probe failures `> 1` for 2m | `monitoring/alert-policies/uptime-ready-failure.json` | [uptime-ready-failure.md](./uptime-ready-failure.md) |
| `[Namesis] High Room Utilization` | `warning` | `/api/health` room `utilizationPercent` p95 `> 80%` for 5m | `monitoring/alert-policies/high-room-utilization.json` | [high-room-utilization.md](./high-room-utilization.md) |
| `[Namesis] Client Crash Rate Spike (telemetry.error)` | `warning` | `telemetry.error` (`severity="ERROR"`) count `> 10` in 5m (sustained 1m) | `monitoring/alert-policies/telemetry-client-crash-spike.json` | [telemetry-client-crash-spike.md](./telemetry-client-crash-spike.md) |

## Severity Definitions

- **`critical`**: Direct or imminent user-facing outage or 5xx error budget burn against the 99.5% 28-day availability SLO. Begin triage immediately and prioritize service restoration (rollback or failover) over root-cause investigation.
- **`warning`**: Capacity saturation or client-side degradation that can escalate into an availability incident if unaddressed. Triage promptly to determine user impact, scale capacity, or roll back regressions.

## Common Cloud Run Commands

Resolve the live service URL and active revisions:

```bash
gcloud run services describe namesis \
  --project=famous-continuum-5c43l \
  --region=europe-west3 \
  --format='table(status.url,status.latestReadyRevisionName,status.traffic)'

gcloud run revisions list \
  --service=namesis \
  --project=famous-continuum-5c43l \
  --region=europe-west3 \
  --limit=5
```

Roll back 100% of traffic to a known-good revision:

```bash
gcloud run services update-traffic namesis \
  --project=famous-continuum-5c43l \
  --region=europe-west3 \
  --to-revisions="<PREVIOUS_HEALTHY_REVISION>=100"
```

Verify live endpoints after mitigation:

```bash
SERVICE_URL="$(gcloud run services describe namesis --project=famous-continuum-5c43l --region=europe-west3 --format='value(status.url)')"
curl -fsS "${SERVICE_URL}/api/health"
curl -fsS "${SERVICE_URL}/api/ready"
```

## Monitoring Sync & Validation

All alert policies in `monitoring/alert-policies/*.json` must link to an existing runbook under `docs/runbooks/<slug>.md`. Validate locally before opening a PR:

```bash
node scripts/sync-monitoring.mjs --validate-only
```
