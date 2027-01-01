# Runbook: Readiness Check HTTP 503 Failures

## Alert Summary

- **Alert Policy**: `[Namesis] Readiness Check HTTP 503 Failures` (`monitoring/alert-policies/ready-503-failures.json`)
- **Log-Based Metric**: `namesis_ready_503_errors` (`monitoring/log-metrics/ready-503-errors.json`)
- **Severity**: `critical`
- **Condition**: Count of `ready.check` HTTP 503 (`severity="ERROR"`) logs `> 0` sustained for 2 minutes (`duration: 120s`, `alignmentPeriod: 60s`, `autoClose: 1800s`)
- **Service**: Cloud Run `namesis` (`europe-west3`, project `famous-continuum-5c43l`)
- **Endpoint**: `GET /api/ready` (`handleReadyRequest` in `server/health.ts`)

## Impact and SLO

- **User Impact**: Cloud Run and external uptime probes see the service as degraded (`503 SERVICE_UNAVAILABLE`). Rooms backed by Redis cannot be read or written, or instances cannot serve `index.html`.
- **SLO Impact**: Sustained 503 responses directly consume the **99.5% 28-day availability SLO** (`namesis-availability-28d`, `monitoring/slos/cloud-run-availability.json`) and will also trigger [uptime-ready-failure.md](./uptime-ready-failure.md).

## Triage Steps

### 1. Inspect `ready.check` 503 logs to isolate the failing gate

`handleReadyRequest` (`server/health.ts`) computes `ready = store.ready && !draining && indexHtmlReadable`. Query the structured fields to see which gate failed:

Cloud Logging filter:

```text
resource.type="cloud_run_revision"
resource.labels.service_name="namesis"
resource.labels.location="europe-west3"
jsonPayload.event="ready.check"
jsonPayload.status=503
severity="ERROR"
```

```bash
gcloud logging read \
  'resource.type="cloud_run_revision" AND resource.labels.service_name="namesis" AND resource.labels.location="europe-west3" AND jsonPayload.event="ready.check" AND jsonPayload.status=503 AND severity="ERROR"' \
  --project=famous-continuum-5c43l \
  --limit=25 \
  --format='table(timestamp,resource.labels.revision_name,jsonPayload.draining,jsonPayload.indexHtmlReadable,jsonPayload.storeType,jsonPayload.storeReady,jsonPayload.rssBytes,jsonPayload.heapUsedBytes)'
```

### 2. Diagnose by failing field

- **`draining: true`**:
  - Instances are shutting down (deployment rollout, scale-down, or crash loop).
  - Check for concurrent `server.shutdown` or fatal crash logs (see [fatal-server-events.md](./fatal-server-events.md)).
- **`indexHtmlReadable: false`**:
  - The container image is missing `dist/index.html` or cannot read it from disk.
  - This indicates a broken build/deploy artifact; roll back the Cloud Run revision immediately.
- **`storeReady: false`**:
  - Check `jsonPayload.storeType` (`redis` vs `memory`).
  - For `storeType="redis"`, `checkReadiness()` in `server/store.ts` returns `ready: false` when:
    1. The Redis client is closed or `client.status` is `"end"`, `"close"`, or `"reconnecting"`.
    2. `client.ping()` does not return `"PONG"` within `DEFAULT_PING_TIMEOUT_MS` (`2000ms`), emitting a `server.store.redis_ping` warning log (`failureStage: "readiness_ping"`).
  - Query Redis readiness diagnostic logs:

```bash
gcloud logging read \
  'resource.type="cloud_run_revision" AND resource.labels.service_name="namesis" AND resource.labels.location="europe-west3" AND (jsonPayload.event="server.store.redis_ping" OR jsonPayload.event="health.ready.store_probe")' \
  --project=famous-continuum-5c43l \
  --limit=25 \
  --format='table(timestamp,resource.labels.revision_name,jsonPayload.event,jsonPayload.failureStage,jsonPayload.reason,jsonPayload.errorMessage)'
```

### 3. Probe `/api/ready` directly

```bash
SERVICE_URL="$(gcloud run services describe namesis --project=famous-continuum-5c43l --region=europe-west3 --format='value(status.url)')"
curl -iS "${SERVICE_URL}/api/ready"
```

## Mitigation and Rollback

### If `indexHtmlReadable: false` or a recent revision caused crash-loop `draining: true`

Roll back Cloud Run traffic to the last known-good revision:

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

### If `storeReady: false` with `storeType: "redis"`

1. Check managed Redis health, memory usage, connection limits, and VPC connector/network reachability for `REDIS_URL`.
2. Verify that `REDIS_URL` on the Cloud Run service was not altered or rotated without updating the service configuration:

```bash
gcloud run services describe namesis \
  --project=famous-continuum-5c43l \
  --region=europe-west3 \
  --format='yaml(spec.template.spec.containers[0].env)'
```

3. If Redis is healthy but the current revision cannot reconnect (e.g., bad config or client regression), roll back to the previous healthy revision.
4. Confirm recovery by verifying `GET /api/ready` returns HTTP `200` with `"ok":true` and `"store":{"ready":true,...}`.

## Escalation

- If Redis remains unreachable or `PING` continues timing out after verifying network/credentials, escalate to the infrastructure/database owner and track the incident in a high-priority GitHub issue in `shahakz11/Namesis`.
- If `uptime-ready-failure` is also firing, coordinate mitigation with [uptime-ready-failure.md](./uptime-ready-failure.md).
