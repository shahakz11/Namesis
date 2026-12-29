// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  compareRulesets,
  formatRulesetDiff,
  normalizeRuleset,
  type RulesetInput,
  syncBranchProtection,
} from "../scripts/sync-branch-protection.mjs";

const RULESET_FILE = resolve(
  import.meta.dirname,
  "../.github/rulesets/main-branch-protection.json",
);
const DESIRED_RULESET = JSON.parse(readFileSync(RULESET_FILE, "utf8")) as RulesetInput;

function buildLiveGitHubRuleset(overrides?: {
  enforcement?: string;
  strictPolicy?: boolean;
  doNotEnforceOnCreate?: boolean;
  pullRequestOverrides?: Record<string, unknown>;
  checks?: Array<{ context: string; integration_id?: number }>;
  extraRules?: Array<{ type: string; parameters?: Record<string, unknown> }>;
  omitDeletionRule?: boolean;
  includeRefs?: string[];
  excludeRefs?: string[];
  bypassActors?: unknown[];
}): RulesetInput {
  const pullRequestParams = {
    dismiss_stale_reviews_on_push: false,
    require_code_owner_review: false,
    require_last_push_approval: false,
    required_approving_review_count: 0,
    required_review_thread_resolution: true,
    // Extra GitHub-managed defaults returned by GET /repos/{owner}/{repo}/rulesets/{id}
    allowed_merge_methods: ["merge", "squash", "rebase"],
    require_extra_approval_for_unattributed_changes: false,
    required_reviewers: [],
    ...overrides?.pullRequestOverrides,
  };

  const checks = overrides?.checks ?? [
    { context: "Deploy PR Verification Gate", integration_id: 15368 },
    { context: "CI Gate (All Tests & Builds)", integration_id: 15368 },
    { context: "Lint Gate (All Checks)", integration_id: 15368 },
    { context: "npm Audit", integration_id: 15368 },
  ];

  const rules = [
    {
      type: "required_status_checks",
      parameters: {
        do_not_enforce_on_create: overrides?.doNotEnforceOnCreate ?? false,
        strict_required_status_checks_policy: overrides?.strictPolicy ?? true,
        required_status_checks: checks,
      },
    },
    {
      type: "pull_request",
      parameters: pullRequestParams,
    },
    { type: "non_fast_forward" },
    ...(overrides?.omitDeletionRule ? [] : [{ type: "deletion" }]),
    ...(overrides?.extraRules ?? []),
  ];

  return {
    id: 30523556,
    node_id: "RRS_test_30523556",
    name: "Main Branch Protection",
    target: "branch",
    source_type: "Repository",
    source: "shahakz11/Namesis",
    enforcement: overrides?.enforcement ?? "active",
    conditions: {
      ref_name: {
        include: overrides?.includeRefs ?? ["~DEFAULT_BRANCH"],
        exclude: overrides?.excludeRefs ?? [],
      },
    },
    bypass_actors: overrides?.bypassActors ?? [],
    rules,
    created_at: "2026-12-20T00:00:00Z",
    updated_at: "2026-12-25T00:00:00Z",
    current_user_can_bypass: "never",
  };
}

