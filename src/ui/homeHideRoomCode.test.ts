// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import { resetI18nForTests, setLocale, t } from "@/i18n";
import {
  loadHideRoomCodePreference,
  saveHideRoomCodePreference,
} from "@/network/storage/preferences";
import { savePlayerSession } from "@/network/storage/sessions";
import { HOST_SESSION_STORAGE_KEY, STREAMER_MODE_STORAGE_KEY } from "@/network/storageKeys";
import { mountNamesisApp } from "./app";
import { createHomeJoinCard } from "./screens/home/joinCard";
import { createHomeResumeBanners } from "./screens/home/resumeBanners";

describe("loadHideRoomCodePreference / saveHideRoomCodePreference", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    window.localStorage.clear();
    vi.restoreAllMocks();
  });

  it("defaults to false when unset and parses stored truthy/falsy values", () => {
    expect(loadHideRoomCodePreference()).toBe(false);

    window.localStorage.setItem(STREAMER_MODE_STORAGE_KEY, "true");
    expect(loadHideRoomCodePreference()).toBe(true);

    window.localStorage.setItem(STREAMER_MODE_STORAGE_KEY, "1");
    expect(loadHideRoomCodePreference()).toBe(true);

    window.localStorage.setItem(STREAMER_MODE_STORAGE_KEY, "false");
    expect(loadHideRoomCodePreference()).toBe(false);

    window.localStorage.setItem(STREAMER_MODE_STORAGE_KEY, "invalid");
    expect(loadHideRoomCodePreference()).toBe(false);
  });

  it("persists boolean preferences to STREAMER_MODE_STORAGE_KEY", () => {
    expect(saveHideRoomCodePreference(true)).toBe(true);
    expect(window.localStorage.getItem(STREAMER_MODE_STORAGE_KEY)).toBe("true");
    expect(loadHideRoomCodePreference()).toBe(true);

    expect(saveHideRoomCodePreference(false)).toBe(true);
    expect(window.localStorage.getItem(STREAMER_MODE_STORAGE_KEY)).toBe("false");
    expect(loadHideRoomCodePreference()).toBe(false);
  });

  it("guards against blocked localStorage in private browsing", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("SecurityError");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });

    expect(loadHideRoomCodePreference()).toBe(false);
    expect(saveHideRoomCodePreference(true)).toBe(false);
  });
});

describe("Home resume banners room-code masking", () => {
  beforeEach(async () => {
    resetI18nForTests();
    await setLocale("en", { persist: false });
  });

  afterEach(() => {
    document.body.replaceChildren();
    resetI18nForTests();
    vi.restoreAllMocks();
  });

  it("masks host and player resume banners with ••••, Hidden badge, and accessible label in EN and HE while preserving Resume actions", async () => {
    for (const locale of ["en", "he"] as const) {
      await setLocale(locale, { persist: false });
      const onResumeHostSession = vi.fn();
      const onResumeSession = vi.fn();

      const view = createHomeResumeBanners({
        deepLinked: false,
        hideRoomCode: true,
        resumeHostSession: {
          roomCode: "H4M8P",
          phase: "lobby",
          round: 1,
          roundsCount: 5,
          playerCount: 3,
        },
        resumeSession: {
          roomCode: "K7X9M",
          nickname: "Alice",
        },
        getFocusFallbacks: () => [],
        getPresetFocusFallbacks: () => [],
        onJoinRoom: vi.fn(),
        onResumeHostSession,
        onResumeSession,
      });

      const hostBanner = view.resumeHostBanner!;
      const playerBanner = view.resumeBanner!;
      expect(hostBanner).not.toBeNull();
      expect(playerBanner).not.toBeNull();

      // Raw codes must never appear in banner DOM text or attributes
      expect(hostBanner.textContent).not.toContain("H4M8P");
      expect(hostBanner.innerHTML).not.toContain("H4M8P");
      expect(playerBanner.textContent).not.toContain("K7X9M");
      expect(playerBanner.innerHTML).not.toContain("K7X9M");

      for (const banner of [hostBanner, playerBanner]) {
        const maskedBdi = banner.querySelector<HTMLElement>('bdi[data-masked="true"]');
        expect(maskedBdi).not.toBeNull();
        expect(maskedBdi?.hasAttribute("aria-label")).toBe(false);
        expect(maskedBdi?.querySelector('[aria-hidden="true"]')?.textContent).toBe("••••");
        expect(maskedBdi?.querySelector(".sr-only")?.textContent).toBe(t("home.roomCodeHiddenSr"));

        const hiddenBadge = banner.querySelector<HTMLElement>(
          '[data-room-code-hidden-badge="true"]',
        );
        expect(hiddenBadge?.textContent).toBe(t("home.roomCodeHiddenBadge"));
      }

      // Clicking Resume still invokes callbacks with real room codes
      hostBanner.querySelector<HTMLButtonElement>("#btn-resume-host-session")?.click();
      expect(onResumeHostSession).toHaveBeenCalledTimes(1);

      playerBanner.querySelector<HTMLButtonElement>("#btn-resume-session")?.click();
      expect(onResumeSession).toHaveBeenCalledWith("K7X9M", "Alice");
    }
  });

  it("renders raw room codes without Hidden badges when hideRoomCode is false", () => {
    const view = createHomeResumeBanners({
      deepLinked: false,
      hideRoomCode: false,
      resumeHostSession: {
        roomCode: "H4M8P",
        phase: "lobby",
        round: 1,
        roundsCount: 5,
        playerCount: 2,
      },
      resumeSession: {
        roomCode: "K7X9M",
        nickname: "Alice",
      },
      getFocusFallbacks: () => [],
      getPresetFocusFallbacks: () => [],
      onJoinRoom: vi.fn(),
    });

    expect(view.resumeHostBanner?.textContent).toContain("H4M8P");
    expect(view.resumeHostBanner?.querySelector('[data-room-code-hidden-badge="true"]')).toBeNull();
    expect(view.resumeBanner?.textContent).toContain("K7X9M");
    expect(view.resumeBanner?.querySelector('[data-room-code-hidden-badge="true"]')).toBeNull();
  });
});

