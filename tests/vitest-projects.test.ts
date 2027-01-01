// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { describe, expect, it } from "vitest";
import viteConfig from "../vite.config.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const TEST_ROOT_DIRS = ["src", "tests", "server"] as const;
const NODE_ENV_DIRECTIVE_PATTERN = /(?:\/\/|\*)\s*@vitest-environment\s+node\b/;

interface VitestProjectEntry {
  extends?: boolean;
  test?: {
    name?: string;
    environment?: string;
    setupFiles?: string[];
    include?: string[];
    exclude?: string[];
  };
}

function toPosixPath(filePath: string): string {
  return filePath.split(sep).join("/");
}

function collectTestFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTestFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith(".test.ts")) {
      results.push(toPosixPath(relative(REPO_ROOT, fullPath)));
    }
  }
  return results;
}

function globToRegExp(pattern: string): RegExp {
  const regexBody = pattern.replace(/\*\*\/|\*\*|\*|[.+^${}()|[\]\\]/g, (token) => {
    if (token === "**/") return "(?:.*/)?";
    if (token === "**") return ".*";
    if (token === "*") return "[^/]*";
    return `\\${token}`;
  });
  return new RegExp(`^${regexBody}$`);
}

function matchesAnyPattern(filePath: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => globToRegExp(pattern).test(filePath));
}

describe("Vitest node/jsdom project split guard", () => {
  it("routes every @vitest-environment node test file exclusively to the node project without browser setupFiles", () => {
    const projects = (viteConfig.test?.projects ?? []) as VitestProjectEntry[];
    const nodeProject = projects.find((project) => project.test?.name === "node");
    const jsdomProject = projects.find((project) => project.test?.name === "jsdom");

    expect(nodeProject, 'Expected Vitest "node" project in vite.config.ts').toBeDefined();
    expect(jsdomProject, 'Expected Vitest "jsdom" project in vite.config.ts').toBeDefined();

    expect(nodeProject?.extends).toBe(true);
    expect(nodeProject?.test?.environment).toBe("node");
    expect(nodeProject?.test?.setupFiles).toEqual([]);

    expect(jsdomProject?.extends).toBe(true);
    expect(jsdomProject?.test?.environment).toBe("jsdom");
    expect(jsdomProject?.test?.setupFiles).toEqual([
      "./src/data/namesDb.ts",
      "./tests/setupDeferredModules.ts",
    ]);

    const nodeIncludes = nodeProject?.test?.include ?? [];
    const nodeExcludes = nodeProject?.test?.exclude ?? [];
    const jsdomIncludes = jsdomProject?.test?.include ?? [];
    const jsdomExcludes = jsdomProject?.test?.exclude ?? [];

    const allTestFiles = TEST_ROOT_DIRS.flatMap((dir) =>
      collectTestFiles(join(REPO_ROOT, dir)),
    ).sort();
    expect(allTestFiles.length).toBeGreaterThanOrEqual(156);

    const missingFromNode: string[] = [];
    const leakedIntoJsdom: string[] = [];
    const unmatchedFiles: string[] = [];
    const duplicatedFiles: string[] = [];

    for (const relPath of allTestFiles) {
      const inNode =
        matchesAnyPattern(relPath, nodeIncludes) && !matchesAnyPattern(relPath, nodeExcludes);
      const inJsdom =
        matchesAnyPattern(relPath, jsdomIncludes) && !matchesAnyPattern(relPath, jsdomExcludes);

      if (!inNode && !inJsdom) {
        unmatchedFiles.push(relPath);
      }
      if (inNode && inJsdom) {
        duplicatedFiles.push(relPath);
      }

      const header = readFileSync(join(REPO_ROOT, relPath), "utf8").slice(0, 512);
      const declaresNodeEnv = NODE_ENV_DIRECTIVE_PATTERN.test(header);
      if (declaresNodeEnv) {
        if (!inNode) {
          missingFromNode.push(relPath);
        }
        if (inJsdom) {
          leakedIntoJsdom.push(relPath);
        }
      }
    }

    expect(
      missingFromNode,
      "Every @vitest-environment node test file must be included in the node project",
    ).toEqual([]);
    expect(
      leakedIntoJsdom,
      "Every @vitest-environment node test file must be excluded from the jsdom project",
    ).toEqual([]);
    expect(
      unmatchedFiles,
      "Every *.test.ts file must be matched by either the node or jsdom project",
    ).toEqual([]);
    expect(duplicatedFiles, "No *.test.ts file may match both the node and jsdom projects").toEqual(
      [],
    );

    // Sanity check: this guard itself runs in the node project without DOM globals
    expect(typeof document).toBe("undefined");
  });
});
