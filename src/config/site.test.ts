import { describe, expect, it } from "vitest";
import {
  CANONICAL_ORIGIN,
  DEFAULT_CANONICAL_ORIGIN,
  normalizeCanonicalOrigin,
  resolveCanonicalOrigin,
} from "./site";

describe("site canonical origin configuration", () => {
  it("normalizes valid http and https origins without trailing slash", () => {
    expect(normalizeCanonicalOrigin("https://namesis.netlify.app")).toBe(
      "https://namesis.netlify.app",
    );
    expect(normalizeCanonicalOrigin("https://namesis.app")).toBe("https://namesis.app");
    expect(normalizeCanonicalOrigin("  HTTPS://Namesis.APP/  ")).toBe("https://namesis.app");
    expect(normalizeCanonicalOrigin("https://namesis.app:443")).toBe("https://namesis.app");
    expect(normalizeCanonicalOrigin("http://localhost:5173")).toBe("http://localhost:5173");
    expect(normalizeCanonicalOrigin("http://localhost:5173/")).toBe("http://localhost:5173");
  });

  it("rejects empty, malformed, non-http(s), credentialed, path, query, and hash values", () => {
    for (const invalid of [
      undefined,
      null,
      "",
      "   ",
      "namesis.app",
      "not-a-url",
      "ftp://namesis.app",
      "file:///index.html",
      "javascript:alert(1)",
      "data:text/html,<h1>x</h1>",
      "https://user:pass@namesis.app",
      "https://user@namesis.app",
      "https://namesis.app/play",
      "https://namesis.app//",
      "https://namesis.app/?foo=bar",
      "https://namesis.app?",
      "https://namesis.app/#section",
      "https://namesis.app#",
    ]) {
      expect(
        normalizeCanonicalOrigin(invalid),
        `Expected "${String(invalid)}" to be rejected`,
      ).toBe(null);
      expect(resolveCanonicalOrigin(invalid)).toBe(DEFAULT_CANONICAL_ORIGIN);
    }
  });

  it("resolves valid custom origins and falls back to DEFAULT_CANONICAL_ORIGIN", () => {
    expect(DEFAULT_CANONICAL_ORIGIN).toBe("https://namesis.netlify.app");
    expect(resolveCanonicalOrigin("https://namesis.app")).toBe("https://namesis.app");
    expect(resolveCanonicalOrigin(undefined)).toBe(DEFAULT_CANONICAL_ORIGIN);
    expect(normalizeCanonicalOrigin(CANONICAL_ORIGIN)).toBe(CANONICAL_ORIGIN);
  });
});
