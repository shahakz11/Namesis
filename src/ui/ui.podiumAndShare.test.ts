import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_ORIGIN } from "@/config/site";
import { createRoomState } from "@/engine/room";
import { t } from "@/i18n";
import { extractRoomCodeFromUrl } from "@/network/url";
import type { RoomState } from "@/types";
import { installUiTestLifecycle, makePlayer } from "../../tests/helpers/uiTestHarness";
import { mountNamesisApp } from "./app";
import { copyToClipboard, shareOrCopy } from "./dom";
import { openDailySummaryModal } from "./modals";
import { createLobbyScreen } from "./screens/lobby";
import { createPodiumScreen } from "./screens/podium";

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

describe("Podium Second-Card Highlight States", () => {
  const makePodiumCallbacks = () => ({
    onPlayAgain: vi.fn(),
    onReturnHome: vi.fn(),
    onNotify: vi.fn(),
    onPlayCue: vi.fn(),
  });

  const makePodiumRoom = (): RoomState => {
    const room = createRoomState("POD99", { hostPlays: false });
    room.phase = "podium";
    room.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", score: 100, validRounds: 1 });
    room.players["p2"] = makePlayer({ id: "p2", nickname: "תומר", score: 70, validRounds: 1 });
    return room;
  };

  const getSecondHighlightCard = (podiumEl: HTMLElement): HTMLElement => {
    const highlightsSection = podiumEl.querySelector('section[aria-label="שיאי המשחק"]');
    const cards = highlightsSection?.querySelectorAll("article");
    expect(cards?.length).toBe(3);
    return cards![1] as HTMLElement;
  };

  it("renders big blunder (count >= 5000) with most-common header even when duplicate collisions exist", () => {
    const room = makePodiumRoom();
    room.mostCommonOverall = {
      name: "דוד",
      count: 94200,
      playerId: "p2",
      nickname: "תומר",
      round: 2,
    };
    room.totalDuplicateCollisions = 3;

    const podium = createPodiumScreen(
      room,
      "host",
      null,
      "https://namesis.app/?room=POD99",
      makePodiumCallbacks(),
    );
    const secondCard = getSecondHighlightCard(podium.element);

    expect(secondCard.textContent).toContain("השם הכי נפוץ");
    expect(secondCard.textContent).not.toContain("טלפתיה במשחק");
    expect(secondCard.textContent).toContain("דוד");
    expect(secondCard.textContent).toContain("94,200 בישראל • תומר");
  });

  it("renders duplicate telepathy fallback when count < 5000 and collisions > 0", () => {
    const room = makePodiumRoom();
    room.mostCommonOverall = {
      name: "נועה",
      count: 4999,
      playerId: "p1",
      nickname: "יעל",
      round: 1,
    };
    room.totalDuplicateCollisions = 2;

    const podium = createPodiumScreen(
      room,
      "host",
      null,
      "https://namesis.app/?room=POD99",
      makePodiumCallbacks(),
    );
    const secondCard = getSecondHighlightCard(podium.element);

    expect(secondCard.textContent).toContain("טלפתיה במשחק");
    expect(secondCard.textContent).not.toContain("השם הכי נפוץ");
    expect(secondCard.textContent).toContain("2 התנגשויות");
    expect(secondCard.textContent).toContain("בחרתם בדיוק את אותם שמות!");
    expect(secondCard.textContent).not.toContain("נועה");
  });

  it("renders sub-5,000 most-common fallback when totalDuplicateCollisions is zero", () => {
    const room = makePodiumRoom();
    room.mostCommonOverall = {
      name: "עתליה",
      count: 885,
      playerId: "p1",
      nickname: "יעל",
      round: 1,
    };
    room.totalDuplicateCollisions = 0;

    const podium = createPodiumScreen(
      room,
      "host",
      null,
      "https://namesis.app/?room=POD99",
      makePodiumCallbacks(),
    );
    const secondCard = getSecondHighlightCard(podium.element);

    expect(secondCard.textContent).toContain("השם הכי נפוץ");
    expect(secondCard.textContent).not.toContain("טלפתיה במשחק");
    expect(secondCard.textContent).toContain("עתליה");
    expect(secondCard.textContent).toContain("885 בישראל • יעל");
  });

  it("renders empty clean-game state when mostCommonOverall is null and collisions is zero", () => {
    const room = makePodiumRoom();
    room.mostCommonOverall = null;
    room.totalDuplicateCollisions = 0;

    const podium = createPodiumScreen(
      room,
      "host",
      null,
      "https://namesis.app/?room=POD99",
      makePodiumCallbacks(),
    );
    const secondCard = getSecondHighlightCard(podium.element);

    expect(secondCard.textContent).toContain("השם הכי נפוץ");
    expect(secondCard.textContent).not.toContain("טלפתיה במשחק");
    expect(secondCard.textContent).toContain("משחק נקי מפדיחות!");
  });
});

