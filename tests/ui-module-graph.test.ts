// @vitest-environment node
/**
 * Architecture regression guard for `src/ui/` module layering.
 *
 * Ensures the 11-module `src/ui/` lazy-loader / app-shell SCC stays eliminated:
 * - No SCC in `src/ui/` involves `lazyLoader.ts`, `lazyModules.ts`, `loaders/*`,
 *   `app.ts`, `sessionController.ts`, `hostTransportBridge.ts`, screens,
 *   `avatarControlGroup.ts`, `deferredPwaInstall.ts`, or `deferredSwUpdate.ts`.
 * - `sessionController.ts` and `screens/lobby.ts` have zero imports from `app.ts` or `screens/home.ts`.
 * - Zero production modules in `src/` import `src/ui/lazyModules.ts`.
 * - `src/ui/lazyLoader.ts` has zero imports of UI screens, controllers, or transports.
 */

import { relative, resolve, sep } from "node:path";
import { SyntaxKind } from "typescript/ast";
import { API } from "typescript/sync";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(import.meta.dirname, "..");

function toPosix(filePath: string): string {
  return filePath.split(sep).join("/");
}

interface DependencyGraph {
  files: string[];
  edges: Map<string, Set<string>>;
}

function buildSrcDependencyGraph(): DependencyGraph {
  const tsconfigPath = resolve(REPO_ROOT, "tsconfig.json");
  const api = new API({ cwd: REPO_ROOT });
  try {
    const snapshot = api.createSnapshot({ openProjects: [tsconfigPath] });
    const project = snapshot.getConfiguredProject(tsconfigPath);
    if (!project) {
      throw new Error(`Failed to open TypeScript project at ${tsconfigPath}`);
    }
    const program = project.program;
    const isProductionSrcFile = (absPath: string): boolean => {
      const rel = toPosix(relative(REPO_ROOT, absPath));
      return (
        rel.startsWith("src/") &&
        !rel.endsWith(".test.ts") &&
        !rel.endsWith(".test.tsx") &&
        !rel.endsWith(".d.ts") &&
        (rel.endsWith(".ts") || rel.endsWith(".tsx"))
      );
    };

    const absFiles = program
      .getSourceFileNames()
      .filter((f) => !f.includes("node_modules") && isProductionSrcFile(f));
    const absFileSet = new Set<string>(absFiles);
    const relFiles = absFiles.map((f) => toPosix(relative(REPO_ROOT, f))).sort();
    const edges = new Map<string, Set<string>>(relFiles.map((f) => [f, new Set<string>()]));

    const resolveSpecifier = (
      specNode: Parameters<typeof program.getResolvedModuleFromModuleSpecifier>[0] | undefined,
      sfFileName: Parameters<typeof program.getResolvedModuleFromModuleSpecifier>[1],
    ): string | null => {
      if (!specNode || specNode.kind !== SyntaxKind.StringLiteral) {
        return null;
      }
      const resolved = program.getResolvedModuleFromModuleSpecifier(specNode, sfFileName);
      if (resolved?.resolvedFileName && absFileSet.has(resolved.resolvedFileName)) {
        return toPosix(relative(REPO_ROOT, resolved.resolvedFileName));
      }
      return null;
    };

    interface AstLikeNode {
      kind: number;
      moduleSpecifier?: Parameters<typeof program.getResolvedModuleFromModuleSpecifier>[0];
      argument?: {
        kind: number;
        literal?: Parameters<typeof program.getResolvedModuleFromModuleSpecifier>[0];
      };
      expression?: { kind: number };
      arguments?: readonly Parameters<typeof program.getResolvedModuleFromModuleSpecifier>[0][];
      forEachChild: (cb: (child: unknown) => void) => void;
    }

    for (const absPath of absFiles) {
      const sf = program.getSourceFile(absPath);
      if (!sf) continue;
      const fromRel = toPosix(relative(REPO_ROOT, absPath));
      const targets = edges.get(fromRel)!;
      const sfFileName = sf.fileName;

      const walk = (rawNode: unknown): void => {
        const node = rawNode as AstLikeNode;
        if (
          (node.kind === SyntaxKind.ImportDeclaration ||
            node.kind === SyntaxKind.ExportDeclaration) &&
          node.moduleSpecifier
        ) {
          const target = resolveSpecifier(node.moduleSpecifier, sfFileName);
          if (target && target !== fromRel) {
            targets.add(target);
          }
        }
        if (node.kind === SyntaxKind.ImportType) {
          const lit =
            node.argument?.kind === SyntaxKind.LiteralType
              ? node.argument.literal
              : (node.argument as
                  | Parameters<typeof program.getResolvedModuleFromModuleSpecifier>[0]
                  | undefined);
          const target = resolveSpecifier(lit, sfFileName);
          if (target && target !== fromRel) {
            targets.add(target);
          }
        }
        if (
          node.kind === SyntaxKind.CallExpression &&
          node.expression?.kind === SyntaxKind.ImportKeyword &&
          node.arguments?.[0]?.kind === SyntaxKind.StringLiteral
        ) {
          const target = resolveSpecifier(node.arguments[0], sfFileName);
          if (target && target !== fromRel) {
            targets.add(target);
          }
        }
        node.forEachChild((child) => walk(child));
      };

      walk(sf);
    }

    return { files: relFiles, edges };
  } finally {
    api.close();
  }
}

