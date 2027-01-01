import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildSocialPreviewMetadata } from "../../server/socialPreview";
import { MAX_RULE_PRESET_NAME_LENGTH, sanitizeRulePresetName } from "./rulePresets";
import {
  buildCountryShareUrl,
  buildDailyChallengeUrl,
  buildInviteUrl,
  detectSafeBaseUrl,
  extractCountryFromUrl,
  extractDailyChallengeFromUrl,
  extractLaunchModeFromUrl,
  extractLocaleFromUrl,
  extractQueryParams,
  extractRoomCodeFromUrl,
  getDefaultLocaleForCountry,
  isLocalhostUrl,
  MAX_CHALLENGER_NAME_LENGTH,
  MAX_DAILY_CHALLENGE_TARGET_SCORE,
  resolveShareLocaleParam,
  sanitizeBaseUrl,
  sanitizeChallengerName,
  sanitizeUrlLabel,
} from "./url";

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  sessionStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
});

describe("URL & QR helpers", () => {
  it("sanitizes base URLs, preserves root trailing slash, blocks non-http(s), detects unreachable origins, and validates ?room= strictly", () => {
    expect(sanitizeBaseUrl("https://namesis.app/game/?foo=1#section")).toBe(
      "https://namesis.app/game",
    );
    expect(sanitizeBaseUrl("https://namesis.app/#hash")).toBe("https://namesis.app/");
    expect(sanitizeBaseUrl("https://namesis.app")).toBe("https://namesis.app/");
    expect(sanitizeBaseUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeBaseUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(sanitizeBaseUrl("file:///Users/test/index.html")).toBeNull();
    expect(sanitizeBaseUrl("not a url")).toBeNull();

    expect(isLocalhostUrl("")).toBe(true);
    expect(isLocalhostUrl("not a url")).toBe(true);
    expect(isLocalhostUrl("file:///Users/test/index.html")).toBe(true);
    expect(isLocalhostUrl("javascript:alert(1)")).toBe(true);
    expect(isLocalhostUrl("http://localhost:5173/")).toBe(true);
    expect(isLocalhostUrl("http://127.0.0.1:4173/")).toBe(true);
    expect(isLocalhostUrl("http://0.0.0.0:5173/")).toBe(true);
    expect(isLocalhostUrl("http://[::1]:5173/")).toBe(true);
    expect(isLocalhostUrl("http://app.localhost:5173/")).toBe(true);
    expect(isLocalhostUrl("http://my-mac.local:5173/")).toBe(true);
    expect(isLocalhostUrl("https://namesis.app/")).toBe(false);

    expect(buildInviteUrl("https://namesis.app/#bad", "k7p2m")).toBe(
      "https://namesis.app/?room=K7P2M",
    );
    expect(buildInviteUrl("https://namesis.app/game/?foo=1#bad", "k7p2m")).toBe(
      "https://namesis.app/game?room=K7P2M",
    );
    expect(buildInviteUrl("https://namesis.netlify.app/", "ABCD", "US")).toBe(
      "https://namesis.netlify.app/?room=ABCD&country=US",
    );
    expect(buildInviteUrl("https://namesis.app/game/?foo=1#bad", "k7p2m", " us ")).toBe(
      "https://namesis.app/game?room=K7P2M&country=US",
    );
    expect(buildInviteUrl("https://namesis.netlify.app/", "ABCD", "IL")).toBe(
      "https://namesis.netlify.app/?room=ABCD",
    );
    expect(buildInviteUrl("https://namesis.netlify.app/", "ABCD", "il")).toBe(
      "https://namesis.netlify.app/?room=ABCD",
    );
    expect(buildInviteUrl("https://namesis.netlify.app/", "ABCD")).toBe(
      "https://namesis.netlify.app/?room=ABCD",
    );
    expect(buildInviteUrl("https://namesis.netlify.app/", "ABCD", null)).toBe(
      "https://namesis.netlify.app/?room=ABCD",
    );
    expect(buildInviteUrl("https://namesis.netlify.app/", "ABCD", "INVALID")).toBe(
      "https://namesis.netlify.app/?room=ABCD",
    );
    expect(buildInviteUrl("javascript:alert(1)", "K7P2M")).toBeNull();
    expect(buildInviteUrl("javascript:alert(1)", "K7P2M", "US")).toBeNull();
    expect(buildInviteUrl("https://namesis.app/", "1")).toBeNull();
    expect(buildInviteUrl("https://namesis.app/", "1", "US")).toBeNull();

    // Verify USA invite URL produces English social preview metadata while Israel stays Hebrew
    const usInviteUrl = buildInviteUrl("https://namesis.netlify.app/", "ABCD", "US")!;
    expect(usInviteUrl).not.toContain("lang=");
    const usPreview = buildSocialPreviewMetadata(
      new URL(usInviteUrl).searchParams,
      "https://namesis.netlify.app",
    );
    expect(usPreview).not.toBeNull();
    expect(usPreview?.ogLocale).toBe("en_US");
    expect(usPreview?.ogImageUrl).toBe("https://namesis.netlify.app/og-image-en.jpg");
    expect(usPreview?.ogUrl).toBe("https://namesis.netlify.app/?room=ABCD&country=US");
    expect(usPreview?.title).toContain("Join Namesis Room ABCD");
    expect(usPreview?.description).toContain("live multiplayer room ABCD");

    const ilInviteUrl = buildInviteUrl("https://namesis.netlify.app/", "ABCD", "IL")!;
    const ilPreview = buildSocialPreviewMetadata(
      new URL(ilInviteUrl).searchParams,
      "https://namesis.netlify.app",
    );
    expect(ilPreview).not.toBeNull();
    expect(ilPreview?.ogLocale).toBe("he_IL");
    expect(ilPreview?.ogImageUrl).toBe("https://namesis.netlify.app/og-image.jpg");
    expect(ilPreview?.ogUrl).toBe("https://namesis.netlify.app/?room=ABCD");

    // Country-default locale helper & mismatch-only lang emission on invite & country URLs
    expect(getDefaultLocaleForCountry("US")).toBe("en");
    expect(getDefaultLocaleForCountry(" us ")).toBe("en");
    expect(getDefaultLocaleForCountry("IL")).toBe("he");
    expect(getDefaultLocaleForCountry(undefined)).toBe("he");
    expect(getDefaultLocaleForCountry(null)).toBe("he");
    expect(getDefaultLocaleForCountry("UK")).toBe("he");

    expect(resolveShareLocaleParam("IL", "en")).toBe("en");
    expect(resolveShareLocaleParam("IL", "he")).toBeNull();
    expect(resolveShareLocaleParam("US", "he")).toBe("he");
    expect(resolveShareLocaleParam("US", "en")).toBeNull();
    expect(resolveShareLocaleParam("IL", "fr")).toBeNull();
    expect(resolveShareLocaleParam("US", "<script>")).toBeNull();

    // buildInviteUrl with locale: emits lang ONLY on country-locale mismatch
    expect(buildInviteUrl("https://namesis.netlify.app/", "ABCD", "IL", "en")).toBe(
      "https://namesis.netlify.app/?room=ABCD&lang=en",
    );
    expect(buildInviteUrl("https://namesis.netlify.app/", "ABCD", undefined, "en")).toBe(
      "https://namesis.netlify.app/?room=ABCD&lang=en",
    );
    expect(buildInviteUrl("https://namesis.netlify.app/", "ABCD", "IL", "he")).toBe(
      "https://namesis.netlify.app/?room=ABCD",
    );
    expect(buildInviteUrl("https://namesis.netlify.app/", "ABCD", "US", "en")).toBe(
      "https://namesis.netlify.app/?room=ABCD&country=US",
    );
    expect(buildInviteUrl("https://namesis.netlify.app/", "ABCD", "US", "he")).toBe(
      "https://namesis.netlify.app/?room=ABCD&country=US&lang=he",
    );
    expect(buildInviteUrl("https://namesis.netlify.app/", "ABCD", "US", "fr")).toBe(
      "https://namesis.netlify.app/?room=ABCD&country=US",
    );
    expect(buildInviteUrl("https://namesis.netlify.app/", "ABCD", "IL", "en&evil=1")).toBe(
      "https://namesis.netlify.app/?room=ABCD",
    );

    const ilEnInvitePreview = buildSocialPreviewMetadata(
      new URL(buildInviteUrl("https://namesis.netlify.app/", "ABCD", "IL", "en")!).searchParams,
      "https://namesis.netlify.app",
    );
    expect(ilEnInvitePreview?.ogLocale).toBe("en_US");
    expect(ilEnInvitePreview?.ogImageUrl).toBe("https://namesis.netlify.app/og-image-en.jpg");

    const usHeInvitePreview = buildSocialPreviewMetadata(
      new URL(buildInviteUrl("https://namesis.netlify.app/", "ABCD", "US", "he")!).searchParams,
      "https://namesis.netlify.app",
    );
    expect(usHeInvitePreview?.ogLocale).toBe("he_IL");
    expect(usHeInvitePreview?.ogImageUrl).toBe("https://namesis.netlify.app/og-image.jpg");

    expect(buildCountryShareUrl("https://namesis.app/", "IL", "en")).toBe(
      "https://namesis.app/?lang=en",
    );
    expect(buildCountryShareUrl("https://namesis.app/", undefined, "en")).toBe(
      "https://namesis.app/?lang=en",
    );
    expect(buildCountryShareUrl("https://namesis.app/", "IL", "he")).toBe("https://namesis.app/");
    expect(buildCountryShareUrl("https://namesis.app/", "US", "en")).toBe(
      "https://namesis.app/?country=US",
    );
    expect(buildCountryShareUrl("https://namesis.app/", "US", "he")).toBe(
      "https://namesis.app/?country=US&lang=he",
    );
    expect(buildCountryShareUrl("https://example.com/namesis/", "IL", "en")).toBe(
      "https://example.com/namesis?lang=en",
    );
    expect(buildCountryShareUrl("https://example.com/namesis/", "US", "he")).toBe(
      "https://example.com/namesis?country=US&lang=he",
    );
    expect(buildCountryShareUrl("https://namesis.app/", "US", "invalid")).toBe(
      "https://namesis.app/?country=US",
    );
    expect(buildCountryShareUrl("https://namesis.app/", "IL", "<script>")).toBe(
      "https://namesis.app/",
    );

    const ilEnCountryPreview = buildSocialPreviewMetadata(
      new URL(buildCountryShareUrl("https://namesis.netlify.app/", "IL", "en")!).searchParams,
      "https://namesis.netlify.app",
    );
    expect(ilEnCountryPreview?.ogLocale).toBe("en_US");
    const usHeCountryPreview = buildSocialPreviewMetadata(
      new URL(buildCountryShareUrl("https://namesis.netlify.app/", "US", "he")!).searchParams,
      "https://namesis.netlify.app",
    );
    expect(usHeCountryPreview?.ogLocale).toBe("he_IL");

    expect(buildCountryShareUrl("https://namesis.app", "US")).toBe(
      "https://namesis.app/?country=US",
    );
    expect(buildCountryShareUrl("https://namesis.app/", "US")).toBe(
      "https://namesis.app/?country=US",
    );
    expect(buildCountryShareUrl("https://example.com/namesis", "US")).toBe(
      "https://example.com/namesis?country=US",
    );
    expect(buildCountryShareUrl("https://example.com/namesis/", "US")).toBe(
      "https://example.com/namesis?country=US",
    );
    expect(buildCountryShareUrl("https://namesis.app/?room=K7P2M&foo=1#podium", "US")).toBe(
      "https://namesis.app/?country=US",
    );
    expect(buildCountryShareUrl("https://example.com/namesis/?daily=2026-03-15#top", "us")).toBe(
      "https://example.com/namesis?country=US",
    );
    expect(buildCountryShareUrl("https://namesis.app/?room=K7P2M#podium", "IL")).toBe(
      "https://namesis.app/",
    );
    expect(buildCountryShareUrl("https://example.com/namesis/?foo=1#hash", "IL")).toBe(
      "https://example.com/namesis",
    );
    expect(buildCountryShareUrl("https://namesis.app/", undefined)).toBe("https://namesis.app/");
    expect(buildCountryShareUrl("https://namesis.app/", null)).toBe("https://namesis.app/");
    expect(buildCountryShareUrl("https://namesis.app/", "UK")).toBe("https://namesis.app/");
    expect(buildCountryShareUrl("", "US")).toBeNull();
    expect(buildCountryShareUrl("not-a-url", "US")).toBeNull();
    expect(buildCountryShareUrl("javascript:alert(1)", "US")).toBeNull();
    expect(buildCountryShareUrl("file:///index.html", "US")).toBeNull();

    expect(extractRoomCodeFromUrl("https://namesis.app/?room=ab12c")).toBe("AB12C");
    expect(extractRoomCodeFromUrl("?room=ab12c#hash")).toBe("AB12C");
    expect(extractRoomCodeFromUrl("Join Namesis: https://namesis.app/?room=k7p2m come play!")).toBe(
      "K7P2M",
    );
    expect(
      extractRoomCodeFromUrl("בואו לשחק Namesis: https://namesis.app/?room=k7p2m מחכים לכם!"),
    ).toBe("K7P2M");
    expect(extractRoomCodeFromUrl("https://namesis.app/?room=K7P2M!")).toBe("K7P2M");
    expect(extractRoomCodeFromUrl("https://namesis.app/?room=K7P2M.")).toBe("K7P2M");
    expect(extractRoomCodeFromUrl("https://namesis.app/?room=K7P2M, join now")).toBe("K7P2M");
    expect(extractRoomCodeFromUrl("(https://namesis.app/?room=K7P2M)")).toBe("K7P2M");
    expect(extractRoomCodeFromUrl("[https://namesis.app/?room=K7P2M]")).toBe("K7P2M");
    expect(extractRoomCodeFromUrl("https://namesis.app/?room=K7P2M; see you!")).toBe("K7P2M");
    expect(extractRoomCodeFromUrl("https://namesis.app/?room=K7P2M:")).toBe("K7P2M");
    expect(extractRoomCodeFromUrl('"https://namesis.app/?room=K7P2M"')).toBe("K7P2M");
    expect(extractRoomCodeFromUrl("'https://namesis.app/?room=K7P2M'")).toBe("K7P2M");
    expect(
      extractRoomCodeFromUrl("Check https://namesis.app/ or join https://namesis.app/?room=K7P2M!"),
    ).toBe("K7P2M");
    expect(extractRoomCodeFromUrl("https://namesis.app/")).toBeNull();
    expect(
      extractRoomCodeFromUrl("https://namesis.app/?daily=2026-04-01&c=IL&target=120"),
    ).toBeNull();
    expect(extractRoomCodeFromUrl("javascript:alert(1)?room=K7P2M")).toBeNull();
    expect(extractRoomCodeFromUrl("file:///index.html?room=K7P2M")).toBeNull();
    expect(extractRoomCodeFromUrl("data:text/html,?room=K7P2M")).toBeNull();
    expect(extractRoomCodeFromUrl("ftp://namesis.app/?room=K7P2M")).toBeNull();
    expect(extractRoomCodeFromUrl("Check javascript:alert(1)?room=K7P2M")).toBeNull();
    expect(extractRoomCodeFromUrl("?room=<img src=x onerror=alert(1)>")).toBeNull();
    expect(
      extractRoomCodeFromUrl("https://namesis.app/?room=<img src=x onerror=alert(1)>"),
    ).toBeNull();
    expect(extractRoomCodeFromUrl("?room=!!")).toBeNull();
    expect(extractRoomCodeFromUrl("https://namesis.app/?room=!!")).toBeNull();
    expect(extractRoomCodeFromUrl("?room=abc")).toBeNull();
    expect(extractRoomCodeFromUrl("?room=abcdefg")).toBeNull();
    expect(extractRoomCodeFromUrl("?room=ab-12")).toBeNull();

    expect(extractCountryFromUrl("https://namesis.netlify.app/?country=US")).toBe("US");
    expect(extractCountryFromUrl("https://namesis.netlify.app/?country=il#top")).toBe("IL");
    expect(extractCountryFromUrl("?country=us&room=ab12c#hash")).toBe("US");
    expect(extractRoomCodeFromUrl("?country=us&room=ab12c#hash")).toBe("AB12C");
    expect(extractCountryFromUrl("?country=IL")).toBe("IL");
    expect(extractCountryFromUrl("?country=UK")).toBeNull();
    expect(extractCountryFromUrl("?country=")).toBeNull();
    expect(extractCountryFromUrl("?country=<script>alert(1)</script>")).toBeNull();
    expect(extractCountryFromUrl("javascript:alert(1)?country=US")).toBeNull();
    expect(extractCountryFromUrl("file:///index.html?country=US")).toBeNull();
    expect(extractCountryFromUrl("")).toBeNull();

    expect(extractLaunchModeFromUrl("https://namesis.netlify.app/?mode=daily")).toBe("daily");
    expect(extractLaunchModeFromUrl("https://namesis.netlify.app/?mode=solo")).toBe("solo");
    expect(extractLaunchModeFromUrl("https://namesis.netlify.app/?mode=DAILY#top")).toBe("daily");
    expect(extractLaunchModeFromUrl("?mode=SoLo&country=us#hash")).toBe("solo");
    expect(extractLaunchModeFromUrl("?mode=%20daily%20")).toBe("daily");
    expect(extractLaunchModeFromUrl("?mode=party")).toBeNull();
    expect(extractLaunchModeFromUrl("?mode=")).toBeNull();
    expect(extractLaunchModeFromUrl("?mode=<script>alert(1)</script>")).toBeNull();
    expect(extractLaunchModeFromUrl("javascript:alert(1)?mode=solo")).toBeNull();
    expect(extractLaunchModeFromUrl("file:///index.html?mode=daily")).toBeNull();
    expect(extractLaunchModeFromUrl("")).toBeNull();

    expect(detectSafeBaseUrl({ href: "https://namesis.app/play#top" })).toBe(
      "https://namesis.app/play",
    );
    expect(detectSafeBaseUrl({ href: "https://namesis.app/#top" })).toBe("https://namesis.app/");
    expect(detectSafeBaseUrl({ href: "file:///index.html" })).toBeNull();
  });
});

describe("Daily Challenge stateless deep-link URLs", () => {
  it("builds valid IL and US Daily Challenge deep links with optional challenger nickname", () => {
    const withName = buildDailyChallengeUrl("https://namesis.app/?foo=bar#hash", {
      dateKey: "2026-03-15",
      country: "IL",
      targetScore: 4250,
      challengerName: "נועה",
    });
    expect(withName).toBe(
      "https://namesis.app/?daily=2026-03-15&c=IL&target=4250&by=%D7%A0%D7%95%D7%A2%D7%94",
    );

    const withoutName = buildDailyChallengeUrl("https://namesis.app/play/", {
      dateKey: "2026-03-15",
      country: "US",
      targetScore: 0,
    });
    expect(withoutName).toBe("https://namesis.app/play?daily=2026-03-15&c=US&target=0");

    const truncatedName = buildDailyChallengeUrl("https://namesis.app/", {
      dateKey: "2026-03-15",
      country: "US",
      targetScore: 500,
      challengerName: "  Very   Long   Challenger   Nickname  ",
    });
    expect(extractDailyChallengeFromUrl(truncatedName ?? "")).toEqual({
      dateKey: "2026-03-15",
      country: "US",
      targetScore: 500,
      challengerName: "Very Long Challeng",
    });

    // Mismatch-only lang parameter emission and social preview parity
    const ilEnDaily = buildDailyChallengeUrl("https://namesis.netlify.app/", {
      dateKey: "2026-03-15",
      country: "IL",
      targetScore: 420,
      locale: "en",
    });
    expect(ilEnDaily).toBe("https://namesis.netlify.app/?daily=2026-03-15&c=IL&target=420&lang=en");
    expect(extractLocaleFromUrl(ilEnDaily!)).toBe("en");
    expect(
      buildSocialPreviewMetadata(new URL(ilEnDaily!).searchParams, "https://namesis.netlify.app")
        ?.ogLocale,
    ).toBe("en_US");

    const usHeDaily = buildDailyChallengeUrl("https://namesis.netlify.app/", {
      dateKey: "2026-03-15",
      country: "US",
      targetScore: 420,
      locale: "he",
    });
    expect(usHeDaily).toBe("https://namesis.netlify.app/?daily=2026-03-15&c=US&target=420&lang=he");
    expect(extractLocaleFromUrl(usHeDaily!)).toBe("he");
    expect(
      buildSocialPreviewMetadata(new URL(usHeDaily!).searchParams, "https://namesis.netlify.app")
        ?.ogLocale,
    ).toBe("he_IL");

    // Matching pairs and invalid locales omit lang
    expect(
      buildDailyChallengeUrl("https://namesis.netlify.app/", {
        dateKey: "2026-03-15",
        country: "IL",
        targetScore: 420,
        locale: "he",
      }),
    ).toBe("https://namesis.netlify.app/?daily=2026-03-15&c=IL&target=420");
    expect(
      buildDailyChallengeUrl("https://namesis.netlify.app/", {
        dateKey: "2026-03-15",
        country: "US",
        targetScore: 420,
        locale: "en",
      }),
    ).toBe("https://namesis.netlify.app/?daily=2026-03-15&c=US&target=420");
    expect(
      buildDailyChallengeUrl("https://namesis.netlify.app/", {
        dateKey: "2026-03-15",
        country: "IL",
        targetScore: 420,
        locale: "fr",
      }),
    ).toBe("https://namesis.netlify.app/?daily=2026-03-15&c=IL&target=420");
  });

  it("rejects invalid dates, countries, scores, protocols, and unsafe challenger names", () => {
    expect(
      buildDailyChallengeUrl("javascript:alert(1)", {
        dateKey: "2026-03-15",
        country: "IL",
        targetScore: 420,
      }),
    ).toBeNull();
    expect(
      buildDailyChallengeUrl("https://namesis.app", {
        dateKey: "2026-02-30",
        country: "IL",
        targetScore: 420,
      }),
    ).toBeNull();
    expect(
      buildDailyChallengeUrl("https://namesis.app", {
        dateKey: "2026-03-15",
        country: "IL",
        targetScore: -1,
      }),
    ).toBeNull();
    expect(
      buildDailyChallengeUrl("https://namesis.app", {
        dateKey: "2026-03-15",
        country: "IL",
        targetScore: MAX_DAILY_CHALLENGE_TARGET_SCORE + 1,
      }),
    ).toBeNull();
    expect(
      buildDailyChallengeUrl("https://namesis.app", {
        dateKey: "2026-03-15",
        country: "IL",
        targetScore: 12.5,
      }),
    ).toBeNull();

    // Unsafe nickname is omitted when building
    const builtWithUnsafeBy = buildDailyChallengeUrl("https://namesis.app", {
      dateKey: "2026-03-15",
      country: "IL",
      targetScore: 420,
      challengerName: "<script>alert(1)</script>",
    });
    expect(builtWithUnsafeBy).toBe("https://namesis.app/?daily=2026-03-15&c=IL&target=420");
  });

  it("parses valid Daily Challenge query strings and full URLs while rejecting malformed/XSS inputs", () => {
    expect(
      extractDailyChallengeFromUrl("?daily=2026-03-15&c=us&target=4250&by=Noa#section"),
    ).toEqual({
      dateKey: "2026-03-15",
      country: "US",
      targetScore: 4250,
      challengerName: "Noa",
    });

    expect(
      extractDailyChallengeFromUrl(
        "https://namesis.app/?daily=2026-03-15&c=IL&target=440&by=%D7%A0%D7%95%D7%A2%D7%94",
      ),
    ).toEqual({
      dateKey: "2026-03-15",
      country: "IL",
      targetScore: 440,
      challengerName: "נועה",
    });

    expect(extractDailyChallengeFromUrl("?daily=2026-03-15&c=IL&target=0")).toEqual({
      dateKey: "2026-03-15",
      country: "IL",
      targetScore: 0,
    });

    // Invalid protocols, dates, countries, scores, and XSS challenger names
    for (const bad of [
      "",
      "javascript:alert(1)?daily=2026-03-15&c=IL&target=420",
      "file:///index.html?daily=2026-03-15&c=IL&target=420",
      "data:text/html,?daily=2026-03-15&c=IL&target=420",
      "?daily=2026-02-29&c=IL&target=420",
      "?daily=2026-13-01&c=IL&target=420",
      "?daily=2026-03-15&c=DE&target=420",
      "?daily=2026-03-15&target=420",
      "?daily=2026-03-15&c=IL&target=-10",
      "?daily=2026-03-15&c=IL&target=12.5",
      "?daily=2026-03-15&c=IL&target=100001",
      "?daily=2026-03-15&c=IL&target=abc",
      "?daily=2026-03-15&c=IL&target=420&by=%3Cscript%3Ealert(1)%3C/script%3E",
      '?daily=2026-03-15&c=IL&target=420&by="onload=1"',
      "?daily=2026-03-15&c=IL&target=420&by=Noa%00Evil",
    ]) {
      expect(extractDailyChallengeFromUrl(bad)).toBeNull();
    }

    expect(sanitizeChallengerName(undefined)).toBeUndefined();
    expect(sanitizeChallengerName("   ")).toBeUndefined();
    expect(sanitizeChallengerName("<img src=x>")).toBeNull();
    expect(sanitizeChallengerName("נועה")).toBe("נועה");
    expect(sanitizeChallengerName("1234567890123456789012345")).toBe("123456789012345678");
    expect(sanitizeChallengerName("1234567890123456789012345")?.length).toBe(
      MAX_CHALLENGER_NAME_LENGTH,
    );
  });

  it("extractQueryParams parses valid URLs/query strings and rejects empty, malformed, and non-http(s) inputs", () => {
    expect(extractQueryParams("")).toBeNull();
    expect(extractQueryParams("   ")).toBeNull();
    expect(extractQueryParams("javascript:alert(1)?a=1")).toBeNull();
    expect(extractQueryParams("file:///index.html?a=1")).toBeNull();
    expect(extractQueryParams("data:text/html,?a=1")).toBeNull();
    expect(extractQueryParams("http://[invalid")).toBeNull();

    const fromQueryWithHash = extractQueryParams("?a=1&b=two#frag");
    expect(fromQueryWithHash?.get("a")).toBe("1");
    expect(fromQueryWithHash?.get("b")).toBe("two");

    const fromHttpsUrl = extractQueryParams("https://namesis.app/play?a=1&b=two#frag");
    expect(fromHttpsUrl?.get("a")).toBe("1");
    expect(fromHttpsUrl?.get("b")).toBe("two");

    const fromRelativePath = extractQueryParams("/play?a=1&b=two#frag");
    expect(fromRelativePath?.get("a")).toBe("1");
    expect(fromRelativePath?.get("b")).toBe("two");

    const fromBareQuery = extractQueryParams("a=1&b=two#frag");
    expect(fromBareQuery?.get("a")).toBe("1");
    expect(fromBareQuery?.get("b")).toBe("two");
  });

  it("sanitizeUrlLabel validates types, rejects unsafe characters, collapses whitespace, and caps length", () => {
    expect(sanitizeUrlLabel(null, 10)).toBeUndefined();
    expect(sanitizeUrlLabel(undefined, 10)).toBeUndefined();
    expect(sanitizeUrlLabel("", 10)).toBeUndefined();
    expect(sanitizeUrlLabel("     ", 10)).toBeUndefined();
    expect(sanitizeUrlLabel("   \t\n  ", 10)).toBeNull();

    expect(sanitizeUrlLabel(123, 10)).toBeNull();
    expect(sanitizeUrlLabel({}, 10)).toBeNull();
    expect(sanitizeUrlLabel(true, 10)).toBeNull();

    for (const unsafe of [
      "<script>",
      "a>b",
      'a"b',
      "a'b",
      "a`b",
      "a\\b",
      "a\u0000b",
      "a\u001Fb",
      "a\u007Fb",
    ]) {
      expect(sanitizeUrlLabel(unsafe, 20)).toBeNull();
    }

    expect(sanitizeUrlLabel("  Hello   World  ", 20)).toBe("Hello World");
    expect(sanitizeUrlLabel("  Hello   World  ", 5)).toBe("Hello");
    expect(sanitizeRulePresetName("123456789012345678901234567890")).toBe(
      "123456789012345678901234",
    );
    expect(sanitizeRulePresetName("123456789012345678901234567890")?.length).toBe(
      MAX_RULE_PRESET_NAME_LENGTH,
    );
  });
});
