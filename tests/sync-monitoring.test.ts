// @vitest-environment node
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  canonicalize,
  compareMonitoringResource,
  formatMonitoringDiff,
  isManagedResource,
  loadMonitoringDefinitions,
  normalizeAlertPolicy,
  normalizeLogMetric,
  normalizeSlo,
  normalizeUptimeCheck,
  parseNotificationChannels,
  resolveServiceHost,
  resolveTemplateVariables,
  syncMonitoring,
  validateFilterSyntax,
  validateMonitoringDefinitions,
} from "../scripts/sync-monitoring.mjs";

const MONITORING_DIR = resolve(import.meta.dirname, "../monitoring");
const RUNBOOKS_DIR = resolve(import.meta.dirname, "../docs/runbooks");
const GCLOUDIGNORE_PATH = resolve(import.meta.dirname, "../.gcloudignore");
const WORKFLOW_PATH = resolve(import.meta.dirname, "../.github/workflows/sync_monitoring.yml");
const AGENTS_MD_PATH = resolve(import.meta.dirname, "../AGENTS.md");

interface RecordedRequest {
  url: string;
  method: string;
  authorization?: string;
  body?: unknown;
}

interface MockGcpState {
  metrics: Array<Record<string, unknown>>;
  uptimeChecks: Array<Record<string, unknown>>;
  alertPolicies: Array<Record<string, unknown>>;
  services: Array<Record<string, unknown>>;
  slos: Array<Record<string, unknown>>;
}

function getAuthorizationHeader(headers: RequestInit["headers"]): string | undefined {
  if (!headers) {
    return undefined;
  }
  if (headers instanceof Headers) {
    return headers.get("Authorization") ?? undefined;
  }
  if (Array.isArray(headers)) {
    const entry = headers.find(([key]) => key.toLowerCase() === "authorization");
    return entry?.[1];
  }
  return headers.Authorization ?? headers.authorization;
}

function createStatefulMockGcpFetch(
  state: MockGcpState,
  requests: RecordedRequest[],
): typeof fetch {
  let uptimeCounter = 1;
  let alertCounter = 1;

  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const authorization = getAuthorizationHeader(init?.headers);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;

    requests.push({ url, method, authorization, body });

    // Cloud Logging metrics
    if (url === "https://logging.googleapis.com/v2/projects/famous-continuum-5c43l/metrics") {
      if (method === "GET") {
        return new Response(JSON.stringify({ metrics: state.metrics }), { status: 200 });
      }
      if (method === "POST") {
        const created = {
          ...body,
          createTime: "2026-12-31T00:00:00Z",
          updateTime: "2026-12-31T00:00:00Z",
          version: "V2",
          metricDescriptor: {
            ...body.metricDescriptor,
            name: `projects/famous-continuum-5c43l/metricDescriptors/logging.googleapis.com/user/${body.name}`,
            type: `logging.googleapis.com/user/${body.name}`,
          },
        };
        state.metrics.push(created);
        return new Response(JSON.stringify(created), { status: 200 });
      }
    }

    if (
      url.startsWith(
        "https://logging.googleapis.com/v2/projects/famous-continuum-5c43l/metrics/",
      ) &&
      method === "PUT"
    ) {
      const metricName = decodeURIComponent(url.split("/").pop() ?? "");
      const idx = state.metrics.findIndex((m) => m.name === metricName);
      const updated = {
        ...body,
        updateTime: "2026-12-31T01:00:00Z",
        version: "V2",
      };
      if (idx >= 0) {
        state.metrics[idx] = updated;
      } else {
        state.metrics.push(updated);
      }
      return new Response(JSON.stringify(updated), { status: 200 });
    }

    // Cloud Monitoring uptime checks
    if (
      url ===
      "https://monitoring.googleapis.com/v3/projects/famous-continuum-5c43l/uptimeCheckConfigs"
    ) {
      if (method === "GET") {
        return new Response(JSON.stringify({ uptimeCheckConfigs: state.uptimeChecks }), {
          status: 200,
        });
      }
      if (method === "POST") {
        const id = `namesis-ready-check-${uptimeCounter++}`;
        const created = {
          ...body,
          name: `projects/famous-continuum-5c43l/uptimeCheckConfigs/${id}`,
          isInternal: false,
          internalCheckers: [],
        };
        state.uptimeChecks.push(created);
        return new Response(JSON.stringify(created), { status: 200 });
      }
    }

    if (
      url.startsWith(
        "https://monitoring.googleapis.com/v3/projects/famous-continuum-5c43l/uptimeCheckConfigs/",
      ) &&
      method === "PATCH"
    ) {
      const resourceName = url.split("?")[0]?.replace("https://monitoring.googleapis.com/v3/", "");
      const idx = state.uptimeChecks.findIndex((u) => u.name === resourceName);
      const updated = {
        ...(idx >= 0 ? state.uptimeChecks[idx] : {}),
        ...body,
        name: resourceName,
      };
      if (idx >= 0) {
        state.uptimeChecks[idx] = updated;
      }
      return new Response(JSON.stringify(updated), { status: 200 });
    }

    // Cloud Monitoring alert policies
    if (
      url === "https://monitoring.googleapis.com/v3/projects/famous-continuum-5c43l/alertPolicies"
    ) {
      if (method === "GET") {
        return new Response(JSON.stringify({ alertPolicies: state.alertPolicies }), {
          status: 200,
        });
      }
      if (method === "POST") {
        const id = `policy-${alertCounter++}`;
        const created = {
          ...body,
          name: `projects/famous-continuum-5c43l/alertPolicies/${id}`,
          creationRecord: { mutateTime: "2026-12-31T00:00:00Z", mutatedBy: "sync@test" },
          mutationRecord: { mutateTime: "2026-12-31T00:00:00Z", mutatedBy: "sync@test" },
          conditions: (body.conditions ?? []).map(
            (cond: Record<string, unknown>, condIdx: number) => ({
              ...cond,
              name: `projects/famous-continuum-5c43l/alertPolicies/${id}/conditions/${condIdx + 1}`,
            }),
          ),
        };
        state.alertPolicies.push(created);
        return new Response(JSON.stringify(created), { status: 200 });
      }
    }

    if (
      url.startsWith(
        "https://monitoring.googleapis.com/v3/projects/famous-continuum-5c43l/alertPolicies/",
      ) &&
      method === "PATCH"
    ) {
      const resourceName = url.split("?")[0]?.replace("https://monitoring.googleapis.com/v3/", "");
      const idx = state.alertPolicies.findIndex((a) => a.name === resourceName);
      const updated = {
        ...body,
        name: resourceName,
        mutationRecord: { mutateTime: "2026-12-31T01:00:00Z", mutatedBy: "sync@test" },
      };
      if (idx >= 0) {
        state.alertPolicies[idx] = updated;
      }
      return new Response(JSON.stringify(updated), { status: 200 });
    }

    // Cloud Monitoring services & SLOs
    if (url === "https://monitoring.googleapis.com/v3/projects/famous-continuum-5c43l/services") {
      return new Response(JSON.stringify({ services: state.services }), { status: 200 });
    }

    if (
      url.startsWith(
        "https://monitoring.googleapis.com/v3/projects/famous-continuum-5c43l/services/cloud-run-namesis/serviceLevelObjectives",
      )
    ) {
      if (method === "GET") {
        return new Response(JSON.stringify({ serviceLevelObjectives: state.slos }), {
          status: 200,
        });
      }
      if (method === "POST") {
        const parsed = new URL(url);
        const sloId = parsed.searchParams.get("serviceLevelObjectiveId") ?? "slo-1";
        const created = {
          ...body,
          name: `projects/famous-continuum-5c43l/services/cloud-run-namesis/serviceLevelObjectives/${sloId}`,
        };
        state.slos.push(created);
        return new Response(JSON.stringify(created), { status: 200 });
      }
      if (method === "PATCH") {
        const resourceName = url
          .split("?")[0]
          ?.replace("https://monitoring.googleapis.com/v3/", "");
        const idx = state.slos.findIndex((s) => s.name === resourceName);
        const updated = { ...body, name: resourceName };
        if (idx >= 0) {
          state.slos[idx] = updated;
        }
        return new Response(JSON.stringify(updated), { status: 200 });
      }
    }

    return new Response(`Unhandled mock request: ${method} ${url}`, { status: 404 });
  }) as typeof fetch;
}

