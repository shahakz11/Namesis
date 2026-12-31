// @vitest-environment node
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const GCLOUDIGNORE_PATH = join(REPO_ROOT, ".gcloudignore");

interface ParsedRule {
  readonly raw: string;
  readonly negated: boolean;
  readonly directoryOnly: boolean;
  readonly regex: RegExp;
}

function escapeRegexChar(ch: string): string {
  return ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function globToRegexSource(pattern: string): string {
  let result = "";
  let i = 0;

  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          result += "(?:.*/)?";
          i += 3;
        } else {
          result += ".*";
          i += 2;
        }
      } else {
        result += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      result += "[^/]";
      i += 1;
    } else {
      result += escapeRegexChar(ch);
      i += 1;
    }
  }

  return result;
}

function parseGcloudignore(content: string): ParsedRule[] {
  const rules: ParsedRule[] = [];

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    let pattern = trimmed;
    let negated = false;
    if (pattern.startsWith("!")) {
      negated = true;
      pattern = pattern.slice(1);
    }

    const directoryOnly = pattern.endsWith("/");
    if (directoryOnly) {
      pattern = pattern.slice(0, -1);
    }

    const anchored = pattern.startsWith("/") || pattern.includes("/");
    if (pattern.startsWith("/")) {
      pattern = pattern.slice(1);
    }

    const globSource = globToRegexSource(pattern);
    const prefix = anchored ? "^" : "(?:^|/)";
    const regex = new RegExp(`${prefix}${globSource}$`);

    rules.push({
      raw: trimmed,
      negated,
      directoryOnly,
      regex,
    });
  }

  return rules;
}

function isPathIgnored(rules: readonly ParsedRule[], relPath: string): boolean {
  const isDirQuery = relPath.endsWith("/");
  const normalized = relPath.replace(/^\/+/, "").replace(/\/+$/, "");
  const segments = normalized.split("/");

  // Check each ancestor directory first; in .gcloudignore/.gitignore, once a
  // parent directory is excluded, its descendants are excluded as well.
  for (let i = 0; i < segments.length; i += 1) {
    const candidate = segments.slice(0, i + 1).join("/");
    const candidateIsDir = i < segments.length - 1 || isDirQuery;

    let ignored = false;
    for (const rule of rules) {
      if (rule.directoryOnly && !candidateIsDir) {
        continue;
      }
      if (rule.regex.test(candidate)) {
        ignored = !rule.negated;
      }
    }

    if (ignored) {
      return true;
    }
  }

  return false;
}

describe(".gcloudignore Cloud Run packaging rules", () => {
  const content = readFileSync(GCLOUDIGNORE_PATH, "utf8");
  const rules = parseGcloudignore(content);
  const rawRuleLines = rules.map((rule) => rule.raw);

  const requiredDirectoryRules = [
    "/server/",
    "/netlify/",
    "/public/",
    "/scripts/",
    "/biome-plugins/",
    "/.husky/",
  ] as const;

  const requiredConfigRules = [
    "/index.html",
    "/vite.config.ts",
    "/vercel.json",
    "/netlify.toml",
    "/biome.json",
    "/tsconfig.json",
    "/tsconfig.server.json",
    "/.pre-commit-config.yaml",
    "/lint-staged.config.mjs",
    "/.firebaserc",
    "/.nvmrc",
  ] as const;

  it("declares root-anchored rules for non-runtime directories and developer config files", () => {
    for (const rule of [...requiredDirectoryRules, ...requiredConfigRules]) {
      expect(rawRuleLines).toContain(rule);
    }

    // Guard against unanchored rules that would break dist/ or dist-server/ uploads
    expect(rawRuleLines).not.toContain("server/");
    expect(rawRuleLines).not.toContain("shared/");
    expect(rawRuleLines).not.toContain("index.html");
  });

  it("excludes non-runtime source, test, asset, hook, and root developer config paths", () => {
    const excludedPaths = [
      "server/",
      "server/index.ts",
      "server/room.ts",
      "server/room.test.ts",
      "netlify/",
      "netlify/edge-functions/social-preview.ts",
      "public/",
      "public/robots.txt",
      "public/sitemap.xml",
      "public/og-image.png",
      "scripts/",
      "scripts/sync-branch-protection.mjs",
      "biome-plugins/",
      "biome-plugins/no-untagged-bare-catch.grit",
      ".husky/",
      ".husky/pre-commit",
      "index.html",
      "vite.config.ts",
      "vercel.json",
      "netlify.toml",
      "biome.json",
      "tsconfig.json",
      "tsconfig.server.json",
      ".pre-commit-config.yaml",
      "lint-staged.config.mjs",
      ".firebaserc",
      ".nvmrc",
    ];

    for (const excludedPath of excludedPaths) {
      expect(isPathIgnored(rules, excludedPath), `Expected ${excludedPath} to be ignored`).toBe(
        true,
      );
    }
  });

  it("keeps compiled runtime artifacts in dist/, dist-server/, package.json, and node_modules/ included", () => {
    const includedPaths = [
      "dist/",
      "dist/index.html",
      "dist/manifest.webmanifest",
      "dist/assets/index.js",
      "dist-server/",
      "dist-server/server/index.js",
      "dist-server/shared/clientMessage.js",
      "package.json",
      "node_modules/",
      "node_modules/lucide/package.json",
    ];

    for (const includedPath of includedPaths) {
      expect(isPathIgnored(rules, includedPath), `Expected ${includedPath} to stay included`).toBe(
        false,
      );
    }
  });

  it("detects unanchored patterns that would accidentally exclude compiled runtime artifacts", () => {
    const unanchoredRules = parseGcloudignore("server/\nindex.html\n");
    expect(isPathIgnored(unanchoredRules, "dist-server/server/index.js")).toBe(true);
    expect(isPathIgnored(unanchoredRules, "dist/index.html")).toBe(true);
  });
});
