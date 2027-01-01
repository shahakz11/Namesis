// @vitest-environment node
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  auditArchitecture,
  classifyLayer,
  DEFAULT_MAX_TEST_FILE_LINES,
  findStronglyConnectedComponents,
  formatAuditReport,
  parseCliArgs,
} from "../scripts/check-architecture.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const SCRIPT_PATH = resolve(REPO_ROOT, "scripts/check-architecture.mjs");

const tempDirs: string[] = [];

function createFixtureProject(
  files: Record<string, string>,
  options: { includeServerTsconfig?: boolean } = {},
): string {
  const dir = mkdtempSync(join(tmpdir(), "namesis-arch-audit-"));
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
    include: ["src", "server", "shared", "tests", "e2e"],
  };
  writeFileSync(join(dir, "tsconfig.json"), JSON.stringify(tsconfig, null, 2), "utf8");

  if (options.includeServerTsconfig) {
    const serverTsconfig = {
      compilerOptions: {
        target: "ES2022",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        noEmit: true,
        strict: true,
      },
      include: ["server/**/*.ts", "shared/**/*.ts"],
      exclude: ["server/**/*.test.ts", "shared/**/*.test.ts"],
    };
    writeFileSync(
      join(dir, "tsconfig.server.json"),
      JSON.stringify(serverTsconfig, null, 2),
      "utf8",
    );
  }

  for (const [relPath, content] of Object.entries(files)) {
    const absPath = join(dir, relPath);
    mkdirSync(resolve(absPath, ".."), { recursive: true });
    writeFileSync(absPath, content, "utf8");
  }

  return dir;
}

