import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import { resetI18nForTests, setLocale } from "@/i18n";
import { createHostTransport } from "@/network/hostTransport";
import { markHowToPlaySeen } from "@/network/storage/preferences";
import {
  getComputedButtonAccessibleName,
  getVisibleButtonText,
  installUiTestLifecycle,
  makePlayer,
} from "../../tests/helpers/uiTestHarness";
import { getActiveAnnouncerElement, mountAnnouncerScope } from "./announcer";
import { mountNamesisApp } from "./app";
import { createRecoveryActionButton, createRecoveryBanner } from "./components/recoveryBanner";
import { syncActionButton, syncToggleButton } from "./dom";
import { createCountdownScreen } from "./screens/countdown";
import { createHomeScreen } from "./screens/home";
import { createInputScreen } from "./screens/input";
import { createLobbyScreen } from "./screens/lobby";

vi.mock("../data/nameInsights", async () => {
  const { createNameInsightsMockModule } = await import("../../tests/helpers/uiTestHarness");
  return createNameInsightsMockModule();
});

vi.mock("@/network/hostTransport", async () => {
  const { createHostTransportMockModule } = await import("../../tests/helpers/uiTestHarness");
  return createHostTransportMockModule();
});

vi.mock("@/network/clientTransport", async () => {
  const { createClientTransportMockModule } = await import("../../tests/helpers/uiTestHarness");
  return createClientTransportMockModule();
});

installUiTestLifecycle();