describe("copyToClipboard", () => {
  let originalClipboard: PropertyDescriptor | undefined;

  beforeEach(() => {
    originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  });

  afterEach(() => {
    if (originalClipboard) {
      Object.defineProperty(navigator, "clipboard", originalClipboard);
    } else {
      Reflect.deleteProperty(navigator, "clipboard");
    }
    vi.restoreAllMocks();
  });

  it("writes text via navigator.clipboard.writeText and returns true on success", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const ok = await copyToClipboard("NAMESIS42");
    expect(ok).toBe(true);
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith("NAMESIS42");
  });

  it("returns false when navigator.clipboard is unavailable", async () => {
    Object.defineProperty(navigator, "clipboard", {
      value: undefined,
      configurable: true,
    });

    const ok = await copyToClipboard("NAMESIS42");
    expect(ok).toBe(false);
  });

  it("returns false when navigator.clipboard.writeText rejects", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("NotAllowedError"));
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const ok = await copyToClipboard("NAMESIS42");
    expect(ok).toBe(false);
    expect(writeText).toHaveBeenCalledTimes(1);
  });

  it("returns false without calling writeText when text is empty", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const ok = await copyToClipboard("");
    expect(ok).toBe(false);
    expect(writeText).not.toHaveBeenCalled();
  });
});