describe("sync-branch-protection normalization and comparison", () => {
  it("reports inSync=true when GitHub returns extra pull_request defaults and API metadata", () => {
    const live = buildLiveGitHubRuleset();
    const result = compareRulesets(DESIRED_RULESET, live);

    expect(result.inSync).toBe(true);
    expect(result.diffs).toEqual([]);
  });

  it("ignores extra pull_request.parameters values even when non-default", () => {
    const live = buildLiveGitHubRuleset({
      pullRequestOverrides: {
        allowed_merge_methods: ["squash"],
        require_extra_approval_for_unattributed_changes: true,
        required_reviewers: [{ reviewer: { id: 1, type: "Team" } }],
      },
    });

    const result = compareRulesets(DESIRED_RULESET, live);
    expect(result.inSync).toBe(true);
    expect(result.diffs).toEqual([]);
  });

  it("detects drift when strict_required_status_checks_policy is false (live ruleset 30523556)", () => {
    const live = buildLiveGitHubRuleset({ strictPolicy: false });
    const result = compareRulesets(DESIRED_RULESET, live);

    expect(result.inSync).toBe(false);
    expect(result.diffs).toEqual([
      {
        path: "rules[required_status_checks].parameters.strict_required_status_checks_policy",
        expected: true,
        actual: false,
      },
    ]);
  });

  it.each([
    ["dismiss_stale_reviews_on_push", false, true],
    ["require_code_owner_review", false, true],
    ["require_last_push_approval", false, true],
    ["required_approving_review_count", 0, 1],
    ["required_review_thread_resolution", true, false],
  ] as const)(
    "detects drift when declared pull_request parameter %s differs",
    (field, expected, actual) => {
      const live = buildLiveGitHubRuleset({
        pullRequestOverrides: { [field]: actual },
      });
      const result = compareRulesets(DESIRED_RULESET, live);

      expect(result.inSync).toBe(false);
      expect(result.diffs).toEqual([
        {
          path: `rules[pull_request].parameters.${field}`,
          expected,
          actual,
        },
      ]);
    },
  );

  it("detects drift in enforcement, status checks, missing rules, and conditions", () => {
    const live = buildLiveGitHubRuleset({
      enforcement: "evaluate",
      omitDeletionRule: true,
      checks: [{ context: "CI Gate (All Tests & Builds)" }, { context: "Lint Gate (All Checks)" }],
      includeRefs: ["refs/heads/main"],
    });
    const result = compareRulesets(DESIRED_RULESET, live);

    expect(result.inSync).toBe(false);
    expect(result.diffs.map((d) => d.path)).toEqual([
      "conditions.ref_name.include",
      "enforcement",
      "rules[deletion]",
      "rules[required_status_checks].parameters.required_status_checks",
    ]);
  });

  it("sorts array fields deterministically during normalization", () => {
    const rulesetA: RulesetInput = {
      ...DESIRED_RULESET,
      conditions: {
        ref_name: {
          include: ["refs/heads/release/*", "~DEFAULT_BRANCH"],
          exclude: ["refs/heads/temp/*", "refs/heads/dev/*"],
        },
      },
      bypass_actors: [
        { actor_id: 2, actor_type: "RepositoryRole", bypass_mode: "always" },
        { actor_id: 1, actor_type: "Team", bypass_mode: "pull_request" },
      ],
    };

    const rulesetB: RulesetInput = {
      ...DESIRED_RULESET,
      conditions: {
        ref_name: {
          include: ["~DEFAULT_BRANCH", "refs/heads/release/*"],
          exclude: ["refs/heads/dev/*", "refs/heads/temp/*"],
        },
      },
      bypass_actors: [
        { bypass_mode: "pull_request", actor_type: "Team", actor_id: 1 },
        { bypass_mode: "always", actor_type: "RepositoryRole", actor_id: 2 },
      ],
      rules: [...(DESIRED_RULESET.rules ?? [])].reverse(),
    };

    expect(JSON.stringify(normalizeRuleset(rulesetA))).toBe(
      JSON.stringify(normalizeRuleset(rulesetB)),
    );
  });

  it("formats field-level diffs for logs and Markdown summaries", () => {
    const diffs = [
      {
        path: "rules[required_status_checks].parameters.strict_required_status_checks_policy",
        expected: true,
        actual: false,
      },
    ];

    expect(formatRulesetDiff(diffs)).toEqual([
      "  - rules[required_status_checks].parameters.strict_required_status_checks_policy: expected true, live false",
    ]);
    expect(formatRulesetDiff(diffs, { markdown: true })).toEqual([
      "- `rules[required_status_checks].parameters.strict_required_status_checks_policy`: expected `true`, live `false`",
    ]);
  });
});