describe("Accessibility: Skip Link, Semantic h1 Headings & Route-Change Focus", () => {
  let root: HTMLElement;
  let unmount: (() => void) | null = null;

  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    markHowToPlaySeen();
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    vi.useRealTimers();
    unmount?.();
    unmount = null;
    root.remove();
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  it("renders skip-to-main link before top nav targeting unique <main id='main-content' tabindex='-1'>", () => {
    unmount = mountNamesisApp(root);

    const skipLink = root.querySelector<HTMLAnchorElement>("#skip-to-main");
    const topNav = root.querySelector<HTMLElement>('nav[aria-label="סרגל ניווט עליון"]');
    const mainEl = root.querySelector<HTMLElement>("#main-content");

    expect(skipLink).not.toBeNull();
    expect(skipLink?.textContent).toBe("דלג לתוכן הראשי");
    expect(skipLink?.getAttribute("href")).toBe("#main-content");
    expect(skipLink?.className).toContain("sr-only");
    expect(skipLink?.className).toContain("focus:not-sr-only");

    expect(topNav).not.toBeNull();
    expect(mainEl?.tagName).toBe("MAIN");
    expect(mainEl?.getAttribute("tabindex")).toBe("-1");
    expect(root.querySelectorAll("main")).toHaveLength(1);

    // Skip link appears before topNav in DOM order
    expect(skipLink!.compareDocumentPosition(topNav!) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(
      0,
    );

    // Initial mount on Home (non-deep-linked) does not steal focus past the skip link
    expect(document.activeElement).not.toBe(mainEl);

    // Activating the skip link moves focus directly to #main-content
    skipLink!.click();
    expect(document.activeElement).toBe(mainEl);
  });

  it("renders exactly one <h1> on Lobby (party & solo), Countdown, and Input screens with <h2> section headings", () => {
    const partyRoom = createRoomState("A11Y1", { hostPlays: false });
    partyRoom.players["p1"] = makePlayer({ id: "p1", nickname: "אלון" });

    const partyLobby = createLobbyScreen(
      partyRoom,
      "host",
      null,
      "ready",
      "https://namesis.app",
      "מארח",
      {
        onUpdateSettings: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onStartGame: vi.fn(),
        onNotify: vi.fn(),
      },
      { soloMode: false },
    );
    expect(partyLobby.element.tagName).toBe("DIV");
    expect(partyLobby.element.querySelectorAll("h1")).toHaveLength(1);
    expect(partyLobby.element.querySelectorAll("h2").length).toBeGreaterThanOrEqual(2);
    partyLobby.dispose();

    const soloLobby = createLobbyScreen(
      partyRoom,
      "host",
      "host-1",
      "ready",
      "https://namesis.app",
      "שחקן",
      {
        onUpdateSettings: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onStartGame: vi.fn(),
        onNotify: vi.fn(),
      },
      { soloMode: true },
    );
    expect(soloLobby.element.tagName).toBe("DIV");
    expect(soloLobby.element.querySelectorAll("h1")).toHaveLength(1);
    expect(soloLobby.element.querySelectorAll("h2")).toHaveLength(1);
    soloLobby.dispose();

    partyRoom.phase = "countdown";
    const countdown = createCountdownScreen(partyRoom, 3);
    expect(countdown.element.tagName).toBe("DIV");
    expect(countdown.element.querySelectorAll("h1")).toHaveLength(1);
    expect(countdown.element.querySelectorAll("h2")).toHaveLength(0);

    partyRoom.phase = "input";
    const input = createInputScreen(partyRoom, "host", null, {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    expect(input.element.tagName).toBe("DIV");
    expect(input.element.querySelectorAll("h1")).toHaveLength(1);
    expect(input.element.querySelectorAll("h2")).toHaveLength(1);
  });

  it("moves focus to the mounted view <h1> on route transitions and preserves focus on in-place patches and Alt+M shortcut", async () => {
    vi.useFakeTimers();
    unmount = mountNamesisApp(root);

    // 1. Home -> Party Lobby (host spectating: hostPlays = false)
    const createRoomBtn = root.querySelector<HTMLButtonElement>("#btn-create-room")!;
    createRoomBtn.click();

    expect(root.querySelectorAll("main")).toHaveLength(1);
    const lobbyH1 = root.querySelector<HTMLElement>("#main-content h1")!;
    expect(lobbyH1).not.toBeNull();
    expect(lobbyH1.getAttribute("tabindex")).toBe("-1");
    expect(document.activeElement).toBe(lobbyH1);

    // Alt+M mute shortcut works when h1 is focused (and bare M does not)
    const muteAllBtn = root.querySelector<HTMLButtonElement>("#btn-audio-mute-all")!;
    const initialPressed = muteAllBtn.getAttribute("aria-pressed");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "m", code: "KeyM", bubbles: true }));
    expect(muteAllBtn.getAttribute("aria-pressed")).toBe(initialPressed);
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "m", code: "KeyM", altKey: true, bubbles: true }),
    );
    expect(muteAllBtn.getAttribute("aria-pressed")).not.toBe(initialPressed);

    // In-place Lobby patch preserves user's focus on a button
    const add3BotsBtn = root.querySelector<HTMLButtonElement>("#btn-add-3-bots")!;
    add3BotsBtn.focus();
    add3BotsBtn.click();
    expect(document.activeElement).toBe(add3BotsBtn);

    // 2. Lobby -> Countdown
    const startBtn = root.querySelector<HTMLButtonElement>("#btn-start-game")!;
    startBtn.click();

    const countdownH1 = root.querySelector<HTMLElement>("#main-content h1")!;
    expect(countdownH1).not.toBeNull();
    expect(countdownH1.getAttribute("tabindex")).toBe("-1");
    expect(document.activeElement).toBe(countdownH1);

    // 3. Countdown -> Input (spectating host: #inp-guess is absent, focus lands on h1, NOT document.body)
    await vi.advanceTimersByTimeAsync(3500);
    expect(root.querySelector("#inp-guess")).toBeNull();
    const inputH1 = root.querySelector<HTMLElement>("#main-content h1")!;
    expect(inputH1).not.toBeNull();
    expect(inputH1.getAttribute("tabindex")).toBe("-1");
    expect(document.activeElement).toBe(inputH1);
    expect(document.activeElement).not.toBe(document.body);

    // 4. Input -> Results (advance through round timer + finalizing delay without overshooting 15s TV auto-advance)
    for (
      let step = 0;
      step < 350 && root.querySelector("#main-content h1")?.textContent !== "חשיפת הנדירות";
      step += 1
    ) {
      await vi.advanceTimersByTimeAsync(100);
    }
    const resultsH1 = root.querySelector<HTMLElement>("#main-content h1")!;
    expect(resultsH1).not.toBeNull();
    expect(resultsH1.textContent).toBe("חשיפת הנדירות");
    expect(resultsH1.getAttribute("tabindex")).toBe("-1");
    expect(document.activeElement).toBe(resultsH1);

    // 5. Return to Home via Exit confirm modal -> Home h1 receives focus
    const backBtn = root.querySelector<HTMLButtonElement>("#btn-exit-room")!;
    backBtn.click();
    const confirmExitBtn = root.querySelector<HTMLButtonElement>("#btn-confirm-exit")!;
    confirmExitBtn.click();

    const homeH1 = root.querySelector<HTMLElement>("#main-content h1")!;
    expect(homeH1).not.toBeNull();
    expect(homeH1.textContent).toBe("Namesis");
    expect(homeH1.getAttribute("tabindex")).toBe("-1");
    expect(document.activeElement).toBe(homeH1);
  });
});