describe("Rank-Driven Podium, Scroll Reset & Guarded Native Share", () => {
  let root: HTMLElement;
  let originalShare: PropertyDescriptor | undefined;
  let originalClipboard: PropertyDescriptor | undefined;

  beforeEach(() => {
    root = document.createElement("div");
    document.body.appendChild(root);
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    originalShare = Object.getOwnPropertyDescriptor(navigator, "share");
    originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  });

  afterEach(() => {
    root.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    if (originalShare) {
      Object.defineProperty(navigator, "share", originalShare);
    } else {
      delete (navigator as unknown as Record<string, unknown>).share;
    }
    if (originalClipboard) {
      Object.defineProperty(navigator, "clipboard", originalClipboard);
    } else {
      delete (navigator as unknown as Record<string, unknown>).clipboard;
    }
  });

  it("styles tied rank-1 co-winners equally with podium-first, Crown, gold medal, and rank order", () => {
    const room = createRoomState("TIE01", { hostPlays: true });
    room.phase = "podium";
    room.players["p1"] = makePlayer({
      id: "p1",
      nickname: "נועה",
      score: 420,
      firstPlaceCount: 2,
      validRounds: 5,
      bestRarityCount: 142,
    });
    room.players["p2"] = makePlayer({
      id: "p2",
      nickname: "דניאל",
      score: 420,
      firstPlaceCount: 2,
      validRounds: 5,
      bestRarityCount: 142,
    });
    room.players["p3"] = makePlayer({
      id: "p3",
      nickname: "תומר",
      score: 310,
      firstPlaceCount: 0,
      validRounds: 4,
      bestRarityCount: 500,
    });

    const podium = createPodiumScreen(room, "player", "p1", "https://namesis.app/?room=TIE01", {
      onPlayAgain: vi.fn(),
      onReturnHome: vi.fn(),
      onNotify: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(podium.element);

    const grid = root.querySelector<HTMLElement>("#podium-grid");
    expect(grid?.className).toContain("sm:grid-cols-3");

    const cards = Array.from(root.querySelectorAll<HTMLElement>("#podium-grid > article"));
    expect(cards.length).toBe(3);

    // Both rank-1 co-winners get podium-first, Crown SVG, gold medal, equal height, and rank order
    for (const idx of [0, 1]) {
      const card = cards[idx]!;
      expect(card.dataset.podiumRank).toBe("1");
      expect(card.className).toContain("podium-first");
      expect(card.className).toContain("sm:min-h-[235px]");
      expect(card.className).toContain("sm:-mt-4");
      expect(card.className).not.toContain("podium-second");
      expect(card.className).not.toContain("sm:order-2");
      expect(card.className).not.toContain("sm:order-1");
      expect(card.querySelector("svg")).not.toBeNull();
      expect(card.textContent).toContain("🥇");
      expect(card.textContent).toContain("מקום 1");
    }

    // Third player gets rank 3 bronze styling without Crown
    const thirdCard = cards[2]!;
    expect(thirdCard.dataset.podiumRank).toBe("3");
    expect(thirdCard.className).toContain("podium-third");
    expect(thirdCard.className).toContain("sm:min-h-[175px]");
    expect(thirdCard.querySelector("svg")).toBeNull();
    expect(thirdCard.textContent).toContain("🥉");
    expect(thirdCard.textContent).toContain("מקום 3");
  });

  it("adapts #podium-grid to centered 2-column for 2 players and centered 1-column for 1 player", () => {
    // 2-player tied co-winners
    const twoPlayerRoom = createRoomState("TWO01", { hostPlays: true });
    twoPlayerRoom.phase = "podium";
    twoPlayerRoom.players["p1"] = makePlayer({ id: "p1", nickname: "נועה", score: 200 });
    twoPlayerRoom.players["p2"] = makePlayer({ id: "p2", nickname: "דניאל", score: 200 });

    const twoPodium = createPodiumScreen(
      twoPlayerRoom,
      "host",
      "p1",
      "https://namesis.app/?room=TWO01",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
      },
    );
    root.replaceChildren(twoPodium.element);

    const twoGrid = root.querySelector<HTMLElement>("#podium-grid");
    expect(twoGrid?.className).toContain("sm:grid-cols-2");
    expect(twoGrid?.className).toContain("mx-auto");
    expect(twoGrid?.className).not.toContain("sm:grid-cols-3");

    const twoCards = Array.from(root.querySelectorAll<HTMLElement>("#podium-grid > article"));
    expect(twoCards.length).toBe(2);
    expect(twoCards[0]?.className).toContain("podium-first");
    expect(twoCards[1]?.className).toContain("podium-first");
    expect(twoCards[0]?.className).not.toContain("sm:order-2");
    expect(twoCards[1]?.className).not.toContain("sm:order-1");

    // 1-player solo room
    const onePlayerRoom = createRoomState("ONE01", { hostPlays: true });
    onePlayerRoom.phase = "podium";
    onePlayerRoom.players["p1"] = makePlayer({ id: "p1", nickname: "שחקן", score: 150 });

    const onePodium = createPodiumScreen(
      onePlayerRoom,
      "host",
      "p1",
      "https://namesis.app/?room=ONE01",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
      },
    );
    root.replaceChildren(onePodium.element);

    const oneGrid = root.querySelector<HTMLElement>("#podium-grid");
    expect(oneGrid?.className).toContain("grid-cols-1");
    expect(oneGrid?.className).toContain("mx-auto");
    expect(oneGrid?.className).not.toContain("sm:grid-cols-2");
    expect(oneGrid?.className).not.toContain("sm:grid-cols-3");
    expect(oneGrid?.querySelector("article")?.className).toContain("podium-first");
    expect(oneGrid?.querySelector("article")?.className).not.toContain("sm:order-2");
  });

  it("ignores navigator.share AbortError without overwriting clipboard or firing toast on Podium and Invite panels, while falling back on non-abort errors", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const abortShare = vi.fn(async () => {
      throw new DOMException("Aborted", "AbortError");
    });
    Object.defineProperty(navigator, "share", {
      value: abortShare,
      configurable: true,
    });

    // 1. Podium share AbortError -> no clipboard write, no toast
    const room = createRoomState("SHR01", { hostPlays: true });
    room.phase = "podium";
    room.players["p1"] = makePlayer({ id: "p1", nickname: "נועה", score: 300 });

    const onPodiumNotify = vi.fn();
    const podium = createPodiumScreen(room, "host", "p1", "https://namesis.app/?room=SHR01", {
      onPlayAgain: vi.fn(),
      onReturnHome: vi.fn(),
      onNotify: onPodiumNotify,
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(podium.element);

    const flushAsync = () => new Promise((resolve) => setTimeout(resolve, 0));

    root.querySelector<HTMLButtonElement>("#btn-share-summary")!.click();
    await flushAsync();

    expect(abortShare).toHaveBeenCalledTimes(1);
    expect(writeText).not.toHaveBeenCalled();
    expect(onPodiumNotify).not.toHaveBeenCalled();

    // 2. Invite panel share AbortError -> no clipboard write, no toast
    const onInviteNotify = vi.fn();
    const lobby = createLobbyScreen(room, "host", "p1", "ready", "https://namesis.app/", "נועה", {
      onUpdateSettings: vi.fn(),
      onToggleHostPlays: vi.fn(),
      onHostNicknameChange: vi.fn(),
      onAddBot: vi.fn(),
      onKickPlayer: vi.fn(),
      onStartGame: vi.fn(),
      onNotify: onInviteNotify,
    });
    root.replaceChildren(lobby.element);

    root.querySelector<HTMLButtonElement>("#btn-share-invite")!.click();
    await flushAsync();

    expect(abortShare).toHaveBeenCalledTimes(2);
    expect(writeText).not.toHaveBeenCalled();
    expect(onInviteNotify).not.toHaveBeenCalled();

    // 3. Non-abort error -> falls back to clipboard + toast on both Podium and Invite panel
    const failShare = vi.fn(async () => {
      throw new Error("Share sheet unavailable");
    });
    Object.defineProperty(navigator, "share", {
      value: failShare,
      configurable: true,
    });

    root.querySelector<HTMLButtonElement>("#btn-share-invite")!.click();
    await flushAsync();

    expect(failShare).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(onInviteNotify).toHaveBeenCalledTimes(1);

    root.replaceChildren(podium.element);
    root.querySelector<HTMLButtonElement>("#btn-share-summary")!.click();
    await flushAsync();

    expect(failShare).toHaveBeenCalledTimes(2);
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(onPodiumNotify).toHaveBeenCalledTimes(1);

    lobby.dispose();
  });

  it("shareOrCopy returns 'shared', 'aborted', 'copied', and 'failed' across Web Share and clipboard fallback paths", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    // 1. Native share succeeds -> "shared" without touching clipboard
    const okShare = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "share", {
      value: okShare,
      configurable: true,
    });
    expect(await shareOrCopy({ title: "Namesis", text: "Hello" }, "fallback")).toBe("shared");
    expect(okShare).toHaveBeenCalledTimes(1);
    expect(writeText).not.toHaveBeenCalled();

    // 2. Native share throws AbortError -> "aborted" without touching clipboard
    const abortShare = vi.fn(async () => {
      throw new DOMException("Aborted", "AbortError");
    });
    Object.defineProperty(navigator, "share", {
      value: abortShare,
      configurable: true,
    });
    expect(await shareOrCopy({ title: "Namesis", text: "Hello" }, "fallback")).toBe("aborted");
    expect(writeText).not.toHaveBeenCalled();

    // 3. Native share throws non-abort error -> falls back to clipboard -> "copied"
    const failShare = vi.fn(async () => {
      throw new Error("Share failed");
    });
    Object.defineProperty(navigator, "share", {
      value: failShare,
      configurable: true,
    });
    expect(await shareOrCopy({ title: "Namesis", text: "Hello" }, "fallback-text")).toBe("copied");
    expect(writeText).toHaveBeenCalledWith("fallback-text");

    // 4. Native share unavailable and clipboard fails -> "failed"
    Object.defineProperty(navigator, "share", {
      value: undefined,
      configurable: true,
    });
    writeText.mockRejectedValueOnce(new Error("Clipboard blocked"));
    expect(await shareOrCopy({ title: "Namesis", text: "Hello" }, "fallback-text")).toBe("failed");
  });

  it("openDailySummaryModal share button uses shareOrCopy with silent abort and clipboard fallback notifications", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const onNotify = vi.fn();
    const modal = openDailySummaryModal(root, {
      country: "IL",
      result: {
        dateKey: "2026-04-01",
        puzzleNumber: 42,
        score: 240,
        rank: 1,
        rounds: ["legendary", "very_rare", "rare", "miss", "legendary"],
        completedAt: Date.UTC(2026, 3, 1, 15, 0, 0),
      },
      currentStreak: 3,
      bestStreak: 5,
      shareUrl: "https://namesis.app/",
      onNotify,
    });

    const shareBtn = root.querySelector<HTMLButtonElement>("#btn-daily-modal-share")!;
    const flushAsync = () => new Promise((resolve) => setTimeout(resolve, 0));

    // AbortError -> silent (no clipboard write, no toast)
    Object.defineProperty(navigator, "share", {
      value: vi.fn(async () => {
        throw new DOMException("Aborted", "AbortError");
      }),
      configurable: true,
    });
    shareBtn.click();
    await flushAsync();
    expect(writeText).not.toHaveBeenCalled();
    expect(onNotify).not.toHaveBeenCalled();

    // Non-abort error -> falls back to clipboard and notifies daily copied
    Object.defineProperty(navigator, "share", {
      value: vi.fn(async () => {
        throw new Error("Unavailable");
      }),
      configurable: true,
    });
    shareBtn.click();
    await flushAsync();
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(onNotify).toHaveBeenLastCalledWith(t("podium.copiedDaily"));

    // Clipboard failure -> notifies copyFailed
    writeText.mockRejectedValueOnce(new Error("Denied"));
    shareBtn.click();
    await flushAsync();
    expect(onNotify).toHaveBeenLastCalledWith(t("podium.copyFailed"));

    modal.close();
  });

  it("resets window scroll on syncScreenView transitions while preserving scroll on in-place lobby patches", () => {
    const scrollToSpy = vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);

    const dispose = mountNamesisApp(root);
    // Initial mount to Home resets scroll
    expect(scrollToSpy).toHaveBeenCalledTimes(1);
    expect(scrollToSpy).toHaveBeenLastCalledWith(0, 0);

    // Transition Home -> Solo Lobby resets scroll
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
    expect(scrollToSpy).toHaveBeenCalledTimes(2);
    expect(scrollToSpy).toHaveBeenLastCalledWith(0, 0);

    // In-place lobby patch (adding a bot) must NOT reset scroll
    const addBotBtn = root.querySelector<HTMLButtonElement>("#btn-add-bot");
    expect(addBotBtn).not.toBeNull();
    addBotBtn!.click();
    expect(scrollToSpy).toHaveBeenCalledTimes(2);

    // Transition Lobby -> Countdown resets scroll
    const startBtn = root.querySelector<HTMLButtonElement>("#btn-start-game");
    expect(startBtn).not.toBeNull();
    startBtn!.click();
    expect(scrollToSpy).toHaveBeenCalledTimes(3);
    expect(scrollToSpy).toHaveBeenLastCalledWith(0, 0);

    dispose();
  });
});