describe("declarative monitoring JSON definitions", () => {
  const bundle = loadMonitoringDefinitions(MONITORING_DIR);

  it("loads and passes all declarative validation checks without errors", () => {
    expect(bundle.config).toEqual({
      projectId: "famous-continuum-5c43l",
      region: "europe-west3",
      serviceName: "namesis",
      managedDisplayNamePrefix: "[Namesis]",
      managedLabelKey: "managed_by",
      managedLabelValue: "namesis-monitoring-sync",
      managedMetricPrefix: "namesis_",
    });
    expect(validateMonitoringDefinitions(bundle)).toEqual([]);
  });

  it("defines the required uptime check, log-based metrics, alert policies, and SLO", () => {
    expect(bundle.uptimeChecks.map((u) => u.fileName)).toEqual(["ready-https.json"]);
    expect(bundle.logMetrics.map((m) => m.data.name)).toEqual([
      "namesis_fatal_server_events",
      "namesis_ready_503_errors",
      "namesis_room_utilization_percent",
      "namesis_telemetry_client_crashes",
    ]);
    expect(bundle.alertPolicies.map((a) => a.fileName)).toEqual([
      "fatal-server-events.json",
      "high-room-utilization.json",
      "ready-503-failures.json",
      "telemetry-client-crash-spike.json",
      "uptime-ready-failure.json",
    ]);
    expect(bundle.slos.map((s) => s.fileName)).toEqual(["cloud-run-availability.json"]);
  });

  it("configures /api/ready HTTPS uptime check across multiple regions", () => {
    const uptime = bundle.uptimeChecks[0]!.data as Record<string, unknown>;
    const httpCheck = uptime.httpCheck as Record<string, unknown>;
    const regions = uptime.selectedRegions as string[];

    expect(httpCheck.path).toBe("/api/ready");
    expect(httpCheck.useSsl).toBe(true);
    expect(httpCheck.validateSsl).toBe(true);
    expect(regions.length).toBeGreaterThanOrEqual(3);
  });

  it("matches exact structured log fields emitted by server/index.ts, server/health.ts, and server/telemetry.ts", () => {
    const byName = new Map(bundle.logMetrics.map((m) => [m.data.name as string, m.data]));

    const fatalFilter = String(byName.get("namesis_fatal_server_events")?.filter ?? "");
    expect(fatalFilter).toContain('"server.error"');
    expect(fatalFilter).toContain('"server.uncaught_exception"');
    expect(fatalFilter).toContain('"server.unhandled_rejection"');
    expect(fatalFilter).toContain('jsonPayload.event="server.shutdown"');
    expect(fatalFilter).toContain("jsonPayload.ok=false");

    const readyFilter = String(byName.get("namesis_ready_503_errors")?.filter ?? "");
    expect(readyFilter).toContain('jsonPayload.event="ready.check"');
    expect(readyFilter).toContain("jsonPayload.status=503");
    expect(readyFilter).toContain('severity="ERROR"');

    const telemetryFilter = String(byName.get("namesis_telemetry_client_crashes")?.filter ?? "");
    expect(telemetryFilter).toContain('jsonPayload.event="telemetry.error"');
    expect(telemetryFilter).toContain('severity="ERROR"');

    const utilizationMetric = byName.get("namesis_room_utilization_percent") as Record<
      string,
      unknown
    >;
    expect(String(utilizationMetric.filter)).toContain('jsonPayload.event="health.check"');
    expect(utilizationMetric.valueExtractor).toBe("EXTRACT(jsonPayload.utilizationPercent)");
    expect((utilizationMetric.metricDescriptor as Record<string, unknown>).valueType).toBe(
      "DISTRIBUTION",
    );
  });

  it("contains no hardcoded notification channels or personal contact addresses", () => {
    for (const policy of bundle.alertPolicies) {
      expect(policy.data.notificationChannels).toEqual([]);
      const serialized = JSON.stringify(policy.data);
      expect(serialized).not.toMatch(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
    }
  });

  it("excludes /monitoring/ in .gcloudignore", () => {
    const gcloudignore = readFileSync(GCLOUDIGNORE_PATH, "utf8")
      .split(/\r?\n/)
      .map((line) => line.trim());
    expect(gcloudignore).toContain("/monitoring/");
  });

  it("links every alert policy to an existing runbook under docs/runbooks/", () => {
    expect(existsSync(resolve(RUNBOOKS_DIR, "README.md"))).toBe(true);

    for (const policy of bundle.alertPolicies) {
      const slug = policy.fileName.replace(/\.json$/, "");
      const expectedRunbook = `docs/runbooks/${slug}.md`;
      const documentation = policy.data.documentation as { content?: string } | undefined;
      expect(documentation?.content).toContain(expectedRunbook);
      expect(existsSync(resolve(RUNBOOKS_DIR, `${slug}.md`))).toBe(true);
    }
  });

  it("validates alert policy runbook references using injected filesystem helpers", () => {
    const checkedPaths: string[] = [];
    const validErrors = validateMonitoringDefinitions(bundle, {
      repoRoot: "/virtual-repo",
      fileExists: (path) => {
        checkedPaths.push(path);
        return true;
      },
    });
    expect(validErrors).toEqual([]);
    expect(checkedPaths).toHaveLength(bundle.alertPolicies.length);

    const missingLinkBundle = {
      ...bundle,
      alertPolicies: bundle.alertPolicies.map((policy, idx) =>
        idx === 0
          ? {
              ...policy,
              data: {
                ...policy.data,
                documentation: {
                  content: "Alert without any runbook link.",
                  mimeType: "text/markdown",
                },
              },
            }
          : policy,
      ),
    };
    const missingLinkErrors = validateMonitoringDefinitions(missingLinkBundle, {
      repoRoot: "/virtual-repo",
      fileExists: () => true,
    });
    expect(missingLinkErrors).toEqual([
      `alert-policies/${bundle.alertPolicies[0]!.fileName}: documentation.content must reference a runbook under "docs/runbooks/<slug>.md".`,
    ]);

    const missingFileErrors = validateMonitoringDefinitions(bundle, {
      repoRoot: "/virtual-repo",
      fileExists: (path) => !path.endsWith("ready-503-failures.md"),
    });
    expect(missingFileErrors).toEqual([
      'alert-policies/ready-503-failures.json: referenced runbook "docs/runbooks/ready-503-failures.md" does not exist.',
    ]);
  });
});

describe("filter syntax, template, channel, and host utilities", () => {
  it("validates well-formed filters and rejects malformed filters", () => {
    expect(
      validateFilterSyntax(
        'resource.type="cloud_run_revision" AND (jsonPayload.event="server.error" OR jsonPayload.ok=false)',
        { allowTemplates: false },
      ),
    ).toEqual([]);

    expect(validateFilterSyntax("")).not.toEqual([]);
    expect(validateFilterSyntax('resource.type="unclosed')).not.toEqual([]);
    expect(validateFilterSyntax('(resource.type="cloud_run_revision"')).not.toEqual([]);
    expect(validateFilterSyntax('resource.type="cloud_run_revision")')).not.toEqual([]);
    expect(validateFilterSyntax('AND resource.type="cloud_run_revision"')).not.toEqual([]);
    expect(
      validateFilterSyntax('resource.type="cloud_run_revision" AND OR severity="ERROR"'),
    ).not.toEqual([]);
    const uptimePlaceholder = `${"$"}` + "{UPTIME_CHECK_ID:ready-https}";
    expect(
      validateFilterSyntax(`metric.labels.check_id="${uptimePlaceholder}"`, {
        allowTemplates: false,
      }),
    ).not.toEqual([]);
  });

  it("resolves hostnames from bare hosts and HTTPS URLs", () => {
    expect(resolveServiceHost("https://namesis-xyz-ey.a.run.app/api/ready")).toBe(
      "namesis-xyz-ey.a.run.app",
    );
    expect(resolveServiceHost("namesis.example.com")).toBe("namesis.example.com");
    expect(resolveServiceHost("  ")).toBe("");
  });

  it("parses and validates notification channel resource names", () => {
    expect(parseNotificationChannels("", "famous-continuum-5c43l")).toEqual([]);
    expect(
      parseNotificationChannels(
        "projects/famous-continuum-5c43l/notificationChannels/222, projects/famous-continuum-5c43l/notificationChannels/111",
        "famous-continuum-5c43l",
      ),
    ).toEqual([
      "projects/famous-continuum-5c43l/notificationChannels/111",
      "projects/famous-continuum-5c43l/notificationChannels/222",
    ]);

    expect(() => parseNotificationChannels("ops@example.com", "famous-continuum-5c43l")).toThrow(
      "Invalid notification channel",
    );
  });

  it("resolves template variables recursively", () => {
    const hostPlaceholder = `${"$"}` + "{SERVICE_HOST}";
    const uptimePlaceholder = `${"$"}` + "{UPTIME_CHECK_ID:ready-https}";
    const resolved = resolveTemplateVariables(
      {
        host: hostPlaceholder,
        filter: `check_id="${uptimePlaceholder}"`,
      },
      {
        serviceHost: "namesis.a.run.app",
        uptimeCheckIds: { "ready-https": "check-42" },
      },
    );
    expect(resolved).toEqual({
      host: "namesis.a.run.app",
      filter: 'check_id="check-42"',
    });
  });
});

describe("normalization, managed-resource scoping, and canonical diffing", () => {
  const bundle = loadMonitoringDefinitions(MONITORING_DIR);

  it("ignores server-managed fields and array ordering noise across all resource types", () => {
    const desiredUptime = resolveTemplateVariables(bundle.uptimeChecks[0]!.data, {
      serviceHost: "namesis.a.run.app",
    });
    const liveUptime = {
      ...desiredUptime,
      name: "projects/famous-continuum-5c43l/uptimeCheckConfigs/abc123",
      isInternal: false,
      internalCheckers: [{ name: "checker-1" }],
      selectedRegions: [...(desiredUptime.selectedRegions as string[])].reverse(),
    };
    expect(compareMonitoringResource("uptimeCheck", desiredUptime, liveUptime).inSync).toBe(true);

    const desiredMetric = bundle.logMetrics[0]!.data;
    const liveMetric = {
      ...desiredMetric,
      createTime: "2026-12-30T00:00:00Z",
      updateTime: "2026-12-31T00:00:00Z",
      version: "V2",
      metricDescriptor: {
        ...(desiredMetric.metricDescriptor as Record<string, unknown>),
        name: "projects/famous-continuum-5c43l/metricDescriptors/logging.googleapis.com/user/namesis_fatal_server_events",
        type: "logging.googleapis.com/user/namesis_fatal_server_events",
        launchStage: "GA",
      },
    };
    expect(compareMonitoringResource("logMetric", desiredMetric, liveMetric).inSync).toBe(true);

    const desiredPolicy: Record<string, unknown> = {
      ...bundle.alertPolicies[0]!.data,
      notificationChannels: [
        "projects/famous-continuum-5c43l/notificationChannels/2",
        "projects/famous-continuum-5c43l/notificationChannels/1",
      ],
    };
    const livePolicy = {
      ...desiredPolicy,
      name: "projects/famous-continuum-5c43l/alertPolicies/999",
      creationRecord: { mutateTime: "2026-12-30T00:00:00Z", mutatedBy: "bot" },
      mutationRecord: { mutateTime: "2026-12-31T00:00:00Z", mutatedBy: "bot" },
      validity: { code: 0 },
      notificationChannels: [
        "projects/famous-continuum-5c43l/notificationChannels/1",
        "projects/famous-continuum-5c43l/notificationChannels/2",
      ],
      conditions: (desiredPolicy.conditions as Array<Record<string, unknown>>).map((c) => ({
        ...c,
        name: "projects/famous-continuum-5c43l/alertPolicies/999/conditions/1",
      })),
    };
    expect(compareMonitoringResource("alertPolicy", desiredPolicy, livePolicy).inSync).toBe(true);

    const desiredSlo = bundle.slos[0]!.data;
    const liveSlo = {
      ...desiredSlo,
      name: "projects/famous-continuum-5c43l/services/cloud-run-namesis/serviceLevelObjectives/namesis-availability-28d",
    };
    expect(compareMonitoringResource("slo", desiredSlo, liveSlo).inSync).toBe(true);

    expect(normalizeUptimeCheck(desiredUptime)).toEqual(normalizeUptimeCheck(liveUptime));
    expect(normalizeLogMetric(desiredMetric)).toEqual(normalizeLogMetric(liveMetric));
    expect(normalizeAlertPolicy(desiredPolicy)).toEqual(normalizeAlertPolicy(livePolicy));
    expect(normalizeSlo(desiredSlo)).toEqual(normalizeSlo(liveSlo));
  });

  it("detects field-level drift and formats diffs for logs and Markdown", () => {
    const desiredSlo = bundle.slos[0]!.data;
    const driftedSlo = {
      ...desiredSlo,
      goal: 0.99,
    };
    const comparison = compareMonitoringResource("slo", desiredSlo, driftedSlo);
    expect(comparison.inSync).toBe(false);
    expect(comparison.diffs).toEqual([{ path: "goal", expected: 0.995, actual: 0.99 }]);
    expect(formatMonitoringDiff(comparison.diffs)).toEqual([
      "    - goal: expected 0.995, live 0.99",
    ]);
    expect(formatMonitoringDiff(comparison.diffs, { markdown: true })).toEqual([
      "  - `goal`: expected `0.995`, live `0.99`",
    ]);
  });

  it("canonicalizes nested objects and arrays deterministically", () => {
    expect(JSON.stringify(canonicalize({ b: [2, 1], a: { y: 1, x: 2 } }))).toBe(
      JSON.stringify(canonicalize({ a: { x: 2, y: 1 }, b: [1, 2] })),
    );
  });

  it("only treats resources with the managed prefix/label as managed", () => {
    expect(
      isManagedResource("logMetric", { name: "namesis_fatal_server_events" }, bundle.config),
    ).toBe(true);
    expect(isManagedResource("logMetric", { name: "manual_custom_metric" }, bundle.config)).toBe(
      false,
    );

    expect(
      isManagedResource(
        "alertPolicy",
        {
          displayName: "[Namesis] Fatal Server Events",
          userLabels: { managed_by: "namesis-monitoring-sync" },
        },
        bundle.config,
      ),
    ).toBe(true);
    expect(
      isManagedResource(
        "alertPolicy",
        {
          displayName: "[Namesis] Manual Alert Without Label",
          userLabels: {},
        },
        bundle.config,
      ),
    ).toBe(false);
    expect(
      isManagedResource(
        "alertPolicy",
        {
          displayName: "Unrelated Team Alert",
          userLabels: { managed_by: "terraform" },
        },
        bundle.config,
      ),
    ).toBe(false);
  });
});

describe("syncMonitoring end-to-end reconciliation and dry-run audit", () => {
  const baseServices = [
    {
      name: "projects/famous-continuum-5c43l/services/cloud-run-namesis",
      cloudRun: { serviceName: "namesis", location: "europe-west3" },
    },
  ];

  it("reports missing resources in DRY_RUN=true without issuing any mutating requests", async () => {
    const state: MockGcpState = {
      metrics: [],
      uptimeChecks: [],
      alertPolicies: [],
      services: baseServices,
      slos: [],
    };
    const requests: RecordedRequest[] = [];
    const logs: string[] = [];
    const summaries: string[] = [];

    const result = await syncMonitoring({
      monitoringDir: MONITORING_DIR,
      dryRun: true,
      accessToken: "test-access-token",
      serviceHost: "https://namesis-prod.a.run.app",
      notificationChannels: "projects/famous-continuum-5c43l/notificationChannels/12345",
      summaryPath: "/tmp/monitoring-summary.md",
      fetchImpl: createStatefulMockGcpFetch(state, requests),
      logger: { log: (msg: string) => logs.push(msg) },
      appendSummary: (_path, data) => summaries.push(data),
    });

    expect(result.exitCode).toBe(1);
    expect(result.hasDrift).toBe(true);
    expect(result.resources).toHaveLength(11);
    expect(result.resources.every((r) => r.status === "missing")).toBe(true);
    expect(requests.every((r) => r.method === "GET")).toBe(true);
    expect(requests.every((r) => r.authorization === "Bearer test-access-token")).toBe(true);
    expect(summaries.join("\n")).toContain("### Cloud Monitoring Drift Audit (Dry Run)");
    expect(summaries.join("\n")).toContain("#### Missing resources");
    expect(logs.some((line) => line.includes("::error::Cloud Monitoring drift detected"))).toBe(
      true,
    );
  });

  it("creates all resources idempotently on apply and exits 0 with zero writes on a second run", async () => {
    const unmanagedMetric = { name: "external_ops_metric", filter: 'severity="ERROR"' };
    const unmanagedAlert = {
      name: "projects/famous-continuum-5c43l/alertPolicies/unmanaged-1",
      displayName: "Manual Billing Alert",
      userLabels: { managed_by: "manual" },
    };
    const state: MockGcpState = {
      metrics: [unmanagedMetric],
      uptimeChecks: [],
      alertPolicies: [unmanagedAlert],
      services: baseServices,
      slos: [],
    };
    const firstRunRequests: RecordedRequest[] = [];
    const summaries: string[] = [];

    const firstResult = await syncMonitoring({
      monitoringDir: MONITORING_DIR,
      dryRun: false,
      accessToken: "apply-token",
      serviceHost: "namesis-prod.a.run.app",
      notificationChannels: "projects/famous-continuum-5c43l/notificationChannels/999",
      summaryPath: "/tmp/monitoring-summary.md",
      fetchImpl: createStatefulMockGcpFetch(state, firstRunRequests),
      logger: { log: () => {} },
      appendSummary: (_path, data) => summaries.push(data),
    });

    expect(firstResult.exitCode).toBe(0);
    expect(firstResult.resources).toHaveLength(11);
    expect(firstResult.resources.every((r) => r.status === "created")).toBe(true);
    expect(firstRunRequests.some((r) => r.method === "DELETE")).toBe(false);

    // Unmanaged resources remain completely untouched
    expect(state.metrics).toContainEqual(unmanagedMetric);
    expect(state.alertPolicies).toContainEqual(unmanagedAlert);

    // Verify uptime check ID was interpolated into the uptime alert policy and notification channel attached
    const uptimeAlert = state.alertPolicies.find(
      (a) => a.displayName === "[Namesis] Uptime Check Failure (/api/ready)",
    );
    expect(uptimeAlert).toBeDefined();
    expect(uptimeAlert?.notificationChannels).toEqual([
      "projects/famous-continuum-5c43l/notificationChannels/999",
    ]);
    const uptimeFilter = String(
      (
        (uptimeAlert?.["conditions"] as Array<Record<string, unknown>>)?.[0]
          ?.conditionThreshold as Record<string, unknown>
      )?.filter ?? "",
    );
    expect(uptimeFilter).toContain('metric.labels.check_id="namesis-ready-check-1"');

    // Second run (both apply and dry-run) must exit 0 with zero mutating requests
    const secondRunRequests: RecordedRequest[] = [];
    const secondResult = await syncMonitoring({
      monitoringDir: MONITORING_DIR,
      dryRun: false,
      accessToken: "apply-token",
      serviceHost: "namesis-prod.a.run.app",
      notificationChannels: "projects/famous-continuum-5c43l/notificationChannels/999",
      fetchImpl: createStatefulMockGcpFetch(state, secondRunRequests),
      logger: { log: () => {} },
    });

    expect(secondResult.exitCode).toBe(0);
    expect(secondResult.hasDrift).toBe(false);
    expect(secondResult.resources.every((r) => r.status === "in-sync")).toBe(true);
    expect(secondRunRequests.every((r) => r.method === "GET")).toBe(true);

    // Simulate drift on a managed SLO and managed metric -> verify PATCH/PUT reconciliation
    state.slos[0]!.goal = 0.99;
    const fatalMetric = state.metrics.find((m) => m.name === "namesis_fatal_server_events");
    if (fatalMetric) {
      fatalMetric.description = "Manually edited description";
    }

    const driftAuditRequests: RecordedRequest[] = [];
    const driftAuditResult = await syncMonitoring({
      monitoringDir: MONITORING_DIR,
      dryRun: true,
      accessToken: "audit-token",
      serviceHost: "namesis-prod.a.run.app",
      notificationChannels: "projects/famous-continuum-5c43l/notificationChannels/999",
      fetchImpl: createStatefulMockGcpFetch(state, driftAuditRequests),
      logger: { log: () => {} },
    });

    expect(driftAuditResult.exitCode).toBe(1);
    expect(driftAuditResult.resources.filter((r) => r.status === "drifted")).toHaveLength(2);
    expect(driftAuditRequests.every((r) => r.method === "GET")).toBe(true);

    const reconcileRequests: RecordedRequest[] = [];
    const reconcileResult = await syncMonitoring({
      monitoringDir: MONITORING_DIR,
      dryRun: false,
      accessToken: "apply-token",
      serviceHost: "namesis-prod.a.run.app",
      notificationChannels: "projects/famous-continuum-5c43l/notificationChannels/999",
      fetchImpl: createStatefulMockGcpFetch(state, reconcileRequests),
      logger: { log: () => {} },
    });

    expect(reconcileResult.exitCode).toBe(0);
    expect(reconcileResult.resources.filter((r) => r.status === "updated")).toHaveLength(2);
    expect(reconcileRequests.filter((r) => r.method === "PUT")).toHaveLength(1);
    expect(reconcileRequests.filter((r) => r.method === "PATCH")).toHaveLength(1);
    expect(reconcileRequests.some((r) => r.method === "DELETE")).toBe(false);
  });
});

interface ParsedWorkflowStep {
  name?: string;
  uses?: string;
  run?: string;
  raw: string;
}

interface ParsedWorkflowJob {
  id: string;
  name?: string;
  needs?: string;
  ifCondition?: string;
  permissions: Record<string, string>;
  environment?: string;
  steps: ParsedWorkflowStep[];
  raw: string;
}

interface ParsedWorkflow {
  topLevelPermissions: Record<string, string>;
  triggers: string[];
  jobs: Record<string, ParsedWorkflowJob>;
}

function stripYamlScalarQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseKeyValueMap(lines: string[], baseIndent: number): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const indent = line.length - line.trimStart().length;
    if (indent < baseIndent) {
      break;
    }
    if (indent === baseIndent) {
      const match = /^([A-Za-z0-9_-]+)\s*:\s*(.+)$/.exec(trimmed);
      if (match?.[1] && match[2]) {
        result[match[1]] = stripYamlScalarQuotes(match[2]);
      }
    }
  }
  return result;
}