describe("Accessible Recovery Banner & Action Button Primitives", () => {
  let root: HTMLDivElement;

  beforeEach(() => {
    document.body.innerHTML = "";
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  const readAnnouncerChannel = (politeness: "polite" | "assertive"): string => {
    const announcer = getActiveAnnouncerElement();
    if (!announcer) return "";
    return Array.from(
      announcer.querySelectorAll<HTMLElement>(`[data-namesis-live-region="${politeness}"]`),
    )
      .map((n) => n.textContent ?? "")
      .join("");
  };

  it("enforces .btn-action-danger, min-h-[44px], and announcer routing in recoveryBanner.ts primitives", () => {
    const cleanupAnnouncer = mountAnnouncerScope(root, "root");
    const focusTarget = document.createElement("button");
    focusTarget.textContent = "עוגן";
    root.appendChild(focusTarget);
    focusTarget.focus();

    const dangerBtn = createRecoveryActionButton({
      id: "btn-test-danger",
      label: "התחבר מחדש",
      variant: "danger",
    });
    const neutralBtn = createRecoveryActionButton({
      id: "btn-test-neutral",
      label: "הזן קוד אחר",
      variant: "neutral",
      size: "sm",
    });
    const amberBtn = createRecoveryActionButton({
      id: "btn-test-amber",
      label: "פתח חדר חדש",
      variant: "amber",
      size: "sm",
    });

    for (const btn of [dangerBtn, neutralBtn, amberBtn]) {
      expect(btn.className).toContain("min-h-[44px]");
      expect(btn.className).not.toMatch(/(?:^|\s)(?:hover:)?bg-rose-500(?:\s|$)/);
    }
    expect(dangerBtn.className).toContain("btn-action-danger");

    const banner = createRecoveryBanner({
      id: "test-recovery-banner",
      politeness: "assertive",
      children: [dangerBtn, neutralBtn, amberBtn],
    });
    root.appendChild(banner.element);

    expect(banner.element.hidden).toBe(true);
    expect(banner.element.getAttribute("role")).toBeNull();
    expect(banner.element.getAttribute("aria-live")).toBeNull();
    expect(banner.element.getAttribute("aria-atomic")).toBeNull();

    banner.setVisible(true);
    banner.announce("החיבור לרשת נותק");
    expect(readAnnouncerChannel("assertive")).toBe("החיבור לרשת נותק");
    expect(document.activeElement).toBe(focusTarget);

    banner.setVisible(false);
    banner.setVisible(true);
    banner.announce("החיבור לרשת נותק");
    expect(readAnnouncerChannel("assertive")).toBe("החיבור לרשת נותק");

    cleanupAnnouncer();
  });

  it("renders 44px home join-error recovery pills and routes errors assertively without container role/aria-live", () => {
    const cleanupAnnouncer = mountAnnouncerScope(root, "root");
    const home = createHomeScreen(
      {
        initialRoomCode: "CK6S6",
        initialNickname: "נועה",
        isDeepLinked: false,
        isJoining: false,
        errorMessage: "",
      },
      {
        onSoloQuickPlay: vi.fn(),
        onCreateHostRoom: vi.fn(),
        onJoinRoom: vi.fn(),
        onClearDeepLink: vi.fn(),
      },
    );
    root.appendChild(home.element);

    const joinBtn = root.querySelector<HTMLButtonElement>("#btn-join-room")!;
    joinBtn.focus();

    const banner = root.querySelector<HTMLElement>("#home-error-banner")!;
    expect(banner.getAttribute("role")).toBeNull();
    expect(banner.getAttribute("aria-live")).toBeNull();
    expect(banner.hidden).toBe(true);

    home.updateJoinStatus(false, "לא הצלחנו למצוא את החדר CK6S6.", "form");

    expect(banner.hidden).toBe(false);
    expect(readAnnouncerChannel("assertive")).toBe("לא הצלחנו למצוא את החדר CK6S6.");
    expect(document.activeElement).toBe(joinBtn);

    const retryBtn = root.querySelector<HTMLButtonElement>("#btn-home-retry-join")!;
    const changeCodeBtn = root.querySelector<HTMLButtonElement>("#btn-home-change-code")!;
    const createRoomBtn = root.querySelector<HTMLButtonElement>("#btn-home-create-from-error")!;

    expect(retryBtn.className).toContain("btn-action-danger");
    for (const btn of [retryBtn, changeCodeBtn, createRoomBtn]) {
      expect(btn.className).toContain("min-h-[44px]");
      expect(btn.className).not.toMatch(/(?:^|\s)(?:hover:)?bg-rose-500(?:\s|$)/);
    }

    cleanupAnnouncer();
  });

  it("separates #btn-lobby-reconnect from #peer-status-badge and announces peer status transitions politely", () => {
    const cleanupAnnouncer = mountAnnouncerScope(root, "root");
    const onReconnect = vi.fn();
    const room = createRoomState("LOB99", { hostPlays: false });
    const lobby = createLobbyScreen(
      room,
      "host",
      "host_LOB99",
      "ready",
      "https://namesis.app",
      "דני",
      {
        onUpdateSettings: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onUpdateAvatar: vi.fn(),
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onStartGame: vi.fn(),
        onNotify: vi.fn(),
        onReconnect,
      },
    );
    root.appendChild(lobby.element);

    const badge = root.querySelector<HTMLElement>("#peer-status-badge")!;
    expect(badge.getAttribute("role")).toBeNull();
    expect(badge.getAttribute("aria-live")).toBeNull();
    expect(root.querySelector("#btn-lobby-reconnect")).toBeNull();

    const copyBtn = root.querySelector<HTMLButtonElement>("#btn-copy-invite")!;
    copyBtn.focus();

    lobby.patch(room, "error");
    const reconnectBtn = root.querySelector<HTMLButtonElement>("#btn-lobby-reconnect")!;
    expect(reconnectBtn).not.toBeNull();
    expect(badge.contains(reconnectBtn)).toBe(false);
    expect(reconnectBtn.className).toContain("btn-action-danger");
    expect(reconnectBtn.className).toContain("min-h-[44px]");
    expect(readAnnouncerChannel("polite")).toContain("חיבור רשת לא זמין");
    expect(document.activeElement).toBe(copyBtn);

    reconnectBtn.click();
    expect(onReconnect).toHaveBeenCalledTimes(1);

    lobby.patch(room, "reconnecting");
    expect(root.querySelector("#btn-lobby-reconnect")).toBeNull();
    expect(readAnnouncerChannel("polite")).toContain("מנסה להתחבר מחדש");

    lobby.dispose();
    cleanupAnnouncer();
  });
});

describe("Status overlay landmarks and heading hierarchy (WCAG 2.2 SC 1.3.1)", () => {
  let root: HTMLDivElement;

  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    markHowToPlaySeen();
    root = document.createElement("div");
    document.body.innerHTML = "";
    document.body.appendChild(root);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    document.body.innerHTML = "";
  });

  it("wraps #host-disconnect-banner in a labeled region landmark with <p> title and no <h2> before screen <h1>", () => {
    type HostCallbacksArg = Parameters<typeof createHostTransport>[0];
    let capturedHostCbs: HostCallbacksArg | null = null;
    let activeCode = "";
    vi.mocked(createHostTransport).mockImplementationOnce((callbacks) => {
      capturedHostCbs = callbacks;
      return {
        get status() {
          return "ready" as const;
        },
        get roomCode() {
          return activeCode;
        },
        get relayHostToken() {
          return "tok_landmark_test";
        },
        get relayPlayerSenders() {
          return {};
        },
        get playerReconnectTokens() {
          return {};
        },
        start(code: string) {
          activeCode = code;
          callbacks.onPeerStatusChange("ready", code);
        },
        reconnect: vi.fn(),
        broadcast: vi.fn(),
        kickPeer: vi.fn(),
        dispose: vi.fn(),
      };
    });

    const dispose = mountNamesisApp(root);
    try {
      root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
      expect(capturedHostCbs).not.toBeNull();

      const bannerWrap = root.querySelector<HTMLElement>("#host-status-banner-wrap")!;
      const bannerEl = root.querySelector<HTMLElement>("#host-disconnect-banner")!;
      const titleEl = root.querySelector<HTMLElement>("#host-disconnect-banner-title")!;

      expect(bannerWrap.getAttribute("role")).toBe("region");
      expect(bannerWrap.getAttribute("aria-label")).toBe("סטטוס חיבור המארח");
      expect(bannerWrap.hidden).toBe(true);

      expect(bannerEl.tagName).toBe("DIV");
      expect(bannerEl.getAttribute("role")).toBeNull();
      expect(bannerEl.getAttribute("aria-live")).toBeNull();
      expect(bannerEl.getAttribute("aria-atomic")).toBeNull();
      expect(titleEl.tagName).toBe("P");

      // Show banner on host disconnect and verify heading order has no <h2> before screen <h1>
      capturedHostCbs!.onPeerStatusChange("offline", activeCode);
      expect(bannerWrap.hidden).toBe(false);
      expect(bannerWrap.contains(titleEl)).toBe(true);

      const headings = Array.from(root.querySelectorAll("h1, h2, h3, h4, h5, h6"));
      expect(headings.length).toBeGreaterThan(0);
      expect(headings[0]?.tagName).toBe("H1");
      expect(bannerWrap.querySelector("h1, h2, h3, h4, h5, h6")).toBeNull();
    } finally {
      dispose();
    }
  });

  it("mounts #toast-banner inside labeled #toast-region, unhides before showPopover, re-hides when idle, and stays non-inert in modals", async () => {
    vi.useFakeTimers();

    const writeTextMock = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: writeTextMock },
    });

    const dispose = mountNamesisApp(root);
    try {
      const toastRegion = root.querySelector<HTMLElement>("#toast-region")!;
      const toastBanner = root.querySelector<HTMLElement>("#toast-banner")!;
      const modalRoot = root.querySelector<HTMLElement>("#modal-root")!;

      expect(toastRegion).not.toBeNull();
      expect(toastRegion.getAttribute("role")).toBe("region");
      expect(toastRegion.getAttribute("aria-label")).toBe("התראות מערכת");
      expect(toastRegion.hidden).toBe(true);
      expect(toastRegion.nextElementSibling).toBe(modalRoot);
      expect(toastBanner.parentElement).toBe(toastRegion);
      expect(toastBanner.getAttribute("role")).toBeNull();
      expect(toastBanner.getAttribute("aria-live")).toBeNull();
      expect(toastBanner.getAttribute("aria-atomic")).toBeNull();

      let hiddenDuringShowPopover: boolean | null = null;
      const showPopoverSpy = vi.fn(() => {
        hiddenDuringShowPopover = Boolean(toastRegion.hidden);
      });
      const hidePopoverSpy = vi.fn();
      Object.defineProperty(toastBanner, "showPopover", {
        configurable: true,
        value: showPopoverSpy,
      });
      Object.defineProperty(toastBanner, "hidePopover", {
        configurable: true,
        value: hidePopoverSpy,
      });

      const muteAllBtn = root.querySelector<HTMLButtonElement>("#btn-audio-mute-all")!;
      muteAllBtn.click();
      expect(showPopoverSpy).toHaveBeenCalledTimes(1);
      expect(hiddenDuringShowPopover).toBe(false);
      expect(toastRegion.hidden).toBe(false);

      // Re-triggering during 200ms fade-out cancels hide timer and keeps #toast-region visible
      vi.advanceTimersByTime(3200);
      expect(toastBanner.classList.contains("opacity-0")).toBe(true);
      expect(toastRegion.hidden).toBe(false);
      vi.advanceTimersByTime(100);
      muteAllBtn.click();
      vi.advanceTimersByTime(150);
      expect(toastRegion.hidden).toBe(false);

      // Letting the second toast complete fade-out re-hides #toast-region
      vi.advanceTimersByTime(3050);
      expect(toastBanner.classList.contains("opacity-0")).toBe(true);
      vi.advanceTimersByTime(200);
      expect(toastRegion.hidden).toBe(true);

      // Modals keep #toast-region and #toast-banner non-inert, mount toast in dialog, and restore to #toast-region on close
      root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
      root.querySelector<HTMLButtonElement>("#btn-add-3-bots")!.click();
      root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
      root.querySelector<HTMLButtonElement>("#btn-room-invite")!.click();
      const dialog = root.querySelector<HTMLDialogElement>("#modal-room-invite")!;
      expect(toastRegion.hasAttribute("inert")).toBe(false);
      expect(toastBanner.hasAttribute("inert")).toBe(false);

      dialog.querySelector<HTMLButtonElement>("#btn-modal-copy-code")!.click();
      await Promise.resolve();
      await Promise.resolve();
      expect(toastBanner.parentElement).toBe(dialog);
      expect(toastRegion.hidden).toBe(true);

      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(toastBanner.parentElement).toBe(toastRegion);
      expect(toastRegion.hidden).toBe(false);

      vi.advanceTimersByTime(3400);
      expect(toastRegion.hidden).toBe(true);
    } finally {
      dispose();
    }

    // Fallback path without Popover API toggles #toast-region.hidden cleanly
    const disposeFallback = mountNamesisApp(root);
    try {
      const fallbackRegion = root.querySelector<HTMLElement>("#toast-region")!;
      const fallbackToast = root.querySelector<HTMLElement>("#toast-banner")!;
      expect(typeof fallbackToast.showPopover).not.toBe("function");
      expect(fallbackRegion.hidden).toBe(true);

      root.querySelector<HTMLButtonElement>("#btn-audio-mute-all")!.click();
      expect(fallbackRegion.hidden).toBe(false);
      expect(fallbackToast.classList.contains("opacity-100")).toBe(true);

      vi.advanceTimersByTime(3200);
      expect(fallbackToast.classList.contains("opacity-0")).toBe(true);
      vi.advanceTimersByTime(200);
      expect(fallbackRegion.hidden).toBe(true);
    } finally {
      disposeFallback();
    }
  });
});

