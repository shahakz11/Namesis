// @vitest-environment node
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const PRE_COMMIT_CONFIG_PATH = join(REPO_ROOT, ".pre-commit-config.yaml");

const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/;
const VERSION_COMMENT_PATTERN = /^#\s*v\S+/;
const NON_EXTERNAL_REPOS = new Set(["local", "meta"]);

interface PreCommitRepoEntry {
  repo: string;
  rev?: string;
  revComment?: string;
}

function parseScalarWithComment(raw: string): { value: string; comment?: string } | null {
  const trimmed = raw.trim();
  const match = /^(?:"([^"]*)"|'([^']*)'|([^\s#]+))(?:\s+(#.*))?$/.exec(trimmed);
  if (!match) {
    return null;
  }
  const value = match[1] ?? match[2] ?? match[3] ?? "";
  const comment = match[4]?.trim();
  return comment ? { value, comment } : { value };
}

function parsePreCommitRepos(content: string): PreCommitRepoEntry[] {
  const lines = content.split(/\r?\n/);
  const entries: PreCommitRepoEntry[] = [];

  let inReposSection = false;
  let itemIndent: number | null = null;
  let keyIndent: number | null = null;
  let current: PreCommitRepoEntry | null = null;

  const applyField = (entry: PreCommitRepoEntry, fieldText: string): void => {
    const repoMatch = /^repo\s*:\s*(.+)$/.exec(fieldText);
    if (repoMatch?.[1]) {
      const parsed = parseScalarWithComment(repoMatch[1]);
      if (parsed) {
        entry.repo = parsed.value;
      }
      return;
    }

    const revMatch = /^rev\s*:\s*(.+)$/.exec(fieldText);
    if (revMatch?.[1]) {
      const parsed = parseScalarWithComment(revMatch[1]);
      if (parsed) {
        entry.rev = parsed.value;
        if (parsed.comment !== undefined) {
          entry.revComment = parsed.comment;
        }
      }
    }
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const indent = rawLine.length - rawLine.trimStart().length;

    if (!inReposSection) {
      if (indent === 0 && /^repos\s*:/.test(trimmed)) {
        inReposSection = true;
      }
      continue;
    }

    if (indent === 0 && !trimmed.startsWith("-")) {
      break;
    }

    const itemMatch = /^(\s*)-\s+(.*)$/.exec(rawLine);
    if (itemMatch && (itemIndent === null || indent === itemIndent)) {
      itemIndent = indent;
      keyIndent = rawLine.indexOf("-") + 1;
      while (keyIndent < rawLine.length && rawLine[keyIndent] === " ") {
        keyIndent += 1;
      }

      if (current) {
        entries.push(current);
      }
      current = { repo: "" };
      applyField(current, itemMatch[2] ?? "");
      continue;
    }

    if (current && keyIndent !== null && indent === keyIndent) {
      applyField(current, trimmed);
    }
  }

  if (current) {
    entries.push(current);
  }

  return entries;
}

function findUnpinnedExternalRepos(content: string): string[] {
  const entries = parsePreCommitRepos(content);
  const violations: string[] = [];

  for (const entry of entries) {
    if (!entry.repo || NON_EXTERNAL_REPOS.has(entry.repo)) {
      continue;
    }

    if (!entry.rev) {
      violations.push(`${entry.repo}: missing rev`);
      continue;
    }

    if (!COMMIT_SHA_PATTERN.test(entry.rev)) {
      violations.push(
        `${entry.repo}: rev "${entry.rev}" must be a 40-character lowercase hex commit SHA`,
      );
    }

    if (!entry.revComment || !VERSION_COMMENT_PATTERN.test(entry.revComment)) {
      violations.push(
        `${entry.repo}: rev line must include an inline version comment matching "# v..."`,
      );
    }
  }

  return violations;
}

describe(".pre-commit-config.yaml commit SHA pinning", () => {
  const content = readFileSync(PRE_COMMIT_CONFIG_PATH, "utf8");
  const repos = parsePreCommitRepos(content);
  const externalRepos = repos.filter((entry) => !NON_EXTERNAL_REPOS.has(entry.repo));

  it("pins every external hook repository to a 40-char hex commit SHA with a # v... comment", () => {
    expect(externalRepos.length).toBeGreaterThan(0);
    expect(findUnpinnedExternalRepos(content)).toEqual([]);

    for (const entry of externalRepos) {
      expect(entry.rev, `Expected ${entry.repo} to pin a 40-char commit SHA`).toMatch(
        COMMIT_SHA_PATTERN,
      );
      expect(
        entry.revComment,
        `Expected ${entry.repo} rev line to include an inline # v... version comment`,
      ).toMatch(VERSION_COMMENT_PATTERN);
    }
  });

  it("pins pre-commit-hooks and actionlint to their expected immutable commits", () => {
    expect(externalRepos).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          repo: "https://github.com/pre-commit/pre-commit-hooks",
          rev: "cef0300fd0fc4d2a87a85fa2093c6b283ea36f4b",
          revComment: "# v5.0.0",
        }),
        expect.objectContaining({
          repo: "https://github.com/rhysd/actionlint",
          rev: "03d0035246f3e81f36aed592ffb4bebf33a03106",
          revComment: "# v1.7.7",
        }),
      ]),
    );
  });

  it("rejects mutable tags, short SHAs, missing rev, and missing version comments", () => {
    const invalidConfig = [
      "repos:",
      "  - repo: https://github.com/example/mutable-tag",
      "    rev: v5.0.0",
      "    hooks:",
      "      - id: hook-a",
      "  - repo: https://github.com/example/no-comment",
      "    rev: cef0300fd0fc4d2a87a85fa2093c6b283ea36f4b",
      "    hooks:",
      "      - id: hook-b",
      "  - repo: https://github.com/example/short-sha",
      "    rev: cef0300 # v5.0.0",
      "    hooks:",
      "      - id: hook-c",
      "  - repo: https://github.com/example/missing-rev",
      "    hooks:",
      "      - id: hook-d",
    ].join("\n");

    const violations = findUnpinnedExternalRepos(invalidConfig);
    expect(violations).toEqual([
      'https://github.com/example/mutable-tag: rev "v5.0.0" must be a 40-character lowercase hex commit SHA',
      'https://github.com/example/mutable-tag: rev line must include an inline version comment matching "# v..."',
      'https://github.com/example/no-comment: rev line must include an inline version comment matching "# v..."',
      'https://github.com/example/short-sha: rev "cef0300" must be a 40-character lowercase hex commit SHA',
      "https://github.com/example/missing-rev: missing rev",
    ]);
  });

  it("skips local and meta repository entries that do not require rev pinning", () => {
    const configWithLocalAndMeta = [
      "repos:",
      "  - repo: local",
      "    hooks:",
      "      - id: local-check",
      "        name: Local check",
      "        entry: npm run check",
      "        language: system",
      "  - repo: meta",
      "    hooks:",
      "      - id: check-hooks-apply",
      "  - repo: https://github.com/pre-commit/pre-commit-hooks",
      "    rev: cef0300fd0fc4d2a87a85fa2093c6b283ea36f4b # v5.0.0",
      "    hooks:",
      "      - id: check-yaml",
    ].join("\n");

    expect(findUnpinnedExternalRepos(configWithLocalAndMeta)).toEqual([]);
  });
});
