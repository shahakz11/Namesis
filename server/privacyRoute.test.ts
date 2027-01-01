// @vitest-environment node
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createAppServer } from "./index.js";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

async function listenEphemeral(server: Server): Promise<number> {
  return await new Promise<number>((resolvePort, rejectPort) => {
    server.once("error", rejectPort);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolvePort(addr.port);
    });
  });
}

describe("Standalone /privacy route & hosting exclusions", () => {
  const servers: Server[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop();
      if (!s) continue;
      await new Promise<void>((done) => s.close(() => done()));
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  it("serves dist/privacy/index.html (not index.html) for /privacy, /privacy/, and HEAD /privacy", async () => {
    const tempDist = await mkdtemp(join(tmpdir(), "namesis-privacy-route-"));
    tempDirs.push(tempDist);
    await mkdir(join(tempDist, "privacy"), { recursive: true });

    const spaHtml =
      "<!doctype html><html><head><title>SPA</title></head><body>SPA_SHELL</body></html>";
    const privacyHtml = await readFile(join(REPO_ROOT, "public", "privacy", "index.html"), "utf8");
    await writeFile(join(tempDist, "index.html"), spaHtml, "utf8");
    await writeFile(join(tempDist, "privacy", "index.html"), privacyHtml, "utf8");

    const server = createAppServer({ distDir: tempDist });
    servers.push(server);
    const port = await listenEphemeral(server);

    for (const path of ["/privacy", "/privacy/", "/privacy/index.html"]) {
      const res = await fetch(`http://127.0.0.1:${port}${path}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/html");
      expect(res.headers.get("cache-control")).toBe("no-cache");
      const body = await res.text();
      expect(body).not.toContain("SPA_SHELL");
      expect(body).toContain('dir="rtl" lang="he"');
      expect(body).toContain('dir="ltr" lang="en"');
      expect(body).toContain("namesis_*");
      expect(body).toContain("/api/telemetry");
      expect(body).toContain("/api/rum");
    }

    const headRes = await fetch(`http://127.0.0.1:${port}/privacy`, { method: "HEAD" });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-type")).toContain("text/html");
    expect(headRes.headers.get("cache-control")).toBe("no-cache");
  });

  it("ships accurate bilingual standalone public/privacy/index.html with language jump and home links", async () => {
    const html = await readFile(join(REPO_ROOT, "public", "privacy", "index.html"), "utf8");
    expect(html).toContain('id="he"');
    expect(html).toContain('dir="rtl" lang="he"');
    expect(html).toContain('id="en"');
    expect(html).toContain('dir="ltr" lang="en"');
    expect(html).toContain('href="#en"');
    expect(html).toContain('href="#he"');
    expect(html).toContain('href="/"');
    // 6-country coverage (IL, US, GB, FR, CA, IE)
    expect(html).toContain("Canada");
    expect(html).toContain("Ireland");
    expect(html).toContain("קנדה");
    expect(html).toContain("אירלנד");
    expect(html).toContain("Rubik");
    expect(html).not.toContain("fonts.googleapis.com");
    expect(html).not.toContain("fonts.gstatic.com");
    expect(html).toContain("/api/room");
    expect(html).toContain("NMS1-");
  });

  it("configures /privacy SPA fallback exclusions, headers, sitemap, and index.html links", async () => {
    const [viteConfig, netlifyToml, vercelJsonRaw, indexHtml, sitemapXml] = await Promise.all([
      readFile(join(REPO_ROOT, "vite.config.ts"), "utf8"),
      readFile(join(REPO_ROOT, "netlify.toml"), "utf8"),
      readFile(join(REPO_ROOT, "vercel.json"), "utf8"),
      readFile(join(REPO_ROOT, "index.html"), "utf8"),
      readFile(join(REPO_ROOT, "public", "sitemap.xml"), "utf8"),
    ]);

    expect(viteConfig).toContain("/^\\/privacy(?:\\/|$)/");
    expect(viteConfig).toContain('cacheName: "namesis-privacy-page-v1"');

    expect(netlifyToml).toContain('"/privacy"');
    expect(netlifyToml).toContain('"/privacy/*"');
    expect(netlifyToml).toContain('for = "/privacy"');
    expect(netlifyToml).toContain('for = "/privacy/index.html"');

    const vercelJson = JSON.parse(vercelJsonRaw) as {
      headers: Array<{ source: string; headers: Array<{ key: string; value: string }> }>;
      rewrites: Array<{ source: string; destination: string }>;
    };
    const catchAllRewrite = vercelJson.rewrites.find((r) => r.destination === "/index.html");
    expect(catchAllRewrite?.source).toContain("privacy(?:/|$)");
    const rewriteRegex = new RegExp(`^${catchAllRewrite?.source}$`);
    expect(rewriteRegex.test("/privacy")).toBe(false);
    expect(rewriteRegex.test("/privacy/")).toBe(false);
    expect(rewriteRegex.test("/some-spa-route")).toBe(true);
    expect(vercelJson.headers.some((h) => h.source === "/privacy")).toBe(true);
    expect(vercelJson.headers.some((h) => h.source === "/privacy/index.html")).toBe(true);

    expect(indexHtml.match(/href="\/privacy"/g)?.length ?? 0).toBeGreaterThanOrEqual(4);
    expect(sitemapXml).toContain("https://namesis.netlify.app/privacy");
  });
});
