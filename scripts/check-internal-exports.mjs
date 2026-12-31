#!/usr/bin/env node
/**
 * Detects internal-only exports in `src/` and `server/` using the installed
 * TypeScript compiler API (`typescript/sync` + `typescript/ast`).
 *
 * An export is considered internal-only when no other file in the repository
 * (production code, tests, shared modules, scripts, or root config files such
 * as `vite.config.ts`) imports, re-exports, dynamically imports, or references
 * that exported symbol.
 *
 * Usage:
 *   node scripts/check-internal-exports.mjs [--root <dir>] [--json]
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  getCombinedModifierFlags,
  getTokenPosOfNode,
  ModifierFlags,
  SyntaxKind,
} from "typescript/ast";
import { API } from "typescript/sync";

const DEFAULT_REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

const TARGET_ROOT_PREFIXES = ["src/", "server/"];

function toPosixPath(filePath) {
  return filePath.split(sep).join("/");
}

function isTargetSourceFile(absPath, rootDir) {
  const rel = toPosixPath(relative(rootDir, absPath));
  if (!TARGET_ROOT_PREFIXES.some((prefix) => rel.startsWith(prefix))) {
    return false;
  }
  if (rel.endsWith(".d.ts") || rel.endsWith(".d.mts") || rel.endsWith(".d.cts")) {
    return false;
  }
  if (rel.endsWith(".test.ts") || rel.endsWith(".test.tsx")) {
    return false;
  }
  return rel.endsWith(".ts") || rel.endsWith(".tsx");
}

function collectBindingIdentifiers(nameNode, out) {
  if (!nameNode) {
    return;
  }
  if (nameNode.kind === SyntaxKind.Identifier) {
    out.push(nameNode);
    return;
  }
  if (
    nameNode.kind === SyntaxKind.ObjectBindingPattern ||
    nameNode.kind === SyntaxKind.ArrayBindingPattern
  ) {
    for (const element of nameNode.elements ?? []) {
      if (element.kind === SyntaxKind.BindingElement) {
        collectBindingIdentifiers(element.name, out);
      }
    }
  }
}

function walkAst(node, visit) {
  visit(node);
  node.forEachChild((child) => {
    walkAst(child, visit);
  });
}

function addToMapSet(map, key, value) {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(value);
}

function resolveRelativeSpecifierFallback(specifier, fromFile, rootDir) {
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
    if (existsSync(candidate) && !candidate.endsWith(".d.ts")) {
      return candidate;
    }
  }
  return null;
}

function extractObjectLiteralPropertyNames(expr, out) {
  if (!expr) {
    return;
  }
  if (expr.kind === SyntaxKind.ParenthesizedExpression) {
    extractObjectLiteralPropertyNames(expr.expression, out);
    return;
  }
  if (expr.kind === SyntaxKind.ObjectLiteralExpression) {
    for (const prop of expr.properties ?? []) {
      if (
        (prop.kind === SyntaxKind.PropertyAssignment ||
          prop.kind === SyntaxKind.ShorthandPropertyAssignment ||
          prop.kind === SyntaxKind.MethodDeclaration) &&
        prop.name
      ) {
        if (
          prop.name.kind === SyntaxKind.Identifier ||
          prop.name.kind === SyntaxKind.StringLiteral
        ) {
          out.add(prop.name.text);
        }
      }
    }
  }
}

function collectMockFactoryReturnedProps(factoryNode, out) {
  if (!factoryNode) {
    return;
  }
  if (
    factoryNode.kind === SyntaxKind.ArrowFunction ||
    factoryNode.kind === SyntaxKind.FunctionExpression
  ) {
    if (factoryNode.body.kind !== SyntaxKind.Block) {
      extractObjectLiteralPropertyNames(factoryNode.body, out);
      return;
    }
    walkAst(factoryNode.body, (child) => {
      if (child.kind === SyntaxKind.ReturnStatement && child.expression) {
        extractObjectLiteralPropertyNames(child.expression, out);
      }
    });
  }
}

function collectExternalModuleUsage(program, sourceFiles, rootDir) {
  const namedImports = new Map();
  const wildcardUsed = new Set();
  const dynamicImporters = new Map();
  const anyConsumers = new Map();

  const resolveSpecifier = (specNode, sf) => {
    if (!specNode || specNode.kind !== SyntaxKind.StringLiteral) {
      return null;
    }
    const resolved = program.getResolvedModuleFromModuleSpecifier(specNode, sf.fileName);
    if (resolved?.resolvedFileName) {
      return resolved.resolvedFileName;
    }
    return resolveRelativeSpecifierFallback(specNode.text, sf.fileName, rootDir);
  };

  for (const sf of sourceFiles) {
    const filePath = sf.fileName;
    const namespaceLocalToTarget = new Map();

    for (const stmt of sf.statements) {
      if (stmt.kind === SyntaxKind.ImportDeclaration && stmt.moduleSpecifier) {
        const target = resolveSpecifier(stmt.moduleSpecifier, sf);
        if (!target || target === filePath) {
          continue;
        }
        addToMapSet(anyConsumers, target, filePath);
        const clause = stmt.importClause;
        if (!clause) {
          continue;
        }
        if (clause.name) {
          addToMapSet(namedImports, target, "default");
        }
        const bindings = clause.namedBindings;
        if (bindings?.kind === SyntaxKind.NamedImports) {
          for (const el of bindings.elements) {
            const exportedName = (el.propertyName ?? el.name).text;
            addToMapSet(namedImports, target, exportedName);
          }
        } else if (bindings?.kind === SyntaxKind.NamespaceImport) {
          namespaceLocalToTarget.set(bindings.name.text, target);
          addToMapSet(dynamicImporters, target, filePath);
        }
      } else if (stmt.kind === SyntaxKind.ExportDeclaration && stmt.moduleSpecifier) {
        const target = resolveSpecifier(stmt.moduleSpecifier, sf);
        if (!target || target === filePath) {
          continue;
        }
        addToMapSet(anyConsumers, target, filePath);
        if (!stmt.exportClause) {
          wildcardUsed.add(target);
        } else if (stmt.exportClause.kind === SyntaxKind.NamespaceExport) {
          wildcardUsed.add(target);
        } else if (stmt.exportClause.kind === SyntaxKind.NamedExports) {
          for (const el of stmt.exportClause.elements) {
            const exportedName = (el.propertyName ?? el.name).text;
            addToMapSet(namedImports, target, exportedName);
          }
        }
      }
    }

    // Walk full AST for dynamic imports, import types, namespace usage, and vi.mock/vi.doMock
    walkAst(sf, (node) => {
      // Property access on a namespace import: ns.foo
      if (
        node.kind === SyntaxKind.PropertyAccessExpression &&
        node.expression?.kind === SyntaxKind.Identifier &&
        node.name?.kind === SyntaxKind.Identifier
      ) {
        const target = namespaceLocalToTarget.get(node.expression.text);
        if (target) {
          addToMapSet(namedImports, target, node.name.text);
        }
      }

      // Whole-namespace enumeration or spread: Object.keys/values/entries(ns), { ...ns }
      if (
        node.kind === SyntaxKind.SpreadAssignment &&
        node.expression?.kind === SyntaxKind.Identifier
      ) {
        const target = namespaceLocalToTarget.get(node.expression.text);
        if (target) {
          wildcardUsed.add(target);
        }
      }
      if (
        node.kind === SyntaxKind.CallExpression &&
        node.expression?.kind === SyntaxKind.PropertyAccessExpression &&
        node.expression.expression?.kind === SyntaxKind.Identifier &&
        node.expression.expression.text === "Object" &&
        (node.expression.name?.text === "keys" ||
          node.expression.name?.text === "values" ||
          node.expression.name?.text === "entries") &&
        node.arguments?.[0]?.kind === SyntaxKind.Identifier
      ) {
        const target = namespaceLocalToTarget.get(node.arguments[0].text);
        if (target) {
          wildcardUsed.add(target);
        }
      }

      // TypeScript import type: import("./foo").Bar or typeof import("./foo")
      if (node.kind === SyntaxKind.ImportType) {
        const lit =
          node.argument?.kind === SyntaxKind.LiteralType ? node.argument.literal : node.argument;
        const target = resolveSpecifier(lit, sf);
        if (target && target !== filePath) {
          addToMapSet(anyConsumers, target, filePath);
          addToMapSet(dynamicImporters, target, filePath);
          if (node.qualifier) {
            let rootQualifier = node.qualifier;
            while (rootQualifier.kind === SyntaxKind.QualifiedName) {
              rootQualifier = rootQualifier.left;
            }
            if (rootQualifier.kind === SyntaxKind.Identifier) {
              addToMapSet(namedImports, target, rootQualifier.text);
            }
          }
        }
      }

      // Dynamic import("./foo")
      if (
        node.kind === SyntaxKind.CallExpression &&
        node.expression?.kind === SyntaxKind.ImportKeyword &&
        node.arguments?.[0]?.kind === SyntaxKind.StringLiteral
      ) {
        const target = resolveSpecifier(node.arguments[0], sf);
        if (target && target !== filePath) {
          addToMapSet(anyConsumers, target, filePath);
          addToMapSet(dynamicImporters, target, filePath);
        }
      }

      // Vitest vi.mock("./foo", factory) / vi.doMock("./foo", factory) / vi.importActual("./foo")
      if (
        node.kind === SyntaxKind.CallExpression &&
        node.expression?.kind === SyntaxKind.PropertyAccessExpression &&
        node.expression.expression?.kind === SyntaxKind.Identifier &&
        node.expression.expression.text === "vi" &&
        (node.expression.name?.text === "mock" ||
          node.expression.name?.text === "doMock" ||
          node.expression.name?.text === "importActual") &&
        node.arguments?.[0]?.kind === SyntaxKind.StringLiteral
      ) {
        const target = resolveSpecifier(node.arguments[0], sf);
        if (target && target !== filePath) {
          addToMapSet(anyConsumers, target, filePath);
          addToMapSet(dynamicImporters, target, filePath);
          if (node.arguments[1]) {
            const mockedProps = new Set();
            collectMockFactoryReturnedProps(node.arguments[1], mockedProps);
            for (const propName of mockedProps) {
              addToMapSet(namedImports, target, propName);
            }
          }
        }
      }
    });
  }

  // Also scan `scripts/` JS/MJS files (not included in tsconfig.json) for relative imports into src/ or server/
  const scriptsDir = resolve(rootDir, "scripts");
  if (existsSync(scriptsDir)) {
    for (const entry of readdirSync(scriptsDir, { withFileTypes: true })) {
      if (!entry.isFile()) {
        continue;
      }
      if (!/\.(?:m?js|cjs)$/.test(entry.name)) {
        continue;
      }
      const scriptPath = resolve(scriptsDir, entry.name);
      const sourceText = readFileSync(scriptPath, "utf8");
      const importPattern =
        /(?:import|export)\s+(?:type\s+)?([\s\S]*?)\s+from\s+["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)/g;
      for (const match of sourceText.matchAll(importPattern)) {
        const specifier = match[2] ?? match[3];
        if (!specifier || (!specifier.startsWith(".") && !specifier.startsWith("@/"))) {
          continue;
        }
        const target = resolveRelativeSpecifierFallback(specifier, scriptPath, rootDir);
        if (!target) {
          continue;
        }
        addToMapSet(anyConsumers, target, scriptPath);
        if (match[3]) {
          wildcardUsed.add(target);
          continue;
        }
        const clause = (match[1] ?? "").trim();
        if (clause.includes("*")) {
          wildcardUsed.add(target);
          continue;
        }
        const namedBlock = clause.match(/\{([\s\S]*?)\}/);
        if (namedBlock?.[1]) {
          for (const part of namedBlock[1].split(",")) {
            const cleaned = part
              .replace(/^type\s+/, "")
              .trim()
              .split(/\s+as\s+/)[0]
              ?.trim();
            if (cleaned) {
              addToMapSet(namedImports, target, cleaned);
            }
          }
        }
        const beforeBrace = clause.split("{")[0]?.replace(/,$/, "").trim();
        if (beforeBrace && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(beforeBrace)) {
          addToMapSet(namedImports, target, "default");
        }
      }
    }
  }

  return { namedImports, wildcardUsed, dynamicImporters, anyConsumers };
}

function collectImportedLocalNames(sf) {
  const importedNames = new Set();
  for (const stmt of sf.statements) {
    if (stmt.kind !== SyntaxKind.ImportDeclaration || !stmt.importClause) {
      continue;
    }
    const clause = stmt.importClause;
    if (clause.name) {
      importedNames.add(clause.name.text);
    }
    const bindings = clause.namedBindings;
    if (bindings?.kind === SyntaxKind.NamedImports) {
      for (const el of bindings.elements) {
        importedNames.add(el.name.text);
      }
    } else if (bindings?.kind === SyntaxKind.NamespaceImport) {
      importedNames.add(bindings.name.text);
    }
  }
  return importedNames;
}

function collectFileExports(sf) {
  /** @type {Map<string, { exportName: string, displayName: string, line: number, isReExport: boolean, isStarReExport: boolean, nodes: any[] }>} */
  const exportsByName = new Map();
  const importedLocalNames = collectImportedLocalNames(sf);

  const recordExport = ({ exportName, displayName, node, isReExport, isStarReExport = false }) => {
    const pos = getTokenPosOfNode(node, sf);
    const line = sf.getLineAndCharacterOfPosition(pos).line + 1;
    const existing = exportsByName.get(exportName);
    if (existing) {
      existing.nodes.push(node);
      existing.isReExport = existing.isReExport && isReExport;
      return;
    }
    exportsByName.set(exportName, {
      exportName,
      displayName: displayName ?? exportName,
      line,
      isReExport,
      isStarReExport,
      nodes: [node],
    });
  };

  for (const stmt of sf.statements) {
    const modFlags = getCombinedModifierFlags(stmt);
    const isExported = Boolean(modFlags & ModifierFlags.Export);
    const isDefault = Boolean(modFlags & ModifierFlags.Default);

    if (stmt.kind === SyntaxKind.ExportAssignment && !stmt.isExportEquals) {
      recordExport({
        exportName: "default",
        displayName: "default",
        node: stmt.expression ?? stmt,
        isReExport: false,
      });
      continue;
    }

    if (stmt.kind === SyntaxKind.ExportDeclaration) {
      const isReExport = Boolean(stmt.moduleSpecifier);
      if (!stmt.exportClause) {
        if (isReExport) {
          recordExport({
            exportName: `*:${stmt.pos}`,
            displayName: `* from ${stmt.moduleSpecifier.text}`,
            node: stmt,
            isReExport: true,
            isStarReExport: true,
          });
        }
        continue;
      }
      if (stmt.exportClause.kind === SyntaxKind.NamespaceExport) {
        recordExport({
          exportName: stmt.exportClause.name.text,
          displayName: stmt.exportClause.name.text,
          node: stmt.exportClause.name,
          isReExport: true,
        });
        continue;
      }
      if (stmt.exportClause.kind === SyntaxKind.NamedExports) {
        for (const el of stmt.exportClause.elements) {
          const localName = (el.propertyName ?? el.name).text;
          recordExport({
            exportName: el.name.text,
            displayName: el.name.text,
            node: el.name,
            isReExport: isReExport || importedLocalNames.has(localName),
          });
        }
      }
      continue;
    }

    if (!isExported) {
      continue;
    }

    if (
      stmt.kind === SyntaxKind.FunctionDeclaration ||
      stmt.kind === SyntaxKind.ClassDeclaration ||
      stmt.kind === SyntaxKind.InterfaceDeclaration ||
      stmt.kind === SyntaxKind.TypeAliasDeclaration ||
      stmt.kind === SyntaxKind.EnumDeclaration ||
      stmt.kind === SyntaxKind.ModuleDeclaration
    ) {
      const nameNode = stmt.name ?? stmt;
      const rawName = stmt.name?.text;
      if (isDefault) {
        recordExport({
          exportName: "default",
          displayName: rawName ? `default (${rawName})` : "default",
          node: nameNode,
          isReExport: false,
        });
      } else if (rawName) {
        recordExport({
          exportName: rawName,
          displayName: rawName,
          node: nameNode,
          isReExport: false,
        });
      }
      continue;
    }

    if (stmt.kind === SyntaxKind.VariableStatement) {
      for (const decl of stmt.declarationList.declarations) {
        const identifiers = [];
        collectBindingIdentifiers(decl.name, identifiers);
        for (const id of identifiers) {
          recordExport({
            exportName: id.text,
            displayName: id.text,
            node: id,
            isReExport: false,
          });
        }
      }
    }
  }

  return [...exportsByName.values()];
}

