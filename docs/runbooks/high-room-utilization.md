# Runbook: High Room Utilization

## Alert Summary

- **Alert Policy**: `[Namesis] High Room Utilization` (`monitoring/alert-policies/high-room-utilization.json`)
- **Log-Based Metric**: `namesis_room_utilization_percent` (`monitoring/log-metrics/room-utilization-percent.json`, `DISTRIBUTION` extracting `jsonPayload.utilizationPercent`)
- **Severity**: `warning`
- **Condition**: p95 of `utilizationPercent` (`ALIGN_PERCENTILE_95`, `REDUCE_MAX`) `> 80%` sustained for 5 minutes (`duration: 300s`, `alignmentPeriod: 60s`, `autoClose: 1800s`)
- **Service**: Cloud Run `namesis` (`europe-west3`, project `famous-continuum-5c43l`)
- **Defaults**: In-memory store caps rooms at `DEFAULT_MAX_MEMORY_ROOMS = 250` (`server/room/types.ts`), with `ROOM_TTL_MS = 2h` and `IDLE_ROOM_TTL_MS = 15m`

## Impact and SLO

- **User Impact**: Approaching 100% room capacity causes new room creation requests (`host_open`) to be rejected once `activeRooms >= maxRooms`. High concurrency can also saturate SSE stream limits (`sseGlobalRejections`), degrading real-time updates for players.
- **SLO Impact**: Warning signal before user-facing errors escalate into 5xx responses against the **99.5% 28-day availability SLO** (`namesis-availability-28d`, `monitoring/slos/cloud-run-availability.json`).

## Triage Steps

### 1. Inspect `/api/health` room and SSE counters in Cloud Logging

`handleHealthRequest` (`server/health.ts`) logs `activeRooms`, `maxRooms`, `utilizationPercent`, `storeType`, and SSE metrics (`activeStreams`, `maxGlobalStreams`, `streamUtilizationPercent`, `sseGlobalRejections`, `ssePerIpRejections`).

Cloud Logging filter:

```text
resource.type="cloud_run_revision"
resource.labels.service_name="namesis"
resource.labels.location="europe-west3"
jsonPayload.event="health.check"
```

```bash
gcloud logging read \
  'resource.type="cloud_run_revision" AND resource.labels.service_name="namesis" AND resource.labels.location="europe-west3" AND jsonPayload.event="health.check"' \
  --project=famous-continuum-5c43l \
  --limit=25 \
  --format='table(timestamp,resource.labels.revision_name,jsonPayload.storeType,jsonPayload.activeRooms,jsonPayload.maxRooms,jsonPayload.utilizationPercent,jsonPayload.activeStreams,jsonPayload.sseGlobalRejections)'
```

### 2. Probe `/api/health` directly

```bash
SERVICE_URL="$(gcloud run services describe namesis --project=famous-continuum-5c43l --region=europe-west3 --format='value(status.url)')"
curl -fsS "${SERVICE_URL}/api/health"
```

### 3. Determine traffic spike vs. room leak / abuse

- Check whether `storeType` is `"memory"` (capped at `DEFAULT_MAX_MEMORY_ROOMS = 250` per instance) or `"redis"`.
- Check `sseGlobalRejections` and `ssePerIpRejections`: non-zero `sseGlobalRejections` means SSE connections are also hitting capacity.
- Check Cloud Logging for spikes in `host_open` requests or rate-limit rejections (`429`), which may indicate abusive room creation rather than organic party-game traffic.
- Check instance memory (`rssBytes`, `heapUsedBytes` in `ready.check` logs) to ensure instances are not approaching OOM.

## Mitigation and Rollback

### 1. Short-term capacity relief on Cloud Run

If running in-memory mode or seeing high per-instance load, increase Cloud Run max instances / memory or adjust concurrency so traffic spreads across more instances:

```bash
gcloud run services update namesis \
  --project=famous-continuum-5c43l \
  --region=europe-west3 \
  --max-instances=10
```

### 2. Move to or verify external Redis store

For sustained multi-instance room capacity without per-instance 250-room memory limits, ensure `REDIS_URL` is configured on the Cloud Run service so instances share the external Redis relay store (`server/store.ts`).

### 3. Roll back if a recent change broke room expiration

If utilization climbed monotonically after a recent deploy without matching traffic growth (for example, broken `IDLE_ROOM_TTL_MS` / `ROOM_TTL_MS` cleanup), roll back to the previous healthy revision:

```bash
gcloud run services update-traffic namesis \
  --project=famous-continuum-5c43l \
  --region=europe-west3 \
  --to-revisions="<PREVIOUS_HEALTHY_REVISION>=100"
```

### 4. Verify recovery

Confirm `utilizationPercent` drops below `80%`, `sseGlobalRejections` stops increasing, and `/api/ready` remains HTTP `200`.

## Escalation

- If room utilization reaches 100% and new games cannot be created, escalate to a high-priority incident in `shahakz11/Namesis` and coordinate scaling or Redis provisioning with the service owner.
- If utilization is driven by abusive traffic, escalate to enable Cloud Armor / rate-limiting rules at the edge.
