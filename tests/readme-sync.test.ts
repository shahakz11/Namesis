// @vitest-environment node
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { GAME_COUNTRIES } from "../shared/countries.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const README_PATH = join(REPO_ROOT, "README.md");
const PACKAGE_JSON_PATH = join(REPO_ROOT, "package.json");

const REPO_PATH_PREFIXES = [
  ".github/",
  ".husky/",
  "docs/",
  "e2e/",
  "monitoring/",
  "netlify/",
  "public/",
  "scripts/",
  "server/",
  "shared/",
  "src/",
  "tests/",
] as const;

const ROOT_CONFIG_FILES = new Set([
  ".nvmrc",
  ".pre-commit-config.yaml",
  "biome.json",
  "lint-staged.config.mjs",
  "netlify.toml",
  "package.json",
  "playwright.config.ts",
  "tsconfig.json",
  "tsconfig.server.json",
  "vercel.json",
  "vite.config.ts",
]);

interface PackageJsonShape {
  engines?: {
    node?: string;
  };
  scripts?: Record<string, string>;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasDocumentedNodeEngine(readme: string, nodeEngine: string): boolean {
  return readme.includes(nodeEngine);
}

function findUndocumentedScripts(readme: string, scriptNames: readonly string[]): string[] {
  const missing: string[] = [];
  for (const scriptName of scriptNames) {
    const pattern = new RegExp(
      `(?:^|[^\\w:-])(?:npm\\s+(?:run\\s+)?)?${escapeRegExp(scriptName)}(?=$|[^\\w:-])`,
      "m",
    );
    if (!pattern.test(readme)) {
      missing.push(scriptName);
    }
  }
  return missing;
}

function findUndocumentedCountries(readme: string, countries: readonly string[]): string[] {
  const missing: string[] = [];
  for (const country of countries) {
    const pattern = new RegExp(`\\b${escapeRegExp(country)}\\b`);
    if (!pattern.test(readme)) {
      missing.push(country);
    }
  }
  return missing;
}

function isRepoFileCandidate(token: string): boolean {
  if (!token || /\s/.test(token) || /[*?{}<>]/.test(token)) {
    return false;
  }
  if (ROOT_CONFIG_FILES.has(token)) {
    return true;
  }
  return REPO_PATH_PREFIXES.some((prefix) => token.startsWith(prefix));
}

function extractReferencedRepoPaths(readme: string): string[] {
  const paths = new Set<string>();

  for (const match of readme.matchAll(/`([^`\r\n]+)`/g)) {
    const token = match[1]?.trim() ?? "";
    if (isRepoFileCandidate(token)) {
      paths.add(token);
    }
  }

  for (const match of readme.matchAll(/\]\(([^)\r\n]+)\)/g)) {
    const target = (match[1]?.trim() ?? "").split("#")[0] ?? "";
    if (isRepoFileCandidate(target)) {
      paths.add(target);
    }
  }

  return [...paths].sort();
}

function findMissingRepoPaths(readme: string, repoRoot: string): string[] {
  return extractReferencedRepoPaths(readme).filter(
    (relPath) => !existsSync(join(repoRoot, relPath)),
  );
}

describe("README.md documentation drift guard", () => {
  const readme = readFileSync(README_PATH, "utf8");
  const pkg = JSON.parse(readFileSync(PACKAGE_JSON_PATH, "utf8")) as PackageJsonShape;

  it("documents the exact engines.node version constraint from package.json", () => {
    const nodeEngine = pkg.engines?.node;
    expect(nodeEngine, "Expected engines.node to be defined in package.json").toBeTruthy();
    expect(
      hasDocumentedNodeEngine(readme, nodeEngine!),
      `Expected README.md to document engines.node "${nodeEngine}"`,
    ).toBe(true);
  });

  it("documents every npm script defined in package.json", () => {
    const scriptNames = Object.keys(pkg.scripts ?? {});
    expect(scriptNames.length).toBeGreaterThan(0);

    const undocumented = findUndocumentedScripts(readme, scriptNames);
    expect(
      undocumented,
      `Found undocumented package.json script(s) in README.md: ${undocumented.join(", ")}`,
    ).toEqual([]);
  });

  it("documents every shipped country code from shared/countries.ts", () => {
    const undocumentedCountries = findUndocumentedCountries(readme, GAME_COUNTRIES);
    expect(
      undocumentedCountries,
      `Found undocumented shipped country code(s) in README.md: ${undocumentedCountries.join(", ")}`,
    ).toEqual([]);
  });

  it("references only existing hosting, workflow, config, asset, and source paths", () => {
    const referencedPaths = extractReferencedRepoPaths(readme);
    expect(referencedPaths).toEqual(
      expect.arrayContaining([
        ".github/workflows/deploy.yml",
        ".github/workflows/sync_monitoring.yml",
        "netlify.toml",
        "netlify/edge-functions/social-preview.ts",
        "public/manifest.en.webmanifest",
        "public/privacy/index.html",
        "server/roomStream.ts",
        "vercel.json",
      ]),
    );

    const missingPaths = findMissingRepoPaths(readme, REPO_ROOT);
    expect(
      missingPaths,
      `Found non-existent repo path(s) referenced in README.md: ${missingPaths.join(", ")}`,
    ).toEqual([]);
  });

  it("detects missing engines.node, undocumented scripts (without prefix collisions), and broken paths", () => {
    const staleReadme = [
      "# Namesis",
      "Requires Node.js >=22.12.0.",
      "Run `npm run test:e2e` and `npm run audit:prod`.",
      "See `netlify/edge-functions/does-not-exist.ts` and [broken](.github/workflows/missing.yml).",
    ].join("\n");

    expect(hasDocumentedNodeEngine(staleReadme, ">=22.22.2")).toBe(false);
    expect(
      findUndocumentedScripts(staleReadme, ["test", "test:e2e", "audit", "audit:prod"]),
    ).toEqual(["test", "audit"]);
    expect(findMissingRepoPaths(staleReadme, REPO_ROOT)).toEqual([
      ".github/workflows/missing.yml",
      "netlify/edge-functions/does-not-exist.ts",
    ]);
  });
});
