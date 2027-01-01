import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { extractCountryFromUrl, extractRoomCodeFromUrl } from "@/network/url";
import { MAX_PLAYERS_PER_ROOM } from "@/types";
import { mountNamesisApp } from "@/ui/app";

const CANONICAL_ORIGIN = "https://namesis.netlify.app";
const CANONICAL_ROOT_URL = `${CANONICAL_ORIGIN}/`;
const CANONICAL_OG_IMAGE_URL = `${CANONICAL_ORIGIN}/og-image.jpg`;

function loadIndexHtmlDocument(): Document {
  const htmlPath = resolve(process.cwd(), "index.html");
  const html = readFileSync(htmlPath, "utf8");
  return new DOMParser().parseFromString(html, "text/html");
}

describe("index.html SEO structured data and hreflang metadata", () => {
  it("contains a valid VideoGame/WebApplication JSON-LD block in <head>", () => {
    const doc = loadIndexHtmlDocument();
    const jsonLdScripts = Array.from(
      doc.head.querySelectorAll('script[type="application/ld+json"]'),
    );
    expect(jsonLdScripts).toHaveLength(1);

    const rawJson = jsonLdScripts[0]?.textContent?.trim() ?? "";
    expect(rawJson.length).toBeGreaterThan(0);

    const data = JSON.parse(rawJson) as Record<string, unknown>;
    expect(data["@context"]).toBe("https://schema.org");
    expect(data["@type"]).toEqual(["VideoGame", "WebApplication"]);
    expect(data["name"]).toBe("Namesis");
    expect(typeof data["alternateName"]).toBe("string");
    expect(String(data["alternateName"]).length).toBeGreaterThan(0);
    expect(typeof data["description"]).toBe("string");
    expect(String(data["description"]).length).toBeGreaterThan(0);
    expect(data["url"]).toBe(CANONICAL_ROOT_URL);
    expect(data["image"]).toBe(CANONICAL_OG_IMAGE_URL);
    expect(data["applicationCategory"]).toBe("Game");
    expect(data["operatingSystem"]).toBe("Any");
    expect(data["inLanguage"]).toEqual(["he", "en"]);
    expect(data["offers"]).toEqual({
      "@type": "Offer",
      price: "0",
      priceCurrency: "USD",
    });
    expect(data["numberOfPlayers"]).toEqual({
      "@type": "QuantitativeValue",
      minValue: 1,
      maxValue: MAX_PLAYERS_PER_ROOM,
    });
  });

  it("declares he-IL, en (?lang=en), and x-default hreflang links without emitting /en/", () => {
    const doc = loadIndexHtmlDocument();
    const alternateLinks = Array.from(doc.head.querySelectorAll('link[rel="alternate"][hreflang]'));
    const byHreflang = new Map(
      alternateLinks.map((link) => [
        link.getAttribute("hreflang") ?? "",
        link.getAttribute("href") ?? "",
      ]),
    );

    expect(byHreflang.get("he-IL")).toBe(CANONICAL_ROOT_URL);
    expect(byHreflang.get("en")).toBe(`${CANONICAL_ROOT_URL}?lang=en`);
    expect(byHreflang.get("x-default")).toBe(CANONICAL_ROOT_URL);
    expect(byHreflang.has("en-US")).toBe(false);
    expect(alternateLinks.some((link) => (link.getAttribute("href") ?? "").includes("/en/"))).toBe(
      false,
    );
  });

  it("declares og:locale he_IL and a single og:locale:alternate en_US meta tag", () => {
    const doc = loadIndexHtmlDocument();
    const ogLocale = doc.head.querySelector('meta[property="og:locale"]');
    const ogLocaleAlternates = Array.from(
      doc.head.querySelectorAll('meta[property="og:locale:alternate"]'),
    );

    expect(ogLocale?.getAttribute("content")).toBe("he_IL");
    expect(ogLocaleAlternates).toHaveLength(1);
    expect(ogLocaleAlternates[0]?.getAttribute("content")).toBe("en_US");
  });

  it("includes the Google Search Console site verification meta tag in <head>", () => {
    const doc = loadIndexHtmlDocument();
    const verificationMeta = doc.head.querySelector('meta[name="google-site-verification"]');

    expect(verificationMeta?.getAttribute("content")).toBe(
      "keuJTaGxHARTJwwS9owP40EOys-jh3GVugyeCd7WvYc",
    );
  });
});

describe("extractCountryFromUrl and ?country= startup integration", () => {
  const originalUrl = window.location.href;
  let unmountApp: (() => void) | null = null;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    document.body.innerHTML = '<div id="app"></div>';
    window.history.replaceState({}, "", "/");
  });

  afterEach(() => {
    unmountApp?.();
    unmountApp = null;
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, "", originalUrl);
  });

  it("extracts IL and US, rejects invalid values, and preserves ?room= parsing", () => {
    expect(extractCountryFromUrl("?country=IL")).toBe("IL");
    expect(extractCountryFromUrl("?country=US")).toBe("US");
    expect(extractCountryFromUrl("?country=us")).toBe("US");
    expect(extractCountryFromUrl("https://namesis.netlify.app/?country=US&room=K7P2M")).toBe("US");
    expect(extractRoomCodeFromUrl("https://namesis.netlify.app/?country=US&room=K7P2M")).toBe(
      "K7P2M",
    );
    expect(extractCountryFromUrl("?country=GB")).toBe("GB");
    expect(extractCountryFromUrl("?country=FR")).toBe("FR");
    expect(extractCountryFromUrl("?country=DE")).toBeNull();
    expect(extractCountryFromUrl("?country=USA")).toBeNull();
    expect(extractCountryFromUrl("?country=")).toBeNull();
    expect(extractCountryFromUrl("?room=K7P2M")).toBeNull();
    expect(extractCountryFromUrl("javascript:alert(1)?country=US")).toBeNull();
  });

  it("preselects the US country mode on startup when opened with ?country=US", () => {
    window.history.replaceState({}, "", "/?country=US");
    const root = document.getElementById("app")!;
    unmountApp = mountNamesisApp(root);

    const usBtn = root.querySelector<HTMLButtonElement>("#btn-home-country-US");
    const ilBtn = root.querySelector<HTMLButtonElement>("#btn-home-country-IL");
    expect(usBtn).not.toBeNull();
    expect(ilBtn).not.toBeNull();
    expect(usBtn?.getAttribute("aria-pressed")).toBe("true");
    expect(ilBtn?.getAttribute("aria-pressed")).toBe("false");
  });

  it("falls back to IL when ?country= has an unsupported value", () => {
    window.history.replaceState({}, "", "/?country=INVALID");
    const root = document.getElementById("app")!;
    unmountApp = mountNamesisApp(root);

    const usBtn = root.querySelector<HTMLButtonElement>("#btn-home-country-US");
    const ilBtn = root.querySelector<HTMLButtonElement>("#btn-home-country-IL");
    expect(ilBtn?.getAttribute("aria-pressed")).toBe("true");
    expect(usBtn?.getAttribute("aria-pressed")).toBe("false");
  });
});