function findStronglyConnectedComponents(graph: DependencyGraph): string[][] {
  let nextIndex = 0;
  const index = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const sccs: string[][] = [];

  const strongconnect = (v: string): void => {
    index.set(v, nextIndex);
    lowlink.set(v, nextIndex);
    nextIndex += 1;
    stack.push(v);
    onStack.add(v);

    for (const w of graph.edges.get(v) ?? []) {
      if (!index.has(w)) {
        strongconnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, index.get(w)!));
      }
    }

    if (lowlink.get(v) === index.get(v)) {
      const component: string[] = [];
      while (true) {
        const w = stack.pop()!;
        onStack.delete(w);
        component.push(w);
        if (w === v) break;
      }
      if (component.length > 1) {
        sccs.push(component.sort());
      }
    }
  };

  for (const file of graph.files) {
    if (!index.has(file)) {
      strongconnect(file);
    }
  }

  return sccs.sort((a, b) => a[0]!.localeCompare(b[0]!));
}

describe("src/ui/ tiered loader architecture & acyclic module graph", () => {
  const graph = buildSrcDependencyGraph();
  const sccs = findStronglyConnectedComponents(graph);

  it("eliminates the 11-module src/ui/ lazy-loader and shell SCC across static, dynamic, and type edges", () => {
    const uiSccs = sccs.filter((comp) => comp.some((file) => file.startsWith("src/ui/")));
    // Only the pre-existing out-of-scope dom/domFocus pair may remain in src/ui/
    expect(uiSccs).toEqual([["src/ui/dom.ts", "src/ui/domFocus.ts"]]);
  });

  it("keeps sessionController.ts and screens/lobby.ts free of imports from app.ts or screens/home.ts", () => {
    const sessionImports = graph.edges.get("src/ui/sessionController.ts") ?? new Set();
    const lobbyImports = graph.edges.get("src/ui/screens/lobby.ts") ?? new Set();

    expect(sessionImports.has("src/ui/app.ts")).toBe(false);
    expect(sessionImports.has("src/ui/screens/home.ts")).toBe(false);
    expect(lobbyImports.has("src/ui/app.ts")).toBe(false);
    expect(lobbyImports.has("src/ui/screens/home.ts")).toBe(false);
  });

  it("prevents any production module in src/ from importing the test-only src/ui/lazyModules.ts registry", () => {
    const importersOfLazyModules = graph.files.filter((file) =>
      graph.edges.get(file)?.has("src/ui/lazyModules.ts"),
    );
    expect(importersOfLazyModules).toEqual([]);
  });

  it("keeps src/ui/lazyLoader.ts pure with zero imports of UI screens, controllers, or transports", () => {
    const lazyLoaderImports = [...(graph.edges.get("src/ui/lazyLoader.ts") ?? [])].sort();
    expect(lazyLoaderImports).toEqual(["src/i18n/index.ts", "src/telemetry/bootBridge.ts"]);
  });

  it("restricts src/ui/loaders/sessionLoaders.ts to src/ui/app.ts and test registry helpers", () => {
    const importers = graph.files
      .filter((file) => graph.edges.get(file)?.has("src/ui/loaders/sessionLoaders.ts"))
      .sort();
    expect(importers).toEqual(["src/ui/app.ts", "src/ui/lazyModules.ts"]);
  });
});