describe("Home Join Room card masking and reveal toggle", () => {
  beforeEach(async () => {
    resetI18nForTests();
    await setLocale("en", { persist: false });
  });

  afterEach(() => {
    document.body.replaceChildren();
    resetI18nForTests();
    vi.restoreAllMocks();
  });

  it("masks #inp-room as password with an accessible reveal eye toggle, preserving sanitization, maxlength, and submission", async () => {
    const onJoinRoom = vi.fn();
    const card = createHomeJoinCard({
      initialRoomCode: "K7X9M",
      initialNickname: "Alice",
      initialDeepLinked: false,
      hideRoomCode: true,
      initialIsJoining: false,
      initialIsOffline: false,
      getFocusFallbacks: () => [],
      onJoinRoom,
      onCreateHostRoom: vi.fn(),
      onClearDeepLink: vi.fn(),
    });
    document.body.appendChild(card.element);

    const roomInput = card.roomInput;
    const revealBtn = card.element.querySelector<HTMLButtonElement>("#btn-home-room-reveal")!;

    expect(roomInput.type).toBe("password");
    expect(roomInput.dataset.masked).toBe("true");
    expect(roomInput.value).toBe("K7X9M");
    expect(roomInput.getAttribute("maxlength")).toBe("6");
    expect(roomInput.classList.contains("namesis-input")).toBe(true);

    expect(revealBtn).not.toBeNull();
    expect(revealBtn.type).toBe("button");
    expect(revealBtn.getAttribute("aria-controls")).toBe("inp-room");
    expect(revealBtn.getAttribute("aria-pressed")).toBe("false");
    expect(revealBtn.getAttribute("aria-label")).toBe(t("home.revealRoomCode"));
    expect(revealBtn.className).toContain("min-h-[48px]");
    expect(revealBtn.className).toContain("min-w-[48px]");

    // Toggle reveal -> visible text
    revealBtn.click();
    expect(roomInput.type).toBe("text");
    expect(roomInput.dataset.masked).toBeUndefined();
    expect(revealBtn.getAttribute("aria-pressed")).toBe("true");
    expect(revealBtn.getAttribute("aria-label")).toBe(t("home.hideRoomCode"));

    // Toggle hide -> back to masked password
    revealBtn.click();
    expect(roomInput.type).toBe("password");
    expect(roomInput.dataset.masked).toBe("true");
    expect(revealBtn.getAttribute("aria-pressed")).toBe("false");
    expect(revealBtn.getAttribute("aria-label")).toBe(t("home.revealRoomCode"));

    // Uppercase sanitization still works while masked
    roomInput.value = "ab-12c";
    roomInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(roomInput.value).toBe("AB12C");

    // Submitting form while masked sends the real sanitized room code
    const form = card.element.querySelector<HTMLFormElement>("form")!;
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(onJoinRoom).toHaveBeenCalledWith("AB12C", "Alice", expect.any(Object));

    card.dispose();
  });

  it("masks the deep-link heading with •••• when hideRoomCode is true and submits the real room code", () => {
    const onJoinRoom = vi.fn();
    const card = createHomeJoinCard({
      initialRoomCode: "K7X9M",
      initialNickname: "Alice",
      initialDeepLinked: true,
      hideRoomCode: true,
      initialIsJoining: false,
      initialIsOffline: false,
      getFocusFallbacks: () => [],
      onJoinRoom,
      onCreateHostRoom: vi.fn(),
      onClearDeepLink: vi.fn(),
    });
    document.body.appendChild(card.element);

    const heading = card.element.querySelector<HTMLHeadingElement>("h2")!;
    expect(heading.textContent).not.toContain("K7X9M");
    expect(heading.querySelector('[aria-hidden="true"]')?.textContent).toBe("••••");
    expect(heading.querySelector(".sr-only")?.textContent).toBe(t("home.roomCodeHiddenSr"));

    const form = card.element.querySelector<HTMLFormElement>("form")!;
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(onJoinRoom).toHaveBeenCalledWith("K7X9M", "Alice", expect.any(Object));

    card.dispose();
  });

  it("preserves plaintext heading and text input without reveal toggle when hideRoomCode is false", () => {
    const card = createHomeJoinCard({
      initialRoomCode: "K7X9M",
      initialNickname: "Alice",
      initialDeepLinked: true,
      hideRoomCode: false,
      initialIsJoining: false,
      initialIsOffline: false,
      getFocusFallbacks: () => [],
      onJoinRoom: vi.fn(),
      onCreateHostRoom: vi.fn(),
      onClearDeepLink: vi.fn(),
    });

    const heading = card.element.querySelector<HTMLHeadingElement>("h2")!;
    expect(heading.textContent).toContain("K7X9M");
    expect(card.roomInput.type).toBe("text");
    expect(card.element.querySelector("#btn-home-room-reveal")).toBeNull();

    card.dispose();
  });
});