function parseWorkflowSteps(stepLines: string[]): ParsedWorkflowStep[] {
  const steps: ParsedWorkflowStep[] = [];
  const stepBlocks: string[][] = [];
  let currentBlock: string[] | null = null;

  for (const line of stepLines) {
    if (/^\s{6}-\s+/.test(line)) {
      if (currentBlock) {
        stepBlocks.push(currentBlock);
      }
      currentBlock = [line];
    } else if (currentBlock) {
      currentBlock.push(line);
    }
  }
  if (currentBlock) {
    stepBlocks.push(currentBlock);
  }

  for (const block of stepBlocks) {
    const step: ParsedWorkflowStep = { raw: block.join("\n") };
    let inRunBlock = false;
    let runIndent = 0;
    const runLines: string[] = [];

    for (const line of block) {
      const normalized = line.replace(/^\s{6}-\s+/, "        ");
      const trimmed = normalized.trim();
      const indent = normalized.length - normalized.trimStart().length;

      if (inRunBlock) {
        if (!trimmed) {
          runLines.push("");
          continue;
        }
        if (indent >= runIndent) {
          runLines.push(normalized.slice(runIndent));
          continue;
        }
        inRunBlock = false;
        step.run = runLines.join("\n").trimEnd();
      }

      if (indent === 8) {
        const nameMatch = /^name\s*:\s*(.+)$/.exec(trimmed);
        if (nameMatch?.[1]) {
          step.name = stripYamlScalarQuotes(nameMatch[1]);
          continue;
        }
        const usesMatch = /^uses\s*:\s*(.+)$/.exec(trimmed);
        if (usesMatch?.[1]) {
          step.uses = stripYamlScalarQuotes(usesMatch[1].replace(/\s+#.*$/, ""));
          continue;
        }
        const runMatch = /^run\s*:\s*(.*)$/.exec(trimmed);
        if (runMatch) {
          const rest = (runMatch[1] ?? "").trim();
          if (rest === "|" || rest === "|-" || rest === ">" || rest === ">-") {
            inRunBlock = true;
            runIndent = 10;
            runLines.length = 0;
          } else {
            step.run = stripYamlScalarQuotes(rest);
          }
        }
      }
    }

    if (inRunBlock) {
      step.run = runLines.join("\n").trimEnd();
    }

    steps.push(step);
  }

  return steps;
}

function parseMonitoringWorkflow(content: string): ParsedWorkflow {
  const lines = content.split(/\r?\n/);
  const topLevelPermissions: Record<string, string> = {};
  const triggers: string[] = [];
  const jobs: Record<string, ParsedWorkflowJob> = {};

  let section: "none" | "on" | "permissions" | "jobs" = "none";
  let currentJobId: string | null = null;
  let currentJobLines: string[] = [];

  const finalizeJob = (): void => {
    if (!currentJobId) {
      return;
    }
    const job: ParsedWorkflowJob = {
      id: currentJobId,
      permissions: {},
      steps: [],
      raw: currentJobLines.join("\n"),
    };

    for (let i = 0; i < currentJobLines.length; i += 1) {
      const line = currentJobLines[i] ?? "";
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) {
        continue;
      }
      const indent = line.length - line.trimStart().length;
      if (indent !== 4) {
        continue;
      }

      const nameMatch = /^name\s*:\s*(.+)$/.exec(trimmed);
      if (nameMatch?.[1]) {
        job.name = stripYamlScalarQuotes(nameMatch[1]);
        continue;
      }
      const needsMatch = /^needs\s*:\s*(.+)$/.exec(trimmed);
      if (needsMatch?.[1]) {
        job.needs = stripYamlScalarQuotes(needsMatch[1]);
        continue;
      }
      const ifMatch = /^if\s*:\s*(.+)$/.exec(trimmed);
      if (ifMatch?.[1]) {
        job.ifCondition = stripYamlScalarQuotes(ifMatch[1]);
        continue;
      }
      if (/^permissions\s*:/.test(trimmed)) {
        job.permissions = parseKeyValueMap(currentJobLines.slice(i + 1), 6);
        continue;
      }
      const envMatch = /^environment\s*:\s*(.*)$/.exec(trimmed);
      if (envMatch) {
        const inlineEnv = (envMatch[1] ?? "").trim();
        if (inlineEnv) {
          job.environment = stripYamlScalarQuotes(inlineEnv);
        } else {
          const envMap = parseKeyValueMap(currentJobLines.slice(i + 1), 6);
          job.environment = envMap.name;
        }
        continue;
      }
      if (/^steps\s*:/.test(trimmed)) {
        job.steps = parseWorkflowSteps(currentJobLines.slice(i + 1));
      }
    }

    jobs[currentJobId] = job;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      if (section === "jobs" && currentJobId) {
        currentJobLines.push(line);
      }
      continue;
    }

    const indent = line.length - line.trimStart().length;
    if (indent === 0) {
      if (section === "jobs") {
        finalizeJob();
        currentJobId = null;
        currentJobLines = [];
      }

      if (/^on\s*:/.test(trimmed)) {
        section = "on";
      } else if (/^permissions\s*:/.test(trimmed)) {
        section = "permissions";
      } else if (/^jobs\s*:/.test(trimmed)) {
        section = "jobs";
      } else {
        section = "none";
      }
      continue;
    }

    if (section === "on" && indent === 2) {
      const triggerMatch = /^([A-Za-z0-9_-]+)\s*:/.exec(trimmed);
      if (triggerMatch?.[1]) {
        triggers.push(triggerMatch[1]);
      }
    } else if (section === "permissions" && indent === 2) {
      const permMatch = /^([A-Za-z0-9_-]+)\s*:\s*(.+)$/.exec(trimmed);
      if (permMatch?.[1] && permMatch[2]) {
        topLevelPermissions[permMatch[1]] = stripYamlScalarQuotes(permMatch[2]);
      }
    } else if (section === "jobs") {
      if (indent === 2) {
        const jobMatch = /^([A-Za-z0-9_-]+)\s*:/.exec(trimmed);
        if (jobMatch?.[1]) {
          finalizeJob();
          currentJobId = jobMatch[1];
          currentJobLines = [];
          continue;
        }
      }
      if (currentJobId) {
        currentJobLines.push(line);
      }
    }
  }

  if (section === "jobs") {
    finalizeJob();
  }

  return { topLevelPermissions, triggers, jobs };
}