function makeLines(count: number, prefix = "const x"): string {
  return `${Array.from({ length: count }, (_, idx) => `${prefix}${idx} = ${idx};`).join("\n")}\n`;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("check-architecture", () => {
  it("passes cleanly on the repository baseline with zero violations and zero ratchet drift", () => {
    const result = auditArchitecture({ rootDir: REPO_ROOT });
    expect(result.ok).toBe(true);
    expect(result.scannedFiles).toBeGreaterThan(0);
    expect(result.scannedTestFiles).toBeGreaterThan(0);
    expect(result.maxTestFileLines).toBe(DEFAULT_MAX_TEST_FILE_LINES);
    expect(result.violations).toEqual({
      layer: [],
      cycles: [],
      fileSize: [],
      testFileSize: [],
      staleTestFileLines: [],
    });
    expect(result.ratchetOpportunities).toEqual({
      fileSizes: [],
      cycles: [],
      layerViolations: [],
    });
  });

  it("classifies layers accurately across shared, server, and src subdirectories", () => {
    expect(classifyLayer("shared/countries.ts")).toBe("shared");
    expect(classifyLayer("server/index.ts")).toBe("server");
    expect(classifyLayer("src/types.ts")).toBe("src/types");
    expect(classifyLayer("src/typesWire.ts")).toBe("src/types");
    expect(classifyLayer("src/engine/scoring.ts")).toBe("src/engine");
    expect(classifyLayer("src/network/protocol.ts")).toBe("src/network");
    expect(classifyLayer("src/telemetry/rum.ts")).toBe("src/telemetry");
    expect(classifyLayer("src/ui/app.ts")).toBe("src/ui");
    expect(classifyLayer("src/i18n/index.ts")).toBe("src/i18n");
    expect(classifyLayer("src/main.ts")).toBe("src/other");
  });

  it("enforces the layer import matrix across static, type-only, re-export, dynamic, and @/ alias imports", () => {
    const fixtureDir = createFixtureProject(
      {
        "shared/allowed.ts": "export const SHARED_OK = 1;\n",
        "shared/badSrc.ts":
          'import { engineFn } from "../src/engine/core";\nexport const a = engineFn();\n',
        "shared/badServer.ts":
          'import { serverVal } from "../server/helper.js";\nexport const b = serverVal;\n',
        "server/helper.ts":
          'import { SHARED_OK } from "../shared/allowed.js";\nexport const serverVal = SHARED_OK + 1;\n',
        "src/i18n/index.ts": "export const t = (k: string): string => k;\n",
        "src/ui/widget.ts": [
          'import { engineFn } from "@/engine/core";',
          'import { netFn } from "@/network/client";',
          'import { t } from "@/i18n/index";',
          'export const widget = () => [t("ok"), engineFn(), netFn()].join(":");',
        ].join("\n"),
        "src/network/client.ts": [
          'import { engineFn } from "@/engine/core";',
          'import { widget } from "@/ui/widget";',
          "export const netFn = () => engineFn() + widget().length;",
        ].join("\n"),
        "src/engine/core.ts": [
          'import type { NetType } from "@/network/types";',
          'import { t } from "@/i18n/index";',
          'export { widget } from "@/ui/widget";',
          "export type EngineNet = NetType;",
          'export const engineFn = () => t("hi").length;',
        ].join("\n"),
        "src/network/types.ts": "export type NetType = string;\n",
        "src/types.ts": [
          'import type { EngineNet } from "@/engine/core";',
          "export type BadRef = EngineNet;",
        ].join("\n"),
        "src/telemetry/reporter.ts": [
          "export async function loadBad() {",
          '  return import("@/network/client");',
          "}",
        ].join("\n"),
      },
      { includeServerTsconfig: true },
    );

    const result = auditArchitecture({ rootDir: fixtureDir });
    expect(result.ok).toBe(false);

    const rules = result.violations.layer.map(
      (v) => `${v.file} -> ${v.target} (${v.rule}, ${v.kind})`,
    );
    expect(rules).toEqual([
      "shared/badServer.ts -> server/helper.ts (shared -> server, static)",
      "shared/badSrc.ts -> src/engine/core.ts (shared -> src, static)",
      "src/engine/core.ts -> src/network/types.ts (src/engine -> src/network, type-only)",
      "src/engine/core.ts -> src/i18n/index.ts (src/engine -> src/i18n, static)",
      "src/engine/core.ts -> src/ui/widget.ts (src/engine -> src/ui, re-export)",
      "src/network/client.ts -> src/ui/widget.ts (src/network -> src/ui, static)",
      "src/telemetry/reporter.ts -> src/network/client.ts (src/telemetry -> src/network, dynamic)",
      "src/types.ts -> src/engine/core.ts (src/types -> src/engine, type-only)",
    ]);
  });

  it("allows valid cross-layer imports with @/ aliases and server NodeNext .js imports with zero false positives", () => {
    const fixtureDir = createFixtureProject(
      {
        "shared/constants.ts": "export const VERSION = 1;\n",
        "src/types.ts":
          'import { VERSION } from "../shared/constants";\nexport type AppVersion = typeof VERSION;\n',
        "src/engine/rules.ts": [
          'import type { AppVersion } from "@/types";',
          "export const versionTag = (v: AppVersion): string => String(v);",
        ].join("\n"),
        "src/network/transport.ts": [
          'import { versionTag } from "@/engine/rules";',
          "export const send = () => versionTag(1);",
        ].join("\n"),
        "src/telemetry/metrics.ts": [
          'import type { AppVersion } from "@/types";',
          "export const record = (v: AppVersion) => v;",
        ].join("\n"),
        "src/ui/view.ts": [
          'import { send } from "@/network/transport";',
          'import { record } from "@/telemetry/metrics";',
          'export const render = () => [send(), record(1)].join("-");',
        ].join("\n"),
        "server/entry.ts": [
          'import { VERSION } from "../shared/constants.js";',
          'import { helper } from "./util.js";',
          "export const start = () => helper(VERSION);",
        ].join("\n"),
        "server/util.ts": "export const helper = (n: number) => n * 2;\n",
      },
      { includeServerTsconfig: true },
    );

    const result = auditArchitecture({ rootDir: fixtureDir });
    expect(result.ok).toBe(true);
    expect(result.violations.layer).toEqual([]);
    expect(result.violations.cycles).toEqual([]);
  });

  it("detects import cycles via Tarjan's SCC across static, re-export, and dynamic imports", () => {
    // Unit-level test of Tarjan's SCC helper
    const graphEdges = new Map<string, Set<string>>([
      ["a.ts", new Set(["b.ts"])],
      ["b.ts", new Set(["c.ts"])],
      ["c.ts", new Set(["a.ts", "d.ts"])],
      ["d.ts", new Set()],
    ]);
    expect(findStronglyConnectedComponents(["a.ts", "b.ts", "c.ts", "d.ts"], graphEdges)).toEqual([
      ["a.ts", "b.ts", "c.ts"],
    ]);

    // End-to-end AST test including static + re-export + dynamic import cycle
    const fixtureDir = createFixtureProject(
      {
        "src/ui/a.ts": 'import { b } from "./b";\nexport const a = () => b();\n',
        "src/ui/b.ts": 'export { c } from "./c";\nexport const b = () => 1;\n',
        "src/ui/c.ts": 'export const c = async () => import("./a");\n',
        "server/s1.ts": 'import { s2 } from "./s2.js";\nexport const s1 = () => s2;\n',
        "server/s2.ts": 'import { s1 } from "./s1.js";\nexport const s2 = () => s1;\n',
      },
      { includeServerTsconfig: true },
    );

    const result = auditArchitecture({ rootDir: fixtureDir });
    expect(result.ok).toBe(false);
    expect(result.violations.cycles).toEqual([
      ["server/s1.ts", "server/s2.ts"],
      ["src/ui/a.ts", "src/ui/b.ts", "src/ui/c.ts"],
    ]);
  });

  it("enforces the 800-line ceiling, excludes tests/d.ts/data JSON, and ratchets grandfathered files", () => {
    const fixtureDir = createFixtureProject({
      "src/engine/ok.ts": makeLines(800),
      "src/engine/tooBig.ts": makeLines(801),
      "src/engine/tooBig.test.ts": makeLines(950),
      "src/engine/types.d.ts": makeLines(950),
      "src/data/names.json": `{\n${Array.from({ length: 900 }, (_, i) => `  "k${i}": ${i}`).join(",\n")}\n}\n`,
      "src/ui/grandfatheredGrew.ts": makeLines(851),
      "src/ui/grandfatheredShrank.ts": makeLines(820),
      "src/ui/grandfatheredClean.ts": makeLines(750),
      "scripts/architecture-baseline.json": JSON.stringify(
        {
          maxFileLines: 800,
          fileSizes: {
            "src/ui/grandfatheredGrew.ts": 850,
            "src/ui/grandfatheredShrank.ts": 900,
            "src/ui/grandfatheredClean.ts": 880,
            "src/ui/deletedFile.ts": 920,
          },
          cycles: [["src/ui/oldCycleA.ts", "src/ui/oldCycleB.ts"]],
          layerViolations: ["src/engine/old.ts -> src/network/old.ts"],
        },
        null,
        2,
      ),
    });

    const result = auditArchitecture({ rootDir: fixtureDir });
    expect(result.ok).toBe(false);
    expect(result.violations.fileSize).toEqual([
      {
        file: "src/engine/tooBig.ts",
        lines: 801,
        limit: 800,
        defaultLimit: 800,
        isGrandfathered: false,
      },
      {
        file: "src/ui/grandfatheredGrew.ts",
        lines: 851,
        limit: 850,
        defaultLimit: 800,
        isGrandfathered: true,
      },
    ]);

    expect(result.ratchetOpportunities).toEqual({
      fileSizes: [
        {
          file: "src/ui/deletedFile.ts",
          currentLines: 0,
          baselineLimit: 920,
          action: "remove",
          suggestedLimit: null,
        },
        {
          file: "src/ui/grandfatheredClean.ts",
          currentLines: 750,
          baselineLimit: 880,
          action: "remove",
          suggestedLimit: null,
        },
        {
          file: "src/ui/grandfatheredShrank.ts",
          currentLines: 820,
          baselineLimit: 900,
          action: "lower",
          suggestedLimit: 820,
        },
      ],
      cycles: [["src/ui/oldCycleA.ts", "src/ui/oldCycleB.ts"]],
      layerViolations: ["src/engine/old.ts -> src/network/old.ts"],
    });

    const report = formatAuditReport(result);
    expect(report).toContain("src/engine/tooBig.ts: 801 lines (cap: 800)");
    expect(report).toContain(
      "src/ui/grandfatheredGrew.ts: 851 lines (grandfathered baseline: 850, default cap: 800)",
    );
    expect(report).toContain('lower "src/ui/grandfatheredShrank.ts" from 900 to 820');
    expect(report).toContain('remove "src/ui/grandfatheredClean.ts"');
  });

  it("enforces the 1,500-line test file ceiling across all roots and extensions while excluding tests from layer and cycle checks", () => {
    const fixtureDir = createFixtureProject(
      {
        "src/engine/core.ts": "export const core = 1;\n",
        "src/ui/view.ts": 'import { core } from "@/engine/core";\nexport const view = core + 1;\n',
        "src/engine/ok.test.ts": makeLines(1500),
        "src/ui/tooBig.test.tsx": makeLines(1501),
        "server/api.spec.ts": makeLines(1501),
        "shared/utils.spec.tsx": makeLines(1200),
        "tests/integration.test.ts": makeLines(1501),
        "e2e/smoke.spec.ts": makeLines(1501),
        // Test file with cross-layer imports and mutual import with another test file
        "shared/crossLayer.spec.ts": [
          'import { core } from "../src/engine/core";',
          'import { view } from "../src/ui/view";',
          'import { other } from "./cyclePeer.test";',
          "export const check = () => core + view + other;",
        ].join("\n"),
        "shared/cyclePeer.test.ts": [
          'import { check } from "./crossLayer.spec";',
          "export const other = typeof check === 'function' ? 1 : 0;",
        ].join("\n"),
      },
      { includeServerTsconfig: true },
    );

    const result = auditArchitecture({ rootDir: fixtureDir });
    expect(result.ok).toBe(false);
    expect(result.scannedFiles).toBe(2);
    expect(result.scannedTestFiles).toBe(8);
    expect(result.maxTestFileLines).toBe(1500);
    expect(result.violations.layer).toEqual([]);
    expect(result.violations.cycles).toEqual([]);
    expect(result.violations.fileSize).toEqual([]);
    expect(result.violations.staleTestFileLines).toEqual([]);
    expect(result.violations.testFileSize).toEqual([
      {
        file: "e2e/smoke.spec.ts",
        lines: 1501,
        limit: 1500,
        defaultLimit: 1500,
        isGrandfathered: false,
      },
      {
        file: "server/api.spec.ts",
        lines: 1501,
        limit: 1500,
        defaultLimit: 1500,
        isGrandfathered: false,
      },
      {
        file: "src/ui/tooBig.test.tsx",
        lines: 1501,
        limit: 1500,
        defaultLimit: 1500,
        isGrandfathered: false,
      },
      {
        file: "tests/integration.test.ts",
        lines: 1501,
        limit: 1500,
        defaultLimit: 1500,
        isGrandfathered: false,
      },
    ]);

    const report = formatAuditReport(result);
    expect(report).toContain("4 test-file-size violation(s)");
    expect(report).toContain(
      "e2e/smoke.spec.ts: 1501 lines (cap: 1500 — split tests into a focused file)",
    );
    expect(report).toContain(
      "src/ui/tooBig.test.tsx: 1501 lines (cap: 1500 — split tests into a focused file)",
    );
  });

  it("fails on grandfathered test file growth and on stale/shrunk/deleted testFileLines baseline entries", () => {
    const fixtureDir = createFixtureProject({
      "src/engine/core.ts": "export const core = 1;\n",
      "src/ui/grandfatheredExact.test.ts": makeLines(1700),
      "src/ui/grandfatheredGrew.test.ts": makeLines(1801),
      "src/ui/grandfatheredShrank.test.ts": makeLines(1620),
      "src/ui/grandfatheredBelowCap.test.ts": makeLines(1500),
      "scripts/architecture-baseline.json": JSON.stringify(
        {
          maxFileLines: 800,
          fileSizes: {},
          maxTestFileLines: 1500,
          testFileLines: {
            "src/ui/grandfatheredExact.test.ts": 1700,
            "src/ui/grandfatheredGrew.test.ts": 1800,
            "src/ui/grandfatheredShrank.test.ts": 1900,
            "src/ui/grandfatheredBelowCap.test.ts": 1650,
            "server/deletedSuite.test.ts": 2100,
          },
          cycles: [],
          layerViolations: [],
        },
        null,
        2,
      ),
    });

    const result = auditArchitecture({ rootDir: fixtureDir });
    expect(result.ok).toBe(false);
    expect(result.violations.testFileSize).toEqual([
      {
        file: "src/ui/grandfatheredGrew.test.ts",
        lines: 1801,
        limit: 1800,
        defaultLimit: 1500,
        isGrandfathered: true,
      },
    ]);
    expect(result.violations.staleTestFileLines).toEqual([
      {
        file: "server/deletedSuite.test.ts",
        currentLines: 0,
        baselineLimit: 2100,
        action: "remove",
        suggestedLimit: null,
        reason: "deleted",
      },
      {
        file: "src/ui/grandfatheredBelowCap.test.ts",
        currentLines: 1500,
        baselineLimit: 1650,
        action: "remove",
        suggestedLimit: null,
        reason: "below-cap",
      },
      {
        file: "src/ui/grandfatheredShrank.test.ts",
        currentLines: 1620,
        baselineLimit: 1900,
        action: "lower",
        suggestedLimit: 1620,
        reason: "shrunk",
      },
    ]);

    const report = formatAuditReport(result);
    expect(report).toContain("1 test-file-size violation(s), 3 stale testFileLines entry(ies)");
    expect(report).toContain(
      "src/ui/grandfatheredGrew.test.ts: 1801 lines (grandfathered baseline: 1800, default cap: 1500 — place new tests in a separate file)",
    );
    expect(report).toContain(
      'testFileLines: remove "server/deletedSuite.test.ts" (file deleted, was 2100)',
    );
    expect(report).toContain(
      'testFileLines: remove "src/ui/grandfatheredBelowCap.test.ts" (now 1500 lines <= 1500, was 1650)',
    );
    expect(report).toContain(
      'testFileLines: lower "src/ui/grandfatheredShrank.test.ts" from 1900 to 1620',
    );
  });

  it("exits 0 when clean, exits 1 on violation or stale testFileLines, and emits valid JSON with --json", () => {
    const cleanDir = createFixtureProject({
      "src/engine/clean.ts": "export const value = 42;\n",
      "src/engine/clean.test.ts": makeLines(100),
    });
    const passRun = spawnSync(process.execPath, [SCRIPT_PATH, "--root", cleanDir, "--json"], {
      encoding: "utf8",
    });
    expect(passRun.status).toBe(0);
    const passJson = JSON.parse(passRun.stdout);
    expect(passJson.ok).toBe(true);
    expect(passJson.scannedTestFiles).toBe(1);
    expect(passJson.maxTestFileLines).toBe(1500);
    expect(passJson.violations).toEqual({
      layer: [],
      cycles: [],
      fileSize: [],
      testFileSize: [],
      staleTestFileLines: [],
    });

    const failingDir = createFixtureProject({
      "src/network/store.ts": "export const store = 1;\n",
      "src/engine/bad.ts": 'import { store } from "@/network/store";\nexport const x = store;\n',
    });
    const failRun = spawnSync(process.execPath, [SCRIPT_PATH, "--root", failingDir, "--json"], {
      encoding: "utf8",
    });
    expect(failRun.status).toBe(1);
    const failJson = JSON.parse(failRun.stdout);
    expect(failJson.ok).toBe(false);
    expect(failJson.violations.layer).toHaveLength(1);
    expect(failJson.violations.layer[0]).toMatchObject({
      file: "src/engine/bad.ts",
      target: "src/network/store.ts",
      rule: "src/engine -> src/network",
    });

    const staleTestBaselineDir = createFixtureProject({
      "src/engine/clean.ts": "export const value = 42;\n",
      "src/engine/shrunk.test.ts": makeLines(1550),
      "scripts/architecture-baseline.json": JSON.stringify(
        {
          maxFileLines: 800,
          fileSizes: {},
          maxTestFileLines: 1500,
          testFileLines: {
            "src/engine/shrunk.test.ts": 1700,
          },
          cycles: [],
          layerViolations: [],
        },
        null,
        2,
      ),
    });
    const staleRun = spawnSync(
      process.execPath,
      [SCRIPT_PATH, "--root", staleTestBaselineDir, "--json"],
      { encoding: "utf8" },
    );
    expect(staleRun.status).toBe(1);
    const staleJson = JSON.parse(staleRun.stdout);
    expect(staleJson.ok).toBe(false);
    expect(staleJson.violations.testFileSize).toEqual([]);
    expect(staleJson.violations.staleTestFileLines).toEqual([
      {
        file: "src/engine/shrunk.test.ts",
        currentLines: 1550,
        baselineLimit: 1700,
        action: "lower",
        suggestedLimit: 1550,
        reason: "shrunk",
      },
    ]);
  });

  it("parses CLI arguments and rejects unknown flags", () => {
    expect(parseCliArgs(["--json", "--root", ".", "--baseline=custom.json"])).toEqual({
      rootDir: resolve("."),
      baselinePath: resolve("custom.json"),
      json: true,
    });
    expect(() => parseCliArgs(["--unknown"])).toThrow("Unknown argument: --unknown");
  });
});
