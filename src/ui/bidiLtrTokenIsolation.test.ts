/**
 * @vitest-environment jsdom
 *
 * Unit tests for `isolateLtrTokens` and RTL DOM guardrails ensuring signed numbers
 * (`+20`) and technical identifiers (`namesis_*`, `NMS1-...`, `/api/*`) are wrapped
 * in `<bdi dir="ltr">` (or `<code dir="ltr">`) across Hebrew UI surfaces.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetI18nForTests, setLocale } from "@/i18n";
import { isolateLtrTokens } from "./bidi";
import { openHowToPlayModal } from "./modals/howToPlayModal";
import { openPrivacyNoticeModal } from "./modals/privacyNoticeModal";
import { openStatsBackupModal } from "./modals/statsBackupModal";
import { createHomeRarityStrip } from "./screens/home/rarityStrip";

const GUARDRAIL_LTR_TOKEN_PATTERN =
  /(?<![\p{L}\p{N}_/])[+-]\d+(?:[.,]\d+)*|namesis_[A-Za-z0-9_*-]+|NMS1-(?:\.\.\.|[A-Za-z0-9_-]*)|\/api\/[A-Za-z0-9_*-]+(?:\/[A-Za-z0-9_*-]+)*/gu;

/**
 * Walks all text nodes under `root` and returns any signed number or technical
 * identifier that is NOT enclosed inside an explicit `<bdi dir="ltr">` or `<code dir="ltr">`.
 */
function findUnisolatedLtrTokens(root: Element): string[] {
  const unisolated: string[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node) {
    const text = node.nodeValue ?? "";
    if (text) {
      const parent = node.parentElement;
      const isIsolated = Boolean(parent?.closest('bdi[dir="ltr"], code[dir="ltr"]'));
      if (!isIsolated) {
        for (const match of text.matchAll(GUARDRAIL_LTR_TOKEN_PATTERN)) {
          unisolated.push(match[0]);
        }
      }
    }
    node = walker.nextNode();
  }
  return unisolated;
}

