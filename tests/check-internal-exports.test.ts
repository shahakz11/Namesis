// @vitest-environment node
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  auditInternalExports,
  formatFindings,
  parseCliArgs,
} from "../scripts/check-internal-exports.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const SCRIPT_PATH = resolve(REPO_ROOT, "scripts/check-internal-exports.mjs");

const tempDirs: string[] = [];

function createFixtureProject(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "namesis-export-audit-"));
  tempDirs.push(dir);

  const tsconfig = {
    compilerOptions: {
      target: "ES2022",
      module: "ESNext",
      moduleResolution: "bundler",
      allowImportingTsExtensions: true,
      noEmit: true,
      strict: true,
      paths: {
        "@/*": ["./src/*"],
      },
    },
    include: ["src", "server", "tests"],
  };
  writeFileSync(join(dir, "tsconfig.json"), JSON.stringify(tsconfig, null, 2), "utf8");

  for (const [relPath, content] of Object.entries(files)) {
    const absPath = join(dir, relPath);
    mkdirSync(resolve(absPath, ".."), { recursive: true });
    writeFileSync(absPath, content, "utf8");
  }

  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("check-internal-exports", () => {
  it("reports zero internal-only exports on the cleaned repository", () => {
    const result = auditInternalExports({ rootDir: REPO_ROOT });
    expect(result.scannedFiles).toBeGreaterThan(0);
    expect(result.findings).toEqual([]);
  });

  it("detects internal-only declarations and re-exports while allowing externally used exports", () => {
    const fixtureDir = createFixtureProject({
      "src/origin.ts": [
        "export const usedEverywhere = 1;",
        "export type UsedReExportType = string;",
        "export type UnusedReExportType = number;",
      ].join("\n"),
      "src/moduleA.ts": [
        'import { usedEverywhere, type UsedReExportType, type UnusedReExportType } from "./origin";',
        "",
        "export const externallyNamed = usedEverywhere + 1;",
        "export type ExternallyUsedType = { value: number };",
        "export function internalOnlyHelper(): number {",
        "  return externallyNamed + internalOnlyConst;",
        "}",
        "export const internalOnlyConst = 42;",
        "export interface InternalOnlyInterface {",
        "  flag: boolean;",
        "}",
        "export type { UsedReExportType, UnusedReExportType };",
        "export default function defaultExportedFn(): number {",
        "  return internalOnlyHelper();",
        "}",
      ].join("\n"),
      "src/dynamicTarget.ts": [
        "export function calledDynamically(): string {",
        '  return "ok";',
        "}",
        "export function unusedInDynamicTarget(): string {",
        '  return "unused";',
        "}",
      ].join("\n"),
      "src/loader.ts": [
        'type DynamicMod = typeof import("./dynamicTarget");',
        "export function loadDynamic(): Promise<DynamicMod> {",
        '  return import("./dynamicTarget");',
        "}",
      ].join("\n"),
      "src/consumer.ts": [
        'import defaultFn, { externallyNamed, type ExternallyUsedType, type UsedReExportType } from "./moduleA";',
        'import { loadDynamic } from "./loader";',
        "",
        "export async function runConsumer(): Promise<string> {",
        "  const item: ExternallyUsedType = { value: externallyNamed + defaultFn() };",
        "  const tag: UsedReExportType = String(item.value);",
        "  const mod = await loadDynamic();",
        '  return tag + ":" + mod.calledDynamically();',
        "}",
      ].join("\n"),
      "tests/consumer.test.ts": [
        'import { runConsumer } from "../src/consumer";',
        "void runConsumer();",
      ].join("\n"),
    });

    const result = auditInternalExports({ rootDir: fixtureDir });
    expect(result.findings).toEqual([
      {
        file: "src/dynamicTarget.ts",
        line: 4,
        symbol: "unusedInDynamicTarget",
        kind: "declaration",
      },
      {
        file: "src/moduleA.ts",
        line: 5,
        symbol: "internalOnlyHelper",
        kind: "declaration",
      },
      {
        file: "src/moduleA.ts",
        line: 8,
        symbol: "internalOnlyConst",
        kind: "declaration",
      },
      {
        file: "src/moduleA.ts",
        line: 9,
        symbol: "InternalOnlyInterface",
        kind: "declaration",
      },
      {
        file: "src/moduleA.ts",
        line: 12,
        symbol: "UnusedReExportType",
        kind: "re-export",
      },
    ]);

    const formatted = formatFindings(result.findings);
    expect(formatted).toContain("src/moduleA.ts:5  internalOnlyHelper");
    expect(formatted).toContain("src/moduleA.ts:12  UnusedReExportType");
  });

  it("exits non-zero via CLI when an internal-only export is present and zero when clean", () => {
    const failingDir = createFixtureProject({
      "src/leaky.ts": "export const leakedInternal = 123;\n",
    });

    const failRun = spawnSync(process.execPath, [SCRIPT_PATH, "--root", failingDir], {
      encoding: "utf8",
    });
    expect(failRun.status).toBe(1);
    expect(failRun.stderr).toContain("src/leaky.ts:1  leakedInternal");

    const cleanDir = createFixtureProject({
      "src/clean.ts": "const keptPrivate = 123;\nexport const used = keptPrivate;\n",
      "tests/clean.test.ts": 'import { used } from "../src/clean";\nvoid used;\n',
    });

    const passRun = spawnSync(process.execPath, [SCRIPT_PATH, "--root", cleanDir], {
      encoding: "utf8",
    });
    expect(passRun.status).toBe(0);
    expect(passRun.stdout).toContain("0 internal-only exports found");
  });

  it("parses CLI arguments and rejects unknown flags", () => {
    expect(parseCliArgs(["--json", "--root", "."])).toEqual({
      rootDir: resolve("."),
      json: true,
    });
    expect(() => parseCliArgs(["--unknown"])).toThrow("Unknown argument: --unknown");
  });
});
