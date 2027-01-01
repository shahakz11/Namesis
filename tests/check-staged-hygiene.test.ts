// @vitest-environment node
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkFileHygiene,
  checkStagedHygiene,
  formatViolations,
  MAX_FILE_SIZE_BYTES,
  PRE_COMMIT_INSTALL_HINT,
  parseCliArgs,
} from "../scripts/check-staged-hygiene.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const SCRIPT_PATH = resolve(REPO_ROOT, "scripts/check-staged-hygiene.mjs");
const HUSKY_PRE_COMMIT_PATH = resolve(REPO_ROOT, ".husky/pre-commit");
const LINT_STAGED_CONFIG_PATH = resolve(REPO_ROOT, "lint-staged.config.mjs");

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFixtureFiles(rootDir: string, files: Record<string, string | Buffer>): void {
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = join(rootDir, relPath);
    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(absPath, content);
  }
}

function initTempGitRepo(): string {
  const dir = createTempDir("namesis-hygiene-git-");
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  mkdirSync(join(dir, "scripts"), { recursive: true });
  copyFileSync(SCRIPT_PATH, join(dir, "scripts/check-staged-hygiene.mjs"));
  return dir;
}

function createExecutable(dir: string, name: string, scriptBody: string): string {
  const filePath = join(dir, name);
  writeFileSync(filePath, scriptBody, "utf8");
  chmodSync(filePath, 0o755);
  return filePath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("check-staged-hygiene", () => {
  it("detects trailing whitespace in regular files and respects --markdown-linebreak-ext=md", () => {
    const dir = createTempDir("namesis-hygiene-ws-");
    writeFixtureFiles(dir, {
      "notes.txt": "clean line\ntrailing space \ntrailing tab\t\n",
      "README.md": [
        "line with hard break  ",
        "single trailing space ",
        "three trailing spaces   ",
        "trailing tab\t",
        "  ",
        "clean line",
        "",
      ].join("\n"),
    });

    const txtViolations = checkFileHygiene("notes.txt", { rootDir: dir });
    expect(txtViolations).toEqual([
      { file: "notes.txt", rule: "trailing-whitespace", line: 2, message: "Trailing whitespace" },
      { file: "notes.txt", rule: "trailing-whitespace", line: 3, message: "Trailing whitespace" },
    ]);

    const mdViolations = checkFileHygiene("README.md", { rootDir: dir });
    expect(mdViolations).toEqual([
      { file: "README.md", rule: "trailing-whitespace", line: 2, message: "Trailing whitespace" },
      { file: "README.md", rule: "trailing-whitespace", line: 3, message: "Trailing whitespace" },
      { file: "README.md", rule: "trailing-whitespace", line: 4, message: "Trailing whitespace" },
      { file: "README.md", rule: "trailing-whitespace", line: 5, message: "Trailing whitespace" },
    ]);
  });

  it("enforces end-of-file newline except for empty files and src/data/*Data.json", () => {
    const dir = createTempDir("namesis-hygiene-eof-");
    writeFixtureFiles(dir, {
      "empty.txt": "",
      "ok.txt": "hello\n",
      "missing-eof.txt": "hello",
      "src/data/nameInsightsData.json": '{"ok":true}',
      "src/data/usa/nameInsightsData.json": '{"ok":true}',
    });

    expect(checkFileHygiene("empty.txt", { rootDir: dir })).toEqual([]);
    expect(checkFileHygiene("ok.txt", { rootDir: dir })).toEqual([]);
    expect(checkFileHygiene("src/data/nameInsightsData.json", { rootDir: dir })).toEqual([]);
    expect(checkFileHygiene("src/data/usa/nameInsightsData.json", { rootDir: dir })).toEqual([]);

    expect(checkFileHygiene("missing-eof.txt", { rootDir: dir })).toEqual([
      {
        file: "missing-eof.txt",
        rule: "end-of-file-fixer",
        message: "Missing final newline at end of file",
      },
    ]);
  });

  it("detects merge conflict markers without mutating files", () => {
    const dir = createTempDir("namesis-hygiene-conflict-");
    const markerStart = `${"<".repeat(7)} HEAD`;
    const markerBase = `${"|".repeat(7)} base`;
    const markerMid = "=".repeat(7);
    const markerEnd = `${">".repeat(7)} feature`;
    const originalContent = [
      "before",
      markerStart,
      "ours",
      markerBase,
      "ancestor",
      markerMid,
      "theirs",
      markerEnd,
      "after",
      "",
    ].join("\n");

    writeFixtureFiles(dir, { "conflict.txt": originalContent });

    const violations = checkFileHygiene("conflict.txt", { rootDir: dir });
    expect(violations).toEqual([
      {
        file: "conflict.txt",
        rule: "check-merge-conflict",
        line: 2,
        message: "Merge conflict marker detected",
      },
      {
        file: "conflict.txt",
        rule: "check-merge-conflict",
        line: 4,
        message: "Merge conflict marker detected",
      },
      {
        file: "conflict.txt",
        rule: "check-merge-conflict",
        line: 6,
        message: "Merge conflict marker detected",
      },
      {
        file: "conflict.txt",
        rule: "check-merge-conflict",
        line: 8,
        message: "Merge conflict marker detected",
      },
    ]);

    expect(readFileSync(join(dir, "conflict.txt"), "utf8")).toBe(originalContent);
  });

  it("validates JSON syntax while excluding tsconfig*.json", () => {
    const dir = createTempDir("namesis-hygiene-json-");
    writeFixtureFiles(dir, {
      "valid.json": '{"ok": true}\n',
      "broken.json": '{"ok": true,}\n',
      "tsconfig.json": '{\n  /* comment */\n  "compilerOptions": { "strict": true, }\n}\n',
      "tsconfig.server.json": '{\n  // comment\n  "extends": "./tsconfig.json",\n}\n',
    });

    expect(checkFileHygiene("valid.json", { rootDir: dir })).toEqual([]);
    expect(checkFileHygiene("tsconfig.json", { rootDir: dir })).toEqual([]);
    expect(checkFileHygiene("tsconfig.server.json", { rootDir: dir })).toEqual([]);

    const brokenViolations = checkFileHygiene("broken.json", { rootDir: dir });
    expect(brokenViolations).toHaveLength(1);
    expect(brokenViolations[0]).toMatchObject({
      file: "broken.json",
      rule: "check-json",
    });
  });

  it("enforces the 1500 KB max file size limit and skips text checks for binary files", () => {
    const dir = createTempDir("namesis-hygiene-size-");
    const exactLimit = Buffer.alloc(MAX_FILE_SIZE_BYTES, 0x00);
    const overLimitBinary = Buffer.alloc(MAX_FILE_SIZE_BYTES + 1, 0x00);

    writeFixtureFiles(dir, {
      "exact-binary.bin": exactLimit,
      "oversized-binary.bin": overLimitBinary,
    });

    expect(checkFileHygiene("exact-binary.bin", { rootDir: dir })).toEqual([]);
    const oversizedViolations = checkFileHygiene("oversized-binary.bin", { rootDir: dir });
    expect(oversizedViolations).toEqual([
      {
        file: "oversized-binary.bin",
        rule: "check-added-large-files",
        message: "File size (1501 KB) exceeds 1500 KB limit",
      },
    ]);
  });

  it("checks staged files via CLI without mutating them and prints the install hint", () => {
    const repoDir = initTempGitRepo();
    const badContent = "hello   \n";
    writeFixtureFiles(repoDir, {
      "clean.md": "ok  \n",
      "dirty.txt": badContent,
    });
    execFileSync("git", ["add", "clean.md", "dirty.txt"], { cwd: repoDir });

    const failRun = spawnSync(
      process.execPath,
      [SCRIPT_PATH, "--root", repoDir, "--staged", "--hint"],
      { encoding: "utf8" },
    );
    expect(failRun.status).toBe(1);
    expect(failRun.stderr).toContain(PRE_COMMIT_INSTALL_HINT);
    expect(failRun.stderr).toContain("dirty.txt:1 [trailing-whitespace]");
    expect(readFileSync(join(repoDir, "dirty.txt"), "utf8")).toBe(badContent);

    writeFixtureFiles(repoDir, { "dirty.txt": "hello\n" });
    execFileSync("git", ["add", "dirty.txt"], { cwd: repoDir });

    const passRun = spawnSync(
      process.execPath,
      [SCRIPT_PATH, "--root", repoDir, "--staged", "--hint"],
      { encoding: "utf8" },
    );
    expect(passRun.status).toBe(0);
    expect(passRun.stderr).toContain(PRE_COMMIT_INSTALL_HINT);
  });

  it("parses CLI arguments and formats violations cleanly", () => {
    expect(parseCliArgs(["--staged", "--hint", "--root", ".", "a.txt"])).toEqual({
      rootDir: resolve("."),
      staged: true,
      showHint: true,
      json: false,
      files: ["a.txt"],
    });
    expect(() => parseCliArgs(["--unknown"])).toThrow("Unknown argument: --unknown");
    expect(formatViolations([])).toBe("No hygiene violations found.");
    expect(
      checkStagedHygiene({ rootDir: REPO_ROOT, files: ["package.json", "tsconfig.json"] })
        .violations,
    ).toEqual([]);
  });
});

describe("lint-staged.config.mjs", () => {
  it("preserves existing checks and wires export audit, architecture, nested scripts, and GritQL checks", async () => {
    const mod = (await import(pathToFileURL(LINT_STAGED_CONFIG_PATH).href)) as {
      default: Record<string, Array<string | (() => string)>>;
    };
    const config = mod.default;

    expect(config["*.{js,jsx,mjs,cjs,ts,tsx,mts,cts,json,jsonc,css,html}"]).toEqual([
      "biome check --error-on-warnings --no-errors-on-unmatched",
    ]);

    const tsRules = config["*.{ts,tsx}"];
    expect(tsRules).toHaveLength(2);
    expect(typeof tsRules![0]).toBe("function");
    expect((tsRules![0] as () => string)()).toBe("npm run typecheck");
    expect(tsRules![1]).toBe("vitest related --run --passWithNoTests");

    expect(config["scripts/**/*.mjs"]).toEqual(["vitest related --run --passWithNoTests"]);

    const scriptTypesRules = config["scripts/**/*.d.mts"];
    expect(scriptTypesRules).toHaveLength(1);
    expect(typeof scriptTypesRules![0]).toBe("function");
    expect((scriptTypesRules![0] as () => string)()).toBe("npm run typecheck");

    const exportAuditKey =
      "{src/**/*.{ts,tsx},server/**/*.{ts,tsx},scripts/check-internal-exports.mjs}";
    const exportAuditRules = config[exportAuditKey];
    expect(exportAuditRules).toHaveLength(1);
    expect(typeof exportAuditRules![0]).toBe("function");
    expect((exportAuditRules![0] as () => string)()).toBe("npm run check:exports");

    const archAuditKey =
      "{src/**/*.{ts,tsx},server/**/*.{ts,tsx},shared/**/*.{ts,tsx},scripts/check-architecture.mjs,scripts/architecture-baseline.json}";
    const archAuditRules = config[archAuditKey];
    expect(archAuditRules).toHaveLength(1);
    expect(typeof archAuditRules![0]).toBe("function");
    expect((archAuditRules![0] as () => string)()).toBe("npm run check:arch");

    const gritRules = config["biome-plugins/*.grit"];
    expect(gritRules).toHaveLength(1);
    expect(typeof gritRules![0]).toBe("function");
    expect((gritRules![0] as () => string)()).toBe("npm run check");
  });
});

describe(".husky/pre-commit", () => {
  it("falls back to Node hygiene helper and prints actionlint reminder when optional binaries are absent", () => {
    const repoDir = initTempGitRepo();
    const binDir = createTempDir("namesis-hygiene-bin-");
    const nodeDir = dirname(process.execPath);

    // Mock `npx` so lint-staged succeeds without requiring node_modules in temp repo
    createExecutable(binDir, "npx", "#!/bin/sh\nexit 0\n");

    writeFixtureFiles(repoDir, {
      ".github/workflows/sample.yml": "name: Sample\non: push\n",
      "bad.md": "trailing space \n",
    });
    execFileSync("git", ["add", ".github/workflows/sample.yml", "bad.md"], { cwd: repoDir });

    const minimalPath = `${binDir}:${nodeDir}:/usr/bin:/bin`;

    const failRun = spawnSync("/bin/sh", [HUSKY_PRE_COMMIT_PATH], {
      cwd: repoDir,
      env: { ...process.env, PATH: minimalPath },
      encoding: "utf8",
    });
    expect(failRun.status).toBe(1);
    expect(failRun.stderr).toContain("bad.md:1 [trailing-whitespace]");
    expect(failRun.stderr).toContain(PRE_COMMIT_INSTALL_HINT);

    // Fix trailing whitespace; workflow lint reminder should print without failing commit
    writeFixtureFiles(repoDir, { "bad.md": "clean  \n" });
    execFileSync("git", ["add", "bad.md"], { cwd: repoDir });

    const passRun = spawnSync("/bin/sh", [HUSKY_PRE_COMMIT_PATH], {
      cwd: repoDir,
      env: { ...process.env, PATH: minimalPath },
      encoding: "utf8",
    });
    expect(passRun.status).toBe(0);
    expect(passRun.stderr).toContain("'actionlint' is not installed on PATH");
  });

  it("delegates to pre-commit (with SKIP=actionlint) and actionlint when installed on PATH", () => {
    const repoDir = initTempGitRepo();
    const binDir = createTempDir("namesis-hygiene-bin-installed-");
    const logFile = join(repoDir, "hook-invocations.log");
    const nodeDir = dirname(process.execPath);

    createExecutable(binDir, "npx", "#!/bin/sh\nexit 0\n");
    createExecutable(
      binDir,
      "pre-commit",
      `#!/bin/sh\necho "pre-commit SKIP=\${SKIP:-} args=$*" >> "${logFile}"\nexit 0\n`,
    );
    createExecutable(
      binDir,
      "actionlint",
      `#!/bin/sh\necho "actionlint args=$*" >> "${logFile}"\nexit 0\n`,
    );

    writeFixtureFiles(repoDir, {
      ".github/workflows/ci-sample.yml": "name: Sample\non: push\n",
      "docs.md": "clean\n",
    });
    execFileSync("git", ["add", ".github/workflows/ci-sample.yml", "docs.md"], { cwd: repoDir });

    const run = spawnSync("/bin/sh", [HUSKY_PRE_COMMIT_PATH], {
      cwd: repoDir,
      env: { ...process.env, PATH: `${binDir}:${nodeDir}:/usr/bin:/bin` },
      encoding: "utf8",
    });
    expect(run.status).toBe(0);

    const log = readFileSync(logFile, "utf8");
    expect(log).toContain("pre-commit SKIP=actionlint args=run --files");
    expect(log).toContain(".github/workflows/ci-sample.yml");
    expect(log).toContain("actionlint args=.github/workflows/ci-sample.yml");
  });
});