function isReferenceThroughModuleType(checker, program, entry, targetFilePath) {
  const otherSf = program.getSourceFile(entry.path);
  if (!otherSf) {
    return false;
  }
  const refNode = otherSf.getOrCreateNodeAtIndex(entry.index);
  const parent = refNode?.parent;
  if (!parent) {
    return false;
  }

  let containerNode = null;
  if (parent.kind === SyntaxKind.PropertyAccessExpression && parent.name === refNode) {
    containerNode = parent.expression;
  } else if (parent.kind === SyntaxKind.QualifiedName && parent.right === refNode) {
    containerNode = parent.left;
  } else if (
    parent.kind === SyntaxKind.BindingElement &&
    parent.parent?.kind === SyntaxKind.ObjectBindingPattern
  ) {
    containerNode = parent.parent;
  }

  if (!containerNode) {
    return false;
  }

  const rawType = checker.getTypeAtLocation(containerNode);
  if (!rawType) {
    return false;
  }
  const objType = checker.getNonNullableType(rawType);
  const sym = objType?.getSymbol?.();
  const declFile = sym?.valueDeclaration?.resolve?.()?.fileName;
  return declFile === targetFilePath;
}

export function auditInternalExports({ rootDir = DEFAULT_REPO_ROOT } = {}) {
  const resolvedRoot = resolve(rootDir);
  const tsconfigPath = resolve(resolvedRoot, "tsconfig.json");
  if (!existsSync(tsconfigPath)) {
    throw new Error(`tsconfig.json not found at ${tsconfigPath}`);
  }

  const api = new API({ cwd: resolvedRoot });
  try {
    const snapshot = api.createSnapshot({ openProjects: [tsconfigPath] });
    const project = snapshot.getConfiguredProject(tsconfigPath);
    if (!project) {
      throw new Error(`Failed to open TypeScript project at ${tsconfigPath}`);
    }

    const program = project.program;
    const languageService = project.languageService;
    const checker = project.checker;
    const allFileNames = program.getSourceFileNames();

    const projectSourceFiles = [];
    const targetSourceFiles = [];

    for (const fileName of allFileNames) {
      if (fileName.includes(`${sep}node_modules${sep}`) || fileName.includes("/node_modules/")) {
        continue;
      }
      const sf = program.getSourceFile(fileName);
      if (!sf) {
        continue;
      }
      projectSourceFiles.push(sf);
      if (isTargetSourceFile(fileName, resolvedRoot)) {
        targetSourceFiles.push(sf);
      }
    }

    const usage = collectExternalModuleUsage(program, projectSourceFiles, resolvedRoot);
    const findings = [];

    for (const sf of targetSourceFiles) {
      const filePath = sf.fileName;
      const relPath = toPosixPath(relative(resolvedRoot, filePath));
      const fileExports = collectFileExports(sf);
      const isWildcardConsumed = usage.wildcardUsed.has(filePath);
      const directImports = usage.namedImports.get(filePath);
      const dynamicConsumers = usage.dynamicImporters.get(filePath);
      const consumers = usage.anyConsumers.get(filePath);

      for (const exp of fileExports) {
        if (exp.isStarReExport) {
          if (!consumers || consumers.size === 0) {
            findings.push({
              file: relPath,
              line: exp.line,
              symbol: exp.displayName,
              kind: "re-export",
            });
          }
          continue;
        }

        if (isWildcardConsumed || directImports?.has(exp.exportName)) {
          continue;
        }

        if (exp.isReExport) {
          // A re-export is only externally used if an external consumer accesses it
          // through THIS module (e.g. via a dynamic import or lazy module loader).
          let usedByDynamicConsumer = false;
          if (dynamicConsumers && dynamicConsumers.size > 0) {
            for (const node of exp.nodes) {
              const pos = getTokenPosOfNode(node, sf);
              const refs = languageService.getReferencedSymbolsForNode(node, pos);
              for (const refSymbol of refs) {
                for (const entry of refSymbol.references) {
                  if (
                    entry.path !== filePath &&
                    isReferenceThroughModuleType(checker, program, entry, filePath)
                  ) {
                    usedByDynamicConsumer = true;
                    break;
                  }
                }
                if (usedByDynamicConsumer) {
                  break;
                }
              }
              if (usedByDynamicConsumer) {
                break;
              }
            }
          }
          if (!usedByDynamicConsumer) {
            findings.push({
              file: relPath,
              line: exp.line,
              symbol: exp.displayName,
              kind: "re-export",
            });
          }
          continue;
        }

        // Local declaration or local `export { ... }`
        let hasExternalReference = false;
        for (const node of exp.nodes) {
          const pos = getTokenPosOfNode(node, sf);
          const refs = languageService.getReferencedSymbolsForNode(node, pos);
          for (const refSymbol of refs) {
            for (const entry of refSymbol.references) {
              if (entry.path !== filePath) {
                hasExternalReference = true;
                break;
              }
            }
            if (hasExternalReference) {
              break;
            }
          }
          if (hasExternalReference) {
            break;
          }
        }

        if (!hasExternalReference) {
          findings.push({
            file: relPath,
            line: exp.line,
            symbol: exp.displayName,
            kind: "declaration",
          });
        }
      }
    }

    findings.sort((a, b) => {
      if (a.file !== b.file) {
        return a.file.localeCompare(b.file);
      }
      if (a.line !== b.line) {
        return a.line - b.line;
      }
      return a.symbol.localeCompare(b.symbol);
    });

    return {
      scannedFiles: targetSourceFiles.length,
      findings,
    };
  } finally {
    api.close();
  }
}