describe("mountNamesisApp Home Streamer Mode integration", () => {
  let root: HTMLDivElement;

  beforeEach(async () => {
    window.history.replaceState({}, "", "/");
    window.localStorage.clear();
    window.sessionStorage.clear();
    resetI18nForTests();
    await setLocale("en", { persist: false });
    root = document.createElement("div");
    document.body.replaceChildren(root);
  });

  afterEach(() => {
    document.body.replaceChildren();
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    resetI18nForTests();
    vi.restoreAllMocks();
  });

  it("masks Home resume banners and pre-filled #inp-room when STREAMER_MODE_STORAGE_KEY is true", () => {
    saveHideRoomCodePreference(true);
    savePlayerSession({
      playerId: "p-1234",
      roomCode: "K7X9M",
      nickname: "Alice",
      savedAt: Date.now(),
    });
    window.localStorage.setItem(
      HOST_SESSION_STORAGE_KEY,
      JSON.stringify({
        roomCode: "H4M8P",
        relayHostToken: "host-tok-1234",
        hostNickname: "Host",
        localPlayerId: null,
        isSolo: false,
        room: createRoomState("H4M8P"),
        savedAt: Date.now(),
      }),
    );

    const cleanup = mountNamesisApp(root, { locale: "en" });
    try {
      const hostBanner = root.querySelector<HTMLElement>("#resume-host-session-banner");
      const playerBanner = root.querySelector<HTMLElement>("#resume-session-banner");
      const roomInput = root.querySelector<HTMLInputElement>("#inp-room");
      const revealBtn = root.querySelector<HTMLButtonElement>("#btn-home-room-reveal");

      expect(hostBanner?.textContent).not.toContain("H4M8P");
      expect(playerBanner?.textContent).not.toContain("K7X9M");
      expect(roomInput?.type).toBe("password");
      expect(roomInput?.value).toBe("K7X9M");
      expect(revealBtn?.getAttribute("aria-pressed")).toBe("false");
    } finally {
      cleanup();
    }
  });

  it("masks deep-link heading without mutating ?room= URL parameter on Home boot", () => {
    saveHideRoomCodePreference(true);
    window.history.replaceState({}, "", "/?room=K7X9M");

    const cleanup = mountNamesisApp(root, { locale: "en" });
    try {
      const heading = root.querySelector<HTMLHeadingElement>("h2");
      expect(heading?.textContent).not.toContain("K7X9M");
      expect(heading?.querySelector('[aria-hidden="true"]')?.textContent).toBe("••••");
      expect(window.location.search).toBe("?room=K7X9M");
    } finally {
      cleanup();
    }
  });
});