describe("isolateLtrTokens helper", () => {
  beforeEach(() => {
    resetI18nForTests();
  });

  afterEach(() => {
    resetI18nForTests();
  });

  it("returns an empty array for empty input", () => {
    expect(isolateLtrTokens("", "he")).toEqual([]);
    expect(isolateLtrTokens("", "en")).toEqual([]);
  });

  it("passes through English LTR strings as a single plain text node without <bdi> wrappers", () => {
    const text = "Ultra-rare bonus +20 with namesis_*, NMS1-..., and /api/room.";
    const nodes = isolateLtrTokens(text, "en");
    expect(nodes).toHaveLength(1);
    expect(nodes[0]?.nodeType).toBe(Node.TEXT_NODE);
    expect(nodes[0]?.textContent).toBe(text);
  });

  it("wraps signed bonus numbers in <bdi dir='ltr'> in Hebrew while preserving Hebrew prefix hyphens", () => {
    const text = "שם עם פחות מ-15 אנשים בישראל מזכה בבונוס ייחודיות +20!";
    const container = document.createElement("p");
    container.replaceChildren(...isolateLtrTokens(text, "he"));

    expect(container.textContent).toBe(text);
    const bdis = Array.from(container.querySelectorAll("bdi"));
    expect(bdis).toHaveLength(1);
    expect(bdis[0]?.getAttribute("dir")).toBe("ltr");
    expect(bdis[0]?.textContent).toBe("+20");

    // Hebrew prefix hyphen "ב-0" must not be wrapped as a negative number
    const zeroContainer = document.createElement("span");
    zeroContainer.replaceChildren(...isolateLtrTokens("בחירה זהה לשחקן אחר מזכה ב-0.", "he"));
    expect(zeroContainer.querySelectorAll("bdi")).toHaveLength(0);
    expect(zeroContainer.textContent).toBe("בחירה זהה לשחקן אחר מזכה ב-0.");
  });

  it("isolates multiple signed numbers and technical tokens in a single Hebrew sentence", () => {
    const text =
      "אבחון: דוחות /api/telemetry ומדדי /api/rum, מפתחות namesis_*, קודי NMS1-... ובונוס +15 / -5.";
    const container = document.createElement("div");
    container.replaceChildren(...isolateLtrTokens(text, "he"));

    expect(container.textContent).toBe(text);
    const bdis = Array.from(container.querySelectorAll("bdi"));
    expect(bdis.map((node) => ({ dir: node.getAttribute("dir"), text: node.textContent }))).toEqual(
      [
        { dir: "ltr", text: "/api/telemetry" },
        { dir: "ltr", text: "/api/rum" },
        { dir: "ltr", text: "namesis_*" },
        { dir: "ltr", text: "NMS1-..." },
        { dir: "ltr", text: "+15" },
        { dir: "ltr", text: "-5" },
      ],
    );
  });

  it("does not swallow sentence-ending periods after NMS1- or /api/room", () => {
    const prefixMsg = "קוד העברה לא מזוהה. קוד תקין מתחיל ב-NMS1-.";
    const prefixEl = document.createElement("span");
    prefixEl.replaceChildren(...isolateLtrTokens(prefixMsg, "he"));
    expect(prefixEl.textContent).toBe(prefixMsg);
    expect(prefixEl.querySelector("bdi")?.textContent).toBe("NMS1-");
    expect(prefixEl.lastChild?.textContent).toBe(".");

    const apiMsg = "או ממסר HTTP זמני /api/room.";
    const apiEl = document.createElement("li");
    apiEl.replaceChildren(...isolateLtrTokens(apiMsg, "he"));
    expect(apiEl.textContent).toBe(apiMsg);
    expect(apiEl.querySelector("bdi")?.textContent).toBe("/api/room");
    expect(apiEl.lastChild?.textContent).toBe(".");
  });

  it("returns a single plain text node when Hebrew copy contains no LTR tokens", () => {
    const nodes = isolateLtrTokens("בחירה מעולה", "he");
    expect(nodes).toHaveLength(1);
    expect(nodes[0]?.nodeType).toBe(Node.TEXT_NODE);
    expect(nodes[0]?.textContent).toBe("בחירה מעולה");
  });
});