describe("Shared toggle & action button helpers and WCAG 2.2 SC 4.1.2 invariant", () => {
  let root: HTMLDivElement;

  const getAccessibleButtonName = (btn: HTMLButtonElement): string =>
    getComputedButtonAccessibleName(btn);

  const getPoliteAnnouncementText = (): string => {
    const announcer = getActiveAnnouncerElement();
    if (!announcer) return "";
    return Array.from(
      announcer.querySelectorAll<HTMLElement>('[data-namesis-live-region="polite"]'),
    )
      .map((slot) => slot.textContent?.trim() ?? "")
      .filter(Boolean)
      .join(" ");
  };

  beforeEach(() => {
    root = document.createElement("div");
    document.body.appendChild(root);
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    resetI18nForTests();
  });

  afterEach(() => {
    root.remove();
    vi.useRealTimers();
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    resetI18nForTests();
  });

  it("syncToggleButton sets aria-pressed and stable labels; syncActionButton always strips aria-pressed", () => {
    const btn = document.createElement("button");
    btn.type = "button";

    syncToggleButton(btn, { pressed: false, ariaLabel: "Mute sounds", title: "Mute sounds" });
    expect(btn.getAttribute("aria-pressed")).toBe("false");
    expect(btn.getAttribute("aria-label")).toBe("Mute sounds");
    expect(btn.getAttribute("title")).toBe("Mute sounds");

    syncToggleButton(btn, { pressed: true, ariaLabel: "Mute sounds" });
    expect(btn.getAttribute("aria-pressed")).toBe("true");
    expect(btn.getAttribute("aria-label")).toBe("Mute sounds");

    syncActionButton(btn, { ariaLabel: "Resume Round", title: null });
    expect(btn.getAttribute("aria-pressed")).toBeNull();
    expect(btn.getAttribute("aria-label")).toBe("Resume Round");
    expect(btn.getAttribute("title")).toBeNull();

    syncActionButton(btn, { ariaLabel: null });
    expect(btn.getAttribute("aria-pressed")).toBeNull();
    expect(btn.getAttribute("aria-label")).toBeNull();

    // Null-safe no-ops
    expect(() => syncToggleButton(null, { pressed: true })).not.toThrow();
    expect(() => syncActionButton(undefined)).not.toThrow();
  });

  it.each([
    {
      locale: "he" as const,
      expectedMuteName: "השתק הכל",
      expectedLockName: "נעילת חדר",
      expectedPauseText: "השהה סיבוב",
      expectedResumeText: "המשך סיבוב",
      expectedPausedSr: "הסיבוב הושהה",
      expectedResumedSr: "הסיבוב חודש",
    },
    {
      locale: "en" as const,
      expectedMuteName: "Mute all",
      expectedLockName: "Lock room",
      expectedPauseText: "Pause Round",
      expectedResumeText: "Resume Round",
      expectedPausedSr: "Round paused",
      expectedResumedSr: "Round resumed",
    },
  ])(
    "enforces toggle-name stability and action-button aria-pressed omission in $locale",
    async ({
      locale,
      expectedMuteName,
      expectedLockName,
      expectedPauseText,
      expectedResumeText,
      expectedPausedSr,
      expectedResumedSr,
    }) => {
      vi.useFakeTimers();
      await setLocale(locale, { includeDeferred: true });

      const dispose = mountNamesisApp(root);
      try {
        // Enter multiplayer host room and start active input round
        root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
        await vi.advanceTimersByTimeAsync(100);
        root.querySelector<HTMLButtonElement>("#btn-toggle-host-plays")!.click();
        root.querySelector<HTMLButtonElement>("#btn-add-3-bots")!.click();
        root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
        await vi.advanceTimersByTimeAsync(3200);

        // 1) #btn-audio-mute-all: true toggle (aria-pressed changes, accessible name stays constant)
        const muteAllBtn = root.querySelector<HTMLButtonElement>("#btn-audio-mute-all")!;
        expect(muteAllBtn.getAttribute("aria-pressed")).toBe("false");
        const muteNameBefore = getAccessibleButtonName(muteAllBtn);
        expect(muteNameBefore).toBe(expectedMuteName);

        muteAllBtn.click();
        expect(muteAllBtn.getAttribute("aria-pressed")).toBe("true");
        expect(getAccessibleButtonName(muteAllBtn)).toBe(muteNameBefore);

        muteAllBtn.click();
        expect(muteAllBtn.getAttribute("aria-pressed")).toBe("false");
        expect(getAccessibleButtonName(muteAllBtn)).toBe(muteNameBefore);

        // 2) #btn-header-room-lock: true toggle (aria-pressed changes, fixed label matches visible text)
        const lockBtn = root.querySelector<HTMLButtonElement>("#btn-header-room-lock")!;
        expect(lockBtn.hidden).toBe(false);
        expect(lockBtn.getAttribute("aria-pressed")).toBe("false");
        const lockNameBefore = getAccessibleButtonName(lockBtn);
        expect(lockNameBefore).toBe(expectedLockName);
        expect(lockNameBefore).toContain(getVisibleButtonText(lockBtn));

        lockBtn.click();
        expect(lockBtn.getAttribute("aria-pressed")).toBe("true");
        expect(getAccessibleButtonName(lockBtn)).toBe(lockNameBefore);
        expect(getVisibleButtonText(lockBtn)).toBe(expectedLockName);

        lockBtn.click();
        expect(lockBtn.getAttribute("aria-pressed")).toBe("false");
        expect(getAccessibleButtonName(lockBtn)).toBe(lockNameBefore);
        expect(getVisibleButtonText(lockBtn)).toBe(expectedLockName);

        // 3) #btn-lang-switcher: dynamic action button (no aria-pressed in any state)
        const langBtn = root.querySelector<HTMLButtonElement>("#btn-lang-switcher")!;
        expect(langBtn.getAttribute("aria-pressed")).toBeNull();
        expect(getAccessibleButtonName(langBtn)).toContain(getVisibleButtonText(langBtn));

        // 4) #btn-toggle-pause: dynamic action button (no aria-pressed, announces via announcePolite)
        const pauseBtn = root.querySelector<HTMLButtonElement>("#btn-toggle-pause")!;
        expect(pauseBtn.getAttribute("aria-pressed")).toBeNull();
        expect(getAccessibleButtonName(pauseBtn)).toBe(expectedPauseText);

        pauseBtn.click();
        expect(pauseBtn.getAttribute("aria-pressed")).toBeNull();
        expect(getAccessibleButtonName(pauseBtn)).toBe(expectedResumeText);
        expect(getPoliteAnnouncementText()).toBe(expectedPausedSr);

        pauseBtn.click();
        expect(pauseBtn.getAttribute("aria-pressed")).toBeNull();
        expect(getAccessibleButtonName(pauseBtn)).toBe(expectedPauseText);
        expect(getPoliteAnnouncementText()).toBe(expectedResumedSr);
      } finally {
        dispose();
      }
    },
  );
});
