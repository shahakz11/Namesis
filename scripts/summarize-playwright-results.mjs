#!/usr/bin/env node
/**
 * Parses Playwright's JSON report (`test-results/playwright-results.json`) and writes a
 * Markdown summary table of passed, failed, skipped, and retried/flaky tests to
 * `GITHUB_STEP_SUMMARY` (or stdout when `GITHUB_STEP_SUMMARY` is unset).
 *
 * Also writes `has_flaky=true|false` and `retried_count=<n>` to `GITHUB_OUTPUT` when set,
 * so CI workflows can upload diagnostics artifacts whenever any test passes only after a retry.
 */

import { appendFileSync, existsSync, readFileSync } from "node:fs";

function parseArgs(argv) {
  let reportPath = "test-results/playwright-results.json";
  let title = "Playwright E2E Summary";

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--report" && argv[i + 1]) {
      reportPath = argv[i + 1];
      i += 1;
    } else if (arg === "--title" && argv[i + 1]) {
      title = argv[i + 1];
      i += 1;
    }
  }

  return { reportPath, title };
}

function escapeMarkdownCell(value) {
  return String(value ?? "")
    .replaceAll("|", "\\|")
    .replaceAll("\r", "")
    .replaceAll("\n", " ");
}

function formatDurationMs(durationMs) {
  if (!Number.isFinite(durationMs) || durationMs < 0) return "0.0s";
  return `${(durationMs / 1000).toFixed(1)}s`;
}

function collectTestEntries(suites, titleStack = [], fileFallback = "") {
  const entries = [];
  if (!Array.isArray(suites)) return entries;

  for (const suite of suites) {
    const nextFile = suite.file || fileFallback;
    const nextStack =
      suite.title && suite.title !== nextFile ? [...titleStack, suite.title] : [...titleStack];

    if (Array.isArray(suite.specs)) {
      for (const spec of suite.specs) {
        const specFile = spec.file || nextFile;
        const fullTitle = [...nextStack, spec.title].filter(Boolean).join(" › ");

        for (const testCase of spec.tests ?? []) {
          const results = Array.isArray(testCase.results) ? testCase.results : [];
          const attempts = results.length;
          const retries = Math.max(0, attempts - 1);
          const lastResult = results.at(-1);
          const totalDurationMs = results.reduce(
            (sum, result) => sum + (typeof result.duration === "number" ? result.duration : 0),
            0,
          );
          const status = testCase.status ?? "unknown";
          const passedAfterRetry =
            status === "flaky" || (retries > 0 && lastResult?.status === "passed");

          entries.push({
            file: specFile || "(unknown)",
            title: fullTitle || spec.title || "(unnamed test)",
            project: testCase.projectName || "default",
            status,
            attempts,
            retries,
            passedAfterRetry,
            finalOutcome: lastResult?.status ?? status,
            durationMs: totalDurationMs,
          });
        }
      }
    }

    if (Array.isArray(suite.suites)) {
      entries.push(...collectTestEntries(suite.suites, nextStack, nextFile));
    }
  }

  return entries;
}

function writeGithubOutput(outputs) {
  const outputFile = process.env["GITHUB_OUTPUT"];
  if (!outputFile) return;
  const lines = Object.entries(outputs).map(([key, value]) => `${key}=${value}`);
  appendFileSync(outputFile, `${lines.join("\n")}\n`, "utf8");
}

function writeStepSummary(markdown) {
  const summaryFile = process.env["GITHUB_STEP_SUMMARY"];
  if (summaryFile) {
    appendFileSync(summaryFile, `${markdown}\n`, "utf8");
  } else {
    console.log(markdown);
  }
}

const { reportPath, title } = parseArgs(process.argv.slice(2));

if (!existsSync(reportPath)) {
  const missingMarkdown = [
    `## ${title}`,
    "",
    `Playwright JSON report not found at \`${reportPath}\`; skipping detailed summary.`,
  ].join("\n");
  writeStepSummary(missingMarkdown);
  writeGithubOutput({ has_flaky: "false", retried_count: "0" });
  process.exit(0);
}

const report = JSON.parse(readFileSync(reportPath, "utf8"));
const entries = collectTestEntries(report.suites);

let passed = 0;
let flaky = 0;
let failed = 0;
let skipped = 0;

for (const entry of entries) {
  if (entry.passedAfterRetry) {
    flaky += 1;
  } else if (entry.status === "expected") {
    passed += 1;
  } else if (entry.status === "skipped") {
    skipped += 1;
  } else {
    failed += 1;
  }
}

const total = entries.length;
const retriedEntries = entries.filter((entry) => entry.retries > 0 || entry.passedAfterRetry);
const failedEntries = entries.filter((entry) => entry.status === "unexpected");

const lines = [
  `## ${title}`,
  "",
  "| Status | Count |",
  "| --- | ---: |",
  `| Passed | ${passed} |`,
  `| Flaky (passed after retry) | ${flaky} |`,
  `| Failed | ${failed} |`,
  `| Skipped | ${skipped} |`,
  `| **Total** | **${total}** |`,
];

if (retriedEntries.length > 0) {
  lines.push(
    "",
    "### Retried / Flaky Tests",
    "",
    "| Project | Spec | Test | Outcome | Retries | Duration |",
    "| --- | --- | --- | --- | ---: | ---: |",
  );
  for (const entry of retriedEntries) {
    const outcome = entry.passedAfterRetry ? "Flaky (passed on retry)" : entry.finalOutcome;
    lines.push(
      `| ${escapeMarkdownCell(entry.project)} | \`${escapeMarkdownCell(entry.file)}\` | ${escapeMarkdownCell(entry.title)} | ${escapeMarkdownCell(outcome)} | ${entry.retries} | ${formatDurationMs(entry.durationMs)} |`,
    );
  }
}

if (failedEntries.length > 0) {
  lines.push(
    "",
    "### Failed Tests",
    "",
    "| Project | Spec | Test | Outcome | Attempts | Duration |",
    "| --- | --- | --- | --- | ---: | ---: |",
  );
  for (const entry of failedEntries) {
    lines.push(
      `| ${escapeMarkdownCell(entry.project)} | \`${escapeMarkdownCell(entry.file)}\` | ${escapeMarkdownCell(entry.title)} | ${escapeMarkdownCell(entry.finalOutcome)} | ${entry.attempts} | ${formatDurationMs(entry.durationMs)} |`,
    );
  }
}

writeStepSummary(lines.join("\n"));
writeGithubOutput({
  has_flaky: flaky > 0 ? "true" : "false",
  retried_count: String(retriedEntries.length),
});