describe("Podium clean base URL sharing", () => {
  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  it("sanitizes ?room= and #hash from shareUrl in createPodiumScreen for both party and solo modes while preserving subpaths and fallback", async () => {
    const root = document.createElement("div");
    const origShare = navigator.share;
    const sharedTexts: string[] = [];
    Object.defineProperty(navigator, "share", {
      value: vi.fn(async (data: { text?: string }) => {
        sharedTexts.push(data.text ?? "");
      }),
      configurable: true,
      writable: true,
    });

    try {
      const room = createRoomState("SHR99", { hostPlays: true });
      room.phase = "podium";
      room.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", isHost: true, score: 340 });

      const flushAsync = () => new Promise((resolve) => setTimeout(resolve, 0));

      // 1. Party podium with subpath + ?room= + #hash
      const partyPodium = createPodiumScreen(
        room,
        "host",
        "p1",
        "https://example.com/namesis/?room=SHR99#podium",
        {
          onPlayAgain: vi.fn(),
          onReturnHome: vi.fn(),
          onNotify: vi.fn(),
          onPlayCue: vi.fn(),
        },
      );
      root.replaceChildren(partyPodium.element);
      root.querySelector<HTMLButtonElement>("#btn-share-summary")!.click();
      await flushAsync();

      expect(sharedTexts[0]).toContain("🏆 Namesis — סיכום משחק!");
      expect(sharedTexts[0]).not.toContain("?room=");
      expect(sharedTexts[0]!.trim().split("\n").pop()).toBe("https://example.com/namesis");

      // 2. Solo podium with ?room=
      const soloPodium = createPodiumScreen(
        room,
        "host",
        "p1",
        "https://namesis.app/?room=SHR99",
        {
          onPlayAgain: vi.fn(),
          onReturnHome: vi.fn(),
          onNotify: vi.fn(),
          onPlayCue: vi.fn(),
        },
        { soloMode: true },
      );
      root.replaceChildren(soloPodium.element);
      root.querySelector<HTMLButtonElement>("#btn-share-summary")!.click();
      await flushAsync();

      expect(sharedTexts[1]).toContain("🏆 Namesis — אתגר סולו!");
      expect(sharedTexts[1]).not.toContain("?room=");
      expect(sharedTexts[1]!.trim().split("\n").pop()).toBe("https://namesis.app/");

      // 3. Invalid / non-http(s) shareUrl falls back cleanly
      const fallbackPodium = createPodiumScreen(room, "host", "p1", "file:///index.html", {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
      });
      root.replaceChildren(fallbackPodium.element);
      root.querySelector<HTMLButtonElement>("#btn-share-summary")!.click();
      await flushAsync();

      expect(sharedTexts[2]).not.toContain("file://");
      expect(sharedTexts[2]).not.toContain("?room=");
      expect(sharedTexts[2]!.trim().split("\n").pop()).toBe(`${CANONICAL_ORIGIN}/`);
    } finally {
      Object.defineProperty(navigator, "share", {
        value: origShare,
        configurable: true,
        writable: true,
      });
    }
  });

  it("preserves ?room= on lobby invites while sharing clean base URL from party podium in mountNamesisApp", async () => {
    vi.useFakeTimers();
    const root = document.createElement("div");
    document.body.appendChild(root);
    const origShare = navigator.share;
    const shareSpy = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "share", {
      value: shareSpy,
      configurable: true,
      writable: true,
    });

    const dispose = mountNamesisApp(root);
    try {
      // Create a party room
      root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
      expect(root.querySelector("#btn-share-invite")).not.toBeNull();

      // Active lobby invite must still contain ?room=<CODE>
      root.querySelector<HTMLButtonElement>("#btn-share-invite")!.click();
      await vi.advanceTimersByTimeAsync(10);
      expect(shareSpy).toHaveBeenCalledTimes(1);
      const lobbyShare = (shareSpy.mock.calls[0] as unknown[] | undefined)?.[0] as
        | { url?: string; text?: string }
        | undefined;
      expect(lobbyShare?.url).toBeTruthy();
      expect(lobbyShare?.url).toContain("?room=");
      expect(extractRoomCodeFromUrl(lobbyShare?.url ?? "")).not.toBeNull();

      // Configure 3 rounds (20s timer) with bots and play through to Party Podium
      root.querySelector<HTMLButtonElement>("#btn-add-3-bots")!.click();
      root.querySelector<HTMLInputElement>('input[name="lobby-rounds"][value="3"]')!.click();
      root.querySelector<HTMLInputElement>('input[name="lobby-timer"][value="20"]')!.click();
      root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();

      await vi.advanceTimersByTimeAsync(3_500);
      for (let round = 1; round <= 3; round += 1) {
        await vi.advanceTimersByTimeAsync(21_000);
        root.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
        root.querySelector<HTMLButtonElement>("#btn-next-round")!.click();
        if (round < 3) {
          await vi.advanceTimersByTimeAsync(3_500);
        }
      }

      expect(root.querySelector("#podium-grid")).not.toBeNull();

      // Party podium share must omit ?room= and share clean base URL
      root.querySelector<HTMLButtonElement>("#btn-share-summary")!.click();
      await vi.advanceTimersByTimeAsync(10);
      expect(shareSpy).toHaveBeenCalledTimes(2);
      const podiumShare = (shareSpy.mock.calls[1] as unknown[] | undefined)?.[0] as
        | { title?: string; text?: string }
        | undefined;
      expect(podiumShare?.text).toContain("🏆 Namesis — סיכום משחק!");
      expect(podiumShare?.text).not.toContain("?room=");
      const lastLine = (podiumShare?.text ?? "").trim().split("\n").pop() ?? "";
      expect(lastLine).toMatch(/^https?:\/\//);
      expect(extractRoomCodeFromUrl(lastLine)).toBeNull();
    } finally {
      dispose();
      root.remove();
      Object.defineProperty(navigator, "share", {
        value: origShare,
        configurable: true,
        writable: true,
      });
    }
  });
});
