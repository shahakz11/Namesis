#!/usr/bin/env node
/**
 * Read-only Node fallback for `.pre-commit-config.yaml` hygiene checks when
 * the Python `pre-commit` CLI is not installed locally.
 *
 * Enforces:
 *   - trailing-whitespace (with `--markdown-linebreak-ext=md`)
 *   - end-of-file-fixer (excluding `src/data/*Data.json`)
 *   - check-merge-conflict
 *   - check-json (excluding `tsconfig*.json`)
 *   - check-added-large-files (`--maxkb=1500`)
 *
 * Never mutates files on disk; reports violations and exits non-zero.
 *
 * Usage:
 *   node scripts/check-staged-hygiene.mjs [--staged] [--hint] [--root <dir>] [--json] [files...]
 */

import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

export const MAX_FILE_SIZE_KB = 1500;
export const MAX_FILE_SIZE_BYTES = MAX_FILE_SIZE_KB * 1024;
export const EOF_NEWLINE_EXCLUDE = /^src\/data\/.*Data\.json$/;
export const JSON_SYNTAX_EXCLUDE = /^tsconfig(\..+)?\.json$/;
export const MERGE_CONFLICT_PATTERN = /^(?:<{7}(?: |$)|={7}$|>{7}(?: |$)|\|{7}(?: |$))/;
export const PRE_COMMIT_INSTALL_HINT =
  "[pre-commit] Hint: 'pre-commit' is not installed on PATH; ran Node fallback hygiene checks. Install pre-commit (https://pre-commit.com/#install) for full .pre-commit-config.yaml parity (including check-yaml and check-toml).";

function toPosixPath(filePath) {
  return filePath.split(sep).join("/");
}

function isBinaryBuffer(buffer) {
  return buffer.includes(0);
}

function hasDisallowedTrailingWhitespace(line, isMarkdown) {
  if (!/[ \t]+$/.test(line)) {
    return false;
  }
  if (isMarkdown && line.endsWith("  ") && !/[ \t] {2}$/.test(line) && line.trim().length > 0) {
    return false;
  }
  return true;
}

export function getStagedFiles(rootDir = DEFAULT_REPO_ROOT) {
  const output = execFileSync(
    "git",
    ["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"],
    {
      cwd: resolve(rootDir),
      encoding: "utf8",
    },
  );
  return output.split("\0").filter((entry) => entry.length > 0);
}

