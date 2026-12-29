#!/usr/bin/env node
/**
 * Declarative GitHub branch protection ruleset synchronization and drift audit.
 *
 * Compares `.github/rulesets/main-branch-protection.json` against the live
 * GitHub repository ruleset, normalizing GitHub-managed defaults and sorting
 * array fields deterministically to prevent false-positive drift.
 *
 * Environment variables (CLI mode):
 *   - ADMIN_RULESET_TOKEN: Optional fine-grained PAT with Administration: Read and write (required only for PUT/POST writes)
 *   - GITHUB_TOKEN: Read-only fallback token for GET ruleset drift audits
 *   - GITHUB_REPOSITORY: Target repository in `owner/repo` format
 *   - RULESET_FILE: Path to declarative ruleset JSON file
 *   - DRY_RUN: "true" for read-only drift audit, "false" to apply changes
 *   - GITHUB_STEP_SUMMARY: Optional path to GitHub Actions step summary file
 */

import { appendFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

function compareStrings(a, b) {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

/**
 * Recursively canonicalizes JSON-compatible values by sorting object keys
 * and array items deterministically.
 */
export function canonicalize(value) {
  if (Array.isArray(value)) {
    return value
      .map(canonicalize)
      .sort((a, b) => compareStrings(JSON.stringify(a), JSON.stringify(b)));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort(compareStrings)
        .map((key) => [key, canonicalize(value[key])]),
    );
  }
  return value;
}

/**
 * Normalizes a declarative or GitHub API ruleset payload to the policy-managed
 * fields so drift detection ignores GitHub-managed defaults and ordering noise.
 */
export function normalizeRuleset(rs) {
  const rules = (rs.rules ?? [])
    .map((rule) => {
      if (rule.type === "required_status_checks" && rule.parameters?.required_status_checks) {
        return canonicalize({
          type: rule.type,
          parameters: {
            do_not_enforce_on_create: Boolean(rule.parameters.do_not_enforce_on_create),
            strict_required_status_checks_policy: Boolean(
              rule.parameters.strict_required_status_checks_policy,
            ),
            required_status_checks: [...rule.parameters.required_status_checks]
              .map((check) => ({ context: check.context }))
              .sort((a, b) => compareStrings(a.context, b.context)),
          },
        });
      }
      if (rule.type === "pull_request" && rule.parameters) {
        return canonicalize({
          type: rule.type,
          parameters: {
            dismiss_stale_reviews_on_push: Boolean(rule.parameters.dismiss_stale_reviews_on_push),
            require_code_owner_review: Boolean(rule.parameters.require_code_owner_review),
            require_last_push_approval: Boolean(rule.parameters.require_last_push_approval),
            required_approving_review_count: Number(
              rule.parameters.required_approving_review_count ?? 0,
            ),
            required_review_thread_resolution: Boolean(
              rule.parameters.required_review_thread_resolution,
            ),
          },
        });
      }
      return canonicalize(
        rule.parameters ? { type: rule.type, parameters: rule.parameters } : { type: rule.type },
      );
    })
    .sort(
      (a, b) =>
        compareStrings(a.type, b.type) || compareStrings(JSON.stringify(a), JSON.stringify(b)),
    );

  return {
    bypass_actors: canonicalize(rs.bypass_actors ?? []),
    conditions: canonicalize(rs.conditions ?? {}),
    enforcement: rs.enforcement,
    name: rs.name,
    rules,
    target: rs.target,
  };
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function diffValues(expected, actual, path, diffs) {
  if (JSON.stringify(expected) === JSON.stringify(actual)) {
    return;
  }

  if (isPlainObject(expected) && isPlainObject(actual)) {
    const keys = [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort(
      compareStrings,
    );
    for (const key of keys) {
      const nextPath = path ? `${path}.${key}` : key;
      diffValues(expected[key], actual[key], nextPath, diffs);
    }
    return;
  }

  diffs.push({ path, expected, actual });
}

function hasUniqueRuleTypes(rules) {
  const seen = new Set();
  for (const rule of rules) {
    if (seen.has(rule.type)) {
      return false;
    }
    seen.add(rule.type);
  }
  return true;
}

/**
 * Computes field-level diffs between two normalized rulesets.
 */
export function diffRulesets(desiredNormalized, liveNormalized) {
  const diffs = [];
  const topLevelKeys = [
    ...new Set([...Object.keys(desiredNormalized), ...Object.keys(liveNormalized)]),
  ].sort(compareStrings);

  for (const key of topLevelKeys) {
    if (key === "rules") {
      const desiredRules = desiredNormalized.rules ?? [];
      const liveRules = liveNormalized.rules ?? [];

      if (hasUniqueRuleTypes(desiredRules) && hasUniqueRuleTypes(liveRules)) {
        const desiredByType = new Map(desiredRules.map((rule) => [rule.type, rule]));
        const liveByType = new Map(liveRules.map((rule) => [rule.type, rule]));
        const ruleTypes = [...new Set([...desiredByType.keys(), ...liveByType.keys()])].sort(
          compareStrings,
        );

        for (const ruleType of ruleTypes) {
          diffValues(
            desiredByType.get(ruleType),
            liveByType.get(ruleType),
            `rules[${ruleType}]`,
            diffs,
          );
        }
      } else {
        diffValues(desiredRules, liveRules, "rules", diffs);
      }
      continue;
    }

    diffValues(desiredNormalized[key], liveNormalized[key], key, diffs);
  }

  return diffs;
}

/**
 * Normalizes and compares a desired declarative ruleset against a live ruleset.
 */
export function compareRulesets(desired, live) {
  const desiredNormalized = normalizeRuleset(desired);
  const liveNormalized = live ? normalizeRuleset(live) : null;
  const diffs = liveNormalized ? diffRulesets(desiredNormalized, liveNormalized) : [];
  const inSync =
    liveNormalized !== null && JSON.stringify(desiredNormalized) === JSON.stringify(liveNormalized);

  return {
    inSync,
    desiredNormalized,
    liveNormalized,
    diffs,
  };
}

function formatDiffValue(value) {
  return value === undefined ? "undefined" : JSON.stringify(value);
}

/**
 * Formats field-level diffs for workflow logs or Markdown step summaries.
 */
export function formatRulesetDiff(diffs, options = {}) {
  const markdown = Boolean(options.markdown);
  return diffs.map(({ path, expected, actual }) => {
    const expectedText = formatDiffValue(expected);
    const actualText = formatDiffValue(actual);
    if (markdown) {
      return `- \`${path}\`: expected \`${expectedText}\`, live \`${actualText}\``;
    }
    return `  - ${path}: expected ${expectedText}, live ${actualText}`;
  });
}

function buildGitHubHeaders(authToken) {
  return {
    Authorization: `Bearer ${authToken}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "namesis-sync-branch-protection",
  };
}

/**
 * Runs the GitHub branch protection ruleset audit or sync flow.
 */
export async function syncBranchProtection({
  token,
  readToken,
  writeToken,
  repo,
  dryRun,
  rulesetFile,
  summaryPath,
  fetchImpl = fetch,
  logger = console,
  appendSummary = appendFileSync,
  readFile = readFileSync,
}) {
  const effectiveWriteToken = (writeToken ?? token ?? "").trim();
  const effectiveReadToken = (readToken ?? "").trim() || effectiveWriteToken;

  if (!effectiveReadToken) {
    throw new Error("ADMIN_RULESET_TOKEN or GITHUB_TOKEN is required to read repository rulesets.");
  }
  if (!repo) {
    throw new Error("GITHUB_REPOSITORY is required.");
  }
  if (!rulesetFile) {
    throw new Error("RULESET_FILE is required.");
  }

  const apiBase = `https://api.github.com/repos/${repo}/rulesets`;
  const readHeaders = buildGitHubHeaders(effectiveReadToken);

  const desired = JSON.parse(readFile(rulesetFile, "utf8"));

  const listRes = await fetchImpl(`${apiBase}?includes_parents=false`, { headers: readHeaders });
  if (!listRes.ok) {
    throw new Error(`Failed to list rulesets (HTTP ${listRes.status}): ${await listRes.text()}`);
  }
  const existingList = await listRes.json();
  const match = existingList.find((ruleset) => ruleset.name === desired.name);

  let live = null;
  if (match) {
    const getRes = await fetchImpl(`${apiBase}/${match.id}`, { headers: readHeaders });
    if (!getRes.ok) {
      throw new Error(
        `Failed to fetch ruleset ${match.id} (HTTP ${getRes.status}): ${await getRes.text()}`,
      );
    }
    live = await getRes.json();
  }

  const comparison = compareRulesets(desired, live);

  if (comparison.inSync) {
    logger.log(`Ruleset "${desired.name}" is in sync with ${rulesetFile}.`);
    if (summaryPath) {
      appendSummary(
        summaryPath,
        `### Branch Protection Sync\n- Ruleset \`${desired.name}\` is **in sync**.\n`,
      );
    }
    return { exitCode: 0, action: "noop", ...comparison };
  }

  if (comparison.diffs.length > 0) {
    logger.log("Detected ruleset drift:");
    for (const line of formatRulesetDiff(comparison.diffs)) {
      logger.log(line);
    }
  }

  if (dryRun) {
    const reason = live ? "differs from" : "does not exist on GitHub compared to";
    logger.log(
      `::error::Branch protection drift detected: live ruleset "${desired.name}" ${reason} ${rulesetFile}.`,
    );
    if (summaryPath) {
      const summaryLines = [
        "### Branch Protection Drift Detected (Read-Only Audit)",
        `Live ruleset \`${desired.name}\` ${reason} \`${rulesetFile}\`.`,
      ];
      if (comparison.diffs.length > 0) {
        summaryLines.push(
          "",
          "#### Field-level diff",
          ...formatRulesetDiff(comparison.diffs, { markdown: true }),
        );
      }
      summaryLines.push(
        "",
        "Run **Sync Branch Protection** manually (`dry_run: false`) or push an update to sync.",
        "",
      );
      appendSummary(summaryPath, summaryLines.join("\n"));
    }
    return { exitCode: 1, action: "drift", ...comparison };
  }

  if (!effectiveWriteToken) {
    const reason = live ? "differs from" : "does not exist on GitHub compared to";
    logger.log(
      `::error::Branch protection drift detected: live ruleset "${desired.name}" ${reason} ${rulesetFile}, and ADMIN_RULESET_TOKEN is not configured to apply changes (fine-grained PAT with Administration: Read and write).`,
    );
    if (summaryPath) {
      const summaryLines = [
        "### Branch Protection Sync Failed (Missing Write Token)",
        `Live ruleset \`${desired.name}\` ${reason} \`${rulesetFile}\`, but \`ADMIN_RULESET_TOKEN\` is not configured to apply changes.`,
      ];
      if (comparison.diffs.length > 0) {
        summaryLines.push(
          "",
          "#### Field-level diff",
          ...formatRulesetDiff(comparison.diffs, { markdown: true }),
        );
      }
      summaryLines.push(
        "",
        `**Remediation:** Add \`ADMIN_RULESET_TOKEN\` (fine-grained PAT scoped to \`${repo}\` with **Administration: Read and write**) under **Settings -> Secrets and variables -> Actions** and trigger **Sync Branch Protection** (\`dry_run: false\`), or update the ruleset manually under **Settings -> Rules -> Rulesets**.`,
        "",
      );
      appendSummary(summaryPath, summaryLines.join("\n"));
    }
    return { exitCode: 1, action: "drift", ...comparison };
  }

  const method = live ? "PUT" : "POST";
  const url = live ? `${apiBase}/${live.id}` : apiBase;
  const writeHeaders = {
    ...buildGitHubHeaders(effectiveWriteToken),
    "Content-Type": "application/json",
  };
  const applyRes = await fetchImpl(url, {
    method,
    headers: writeHeaders,
    body: JSON.stringify(desired),
  });
  if (!applyRes.ok) {
    throw new Error(
      `Failed to ${method} ruleset (HTTP ${applyRes.status}): ${await applyRes.text()}`,
    );
  }

  const actionWord = live ? "Updated" : "Created";
  logger.log(`${actionWord} ruleset "${desired.name}" from ${rulesetFile}.`);
  if (summaryPath) {
    const summaryLines = [
      "### Branch Protection Sync",
      `- **${actionWord}** ruleset \`${desired.name}\` from \`${rulesetFile}\`.`,
    ];
    if (comparison.diffs.length > 0) {
      summaryLines.push(
        "",
        "#### Applied changes",
        ...formatRulesetDiff(comparison.diffs, { markdown: true }),
      );
    }
    summaryLines.push("");
    appendSummary(summaryPath, summaryLines.join("\n"));
  }

  return { exitCode: 0, action: live ? "updated" : "created", ...comparison };
}

async function runCli() {
  const writeToken = process.env.ADMIN_RULESET_TOKEN ?? "";
  const readToken = writeToken || process.env.GITHUB_TOKEN || "";
  const result = await syncBranchProtection({
    readToken,
    writeToken,
    repo: process.env.GITHUB_REPOSITORY ?? "",
    dryRun: process.env.DRY_RUN === "true",
    rulesetFile: process.env.RULESET_FILE ?? ".github/rulesets/main-branch-protection.json",
    summaryPath: process.env.GITHUB_STEP_SUMMARY,
  });
  process.exit(result.exitCode);
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  await runCli();
}