describe("syncBranchProtection workflow execution", () => {
  interface RecordedRequest {
    url: string;
    method: string;
    authorization?: string;
    body?: string;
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

  function createMockFetch(
    liveRuleset: RulesetInput | null,
    appliedRequests: RecordedRequest[],
    readRequests: RecordedRequest[] = [],
  ): typeof fetch {
    return (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? "GET";
      const authorization = getAuthorizationHeader(init?.headers);

      if (method === "GET" && url.includes("?includes_parents=false")) {
        readRequests.push({ url, method, authorization });
        const list = liveRuleset ? [{ id: liveRuleset.id, name: liveRuleset.name }] : [];
        return new Response(JSON.stringify(list), { status: 200 });
      }

      if (method === "GET" && liveRuleset && url.endsWith(`/${liveRuleset.id}`)) {
        readRequests.push({ url, method, authorization });
        return new Response(JSON.stringify(liveRuleset), { status: 200 });
      }

      if (method === "PUT" || method === "POST") {
        appliedRequests.push({
          url,
          method,
          authorization,
          body: typeof init?.body === "string" ? init.body : undefined,
        });
        return new Response(JSON.stringify({ id: liveRuleset?.id ?? 999 }), { status: 200 });
      }

      return new Response("Not Found", { status: 404 });
    }) as typeof fetch;
  }

  it("exits 0 with no writes when live ruleset matches after normalization", async () => {
    const logs: string[] = [];
    const summaries: string[] = [];
    const applied: RecordedRequest[] = [];

    const result = await syncBranchProtection({
      token: "test-token",
      repo: "shahakz11/Namesis",
      dryRun: true,
      rulesetFile: RULESET_FILE,
      summaryPath: "/tmp/summary.md",
      fetchImpl: createMockFetch(buildLiveGitHubRuleset(), applied),
      logger: { log: (msg: string) => logs.push(msg) },
      appendSummary: (_path, data) => summaries.push(data),
    });

    expect(result.exitCode).toBe(0);
    expect(result.action).toBe("noop");
    expect(applied).toHaveLength(0);
    expect(logs.some((line) => line.includes("is in sync"))).toBe(true);
    expect(summaries.join("\n")).toContain("**in sync**");
  });

  it("exits 1 and emits field-level diff in log and step summary on dry-run drift", async () => {
    const logs: string[] = [];
    const summaries: string[] = [];
    const applied: RecordedRequest[] = [];

    const result = await syncBranchProtection({
      token: "test-token",
      repo: "shahakz11/Namesis",
      dryRun: true,
      rulesetFile: RULESET_FILE,
      summaryPath: "/tmp/summary.md",
      fetchImpl: createMockFetch(buildLiveGitHubRuleset({ strictPolicy: false }), applied),
      logger: { log: (msg: string) => logs.push(msg) },
      appendSummary: (_path, data) => summaries.push(data),
    });

    expect(result.exitCode).toBe(1);
    expect(result.action).toBe("drift");
    expect(applied).toHaveLength(0);
    expect(logs.join("\n")).toContain(
      "rules[required_status_checks].parameters.strict_required_status_checks_policy: expected true, live false",
    );
    expect(logs.join("\n")).toContain("::error::Branch protection drift detected");
    expect(summaries.join("\n")).toContain("#### Field-level diff");
    expect(summaries.join("\n")).toContain(
      "`rules[required_status_checks].parameters.strict_required_status_checks_policy`",
    );
  });

  it("audits drift in dry-run mode using read-only GITHUB_TOKEN without ADMIN_RULESET_TOKEN", async () => {
    const logs: string[] = [];
    const summaries: string[] = [];
    const applied: RecordedRequest[] = [];
    const reads: RecordedRequest[] = [];

    const driftedLive = buildLiveGitHubRuleset({
      strictPolicy: false,
      checks: [
        { context: "CI Gate (All Tests & Builds)", integration_id: 15368 },
        { context: "Lint Gate (All Checks)", integration_id: 15368 },
        { context: "Deploy PR Verification Gate", integration_id: 15368 },
      ],
    });

    const result = await syncBranchProtection({
      readToken: "ghs_readonly_token",
      writeToken: "",
      repo: "shahakz11/Namesis",
      dryRun: true,
      rulesetFile: RULESET_FILE,
      summaryPath: "/tmp/summary.md",
      fetchImpl: createMockFetch(driftedLive, applied, reads),
      logger: { log: (msg: string) => logs.push(msg) },
      appendSummary: (_path, data) => summaries.push(data),
    });

    expect(result.exitCode).toBe(1);
    expect(result.action).toBe("drift");
    expect(applied).toHaveLength(0);
    expect(reads).toHaveLength(2);
    expect(reads.every((req) => req.authorization === "Bearer ghs_readonly_token")).toBe(true);
    expect(result.diffs.map((d) => d.path)).toEqual([
      "rules[required_status_checks].parameters.required_status_checks",
      "rules[required_status_checks].parameters.strict_required_status_checks_policy",
    ]);
    expect(summaries.join("\n")).toContain("#### Field-level diff");
    expect(summaries.join("\n")).toContain("npm Audit");
  });

  it("exits 0 with no writes on apply run (dryRun: false) when already in sync without writeToken", async () => {
    const logs: string[] = [];
    const summaries: string[] = [];
    const applied: RecordedRequest[] = [];
    const reads: RecordedRequest[] = [];

    const result = await syncBranchProtection({
      readToken: "ghs_readonly_token",
      writeToken: "",
      repo: "shahakz11/Namesis",
      dryRun: false,
      rulesetFile: RULESET_FILE,
      summaryPath: "/tmp/summary.md",
      fetchImpl: createMockFetch(buildLiveGitHubRuleset(), applied, reads),
      logger: { log: (msg: string) => logs.push(msg) },
      appendSummary: (_path, data) => summaries.push(data),
    });

    expect(result.exitCode).toBe(0);
    expect(result.action).toBe("noop");
    expect(applied).toHaveLength(0);
    expect(reads).toHaveLength(2);
    expect(reads.every((req) => req.authorization === "Bearer ghs_readonly_token")).toBe(true);
    expect(logs.some((line) => line.includes("is in sync"))).toBe(true);
  });

  it("prints field-level diff and exits 1 without writing when dryRun is false, drift exists, and writeToken is missing", async () => {
    const logs: string[] = [];
    const summaries: string[] = [];
    const applied: RecordedRequest[] = [];
    const reads: RecordedRequest[] = [];

    const result = await syncBranchProtection({
      readToken: "ghs_readonly_token",
      writeToken: "",
      repo: "shahakz11/Namesis",
      dryRun: false,
      rulesetFile: RULESET_FILE,
      summaryPath: "/tmp/summary.md",
      fetchImpl: createMockFetch(buildLiveGitHubRuleset({ strictPolicy: false }), applied, reads),
      logger: { log: (msg: string) => logs.push(msg) },
      appendSummary: (_path, data) => summaries.push(data),
    });

    expect(result.exitCode).toBe(1);
    expect(result.action).toBe("drift");
    expect(applied).toHaveLength(0);
    expect(reads).toHaveLength(2);
    expect(reads.every((req) => req.authorization === "Bearer ghs_readonly_token")).toBe(true);
    expect(logs.join("\n")).toContain(
      "rules[required_status_checks].parameters.strict_required_status_checks_policy: expected true, live false",
    );
    expect(logs.join("\n")).toContain("ADMIN_RULESET_TOKEN");
    expect(summaries.join("\n")).toContain("Missing Write Token");
    expect(summaries.join("\n")).toContain("#### Field-level diff");
    expect(summaries.join("\n")).toContain("Remediation:");
  });

  it("uses readToken for GET and writeToken for PUT when both are provided on apply", async () => {
    const logs: string[] = [];
    const summaries: string[] = [];
    const applied: RecordedRequest[] = [];
    const reads: RecordedRequest[] = [];

    const result = await syncBranchProtection({
      readToken: "ghs_readonly_token",
      writeToken: "pat_admin_write_token",
      repo: "shahakz11/Namesis",
      dryRun: false,
      rulesetFile: RULESET_FILE,
      summaryPath: "/tmp/summary.md",
      fetchImpl: createMockFetch(buildLiveGitHubRuleset({ strictPolicy: false }), applied, reads),
      logger: { log: (msg: string) => logs.push(msg) },
      appendSummary: (_path, data) => summaries.push(data),
    });

    expect(result.exitCode).toBe(0);
    expect(result.action).toBe("updated");
    expect(reads).toHaveLength(2);
    expect(reads.every((req) => req.authorization === "Bearer ghs_readonly_token")).toBe(true);
    expect(applied).toHaveLength(1);
    expect(applied[0]?.method).toBe("PUT");
    expect(applied[0]?.authorization).toBe("Bearer pat_admin_write_token");
  });

  it("throws when neither readToken nor writeToken is provided", async () => {
    await expect(
      syncBranchProtection({
        repo: "shahakz11/Namesis",
        dryRun: true,
        rulesetFile: RULESET_FILE,
        fetchImpl: createMockFetch(buildLiveGitHubRuleset(), []),
      }),
    ).rejects.toThrow("ADMIN_RULESET_TOKEN or GITHUB_TOKEN is required");
  });

  it("sends PUT to update the live ruleset when dryRun is false and drift exists", async () => {
    const logs: string[] = [];
    const summaries: string[] = [];
    const applied: RecordedRequest[] = [];

    const result = await syncBranchProtection({
      token: "test-token",
      repo: "shahakz11/Namesis",
      dryRun: false,
      rulesetFile: RULESET_FILE,
      summaryPath: "/tmp/summary.md",
      fetchImpl: createMockFetch(buildLiveGitHubRuleset({ strictPolicy: false }), applied),
      logger: { log: (msg: string) => logs.push(msg) },
      appendSummary: (_path, data) => summaries.push(data),
    });

    expect(result.exitCode).toBe(0);
    expect(result.action).toBe("updated");
    expect(applied).toHaveLength(1);
    expect(applied[0]?.method).toBe("PUT");
    expect(applied[0]?.authorization).toBe("Bearer test-token");
    expect(applied[0]?.url).toBe(
      "https://api.github.com/repos/shahakz11/Namesis/rulesets/30523556",
    );
    expect(JSON.parse(applied[0]?.body ?? "{}")).toEqual(DESIRED_RULESET);
    expect(summaries.join("\n")).toContain("**Updated**");
  });

  it("sends POST to create the ruleset when it does not exist on GitHub and dryRun is false", async () => {
    const logs: string[] = [];
    const summaries: string[] = [];
    const applied: RecordedRequest[] = [];

    const result = await syncBranchProtection({
      token: "test-token",
      repo: "shahakz11/Namesis",
      dryRun: false,
      rulesetFile: RULESET_FILE,
      summaryPath: "/tmp/summary.md",
      fetchImpl: createMockFetch(null, applied),
      logger: { log: (msg: string) => logs.push(msg) },
      appendSummary: (_path, data) => summaries.push(data),
    });

    expect(result.exitCode).toBe(0);
    expect(result.action).toBe("created");
    expect(applied).toHaveLength(1);
    expect(applied[0]?.method).toBe("POST");
    expect(applied[0]?.authorization).toBe("Bearer test-token");
    expect(applied[0]?.url).toBe("https://api.github.com/repos/shahakz11/Namesis/rulesets");
    expect(summaries.join("\n")).toContain("**Created**");
  });
});
