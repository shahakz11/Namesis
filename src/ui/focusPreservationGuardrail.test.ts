import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

interface DisabledAssignmentViolation {
  readonly file: string;
  readonly line: number;
  readonly snippet: string;
}

/**
 * Documented exemptions for direct `.disabled =` assignments under `src/ui/`.
 *
 * Every entry must correspond to either the shared helper implementation itself
 * (`src/ui/dom.ts`) or a pre-existing site outside the scope of interactive
 * gameplay/lobby focus-transfer migrations. Do not add new exemptions without
 * ensuring focus cannot drop to `document.body` when the control disables.
 */
const ALLOWED_DIRECT_DISABLED_FILES: Readonly<Record<string, string>> = {
  "src/ui/dom.ts": "Defines the shared `setDisabledPreservingFocus` helper implementation.",
  "src/ui/screens/results/autoAdvanceDock.ts":
    "Explicitly checks `wasFocused` and transfers focus via `options.getDisabledFocusFallback().focus()`.",
  "src/ui/screens/lobby.ts":
    "Pre-existing `startBtn` and `guestReadyBtn` availability sync outside the four migrated modules.",
  "src/ui/components/recoveryBanner.ts":
    "Shared `updateRecoveryActionButton` helper used during button initialization and in-place updates.",
  "src/ui/modals/statsBackupModal.ts":
    "Async transfer code encoding failure fallback on `copyCodeBtn`.",
  "src/ui/shell/headerBar.ts":
    "Async locale switch busy state on `langSwitcherBtn` (tracks `switcherWasFocused` and restores focus).",
};

const DIRECT_DISABLED_ASSIGNMENT_RE = /\.disabled\s*=\s*(?!\s*false\b)/;

function stripCommentsPreservingLines(source: string): string {
  // Replace block comments with equivalent newlines so line numbers stay accurate,
  // then strip single-line `//` comments.
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " "))
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

function findUnguardedDisabledAssignmentsInSource(
  relPath: string,
  source: string,
): DisabledAssignmentViolation[] {
  const violations: DisabledAssignmentViolation[] = [];
  const stripped = stripCommentsPreservingLines(source);
  const lines = stripped.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const lineText = lines[i] ?? "";
    if (DIRECT_DISABLED_ASSIGNMENT_RE.test(lineText)) {
      violations.push({
        file: relPath,
        line: i + 1,
        snippet: lineText.trim(),
      });
    }
  }

  return violations;
}

function collectUiSourceFiles(dir: string, repoRoot: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectUiSourceFiles(fullPath, repoRoot));
    } else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      files.push(relative(repoRoot, fullPath).replace(/\\/g, "/"));
    }
  }
  return files.sort();
}

describe("focus-preservation guardrail: no unguarded .disabled assignments in src/ui/", () => {
  it("flags unguarded .disabled assignments while allowing setDisabledPreservingFocus, re-enabling (= false), and comments", () => {
    const sample = [
      "// control.disabled = true;",
      "/* button.disabled = isLocked; */",
      "setDisabledPreservingFocus(btn, isLocked, fallback);",
      "btn.disabled = false;",
      "btn.disabled = true;",
      "input.disabled = !canEdit;",
    ].join("\n");

    const violations = findUnguardedDisabledAssignmentsInSource("src/ui/example.ts", sample);
    expect(violations).toEqual([
      { file: "src/ui/example.ts", line: 5, snippet: "btn.disabled = true;" },
      { file: "src/ui/example.ts", line: 6, snippet: "input.disabled = !canEdit;" },
    ]);
  });

  it("enforces zero unguarded .disabled assignments across src/ui/ source files", () => {
    const repoRoot = resolve(import.meta.dirname, "../..");
    const uiDir = join(repoRoot, "src/ui");
    const uiFiles = collectUiSourceFiles(uiDir, repoRoot);

    expect(uiFiles.length).toBeGreaterThan(0);

    const violations: DisabledAssignmentViolation[] = [];
    for (const relPath of uiFiles) {
      if (Object.hasOwn(ALLOWED_DIRECT_DISABLED_FILES, relPath)) {
        continue;
      }
      const source = readFileSync(join(repoRoot, relPath), "utf8");
      violations.push(...findUnguardedDisabledAssignmentsInSource(relPath, source));
    }

    expect(violations).toEqual([]);
  });
});