export function checkFileHygiene(filePath, options = {}) {
  const { rootDir = DEFAULT_REPO_ROOT, maxBytes = MAX_FILE_SIZE_BYTES } = options;
  const resolvedRoot = resolve(rootDir);
  const absPath = isAbsolute(filePath) ? resolve(filePath) : resolve(resolvedRoot, filePath);
  const relPath = toPosixPath(relative(resolvedRoot, absPath));

  let stat;
  try {
    stat = lstatSync(absPath);
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
      return [];
    }
    throw err;
  }

  if (!stat.isFile()) {
    return [];
  }

  /** @type {Array<{ file: string, rule: string, line?: number, message: string }>} */
  const violations = [];

  if (stat.size > maxBytes) {
    const actualKb = Math.ceil(stat.size / 1024);
    const limitKb = Math.floor(maxBytes / 1024);
    violations.push({
      file: relPath,
      rule: "check-added-large-files",
      message: `File size (${actualKb} KB) exceeds ${limitKb} KB limit`,
    });
  }

  const buffer = readFileSync(absPath);
  if (isBinaryBuffer(buffer)) {
    return violations;
  }

  const content = buffer.toString("utf8");
  const lowerPath = relPath.toLowerCase();
  const isMarkdown = lowerPath.endsWith(".md");

  if (!EOF_NEWLINE_EXCLUDE.test(relPath) && buffer.length > 0 && !content.endsWith("\n")) {
    violations.push({
      file: relPath,
      rule: "end-of-file-fixer",
      message: "Missing final newline at end of file",
    });
  }

  const rawLines = content.split("\n");
  if (content.endsWith("\n")) {
    rawLines.pop();
  }

  for (let i = 0; i < rawLines.length; i += 1) {
    const lineText = rawLines[i] ?? "";
    const line = lineText.endsWith("\r") ? lineText.slice(0, -1) : lineText;
    const lineNumber = i + 1;

    if (hasDisallowedTrailingWhitespace(line, isMarkdown)) {
      violations.push({
        file: relPath,
        rule: "trailing-whitespace",
        line: lineNumber,
        message: "Trailing whitespace",
      });
    }

    if (MERGE_CONFLICT_PATTERN.test(line)) {
      violations.push({
        file: relPath,
        rule: "check-merge-conflict",
        line: lineNumber,
        message: "Merge conflict marker detected",
      });
    }
  }

  if (lowerPath.endsWith(".json") && !JSON_SYNTAX_EXCLUDE.test(relPath)) {
    try {
      JSON.parse(content);
    } catch (err) {
      violations.push({
        file: relPath,
        rule: "check-json",
        message: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  return violations;
}

export function checkStagedHygiene(options = {}) {
  const { rootDir = DEFAULT_REPO_ROOT, files, maxBytes = MAX_FILE_SIZE_BYTES } = options;
  const resolvedRoot = resolve(rootDir);
  const targetFiles = files ?? getStagedFiles(resolvedRoot);
  const violations = [];

  for (const file of targetFiles) {
    violations.push(...checkFileHygiene(file, { rootDir: resolvedRoot, maxBytes }));
  }

  return {
    checkedFiles: targetFiles.length,
    violations,
  };
}

export function formatViolations(violations) {
  if (violations.length === 0) {
    return "No hygiene violations found.";
  }
  const lines = [
    `Found ${violations.length} staged-file hygiene violation(s):`,
    ...violations.map((v) => {
      const location = v.line !== undefined ? `${v.file}:${v.line}` : v.file;
      return `  ${location} [${v.rule}] ${v.message}`;
    }),
  ];
  return lines.join("\n");
}

export function parseCliArgs(argv) {
  let rootDir = DEFAULT_REPO_ROOT;
  let staged = false;
  let showHint = false;
  let json = false;
  const files = [];
  let positionalOnly = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) {
      continue;
    }
    if (positionalOnly) {
      files.push(arg);
      continue;
    }
    if (arg === "--") {
      positionalOnly = true;
      continue;
    }
    if (arg === "--root") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("Missing value for --root");
      }
      rootDir = resolve(next);
      i += 1;
      continue;
    }
    if (arg.startsWith("--root=")) {
      rootDir = resolve(arg.slice("--root=".length));
      continue;
    }
    if (arg === "--staged") {
      staged = true;
      continue;
    }
    if (arg === "--hint") {
      showHint = true;
      continue;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg.startsWith("--")) {
      throw new Error(`Unknown argument: ${arg}`);
    }
    files.push(arg);
  }

  return { rootDir, staged, showHint, json, files };
}

export function runStagedHygieneCheck(options = {}) {
  const {
    rootDir = DEFAULT_REPO_ROOT,
    staged = false,
    showHint = false,
    json = false,
    files = [],
    maxBytes = MAX_FILE_SIZE_BYTES,
    logger = console,
  } = options;

  const targetFiles = staged ? getStagedFiles(rootDir) : files;
  const result = checkStagedHygiene({ rootDir, files: targetFiles, maxBytes });

  if (showHint && !json) {
    logger.error(PRE_COMMIT_INSTALL_HINT);
  }

  if (json) {
    logger.log(JSON.stringify(result, null, 2));
  } else if (result.violations.length > 0) {
    logger.error(`[check:hygiene] ${formatViolations(result.violations)}`);
  }

  return result;
}

const isMainModule =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  try {
    const options = parseCliArgs(process.argv.slice(2));
    const result = runStagedHygieneCheck(options);
    if (result.violations.length > 0) {
      process.exitCode = 1;
    }
  } catch (err) {
    console.error(`[check:hygiene] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