describe("Hebrew RTL BiDi token-isolation guardrails", () => {
  let root: HTMLElement;

  beforeEach(() => {
    resetI18nForTests();
    root = document.createElement("div");
    document.body.replaceChildren(root);
  });

  afterEach(() => {
    resetI18nForTests();
    document.body.replaceChildren();
  });

  it("isolates +20 inside <bdi dir='ltr'> in Home rarity strip in Hebrew and preserves English passthrough", async () => {
    await setLocale("he", { persist: false });
    const heStrip = createHomeRarityStrip({
      country: "IL",
      getFocusFallbacks: () => [],
      onDismiss: vi.fn(),
      onOpenHowToPlay: vi.fn(),
    });
    root.replaceChildren(heStrip.element);

    const badges = Array.from(
      heStrip.element.querySelectorAll<HTMLElement>("[data-rarity-example-badge]"),
    );
    expect(badges).toHaveLength(3);
    const ultraRareBadge = badges[2]!;
    expect(ultraRareBadge.textContent).toBe("בונוס ייחודיות +20");
    const badgeBdi = ultraRareBadge.querySelector("bdi");
    expect(badgeBdi?.getAttribute("dir")).toBe("ltr");
    expect(badgeBdi?.textContent).toBe("+20");
    expect(findUnisolatedLtrTokens(heStrip.element)).toEqual([]);

    // English LTR passthrough
    await setLocale("en", { persist: false });
    const enStrip = createHomeRarityStrip({
      country: "IL",
      getFocusFallbacks: () => [],
      onDismiss: vi.fn(),
      onOpenHowToPlay: vi.fn(),
    });
    root.replaceChildren(enStrip.element);
    const enUltraRare = enStrip.element.querySelectorAll<HTMLElement>(
      "[data-rarity-example-badge]",
    )[2]!;
    expect(enUltraRare.textContent).toBe("Ultra-rare bonus +20");
    expect(enUltraRare.querySelector("bdi")).toBeNull();
  });

  it("isolates +20 in How to Play step 4 and example badges in Hebrew", async () => {
    await setLocale("he", { persist: false });
    const handle = openHowToPlayModal(root, vi.fn(), "IL");

    const step4Desc = handle.element.querySelector<HTMLElement>("ol li:nth-child(4) p");
    expect(step4Desc).not.toBeNull();
    expect(step4Desc?.textContent).toContain("+20!");
    const step4Bdis = Array.from(step4Desc?.querySelectorAll("bdi") ?? []);
    expect(
      step4Bdis.map((node) => ({ dir: node.getAttribute("dir"), text: node.textContent })),
    ).toEqual([{ dir: "ltr", text: "+20" }]);

    const exampleBadges = Array.from(
      handle.element.querySelectorAll<HTMLElement>(".grid > div > div:last-child"),
    );
    expect(exampleBadges).toHaveLength(3);
    const ultraRareExampleBdi = exampleBadges[2]?.querySelector("bdi");
    expect(ultraRareExampleBdi?.getAttribute("dir")).toBe("ltr");
    expect(ultraRareExampleBdi?.textContent).toBe("+20");

    expect(findUnisolatedLtrTokens(handle.element)).toEqual([]);
    handle.close();
  });

  it("isolates technical tokens in Privacy Notice technical details in Hebrew", async () => {
    await setLocale("he", { persist: false });
    const handle = openPrivacyNoticeModal(root);

    const techContent = handle.element.querySelector<HTMLElement>("#privacy-tech-details-content");
    expect(techContent).not.toBeNull();

    const isolatedTokens = Array.from(
      techContent?.querySelectorAll('bdi[dir="ltr"], code[dir="ltr"]') ?? [],
    ).map((node) => node.textContent);
    expect(isolatedTokens).toEqual([
      "namesis_*",
      "NMS1-...",
      "/api/room",
      "/api/telemetry",
      "/api/rum",
    ]);

    // Guardrail: zero unisolated signed numbers or technical identifiers in #privacy-tech-details
    expect(findUnisolatedLtrTokens(techContent!)).toEqual([]);
    handle.close();

    // English LTR passthrough leaves #privacy-tech-details-content without extra <bdi> wrappers
    await setLocale("en", { persist: false });
    const enHandle = openPrivacyNoticeModal(root);
    const enTechContent = enHandle.element.querySelector<HTMLElement>(
      "#privacy-tech-details-content",
    );
    expect(enTechContent?.querySelectorAll("bdi")).toHaveLength(0);
    expect(enTechContent?.textContent).toContain("namesis_*");
    expect(enTechContent?.textContent).toContain("NMS1-...");
    expect(enTechContent?.textContent).toContain("/api/room");
    enHandle.close();
  });

  it("isolates NMS1- in Stats Backup invalid prefix error in Hebrew via shared helper", async () => {
    await setLocale("he", { persist: false });
    const handle = openStatsBackupModal(root, {});

    const input = handle.element.querySelector<HTMLInputElement>("#backup-restore-code-input")!;
    const previewBtn = handle.element.querySelector<HTMLButtonElement>(
      "#btn-backup-preview-restore",
    )!;
    const errorTextEl = handle.element.querySelector<HTMLElement>("#backup-error-text")!;

    input.value = "INVALID-CODE";
    input.dispatchEvent(new Event("input"));
    previewBtn.click();

    await vi.waitFor(() => {
      const bdi = errorTextEl.querySelector("bdi");
      expect(bdi?.getAttribute("dir")).toBe("ltr");
      expect(bdi?.textContent).toBe("NMS1-");
    });

    expect(findUnisolatedLtrTokens(errorTextEl)).toEqual([]);
    handle.close();
  });
});
