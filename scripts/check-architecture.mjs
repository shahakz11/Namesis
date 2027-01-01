#!/usr/bin/env node
/**
 * Zero-dependency TypeScript architecture guardrail script using the installed
 * TypeScript compiler API (`typescript/sync` + `typescript/ast`).
 *
 * Enforces:
 * 1. Layer import matrix across `shared/`, `src/types*`, `src/engine/`,
 *    `src/network/`, `src/telemetry/`, `src/ui/`, `src/i18n/`, and `server/`.
 * 2. Acyclic module graph via Tarjan's strongly connected component (SCC)
 *    algorithm across `src/`, `server/`, and `shared/`.
 * 3. Ratcheted 800-line ceiling on production TypeScript files in `src/` and
 *    `server/` (excluding `*.test.ts`, `*.test.tsx`, `*.spec.ts`, `*.spec.tsx`,
 *    `*.d.ts`, and `src/data/*.json`).
 * 4. Ratcheted 1,500-line ceiling on test files (`*.test.ts`, `*.test.tsx`,
 *    `*.spec.ts`, `*.spec.tsx`) across `src/`, `server/`, `shared/`, `tests/`,
 *    and `e2e/` (excluded from the production import graph, layer matrix, and
 *    cycle detection).
 *
 * Existing debt is grandfathered strictly as a ratchet in
 * `scripts/architecture-baseline.json`.
 *
 * Usage:
 *   node scripts/check-architecture.mjs [--root <dir>] [--baseline <path>] [--json]
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { getTokenPosOfNode, SyntaxKind } from "typescript/ast";
import { API } from "typescript/sync";

const DEFAULT_REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const DEFAULT_BASELINE_REL = "scripts/architecture-baseline.json";
export const DEFAULT_MAX_FILE_LINES = 800;
export const DEFAULT_MAX_TEST_FILE_LINES = 1500;

const GRAPH_ROOT_PREFIXES = ["src/", "server/", "shared/"];
const SIZE_ROOT_PREFIXES = ["src/", "server/"];
const TEST_ROOT_PREFIXES = ["src/", "server/", "shared/", "tests/", "e2e/"];

const FORBIDDEN_LAYER_TARGETS = {
  shared: new Set(["src", "server"]),
  "src/types": new Set(["src/engine", "src/network", "src/ui", "src/i18n"]),
  "src/engine": new Set(["src/ui", "src/network", "src/i18n"]),
  "src/network": new Set(["src/ui"]),
  "src/telemetry": new Set(["src/ui", "src/network", "src/engine"]),
};

function toPosixPath(filePath) {
  return filePath.split(sep).join("/");
}

function isTestFilePath(relPath) {
  return (
    relPath.endsWith(".test.ts") ||
    relPath.endsWith(".test.tsx") ||
    relPath.endsWith(".spec.ts") ||
    relPath.endsWith(".spec.tsx")
  );
}

function isTestTsFile(relPath) {
  return TEST_ROOT_PREFIXES.some((prefix) => relPath.startsWith(prefix)) && isTestFilePath(relPath);
}

function isExcludedPath(relPath) {
  if (
    isTestFilePath(relPath) ||
    relPath.endsWith(".d.ts") ||
    relPath.endsWith(".d.mts") ||
    relPath.endsWith(".d.cts")
  ) {
    return true;
  }
  if (relPath.startsWith("src/data/") && relPath.endsWith(".json")) {
    return true;
  }
  return false;
}

function isProductionTsFile(relPath, prefixes) {
  if (!prefixes.some((prefix) => relPath.startsWith(prefix))) {
    return false;
  }
  if (isExcludedPath(relPath)) {
    return false;
  }
  return relPath.endsWith(".ts") || relPath.endsWith(".tsx");
}

export function classifyLayer(relPath) {
  if (relPath.startsWith("shared/")) {
    return "shared";
  }
  if (relPath.startsWith("server/")) {
    return "server";
  }
  if (relPath.startsWith("src/types")) {
    return "src/types";
  }
  if (relPath.startsWith("src/engine/")) {
    return "src/engine";
  }
  if (relPath.startsWith("src/network/")) {
    return "src/network";
  }
  if (relPath.startsWith("src/telemetry/")) {
    return "src/telemetry";
  }
  if (relPath.startsWith("src/ui/")) {
    return "src/ui";
  }
  if (relPath.startsWith("src/i18n/")) {
    return "src/i18n";
  }
  if (relPath.startsWith("src/")) {
    return "src/other";
  }
  return "other";
}

function isForbiddenLayerImport(sourceLayer, targetLayer, targetRelPath) {
  const forbidden = FORBIDDEN_LAYER_TARGETS[sourceLayer];
  if (!forbidden) {
    return false;
  }
  if (sourceLayer === "shared") {
    return targetRelPath.startsWith("src/") || targetRelPath.startsWith("server/");
  }
  return forbidden.has(targetLayer);
}

function countLines(text) {
  if (text.length === 0) {
    return 0;
  }
  const lines = text.split(/\r?\n/);
  return text.endsWith("\n") ? lines.length - 1 : lines.length;
}

function walkAst(node, visit) {
  visit(node);
  node.forEachChild((child) => {
    walkAst(child, visit);
  });
}

function resolveTsFileCandidate(basePath) {
  const withoutJsExt = basePath.replace(/\.(?:m?js|cjs)$/, "");
  const candidates = [
    basePath,
    `${basePath}.ts`,
    `${basePath}.tsx`,
    resolve(basePath, "index.ts"),
    resolve(basePath, "index.tsx"),
    `${withoutJsExt}.ts`,
    `${withoutJsExt}.tsx`,
  ];
  for (const candidate of candidates) {
    if (
      existsSync(candidate) &&
      !candidate.endsWith(".d.ts") &&
      !candidate.endsWith(".d.mts") &&
      !candidate.endsWith(".d.cts") &&
      (candidate.endsWith(".ts") || candidate.endsWith(".tsx"))
    ) {
      return candidate;
    }
  }
  return null;
}

function resolveSpecifierFallback(specifier, fromFile, rootDir) {
  if (specifier.startsWith("@/")) {
    const base = resolve(rootDir, "src", specifier.slice(2));
    return resolveTsFileCandidate(base);
  }
  if (!specifier.startsWith(".")) {
    return null;
  }
  const base = resolve(dirname(fromFile), specifier);
  return resolveTsFileCandidate(base);
}

function isTypeOnlyImportDeclaration(stmt) {
  const clause = stmt.importClause;
  if (!clause) {
    return false;
  }
  if (clause.isTypeOnly) {
    return true;
  }
  if (
    !clause.name &&
    clause.namedBindings?.kind === SyntaxKind.NamedImports &&
    clause.namedBindings.elements.length > 0 &&
    clause.namedBindings.elements.every((el) => el.isTypeOnly)
  ) {
    return true;
  }
  return false;
}

function cycleKey(cycle) {
  return cycle.join(" -> ");
}

function layerEdgeKey(from, to) {
  return `${from} -> ${to}`;
}

export function findStronglyConnectedComponents(files, edges) {
  let nextIndex = 0;
  const index = new Map();
  const lowlink = new Map();
  const onStack = new Set();
  const stack = [];
  const sccs = [];

  const strongconnect = (v) => {
    index.set(v, nextIndex);
    lowlink.set(v, nextIndex);
    nextIndex += 1;
    stack.push(v);
    onStack.add(v);

    const neighbors = [...(edges.get(v) ?? [])].sort();
    for (const w of neighbors) {
      if (!index.has(w)) {
        strongconnect(w);
        lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v), index.get(w)));
      }
    }

    if (lowlink.get(v) === index.get(v)) {
      const component = [];
      while (true) {
        const w = stack.pop();
        onStack.delete(w);
        component.push(w);
        if (w === v) {
          break;
        }
      }
      if (component.length > 1) {
        sccs.push(component.sort());
      }
    }
  };

  for (const file of [...files].sort()) {
    if (!index.has(file)) {
      strongconnect(file);
    }
  }

  return sccs.sort((a, b) => cycleKey(a).localeCompare(cycleKey(b)));
}

function loadBaseline(rootDir, baselinePath) {
  const defaultBaseline = {
    maxFileLines: DEFAULT_MAX_FILE_LINES,
    fileSizes: {},
    maxTestFileLines: DEFAULT_MAX_TEST_FILE_LINES,
    testFileLines: {},
    cycles: [],
    layerViolations: [],
  };

  const resolvedPath = baselinePath
    ? resolve(baselinePath)
    : resolve(rootDir, DEFAULT_BASELINE_REL);
  if (!existsSync(resolvedPath)) {
    if (baselinePath) {
      throw new Error(`Baseline file not found at ${resolvedPath}`);
    }
    return defaultBaseline;
  }

  const parsed = JSON.parse(readFileSync(resolvedPath, "utf8"));
  const maxFileLines =
    typeof parsed.maxFileLines === "number" && parsed.maxFileLines > 0
      ? parsed.maxFileLines
      : DEFAULT_MAX_FILE_LINES;
  const fileSizes =
    parsed.fileSizes && typeof parsed.fileSizes === "object" && !Array.isArray(parsed.fileSizes)
      ? parsed.fileSizes
      : {};
  const maxTestFileLines =
    typeof parsed.maxTestFileLines === "number" && parsed.maxTestFileLines > 0
      ? parsed.maxTestFileLines
      : DEFAULT_MAX_TEST_FILE_LINES;
  const testFileLines =
    parsed.testFileLines &&
    typeof parsed.testFileLines === "object" &&
    !Array.isArray(parsed.testFileLines)
      ? parsed.testFileLines
      : {};
  const cycles = Array.isArray(parsed.cycles) ? parsed.cycles.map((c) => [...c].sort()) : [];
  const layerViolations = Array.isArray(parsed.layerViolations) ? parsed.layerViolations : [];

  return { maxFileLines, fileSizes, maxTestFileLines, testFileLines, cycles, layerViolations };
}

export function auditArchitecture({ rootDir = DEFAULT_REPO_ROOT, baselinePath } = {}) {
  const resolvedRoot = resolve(rootDir);
  const tsconfigPath = resolve(resolvedRoot, "tsconfig.json");
  if (!existsSync(tsconfigPath)) {
    throw new Error(`tsconfig.json not found at ${tsconfigPath}`);
  }
  const serverTsconfigPath = resolve(resolvedRoot, "tsconfig.server.json");
  const hasServerTsconfig = existsSync(serverTsconfigPath);
  const baseline = loadBaseline(resolvedRoot, baselinePath);

  const openProjects = hasServerTsconfig ? [tsconfigPath, serverTsconfigPath] : [tsconfigPath];
  const api = new API({ cwd: resolvedRoot });

  try {
    const snapshot = api.createSnapshot({ openProjects });
    const clientProject = snapshot.getConfiguredProject(tsconfigPath);
    if (!clientProject) {
      throw new Error(`Failed to open TypeScript project at ${tsconfigPath}`);
    }
    const serverProject = hasServerTsconfig
      ? snapshot.getConfiguredProject(serverTsconfigPath)
      : null;

    const clientProgram = clientProject.program;
    const serverProgram = serverProject?.program ?? null;

    const absProdFiles = new Set();
    const absTestFiles = new Set();
    for (const program of [clientProgram, serverProgram]) {
      if (!program) {
        continue;
      }
      for (const fileName of program.getSourceFileNames()) {
        if (fileName.includes(`${sep}node_modules${sep}`) || fileName.includes("/node_modules/")) {
          continue;
        }
        const rel = toPosixPath(relative(resolvedRoot, fileName));
        if (rel.startsWith("..")) {
          continue;
        }
        if (isProductionTsFile(rel, GRAPH_ROOT_PREFIXES)) {
          absProdFiles.add(fileName);
        } else if (isTestTsFile(rel)) {
          absTestFiles.add(fileName);
        }
      }
    }

    const relFiles = [...absProdFiles]
      .map((absPath) => toPosixPath(relative(resolvedRoot, absPath)))
      .sort();
    const edges = new Map(relFiles.map((f) => [f, new Set()]));

    const baselineLayerSet = new Set(baseline.layerViolations);
    const seenBaselineLayerEdges = new Set();
    const layerViolations = [];
    const fileSizeViolations = [];
    const fileSizeRatchetOpportunities = [];
    const seenSizedFiles = new Set();

    for (const absPath of absProdFiles) {
      const fromRel = toPosixPath(relative(resolvedRoot, absPath));
      const useServerProgram =
        fromRel.startsWith("server/") && serverProgram?.getSourceFile(absPath) != null;
      const program = useServerProgram ? serverProgram : clientProgram;
      const sf = program.getSourceFile(absPath);
      if (!sf) {
        continue;
      }

      // File-size ceiling check for production files in src/ and server/
      if (isProductionTsFile(fromRel, SIZE_ROOT_PREFIXES)) {
        seenSizedFiles.add(fromRel);
        const lineCount = countLines(sf.text);
        const hasBaselineEntry = Object.hasOwn(baseline.fileSizes, fromRel);
        const limit = hasBaselineEntry ? baseline.fileSizes[fromRel] : baseline.maxFileLines;

        if (lineCount > limit) {
          fileSizeViolations.push({
            file: fromRel,
            lines: lineCount,
            limit,
            defaultLimit: baseline.maxFileLines,
            isGrandfathered: hasBaselineEntry,
          });
        } else if (hasBaselineEntry && lineCount < limit) {
          fileSizeRatchetOpportunities.push({
            file: fromRel,
            currentLines: lineCount,
            baselineLimit: limit,
            action: lineCount <= baseline.maxFileLines ? "remove" : "lower",
            suggestedLimit: lineCount <= baseline.maxFileLines ? null : lineCount,
          });
        }
      }

      const sourceLayer = classifyLayer(fromRel);
      const fromTargets = edges.get(fromRel);

      const resolveSpec = (specNode) => {
        if (!specNode || specNode.kind !== SyntaxKind.StringLiteral) {
          return null;
        }
        const resolved = program.getResolvedModuleFromModuleSpecifier(specNode, sf.fileName);
        const resolvedFileName =
          resolved?.resolvedFileName ??
          resolveSpecifierFallback(specNode.text, sf.fileName, resolvedRoot);
        if (!resolvedFileName) {
          return null;
        }
        if (
          resolvedFileName.includes(`${sep}node_modules${sep}`) ||
          resolvedFileName.includes("/node_modules/")
        ) {
          return null;
        }
        const targetRel = toPosixPath(relative(resolvedRoot, resolvedFileName));
        if (targetRel.startsWith("..") || !isProductionTsFile(targetRel, GRAPH_ROOT_PREFIXES)) {
          return null;
        }
        return targetRel;
      };

      const recordImport = (specNode, ownerNode, kind) => {
        const targetRel = resolveSpec(specNode);
        if (!targetRel || targetRel === fromRel) {
          return;
        }
        if (fromTargets && edges.has(targetRel)) {
          fromTargets.add(targetRel);
        }

        const targetLayer = classifyLayer(targetRel);
        if (isForbiddenLayerImport(sourceLayer, targetLayer, targetRel)) {
          const edgeId = layerEdgeKey(fromRel, targetRel);
          if (baselineLayerSet.has(edgeId)) {
            seenBaselineLayerEdges.add(edgeId);
            return;
          }
          const pos = getTokenPosOfNode(ownerNode, sf);
          const line = sf.getLineAndCharacterOfPosition(pos).line + 1;
          const displayTargetLayer =
            sourceLayer === "shared"
              ? targetRel.startsWith("server/")
                ? "server"
                : "src"
              : targetLayer;
          layerViolations.push({
            file: fromRel,
            line,
            target: targetRel,
            specifier: specNode.text,
            sourceLayer,
            targetLayer: displayTargetLayer,
            kind,
            rule: `${sourceLayer} -> ${displayTargetLayer}`,
          });
        }
      };

      walkAst(sf, (node) => {
        if (node.kind === SyntaxKind.ImportDeclaration && node.moduleSpecifier) {
          const kind = isTypeOnlyImportDeclaration(node) ? "type-only" : "static";
          recordImport(node.moduleSpecifier, node, kind);
          return;
        }
        if (node.kind === SyntaxKind.ExportDeclaration && node.moduleSpecifier) {
          recordImport(node.moduleSpecifier, node, "re-export");
          return;
        }
        if (node.kind === SyntaxKind.ImportType) {
          const lit =
            node.argument?.kind === SyntaxKind.LiteralType ? node.argument.literal : node.argument;
          recordImport(lit, node, "import-type");
          return;
        }
        if (
          node.kind === SyntaxKind.CallExpression &&
          node.expression?.kind === SyntaxKind.ImportKeyword &&
          node.arguments?.[0]?.kind === SyntaxKind.StringLiteral
        ) {
          recordImport(node.arguments[0], node, "dynamic");
        }
      });
    }

    // Stale fileSize baseline entries for files that were removed
    for (const [file, limit] of Object.entries(baseline.fileSizes)) {
      if (!seenSizedFiles.has(file)) {
        fileSizeRatchetOpportunities.push({
          file,
          currentLines: 0,
          baselineLimit: limit,
          action: "remove",
          suggestedLimit: null,
        });
      }
    }

    // Ratcheted file-size ceiling check for test files (kept outside the production graph)
    const testFileSizeViolations = [];
    const staleTestFileLines = [];
    const seenTestFiles = new Set();

    for (const absPath of absTestFiles) {
      const fromRel = toPosixPath(relative(resolvedRoot, absPath));
      const sf = clientProgram.getSourceFile(absPath) ?? serverProgram?.getSourceFile(absPath);
      if (!sf) {
        continue;
      }
      seenTestFiles.add(fromRel);
      const lineCount = countLines(sf.text);
      const hasBaselineEntry = Object.hasOwn(baseline.testFileLines, fromRel);
      const limit = hasBaselineEntry ? baseline.testFileLines[fromRel] : baseline.maxTestFileLines;

      if (lineCount > limit) {
        testFileSizeViolations.push({
          file: fromRel,
          lines: lineCount,
          limit,
          defaultLimit: baseline.maxTestFileLines,
          isGrandfathered: hasBaselineEntry,
        });
      } else if (
        hasBaselineEntry &&
        (lineCount < limit || lineCount <= baseline.maxTestFileLines)
      ) {
        const shouldRemove = lineCount <= baseline.maxTestFileLines;
        staleTestFileLines.push({
          file: fromRel,
          currentLines: lineCount,
          baselineLimit: limit,
          action: shouldRemove ? "remove" : "lower",
          suggestedLimit: shouldRemove ? null : lineCount,
          reason: shouldRemove ? "below-cap" : "shrunk",
        });
      }
    }

    for (const [file, limit] of Object.entries(baseline.testFileLines)) {
      if (!seenTestFiles.has(file)) {
        staleTestFileLines.push({
          file,
          currentLines: 0,
          baselineLimit: limit,
          action: "remove",
          suggestedLimit: null,
          reason: "deleted",
        });
      }
    }

    // Tarjan's SCC cycle detection
    const detectedCycles = findStronglyConnectedComponents(relFiles, edges);
    const baselineCycleMap = new Map(baseline.cycles.map((c) => [cycleKey(c), c]));
    const detectedCycleKeys = new Set(detectedCycles.map((c) => cycleKey(c)));

    const cycleViolations = detectedCycles.filter((c) => !baselineCycleMap.has(cycleKey(c)));
    const resolvedBaselineCycles = baseline.cycles
      .filter((c) => !detectedCycleKeys.has(cycleKey(c)))
      .sort((a, b) => cycleKey(a).localeCompare(cycleKey(b)));

    const resolvedBaselineLayerViolations = [...baselineLayerSet]
      .filter((edgeId) => !seenBaselineLayerEdges.has(edgeId))
      .sort();

    layerViolations.sort((a, b) => {
      if (a.file !== b.file) return a.file.localeCompare(b.file);
      if (a.line !== b.line) return a.line - b.line;
      return a.target.localeCompare(b.target);
    });
    fileSizeViolations.sort((a, b) => a.file.localeCompare(b.file));
    fileSizeRatchetOpportunities.sort((a, b) => a.file.localeCompare(b.file));
    testFileSizeViolations.sort((a, b) => a.file.localeCompare(b.file));
    staleTestFileLines.sort((a, b) => a.file.localeCompare(b.file));

    const totalViolations =
      layerViolations.length +
      cycleViolations.length +
      fileSizeViolations.length +
      testFileSizeViolations.length +
      staleTestFileLines.length;

    return {
      ok: totalViolations === 0,
      scannedFiles: relFiles.length,
      scannedTestFiles: seenTestFiles.size,
      maxFileLines: baseline.maxFileLines,
      maxTestFileLines: baseline.maxTestFileLines,
      violations: {
        layer: layerViolations,
        cycles: cycleViolations,
        fileSize: fileSizeViolations,
        testFileSize: testFileSizeViolations,
        staleTestFileLines,
      },
      ratchetOpportunities: {
        fileSizes: fileSizeRatchetOpportunities,
        cycles: resolvedBaselineCycles,
        layerViolations: resolvedBaselineLayerViolations,
      },
    };
  } finally {
    api.close();
  }
}

export function formatAuditReport(result) {
  const lines = [];
  const { layer, cycles, fileSize, testFileSize, staleTestFileLines } = result.violations;
  const totalViolations =
    layer.length +
    cycles.length +
    fileSize.length +
    testFileSize.length +
    staleTestFileLines.length;

  if (totalViolations === 0) {
    lines.push(
      `[check:arch] OK — scanned ${result.scannedFiles} production file(s) and ${result.scannedTestFiles} test file(s); 0 layer violations, 0 new import cycles, 0 file-size violations (cap: ${result.maxFileLines} lines), 0 test-file-size violations (cap: ${result.maxTestFileLines} lines), 0 stale test baseline entries.`,
    );
  } else {
    lines.push(
      `[check:arch] FAILED — ${layer.length} layer violation(s), ${cycles.length} new import cycle(s), ${fileSize.length} file-size violation(s), ${testFileSize.length} test-file-size violation(s), ${staleTestFileLines.length} stale testFileLines entry(ies):`,
    );
    if (layer.length > 0) {
      lines.push("", "Layer import violations:");
      for (const v of layer) {
        lines.push(`  ${v.file}:${v.line} -> ${v.target} (${v.rule}, ${v.kind})`);
      }
    }
    if (cycles.length > 0) {
      lines.push("", "Import cycles (Tarjan SCC):");
      for (const cycle of cycles) {
        lines.push(`  ${cycle.join(" -> ")} -> ${cycle[0]}`);
      }
    }
    if (fileSize.length > 0) {
      lines.push("", "File-size ceiling violations:");
      for (const v of fileSize) {
        const suffix = v.isGrandfathered
          ? `grandfathered baseline: ${v.limit}, default cap: ${v.defaultLimit}`
          : `cap: ${v.limit}`;
        lines.push(`  ${v.file}: ${v.lines} lines (${suffix})`);
      }
    }
    if (testFileSize.length > 0) {
      lines.push("", "Test file-size ceiling violations:");
      for (const v of testFileSize) {
        const suffix = v.isGrandfathered
          ? `grandfathered baseline: ${v.limit}, default cap: ${v.defaultLimit} — place new tests in a separate file`
          : `cap: ${v.limit} — split tests into a focused file`;
        lines.push(`  ${v.file}: ${v.lines} lines (${suffix})`);
      }
    }
    if (staleTestFileLines.length > 0) {
      lines.push(
        "",
        "Stale testFileLines baseline entries (update scripts/architecture-baseline.json):",
      );
      for (const item of staleTestFileLines) {
        if (item.reason === "deleted") {
          lines.push(
            `  testFileLines: remove "${item.file}" (file deleted, was ${item.baselineLimit})`,
          );
        } else if (item.action === "remove") {
          lines.push(
            `  testFileLines: remove "${item.file}" (now ${item.currentLines} lines <= ${result.maxTestFileLines}, was ${item.baselineLimit})`,
          );
        } else {
          lines.push(
            `  testFileLines: lower "${item.file}" from ${item.baselineLimit} to ${item.suggestedLimit}`,
          );
        }
      }
    }
  }

  const ratchet = result.ratchetOpportunities;
  const ratchetCount =
    ratchet.fileSizes.length + ratchet.cycles.length + ratchet.layerViolations.length;
  if (ratchetCount > 0) {
    lines.push(
      "",
      `[check:arch] Baseline ratchet opportunity (${ratchetCount} item(s) in scripts/architecture-baseline.json can be tightened):`,
    );
    for (const item of ratchet.fileSizes) {
      if (item.action === "remove") {
        lines.push(
          `  fileSizes: remove "${item.file}" (now ${item.currentLines} lines <= ${result.maxFileLines}, was ${item.baselineLimit})`,
        );
      } else {
        lines.push(
          `  fileSizes: lower "${item.file}" from ${item.baselineLimit} to ${item.suggestedLimit}`,
        );
      }
    }
    for (const cycle of ratchet.cycles) {
      lines.push(`  cycles: remove resolved cycle [${cycle.join(", ")}]`);
    }
    for (const edge of ratchet.layerViolations) {
      lines.push(`  layerViolations: remove resolved edge "${edge}"`);
    }
  }

  return lines.join("\n");
}

export function parseCliArgs(argv) {
  let rootDir = DEFAULT_REPO_ROOT;
  let baselinePath;
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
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
    if (arg === "--baseline") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("Missing value for --baseline");
      }
      baselinePath = resolve(next);
      i += 1;
      continue;
    }
    if (arg.startsWith("--baseline=")) {
      baselinePath = resolve(arg.slice("--baseline=".length));
      continue;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }

  return { rootDir, baselinePath, json };
}

export function runArchitectureAudit(options = {}) {
  const { rootDir = DEFAULT_REPO_ROOT, baselinePath, json = false, logger = console } = options;
  const result = auditArchitecture({ rootDir, baselinePath });

  if (json) {
    logger.log(JSON.stringify(result, null, 2));
  } else if (result.ok) {
    logger.log(formatAuditReport(result));
  } else {
    logger.error(formatAuditReport(result));
  }

  return result;
}

const isMainModule =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  try {
    const options = parseCliArgs(process.argv.slice(2));
    const result = runArchitectureAudit(options);
    if (!result.ok) {
      process.exitCode = 1;
    }
  } catch (err) {
    console.error(`[check:arch] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