describe("sync_monitoring.yml workflow security contract and AGENTS.md parity", () => {
  const workflowRaw = readFileSync(WORKFLOW_PATH, "utf8");
  const workflow = parseMonitoringWorkflow(workflowRaw);
  const agentsMd = readFileSync(AGENTS_MD_PATH, "utf8");

  it("keeps least-privilege top-level permissions and splits validation from production sync", () => {
    expect(workflow.topLevelPermissions).toEqual({ contents: "read" });
    expect(workflow.triggers).toEqual(["schedule", "pull_request", "push", "workflow_dispatch"]);
    expect(Object.keys(workflow.jobs)).toEqual(["validate-monitoring", "sync-monitoring"]);
  });

  it("runs validate-monitoring read-only on all triggers without OIDC, environment, or secrets", () => {
    const validateJob = workflow.jobs["validate-monitoring"];
    expect(validateJob).toBeDefined();
    expect(validateJob?.ifCondition).toBeUndefined();
    expect(validateJob?.environment).toBeUndefined();
    expect(validateJob?.permissions).toEqual({ contents: "read" });
    expect(validateJob?.permissions["id-token"]).toBeUndefined();
    expect(validateJob?.raw).not.toContain("secrets.");
    expect(
      validateJob?.steps.some((step) =>
        step.run?.includes("node scripts/sync-monitoring.mjs --validate-only"),
      ),
    ).toBe(true);
  });

  it("restricts sync-monitoring to main non-PR runs in the production environment with OIDC permissions", () => {
    const syncJob = workflow.jobs["sync-monitoring"];
    expect(syncJob).toBeDefined();
    expect(syncJob?.needs).toBe("validate-monitoring");
    expect(syncJob?.ifCondition).toBe(
      "github.ref == 'refs/heads/main' && github.event_name != 'pull_request'",
    );
    expect(syncJob?.environment).toBe("production");
    expect(syncJob?.permissions).toEqual({
      contents: "read",
      "id-token": "write",
    });
  });

  it("runs a fail-closed secret preflight step before actions/checkout and preserves sync modes", () => {
    const syncJob = workflow.jobs["sync-monitoring"];
    expect(syncJob).toBeDefined();
    const steps = syncJob?.steps ?? [];

    const preflightIndex = steps.findIndex(
      (step) =>
        step.raw.includes("GCP_WORKLOAD_IDENTITY_PROVIDER") &&
        step.raw.includes("GCP_SERVICE_ACCOUNT") &&
        step.run?.includes("::error::"),
    );
    const checkoutIndex = steps.findIndex((step) => step.uses?.startsWith("actions/checkout@"));

    expect(preflightIndex).toBeGreaterThanOrEqual(0);
    expect(checkoutIndex).toBeGreaterThan(preflightIndex);

    const preflightStep = steps[preflightIndex]!;
    expect(preflightStep.run).toContain("GITHUB_STEP_SUMMARY");
    expect(preflightStep.run).toContain("production");
    expect(preflightStep.run).toContain("exit 1");

    const syncStep = steps.find((step) => step.run?.includes("node scripts/sync-monitoring.mjs"));
    expect(syncStep).toBeDefined();
    expect(syncStep?.run).toMatch(
      /if \[ "\$\{GITHUB_EVENT_NAME\}" = "schedule" \] \|\| \[ "\$\{INPUT_DRY_RUN\}" = "true" \]; then/,
    );
    expect(syncStep?.run).toContain("gcloud run services describe");
    expect(syncStep?.raw).toContain("vars.MONITORING_SERVICE_HOST");
    expect(syncStep?.raw).toContain("secrets.MONITORING_NOTIFICATION_CHANNELS");
    expect(syncStep?.raw).toContain("vars.MONITORING_NOTIFICATION_CHANNELS");
  });

  it("documents sync_monitoring.yml, --validate-only, production binding, and monitoring variables in AGENTS.md", () => {
    expect(agentsMd).toContain(".github/workflows/sync_monitoring.yml");
    expect(agentsMd).toContain("node scripts/sync-monitoring.mjs --validate-only");
    expect(agentsMd).toContain("`production`");
    expect(agentsMd).toContain("MONITORING_SERVICE_HOST");
    expect(agentsMd).toContain("MONITORING_NOTIFICATION_CHANNELS");
  });

  it("triggers validate-monitoring when docs/runbooks/** files change on pull_request and push", () => {
    const runbookPathMatches = workflowRaw.match(/- "docs\/runbooks\/\*\*"/g) ?? [];
    expect(runbookPathMatches).toHaveLength(2);
  });
});
