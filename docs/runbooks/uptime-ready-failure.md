# Runbook: Uptime Check Failure (/api/ready)

## Alert Summary

- **Alert Policy**: `[Namesis] Uptime Check Failure (/api/ready)` (`monitoring/alert-policies/uptime-ready-failure.json`)
- **Uptime Check**: `ready-https` (`monitoring/uptime-checks/ready-https.json`)
- **Severity**: `critical`
- **Condition**: More than 1 probe region failing (`REDUCE_COUNT_FALSE > 1`) for 2 minutes (`duration: 120s`, `alignmentPeriod: 60s`, `autoClose: 1800s`)
- **Probe Configuration**:
  - `GET /api/ready` over HTTPS (port `443`, `useSsl: true`, `validateSsl: true`)
  - Expected HTTP status `200` and response body containing `"ok":true`
  - Period `60s`, timeout `10s`, `STATIC_IP_CHECKERS`
  - Probe regions: `ASIA_PACIFIC`, `EUROPE`, `USA_OREGON`, `USA_VIRGINIA`
- **Service**: Cloud Run `namesis` (`europe-west3`, project `famous-continuum-5c43l`)

## Impact and SLO

- **User Impact**: External users across multiple geographic regions cannot reach the service or receive a healthy `/api/ready` response.
- **SLO Impact**: Indicates a service-wide availability outage that rapidly consumes the **99.5% 28-day availability SLO** (`namesis-availability-28d`, `monitoring/slos/cloud-run-availability.json`).

## Triage Steps

### 1. Correlate with `/api/ready` 503 logs

First determine whether requests are reaching Cloud Run and failing inside the app, or failing at DNS/TLS/ingress before reaching the container.

Cloud Logging filter:

```text
resource.type="cloud_run_revision"
resource.labels.service_name="namesis"
resource.labels.location="europe-west3"
(jsonPayload.event="ready.check" OR httpRequest.requestUrl:"/api/ready")
```

```bash
gcloud logging read \
  'resource.type="cloud_run_revision" AND resource.labels.service_name="namesis" AND resource.labels.location="europe-west3" AND (jsonPayload.event="ready.check" OR httpRequest.requestUrl:"/api/ready")' \
  --project=famous-continuum-5c43l \
  --limit=25 \
  --format='table(timestamp,httpRequest.status,httpRequest.latency,jsonPayload.event,jsonPayload.status,jsonPayload.storeReady,jsonPayload.draining,jsonPayload.indexHtmlReadable)'
```

- If `ready.check` logs show `status=503`, follow [ready-503-failures.md](./ready-503-failures.md) immediately.
- If `httpRequest.status=500`/`502`/`504` or container crashes appear, also check [fatal-server-events.md](./fatal-server-events.md).

### 2. Verify HTTPS, SSL certificate, and `"ok":true` payload

Resolve the live Cloud Run URL and run a direct HTTPS check:

```bash
SERVICE_URL="$(gcloud run services describe namesis --project=famous-continuum-5c43l --region=europe-west3 --format='value(status.url)')"
SERVICE_HOST="${SERVICE_URL#https://}"

curl -vS --max-time 10 "${SERVICE_URL}/api/ready"
```

Verify:
1. TLS handshake succeeds and certificate is valid (`validateSsl: true`):

```bash
openssl s_client -servername "${SERVICE_HOST}" -connect "${SERVICE_HOST}:443" </dev/null 2>/dev/null | openssl x509 -noout -dates -subject
```

2. HTTP status is `200` and response body contains `"ok":true` within the 10-second uptime check timeout.
3. Check whether `MONITORING_SERVICE_HOST` drifted from the active Cloud Run URL (`gcloud run services describe`).

### 3. Check multi-region probe status

In Cloud Monitoring -> Uptime Checks (`[Namesis] Cloud Run /api/ready HTTPS Uptime`), inspect which of the 4 configured regions (`ASIA_PACIFIC`, `EUROPE`, `USA_OREGON`, `USA_VIRGINIA`) are failing and note the failure reason (`TIMEOUT`, `CONNECTION_REFUSED`, `SSL_ERROR`, `HTTP_STATUS`, or `CONTENT_MISMATCH`).

## Mitigation and Rollback

### 1. Roll back a bad Cloud Run revision

If `/api/ready` is returning non-200, missing `"ok":true`, or timing out (>10s) after a recent deployment, roll back traffic to the previous healthy revision:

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

### 2. Fix ingress / IAM / host drift

- Confirm the Cloud Run service still allows unauthenticated ingress (`roles/run.invoker` for `allUsers`) if probes suddenly receive HTTP 403.
- If `MONITORING_SERVICE_HOST` points to a stale domain or certificate, update the GitHub Actions variable and re-run `.github/workflows/sync_monitoring.yml` (`dry_run: false`) on `main`.

### 3. Confirm recovery

Verify `curl -fsS "${SERVICE_URL}/api/ready"` returns HTTP `200` with `"ok":true` and confirm all 4 probe regions turn green in Cloud Monitoring.

## Escalation

- If all 4 regions fail with TLS/network errors while Cloud Run logs show zero incoming traffic, check Google Cloud Service Health for `europe-west3` Cloud Run or Load Balancing incidents.
- Escalate through the repository's on-call incident channel and log the timeline in a high-priority GitHub issue in `shahakz11/Namesis`.