export function formatFindings(findings) {
  if (findings.length === 0) {
    return "No internal-only exports found.";
  }
  const lines = [
    `Found ${findings.length} internal-only export(s) with zero external callers:`,
    ...findings.map((f) => `  ${f.file}:${f.line}  ${f.symbol} (${f.kind})`),
  ];
  return lines.join("\n");
}

export function parseCliArgs(argv) {
  let rootDir = DEFAULT_REPO_ROOT;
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
    if (arg === "--json") {
      json = true;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }

  return { rootDir, json };
}

export function runExportAudit(options = {}) {
  const { rootDir = DEFAULT_REPO_ROOT, json = false, logger = console } = options;
  const result = auditInternalExports({ rootDir });

  if (json) {
    logger.log(JSON.stringify(result, null, 2));
  } else if (result.findings.length === 0) {
    logger.log(
      `[check:exports] OK — scanned ${result.scannedFiles} file(s) in src/ and server/; 0 internal-only exports found.`,
    );
  } else {
    logger.error(`[check:exports] ${formatFindings(result.findings)}`);
  }

  return result;
}

const isMainModule =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  try {
    const options = parseCliArgs(process.argv.slice(2));
    const result = runExportAudit(options);
    if (result.findings.length > 0) {
      process.exitCode = 1;
    }
  } catch (err) {
    console.error(`[check:exports] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
