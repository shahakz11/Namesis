import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const VITEST_BUILD_FIXTURE_ROOT_ENV = "NAMESIS_VITEST_BUILD_FIXTURE_ROOT";

export default function setup(): () => void {
  const existingRoot = process.env[VITEST_BUILD_FIXTURE_ROOT_ENV];
  if (existingRoot) {
    return () => {};
  }

  const fixtureRoot = mkdtempSync(join(tmpdir(), "namesis-vitest-builds-"));
  process.env[VITEST_BUILD_FIXTURE_ROOT_ENV] = fixtureRoot;

  return () => {
    delete process.env[VITEST_BUILD_FIXTURE_ROOT_ENV];
    rmSync(fixtureRoot, { recursive: true, force: true });
  };
}
