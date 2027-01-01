# Runbook: Fatal Server Events

## Alert Summary

- **Alert Policy**: `[Namesis] Fatal Server Events` (`monitoring/alert-policies/fatal-server-events.json`)
- **Log-Based Metric**: `namesis_fatal_server_events` (`monitoring/log-metrics/fatal-server-events.json`, label `event`)
- **Severity**: `critical`
- **Condition**: Sum of fatal server log events `> 0` in any 60s alignment window (`duration: 0s`, `autoClose: 1800s`)
- **Service**: Cloud Run `namesis` (`europe-west3`, project `famous-continuum-5c43l`)
- **Tracked Events** (`server/lifecycle.ts`):
  - `server.error` (`severity="ERROR"`) — HTTP server listener fault
  - `server.uncaught_exception` (`severity="ERROR"`) — uncaught synchronous exception
  - `server.unhandled_rejection` (`severity="ERROR"`) — unhandled Promise rejection
  - `server.shutdown` with `ok: false` — failed or timed-out graceful shutdown (`closeErr` or `timedOut: true`)

## Impact and SLO

- **User Impact**: Active Cloud Run instances begin draining (`draining: true`), close active SSE streams, and exit with a non-zero exit code. In-flight requests can fail with HTTP 5xx and in-memory rooms on affected instances are lost.
- **SLO Impact**: Directly burns the **99.5% 28-day availability SLO** (`namesis-availability-28d`, `monitoring/slos/cloud-run-availability.json`) when requests receive 5xx responses or fail during instance restarts.

## Triage Steps

### 1. Query recent fatal lifecycle logs

Cloud Logging filter:

```text
resource.type="cloud_run_revision"
resource.labels.service_name="namesis"
resource.labels.location="europe-west3"
((jsonPayload.event=("server.error" OR "server.uncaught_exception" OR "server.unhandled_rejection") AND severity="ERROR") OR (jsonPayload.event="server.shutdown" AND jsonPayload.ok=false))
```

Fetch the latest matching entries with `gcloud`:

```bash
gcloud logging read \
  'resource.type="cloud_run_revision" AND resource.labels.service_name="namesis" AND resource.labels.location="europe-west3" AND ((jsonPayload.event=("server.error" OR "server.uncaught_exception" OR "server.unhandled_rejection") AND severity="ERROR") OR (jsonPayload.event="server.shutdown" AND jsonPayload.ok=false))' \
  --project=famous-continuum-5c43l \
  --limit=25 \
  --format='table(timestamp,resource.labels.revision_name,jsonPayload.event,jsonPayload.reason,jsonPayload.errorName,jsonPayload.errorMessage,jsonPayload.timedOut,jsonPayload.exitCode)'
```

### 2. Classify the failure event

- **`server.uncaught_exception` / `server.unhandled_rejection`**: Inspect `jsonPayload.errorName`, `jsonPayload.errorMessage`, and preceding logs from the same `resource.labels.revision_name` to check whether a recent deployment introduced a regression.
- **`server.error`**: Check for listener/socket faults during startup or runtime (for example port binding or runtime environment misconfiguration).
- **`server.shutdown` with `ok: false`**:
  - If `jsonPayload.timedOut=true`, active HTTP/SSE connections or `closeRelayStore()` did not finish within the shutdown grace window. Check `jsonPayload.closedStreams` and Redis connectivity.
  - If `jsonPayload.errorName` is populated, `server.close()` or `closeRelayStore()` threw during teardown.

### 3. Check whether failures correlate with a recent revision

```bash
gcloud run revisions list \
  --service=namesis \
  --project=famous-continuum-5c43l \
  --region=europe-west3 \
  --limit=5 \
  --format='table(metadata.name,metadata.creationTimestamp,status.conditions[0].status)'
```

Check if `/api/ready` is also returning 503 (see [ready-503-failures.md](./ready-503-failures.md)).

## Mitigation and Rollback

### 1. Roll back to the previous healthy Cloud Run revision

If fatal events started after a recent deploy or affect the latest revision, immediately shift 100% of traffic to the prior healthy revision:

```bash
gcloud run services update-traffic namesis \
  --project=famous-continuum-5c43l \
  --region=europe-west3 \
  --to-revisions="<PREVIOUS_HEALTHY_REVISION>=100"
```

### 2. Verify recovery

Confirm `/api/health` and `/api/ready` return HTTP 200 and no new fatal events appear over the next 5 minutes:

```bash
SERVICE_URL="$(gcloud run services describe namesis --project=famous-continuum-5c43l --region=europe-west3 --format='value(status.url)')"
curl -fsS "${SERVICE_URL}/api/health"
curl -fsS "${SERVICE_URL}/api/ready"
```

### 3. Capture follow-up context

Record the failing revision name, `jsonPayload.event`, `errorName`, `errorMessage`, and commit SHA (from GitHub Actions Deploy workflow runs) before opening a fix PR.

## Escalation

- If fatal events continue after rolling back to a known-good revision (indicating an external dependency or Cloud Run platform issue), escalate via the repository's on-call incident channel and open a high-priority GitHub issue in `shahakz11/Namesis` with the sanitized log excerpts and revision timeline.
- If GCP Cloud Run itself is degraded in `europe-west3`, check the Google Cloud Service Health dashboard and document the GCP incident ID.
