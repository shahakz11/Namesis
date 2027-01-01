import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NAMES_DB, NAMES_DB_COUNT } from "@/data/namesDb";
import { getCountryCalibration } from "@/engine/calibration";
import { createNameDatabase } from "@/engine/database";
import { createRoomState } from "@/engine/room";
import { createHostTransport } from "@/network/hostTransport";
import { PLAYER_PROFILE_STORAGE_KEY, SOLO_NICKNAME_STORAGE_KEY } from "@/network/protocol";
import { loadPlayerProfile, savePlayerProfile } from "@/network/storage/profile";
import { savePlayerSession } from "@/network/storage/sessions";
import { buildInviteUrl, isLocalhostUrl, sanitizeBaseUrl } from "@/network/url";
import type { RoomState, RoundResult } from "@/types";
import { installUiTestLifecycle, makePlayer } from "../../tests/helpers/uiTestHarness";
import { mountNamesisApp } from "./app";
import { createReactionOverlay } from "./components/reactions";
import { openHowToPlayModal } from "./modals";
import { createInputScreen } from "./screens/input";
import { createLobbyScreen } from "./screens/lobby";
import { createPodiumScreen } from "./screens/podium";
import { createResultsScreen } from "./screens/results";

vi.mock("../data/nameInsights", async () => {
  const { createNameInsightsMockModule } = await import("../../tests/helpers/uiTestHarness");
  return createNameInsightsMockModule();
});

vi.mock("@/engine/database", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/engine/database")>();
  return {
    ...actual,
    createNameDatabase: vi.fn(actual.createNameDatabase),
    loadDefaultNameDatabase: vi.fn(actual.loadDefaultNameDatabase),
    loadNameDatabaseForCountry: vi.fn(actual.loadNameDatabaseForCountry),
  };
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

describe("UI Security & XSS Helpers", () => {
  it("blocks javascript:/file: URLs and strips hashes from invite links", () => {
    expect(sanitizeBaseUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeBaseUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(sanitizeBaseUrl("file:///Users/test/index.html")).toBeNull();
    expect(sanitizeBaseUrl("https://namesis.app/play#secret?foo=1")).toBe(
      "https://namesis.app/play",
    );

    expect(buildInviteUrl("https://namesis.app/#hash", "K7P2M")).toBe(
      "https://namesis.app/?room=K7P2M",
    );
    expect(isLocalhostUrl("http://localhost:5173/")).toBe(true);
    expect(isLocalhostUrl("http://127.0.0.1:4173/")).toBe(true);
    expect(isLocalhostUrl("https://namesis.app/")).toBe(false);
  });
});

describe("XSS-Safe Rendering, Layout & Screen Safety", () => {
  let root: HTMLElement;

  beforeEach(() => {
    root = document.createElement("div");
    document.body.appendChild(root);
    window.history.replaceState({}, "", "/");
  });

  afterEach(() => {
    root.remove();
    vi.useRealTimers();
    localStorage.clear();
    sessionStorage.clear();
  });

  it("rejects malicious ?room= query param without injecting HTML or fake deep-link", () => {
    window.history.replaceState({}, "", "/?room=%3Cimg%20src=x%20onerror=alert(1)%3E");
    const dispose = mountNamesisApp(root);

    expect(root.querySelector("img")).toBeNull();
    expect(root.querySelector("script")).toBeNull();
    expect(root.textContent).not.toContain("IMGSRC");
    expect(root.textContent).toContain("הצטרפות לחדר קיים");

    const roomInput = root.querySelector<HTMLInputElement>("#inp-room");
    expect(roomInput).not.toBeNull();
    expect(roomInput?.value).toBe("");

    // Exit button MUST be hidden on Home screen (native hidden attr beats Tailwind v4 inline-flex)
    const exitBtn = root.querySelector<HTMLButtonElement>("#btn-exit-room");
    expect(exitBtn?.hidden).toBe(true);

    dispose();
  });

  it("hides #btn-skip-reveal via native hidden attribute after clicking skip", () => {
    const room = createRoomState("SKIP1", { hostPlays: false });
    room.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", score: 100 });
    room.roundResults[1] = [
      {
        playerId: "p1",
        nickname: "יעל",
        submittedName: "עתליה",
        canonicalName: "עתליה",
        count: 885,
        status: "valid",
        rank: 1,
        basePoints: 100,
        rarityBonus: 0,
        points: 100,
        rarityTier: "very_rare",
        rarityPct: 41,
        source: "local_db",
      },
    ];

    const resultsView = createResultsScreen(room, "host", null, new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(resultsView.element);

    const skipBtn = root.querySelector<HTMLButtonElement>("#btn-skip-reveal");
    expect(skipBtn).not.toBeNull();
    expect(skipBtn?.hidden).toBe(false);
    skipBtn!.click();
    expect(skipBtn?.hidden).toBe(true);

    resultsView.dispose();
  });

  it("renders untrusted nicknames and guesses safely via textContent across Lobby, Results & Podium", () => {
    const xssNick = '<img src=x onerror=alert(1)>" onclick="evil()';
    const xssGuess = "<script>window.__pwned=1</script>";

    const room: RoomState = createRoomState("ABCDE", { hostPlays: false });
    room.players["p1"] = makePlayer({
      id: "p1",
      nickname: xssNick,
      score: 115,
      firstPlaceCount: 1,
      validRounds: 1,
      bestRarityCount: 9,
    });
    room.players["p2"] = makePlayer({ id: "p2", nickname: "יעל", score: 70, validRounds: 1 });
    room.rarestOverall = {
      name: xssGuess,
      count: 9,
      playerId: "p1",
      nickname: xssNick,
      round: 1,
    };

    const results: RoundResult[] = [
      {
        playerId: "p1",
        nickname: xssNick,
        submittedName: xssGuess,
        canonicalName: xssGuess,
        count: 9,
        status: "valid",
        rank: 1,
        basePoints: 100,
        rarityBonus: 15,
        points: 115,
        rarityTier: "legendary",
        rarityPct: 81,
        source: "local_db",
      },
      {
        playerId: "p2",
        nickname: "יעל",
        submittedName: "דוד",
        canonicalName: "דוד",
        count: 94200,
        status: "duplicate",
        rank: null,
        basePoints: 0,
        rarityBonus: 0,
        points: 0,
        rarityTier: "mainstream",
        rarityPct: 8,
        source: "local_db",
      },
    ];
    room.roundResults[1] = results;

    // Lobby check
    const lobby = createLobbyScreen(room, "host", null, "ready", "https://namesis.app/", "מארח", {
      onUpdateSettings: vi.fn(),
      onToggleHostPlays: vi.fn(),
      onHostNicknameChange: vi.fn(),
      onAddBot: vi.fn(),
      onKickPlayer: vi.fn(),
      onStartGame: vi.fn(),
      onNotify: vi.fn(),
    });
    root.replaceChildren(lobby.element);
    expect(root.querySelector("script")).toBeNull();
    // Only the QR <img> should exist in lobby, never an injected xss <img>
    expect(root.querySelectorAll("img").length).toBe(1);
    expect(root.textContent).toContain(xssNick);
    // Lobby must NOT contain "סגנון אילוצים", custom constraint dropdown, or removed "אפשרויות מתקדמות"
    expect(root.textContent).not.toContain("סגנון אילוצים");
    expect(root.querySelector("#sel-constraint")).toBeNull();
    expect(root.textContent).not.toContain("אפשרויות מתקדמות");
    expect(root.querySelector("details")).toBeNull();
    expect(root.querySelector("#inp-base-url")).toBeNull();
    expect(root.querySelector("#inp-custom-db")).toBeNull();

    // Results check (also verifies neutral `0` points, NOT `+0`, and rarityBonus breakdown)
    const resultsView = createResultsScreen(room, "host", null, new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(resultsView.element);
    expect(root.querySelector("script")).toBeNull();
    expect(root.querySelector("img")).toBeNull();
    expect(root.textContent).toContain(xssNick);
    expect(root.textContent).toContain(xssGuess);
    expect(root.textContent).toContain("+115");
    expect(root.textContent).toContain("100 + 15 💎");
    expect(root.textContent).not.toContain("+0");
    resultsView.dispose();

    // Podium check (also verifies mobile-first 1st place ordering on 3-player podium!)
    room.players["p3"] = makePlayer({ id: "p3", nickname: "תומר", score: 40, validRounds: 1 });
    const podium = createPodiumScreen(room, "host", null, "https://namesis.app/?room=ABCDE", {
      onPlayAgain: vi.fn(),
      onReturnHome: vi.fn(),
      onNotify: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(podium.element);
    expect(root.querySelector("script")).toBeNull();
    expect(root.querySelector("img")).toBeNull();
    expect(root.textContent).toContain(xssNick);
    expect(root.textContent).toContain(xssGuess);

    const firstSlot = root.querySelector<HTMLElement>('[data-podium-slot="1"]');
    const secondSlot = root.querySelector<HTMLElement>('[data-podium-slot="2"]');
    expect(firstSlot?.className).toContain("order-1");
    expect(firstSlot?.className).toContain("sm:order-2");
    expect(secondSlot?.className).toContain("order-2");
    expect(secondSlot?.className).toContain("sm:order-1");
  });

  it("validates live input spoiler-free across all levels, reserves feedback slot, reflects canSubmit on submit button, keeps unisex deferred, and preserves focus", () => {
    const dbFactoryMock = vi.mocked(createNameDatabase);
    dbFactoryMock.mockClear();

    const onSubmitGuess = vi.fn();
    const room = createRoomState("LIVEC", { hostPlays: true, roundDurationSec: 30 });
    room.phase = "input";
    room.constraint = "starts_alef";
    room.roundRemainingMs = 30000;
    room.players["p1"] = makePlayer({ id: "p1", nickname: "אני", isHost: true });

    const inputView = createInputScreen(room, "host", "p1", {
      onSubmitGuess,
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(inputView.element);

    const inputEl = root.querySelector<HTMLInputElement>("#inp-guess")!;
    const feedbackSlot = root.querySelector<HTMLElement>("#guess-feedback-slot")!;
    const liveFeedbackEl = root.querySelector<HTMLElement>("#live-constraint-feedback")!;
    const submitErrorEl = root.querySelector<HTMLElement>("#submit-error-msg")!;
    const submitBtn = root.querySelector<HTMLButtonElement>("#btn-submit-guess")!;
    const form = submitBtn.closest("form")!;

    expect(feedbackSlot).not.toBeNull();
    expect(feedbackSlot.hidden).toBe(false);
    expect(feedbackSlot.className).toContain("min-h-[2.25rem]");
    expect(feedbackSlot.contains(liveFeedbackEl)).toBe(true);
    expect(feedbackSlot.contains(submitErrorEl)).toBe(true);
    expect(liveFeedbackEl.getAttribute("aria-live")).toBeNull();
    expect(liveFeedbackEl.getAttribute("role")).toBeNull();
    expect(submitErrorEl.getAttribute("role")).toBeNull();
    expect(submitErrorEl.getAttribute("aria-live")).toBeNull();
    expect(liveFeedbackEl.hidden).toBe(true);
    expect(inputEl.getAttribute("aria-describedby")).toBe("live-constraint-feedback");

    // Initial empty state: submit button shows aria-disabled muted styling but remains clickable
    expect(submitBtn.disabled).toBe(false);
    expect(submitBtn.getAttribute("aria-disabled")).toBe("true");
    expect(submitBtn.className).not.toContain("btn-primary-glow");

    // Focus input and verify focus + element identity survive all live feedback transitions
    inputEl.focus();
    expect(document.activeElement).toBe(inputEl);

    // 1a. Empty & whitespace-only input stay silent in the reserved slot
    for (const quietSample of ["", "   "]) {
      inputEl.value = quietSample;
      inputEl.dispatchEvent(new Event("input", { bubbles: true }));
      expect(liveFeedbackEl.hidden).toBe(true);
      expect(liveFeedbackEl.textContent).toBe("");
      expect(feedbackSlot.hidden).toBe(false);
      expect(submitBtn.getAttribute("aria-disabled")).toBe("true");
      expect(submitBtn.className).not.toContain("btn-primary-glow");
      expect(root.querySelector("#inp-guess")).toBe(inputEl);
      expect(document.activeElement).toBe(inputEl);
    }

    // 1b. Single-letter Hebrew input shows neutral minimum-letter hint in slate tone
    inputEl.value = "א";
    inputEl.dispatchEvent(new Event("input", { bubbles: true }));
    expect(liveFeedbackEl.hidden).toBe(false);
    expect(liveFeedbackEl.textContent).toContain("הקלידו לפחות");
    expect(liveFeedbackEl.className).toContain("text-slate-300");
    expect(submitBtn.getAttribute("aria-disabled")).toBe("true");
    expect(submitBtn.className).not.toContain("btn-primary-glow");
    expect(document.activeElement).toBe(inputEl);

    // 1c. Non-Hebrew characters show live error feedback in rose tone without losing focus
    inputEl.value = "David123";
    inputEl.dispatchEvent(new Event("input", { bubbles: true }));
    expect(liveFeedbackEl.hidden).toBe(false);
    expect(liveFeedbackEl.textContent).toContain("אותיות בעברית בלבד");
    expect(liveFeedbackEl.className).toContain("text-rose-300");
    expect(submitBtn.getAttribute("aria-disabled")).toBe("true");
    expect(submitBtn.className).not.toContain("btn-primary-glow");
    expect(document.activeElement).toBe(inputEl);

    // 1d. Deterministic constraint mismatch shows amber warning live, blocks submit, and keeps #inp-guess active
    inputEl.value = "דוד";
    inputEl.dispatchEvent(new Event("input", { bubbles: true }));
    expect(liveFeedbackEl.hidden).toBe(false);
    expect(liveFeedbackEl.textContent).toContain("השם חייב להתחיל באות א");
    expect(liveFeedbackEl.className).toContain("text-amber-300");
    expect(submitBtn.getAttribute("aria-disabled")).toBe("true");
    expect(submitBtn.disabled).toBe(false);
    expect(document.activeElement).toBe(inputEl);

    // Clicking or submitting while blocked still triggers showSubmitError and focuses #inp-guess
    form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    expect(onSubmitGuess).not.toHaveBeenCalled();
    expect(submitErrorEl.hidden).toBe(false);
    expect(submitErrorEl.textContent).toContain("השם חייב להתחיל באות א");
    expect(liveFeedbackEl.hidden).toBe(true);
    expect(liveFeedbackEl.textContent).toBe("");
    expect(feedbackSlot.hidden).toBe(false);
    expect(root.querySelector<HTMLInputElement>("#inp-guess")).toBe(inputEl);
    expect(inputEl.disabled).toBe(false);
    expect(document.activeElement).toBe(inputEl);

    // 2. Valid deterministic input shows emerald positive feedback, enables glow CTA, and submits cleanly
    inputEl.value = "אבגדהוז";
    inputEl.dispatchEvent(new Event("input", { bubbles: true }));
    expect(submitErrorEl.hidden).toBe(true);
    expect(liveFeedbackEl.hidden).toBe(false);
    expect(liveFeedbackEl.textContent).toContain("✓ עומד באילוץ הסיבוב");
    expect(liveFeedbackEl.className).toContain("text-emerald-300");
    expect(submitBtn.getAttribute("aria-disabled")).toBeNull();
    expect(submitBtn.className).toContain("btn-primary-glow");
    expect(document.activeElement).toBe(inputEl);

    form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    expect(onSubmitGuess).toHaveBeenCalledWith("אבגדהוז");
    expect(root.querySelector("#inp-guess")).toBeNull();

    // 3. Unisex constraint shows deferred sky guidance, enables CTA, submits cleanly without touching NAMES_DB
    const onSubmitUnisex = vi.fn();
    const unisexRoom = createRoomState("UNISX", { hostPlays: true, roundDurationSec: 30 });
    unisexRoom.phase = "input";
    unisexRoom.constraint = "unisex";
    unisexRoom.roundRemainingMs = 30000;
    unisexRoom.players["p1"] = makePlayer({ id: "p1", nickname: "אני", isHost: true });

    root.replaceChildren();
    const unisexView = createInputScreen(unisexRoom, "host", "p1", {
      onSubmitGuess: onSubmitUnisex,
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(unisexView.element);

    const unisexInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    const unisexFeedback = root.querySelector<HTMLElement>("#live-constraint-feedback")!;
    const unisexSubmitBtn = root.querySelector<HTMLButtonElement>("#btn-submit-guess")!;
    const unisexForm = unisexSubmitBtn.closest("form")!;

    unisexInput.focus();
    unisexInput.value = "דוד";
    unisexInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(unisexFeedback.hidden).toBe(false);
    expect(unisexFeedback.textContent).toContain("שם יוניסקס — נבדק בסיום הסיבוב");
    expect(unisexFeedback.className).toContain("text-sky-300");
    expect(unisexSubmitBtn.getAttribute("aria-disabled")).toBeNull();
    expect(unisexSubmitBtn.className).toContain("btn-primary-glow");
    expect(document.activeElement).toBe(unisexInput);

    unisexForm.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    expect(onSubmitUnisex).toHaveBeenCalledWith("דוד");

    // 4. Open round ("none") shows emerald valid feedback and finalizing disables both input and submit button
    const openRoom = createRoomState("OPEN1", { hostPlays: true, roundDurationSec: 30 });
    openRoom.phase = "input";
    openRoom.constraint = "none";
    openRoom.roundRemainingMs = 30000;
    openRoom.players["p1"] = makePlayer({ id: "p1", nickname: "אני", isHost: true });

    root.replaceChildren();
    const openView = createInputScreen(openRoom, "host", "p1", {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(openView.element);

    const openInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    const openFeedback = root.querySelector<HTMLElement>("#live-constraint-feedback")!;
    const openSubmitBtn = root.querySelector<HTMLButtonElement>("#btn-submit-guess")!;

    openInput.value = "מתן";
    openInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(openFeedback.hidden).toBe(false);
    expect(openFeedback.textContent).toContain("✓ שם תקין בעברית — אפשר לשלוח");
    expect(openFeedback.className).toContain("text-emerald-300");
    expect(openSubmitBtn.getAttribute("aria-disabled")).toBeNull();
    expect(openSubmitBtn.className).toContain("btn-primary-glow");

    openRoom.phase = "finalizing";
    openView.patchRoom(openRoom);
    expect(openInput.disabled).toBe(true);
    expect(openSubmitBtn.disabled).toBe(true);

    expect(dbFactoryMock).not.toHaveBeenCalled();
  });

  it("hides constraint mode in both Host and Player lobby views and renders dynamic CBS DB count on Home", () => {
    const dbFactoryMock = vi.mocked(createNameDatabase);
    dbFactoryMock.mockClear();

    const dispose = mountNamesisApp(root);
    expect(dbFactoryMock).not.toHaveBeenCalled();
    expect(root.textContent).toContain("מאגר הלמ״ס המלא");
    expect(root.textContent).toContain(NAMES_DB_COUNT.toLocaleString("he-IL"));
    dispose();

    const room = createRoomState("PLAYR", { hostPlays: false });
    const playerLobby = createLobbyScreen(
      room,
      "player",
      "p2",
      "ready",
      "https://namesis.app/",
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
    );
    root.replaceChildren(playerLobby.element);
    expect(root.textContent).not.toContain("סגנון אילוצים");
    expect(root.textContent).not.toContain("אילוצים:");
    expect(root.textContent).not.toContain("אפשרויות מתקדמות");

    const copyCodeBtn = Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent?.trim() === "העתק",
    );
    expect(copyCodeBtn).toBeDefined();
    expect(copyCodeBtn?.getAttribute("aria-label")).toBe("העתק קוד חדר");
    expect(
      copyCodeBtn?.getAttribute("aria-label")?.startsWith(copyCodeBtn.textContent?.trim() ?? ""),
    ).toBe(true);
  });

  it("renders How-to-Play modal with unwrapped <bdi> title, 90vh fallback class, and verified CBS examples", () => {
    const modal = openHowToPlayModal(root);
    const dialog = root.querySelector<HTMLDialogElement>("dialog#modal-how-to-play");
    expect(dialog).not.toBeNull();
    expect(dialog?.classList.contains("namesis-dialog-max-h")).toBe(true);
    expect(dialog?.className).not.toContain("max-h-[90dvh]");

    const heading = dialog?.querySelector<HTMLHeadingElement>("#modal-how-to-play-title");
    expect(heading).not.toBeNull();
    expect(heading?.classList.contains("truncate")).toBe(false);
    expect(heading?.classList.contains("leading-tight")).toBe(true);
    expect(heading?.classList.contains("break-words")).toBe(true);
    expect(heading?.textContent).toBe("איך משחקים ב-Namesis?");

    const bdi = heading?.querySelector("bdi");
    expect(bdi).not.toBeNull();
    expect(bdi?.getAttribute("dir")).toBe("ltr");
    expect(bdi?.textContent).toBe("Namesis");

    // Verified CBS examples from NAMES_DB (מתושלח replaces missing אחיתופל)
    expect(NAMES_DB["דוד"]).toBe(97354);
    expect(NAMES_DB["עתליה"]).toBe(615);
    expect(NAMES_DB["מתושלח"]).toBe(5);
    expect(NAMES_DB["מתושלח"]!).toBeLessThan(getCountryCalibration("IL").ultraRareThreshold);
    expect(NAMES_DB["אחיתופל"]).toBeUndefined();

    expect(dialog?.textContent).toContain("דוד");
    expect(dialog?.textContent).toContain("97,354 אנשים");
    expect(dialog?.textContent).toContain("עתליה");
    expect(dialog?.textContent).toContain("615 אנשים");
    expect(dialog?.textContent).toContain("מתושלח");
    expect(dialog?.textContent).toContain("5 אנשים");
    expect(dialog?.textContent).not.toContain("אחיתופל");

    modal.close();
  });

  it("renders How-to-Play modal with all 4 steps and 3 CBS examples using compact spacing", () => {
    const modal = openHowToPlayModal(root);
    const dialog = root.querySelector<HTMLDialogElement>("dialog#modal-how-to-play")!;
    expect(dialog).not.toBeNull();

    const stepsList = dialog.querySelector<HTMLOListElement>("ol");
    expect(stepsList).not.toBeNull();
    expect(stepsList?.classList.contains("space-y-2")).toBe(true);

    const stepItems = Array.from(stepsList?.querySelectorAll<HTMLLIElement>(":scope > li") ?? []);
    expect(stepItems).toHaveLength(4);
    for (const item of stepItems) {
      expect(item.classList.contains("px-3")).toBe(true);
      expect(item.classList.contains("py-2.5")).toBe(true);
      const desc = item.querySelector("p");
      expect(desc?.classList.contains("leading-snug")).toBe(true);
      expect(desc?.classList.contains("leading-relaxed")).toBe(false);
    }

    const exampleStrip = stepsList?.nextElementSibling as HTMLElement | null;
    expect(exampleStrip).not.toBeNull();
    expect(exampleStrip?.classList.contains("mt-2.5")).toBe(true);

    const exampleGrid = exampleStrip?.querySelector<HTMLElement>(".grid");
    const exampleCards = Array.from(exampleGrid?.children ?? []) as HTMLElement[];
    expect(exampleCards).toHaveLength(3);
    expect(exampleCards.map((c) => c.firstElementChild?.textContent)).toEqual([
      "דוד",
      "עתליה",
      "מתושלח",
    ]);
    for (const card of exampleCards) {
      expect(card.classList.contains("p-2")).toBe(true);
      expect(card.classList.contains("p-2.5")).toBe(false);
    }

    modal.close();
  });

  it("toggles the non-interactive dialog scroll fade only during vertical overflow and cleans up listeners on close", () => {
    const rafQueue: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    const flushRaf = (): void => {
      while (rafQueue.length > 0) {
        rafQueue.shift()?.(16);
      }
    };
    const addWindowListenerSpy = vi.spyOn(window, "addEventListener");
    const removeWindowListenerSpy = vi.spyOn(window, "removeEventListener");

    try {
      const modal = openHowToPlayModal(root);
      flushRaf();
      const dialog = root.querySelector<HTMLDialogElement>("dialog#modal-how-to-play")!;
      const scrollBody = dialog.querySelector<HTMLElement>('[role="region"]')!;
      const scrollWrapper = scrollBody.parentElement as HTMLElement;
      const scrollFade = scrollWrapper.querySelector<HTMLElement>(".namesis-dialog-scroll-fade");

      expect(scrollWrapper).not.toBeNull();
      expect(scrollWrapper.classList.contains("relative")).toBe(true);
      expect(scrollFade).not.toBeNull();
      expect(scrollFade?.getAttribute("aria-hidden")).toBe("true");

      // Default jsdom layout (scrollHeight === 0, clientHeight === 0) keeps fade hidden
      expect(scrollWrapper.dataset.scrollFade).toBe("false");

      // Simulate vertical overflow via configurable layout getters
      const mockScrollHeight = 600;
      let mockClientHeight = 320;
      let mockScrollTop = 0;
      Object.defineProperties(scrollBody, {
        scrollHeight: { configurable: true, get: () => mockScrollHeight },
        clientHeight: { configurable: true, get: () => mockClientHeight },
        scrollTop: {
          configurable: true,
          get: () => mockScrollTop,
          set: (value: number) => {
            mockScrollTop = value;
          },
        },
      });

      // Resize triggers recomputation -> remaining = 280px > 2px -> fade visible
      window.dispatchEvent(new Event("resize"));
      flushRaf();
      expect(scrollWrapper.dataset.scrollFade).toBe("true");

      // Scrolling near bottom (remaining = 3px > 2px) keeps fade visible
      mockScrollTop = 277;
      scrollBody.dispatchEvent(new Event("scroll"));
      flushRaf();
      expect(scrollWrapper.dataset.scrollFade).toBe("true");

      // Scrolling within 2px of bottom (remaining = 2px) hides fade
      mockScrollTop = 278;
      scrollBody.dispatchEvent(new Event("scroll"));
      flushRaf();
      expect(scrollWrapper.dataset.scrollFade).toBe("false");

      // Scrolling back up reveals fade again
      mockScrollTop = 100;
      scrollBody.dispatchEvent(new Event("scroll"));
      flushRaf();
      expect(scrollWrapper.dataset.scrollFade).toBe("true");

      // Viewport resize where content fits (clientHeight >= scrollHeight) hides fade
      mockScrollTop = 0;
      mockClientHeight = 600;
      window.dispatchEvent(new Event("resize"));
      flushRaf();
      expect(scrollWrapper.dataset.scrollFade).toBe("false");

      const resizeAddCall = addWindowListenerSpy.mock.calls.find(([type]) => type === "resize");
      expect(resizeAddCall).toBeDefined();
      const resizeHandler = resizeAddCall?.[1];

      const removeScrollListenerSpy = vi.spyOn(scrollBody, "removeEventListener");
      modal.close();

      expect(removeScrollListenerSpy).toHaveBeenCalledWith("scroll", resizeHandler);
      expect(removeWindowListenerSpy).toHaveBeenCalledWith("resize", resizeHandler);

      // Events dispatched after close must not mutate data-scroll-fade
      mockClientHeight = 200;
      window.dispatchEvent(new Event("resize"));
      scrollBody.dispatchEvent(new Event("scroll"));
      flushRaf();
      expect(scrollWrapper.dataset.scrollFade).toBe("false");
    } finally {
      rafSpy.mockRestore();
      addWindowListenerSpy.mockRestore();
      removeWindowListenerSpy.mockRestore();
    }
  });

  it("applies bottom safe-area clearance classes to #main-content and Home container", () => {
    const dispose = mountNamesisApp(root);
    const screenMount = root.querySelector<HTMLElement>("main#main-content");
    const homeContainer = screenMount?.firstElementChild as HTMLElement | null;

    expect(screenMount).not.toBeNull();
    expect(screenMount?.classList.contains("safe-area-bottom")).toBe(true);

    expect(homeContainer).not.toBeNull();
    expect(homeContainer?.classList.contains("safe-bottom-clearance")).toBe(true);
    expect(homeContainer?.classList.contains("pb-10")).toBe(false);

    dispose();
  });

  it("uses min-h-dvh on #app and applies safe-area shell classes and CSS rules to topNav, skipLink, and reducedStrip", () => {
    const indexHtml = readFileSync(resolve(process.cwd(), "index.html"), "utf8");
    expect(indexHtml).toContain('<div id="app" class="min-h-dvh flex flex-col">');
    expect(indexHtml).not.toMatch(/<div[^>]*id="app"[^>]*min-h-screen/);
    expect(indexHtml).toMatch(/min-height:\s*100vh;[\s\S]*?min-height:\s*100dvh;/);

    const mainCss = readFileSync(resolve(process.cwd(), "src/styles/main.css"), "utf8");
    expect(mainCss).toMatch(/min-height:\s*100vh;[\s\S]*?min-height:\s*100dvh;/);

    const topNavRuleMatch = mainCss.match(/\.safe-area-top-nav\s*\{[\s\S]*?\}/);
    expect(topNavRuleMatch).not.toBeNull();
    expect(topNavRuleMatch![0]).toContain(
      "padding-top: calc(0.75rem + env(safe-area-inset-top, 0px));",
    );
    expect(topNavRuleMatch![0]).toContain(
      "padding-left: calc(0.75rem + env(safe-area-inset-left, 0px));",
    );
    expect(topNavRuleMatch![0]).toContain(
      "padding-right: calc(0.75rem + env(safe-area-inset-right, 0px));",
    );

    const topNavSmRuleMatch = mainCss.match(
      /@media\s*\(min-width:\s*640px\)\s*\{\s*\.safe-area-top-nav\s*\{[\s\S]*?\}\s*\}/,
    );
    expect(topNavSmRuleMatch).not.toBeNull();
    expect(topNavSmRuleMatch![0]).toContain(
      "padding-left: calc(1rem + env(safe-area-inset-left, 0px));",
    );
    expect(topNavSmRuleMatch![0]).toContain(
      "padding-right: calc(1rem + env(safe-area-inset-right, 0px));",
    );

    const skipLinkRuleMatch = mainCss.match(/\.safe-area-skip-link:focus\s*\{[\s\S]*?\}/);
    expect(skipLinkRuleMatch).not.toBeNull();
    expect(skipLinkRuleMatch![0]).toContain("top: calc(0.75rem + env(safe-area-inset-top, 0px));");
    expect(skipLinkRuleMatch![0]).toContain(
      "inset-inline-start: calc(0.75rem + env(safe-area-inset-left, 0px));",
    );

    const skipLinkRtlRuleMatch = mainCss.match(
      /\[dir="rtl"\]\s+\.safe-area-skip-link:focus\s*\{[\s\S]*?\}/,
    );
    expect(skipLinkRtlRuleMatch).not.toBeNull();
    expect(skipLinkRtlRuleMatch![0]).toContain(
      "inset-inline-start: calc(0.75rem + env(safe-area-inset-right, 0px));",
    );

    const bottomOffsetRuleMatch = mainCss.match(/\.safe-area-bottom-offset\s*\{[\s\S]*?\}/);
    expect(bottomOffsetRuleMatch).not.toBeNull();
    expect(bottomOffsetRuleMatch![0]).toContain(
      "bottom: var(--namesis-toast-bottom-offset, calc(env(safe-area-inset-bottom, 0px) + 0.75rem));",
    );
    expect(bottomOffsetRuleMatch![0]).toContain(
      "padding-left: calc(0.75rem + env(safe-area-inset-left, 0px));",
    );
    expect(bottomOffsetRuleMatch![0]).toContain(
      "padding-right: calc(0.75rem + env(safe-area-inset-right, 0px));",
    );

    const dispose = mountNamesisApp(root);
    const topNav = root.querySelector<HTMLElement>("nav");
    const skipLink = root.querySelector<HTMLAnchorElement>("#skip-to-main");

    expect(topNav).not.toBeNull();
    expect(topNav?.classList.contains("safe-area-top-nav")).toBe(true);
    expect(topNav?.classList.contains("px-3")).toBe(false);
    expect(topNav?.classList.contains("sm:px-4")).toBe(false);
    expect(topNav?.classList.contains("px-4")).toBe(false);
    expect(topNav?.classList.contains("pt-3")).toBe(false);

    expect(skipLink).not.toBeNull();
    expect(skipLink?.classList.contains("safe-area-skip-link")).toBe(true);
    expect(skipLink?.classList.contains("focus:top-3")).toBe(false);
    expect(skipLink?.classList.contains("focus:start-3")).toBe(false);

    const overlay = createReactionOverlay();
    const reducedStrip = overlay.element.querySelector<HTMLElement>(".reaction-reduced-strip");
    expect(reducedStrip).not.toBeNull();
    expect(reducedStrip?.classList.contains("safe-area-bottom-offset")).toBe(true);
    expect(reducedStrip?.classList.contains("bottom-3")).toBe(false);
    expect(reducedStrip?.classList.contains("px-3")).toBe(false);

    overlay.dispose();
    dispose();
  });

  it("runs compact Solo Quick Play without multiplayer chrome or hostTransport, persists solo nickname, and completes a round", async () => {
    vi.useFakeTimers();
    const hostTransportMock = vi.mocked(createHostTransport);
    hostTransportMock.mockClear();

    const dispose = mountNamesisApp(root);

    // 1-click Solo Quick Play from Home with empty #inp-nick uses "שחקן" fallback
    const joinNickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    expect(joinNickInput.value).toBe("");

    const exitBtn = root.querySelector<HTMLButtonElement>("#btn-exit-room");
    expect(exitBtn?.hidden).toBe(true);
    const soloBtn = root.querySelector<HTMLButtonElement>("#btn-solo-quick-play");
    expect(soloBtn).not.toBeNull();
    soloBtn!.click();
    expect(exitBtn?.hidden).toBe(false);

    // Zero multiplayer hostTransport / POST /api/room calls in solo mode
    expect(hostTransportMock).not.toHaveBeenCalled();

    // Compact solo setup omits QR, room code, invite buttons, peer badge, localhost warning, and hostPlays toggle
    expect(root.querySelector("#peer-status-badge")).toBeNull();
    expect(root.querySelector("#lobby-qr-img")).toBeNull();
    expect(root.querySelector("#lobby-room-code")).toBeNull();
    expect(root.querySelector("#qr-local-warning")).toBeNull();
    expect(root.querySelector("#btn-copy-invite")).toBeNull();
    expect(root.querySelector("#btn-share-invite")).toBeNull();
    expect(root.querySelector("#btn-toggle-host-plays")).toBeNull();

    // Header room code pill is hidden in solo mode
    const headerRoomPill = root.querySelector<HTMLButtonElement>("#btn-room-invite");
    expect(headerRoomPill?.hidden).toBe(true);
    expect(headerRoomPill?.textContent).toBe("");

    // First-time solo player with empty Home nickname starts with empty #inp-host-nick (placeholder "שחקן")
    const soloNickInput = root.querySelector<HTMLInputElement>("#inp-host-nick");
    expect(soloNickInput).not.toBeNull();
    expect(soloNickInput?.value).toBe("");
    expect(root.textContent).not.toContain("שחקן/ית");

    // Editing inline nickname persists it for future solo matches after 250ms debounce
    soloNickInput!.value = "רוני";
    soloNickInput!.dispatchEvent(new Event("input", { bubbles: true }));
    expect(loadPlayerProfile().nickname).toBeNull();
    vi.advanceTimersByTime(250);
    expect(loadPlayerProfile().nickname).toBe("רוני");

    // Compact bot roster starts with 3 bots; adding and removing bots works
    expect(root.querySelectorAll("#player-list > li").length).toBe(3);
    root.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();
    expect(root.querySelectorAll("#player-list > li").length).toBe(4);
    const firstRemoveBotBtn = root.querySelector<HTMLButtonElement>("#player-list > li button");
    firstRemoveBotBtn!.click();
    expect(root.querySelectorAll("#player-list > li").length).toBe(3);

    // Start CTA is pinned inside the sticky bottom bar and enabled
    const startBar = root.querySelector<HTMLElement>("#lobby-start-bar");
    expect(startBar).not.toBeNull();
    const startBtn = startBar!.querySelector<HTMLButtonElement>("#btn-start-game");
    expect(startBtn).not.toBeNull();
    expect(startBtn?.disabled).toBe(false);
    startBtn!.click();

    expect(root.querySelector("#countdown-number")?.textContent).toBe("3");

    // Advance past 3s countdown into Input phase
    vi.advanceTimersByTime(3200);
    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess");
    expect(guessInput).not.toBeNull();

    // Mute toggle MUST NOT destroy #inp-guess!
    const muteBtn = root.querySelector<HTMLButtonElement>("#btn-mute");
    expect(muteBtn?.className).toContain("min-h-[44px]");
    muteBtn!.click();
    const muteAllBtn = root.querySelector<HTMLButtonElement>("#btn-audio-mute-all")!;
    muteAllBtn.click();
    expect(muteAllBtn.getAttribute("aria-pressed")).toBe("true");
    expect(root.querySelector("#inp-guess")).toBe(guessInput);

    // Type and submit a valid Israeli name
    guessInput!.value = "עתליה";
    guessInput!.dispatchEvent(new Event("input", { bubbles: true }));
    const submitBtn = root.querySelector<HTMLButtonElement>("#btn-submit-guess");
    expect(submitBtn?.disabled).toBe(false);
    submitBtn!
      .closest("form")!
      .dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));

    // Locked confirmation card appears
    expect(root.textContent).toContain("הניחוש נשלח");

    // Advance timers so bots finish and round finalizes to Results with the edited solo nickname
    await vi.advanceTimersByTimeAsync(31_000);
    expect(root.textContent).toContain("חשיפת הנדירות");
    expect(root.textContent).toContain("רוני");

    dispose();

    // Re-mounting and starting Solo Quick Play pre-fills the persisted solo nickname
    const dispose2 = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
    expect(root.querySelector<HTMLInputElement>("#inp-host-nick")?.value).toBe("רוני");

    // Switch-to-party action opens a networked multiplayer host room with QR & invite controls
    const switchBtn = root.querySelector<HTMLButtonElement>("#btn-switch-to-party");
    expect(switchBtn).not.toBeNull();
    switchBtn!.click();
    expect(hostTransportMock).toHaveBeenCalledTimes(1);
    expect(root.querySelector("#peer-status-badge")?.textContent).toContain("חיבור חי");
    expect(root.querySelector("#lobby-room-code")).not.toBeNull();
    expect(root.querySelector("#btn-toggle-host-plays")).not.toBeNull();

    dispose2();
  });

  it("carries Home nickname and avatar into Solo Quick Play, preserves saved nickname on empty input, and syncs across Home, Solo, Join, and legacy storage", async () => {
    vi.useFakeTimers();

    // 1. First-run: typing "נועה" in #inp-nick and picking frog avatar carries both into Solo Lobby
    const dispose = mountNamesisApp(root);
    const homeNickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    homeNickInput.value = "  נועה  ";
    homeNickInput.dispatchEvent(new Event("input", { bubbles: true }));

    // Open Home avatar picker and choose frog emoji
    root.querySelector<HTMLButtonElement>("#btn-home-avatar-toggle")!.click();
    const frogBtn = root.querySelector<HTMLButtonElement>(
      '#home-avatar-picker button[data-avatar-emoji-option="🐸"]',
    )!;
    expect(frogBtn).not.toBeNull();
    frogBtn.click();

    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
    const soloNickInput = root.querySelector<HTMLInputElement>("#inp-host-nick")!;
    expect(soloNickInput.value).toBe("נועה");
    expect(root.querySelector("#solo-avatar-preview")?.textContent).toContain("🐸");
    expect(loadPlayerProfile().nickname).toBe("נועה");
    expect(loadPlayerProfile().avatar?.emoji).toBe("🐸");

    // Verify host player record in Solo receives "נועה" by playing through a round
    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
    vi.advanceTimersByTime(3200);
    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    guessInput.value = "עתליה";
    guessInput.dispatchEvent(new Event("input", { bubbles: true }));
    root
      .querySelector<HTMLButtonElement>("#btn-submit-guess")!
      .closest("form")!
      .dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    await vi.advanceTimersByTimeAsync(31_000);
    expect(root.textContent).toContain("נועה");

    // Return to Home (confirm exit during active Solo results), re-enter Solo Lobby, and edit #inp-host-nick
    root.querySelector<HTMLButtonElement>("#btn-exit-room")!.click();
    root.querySelector<HTMLButtonElement>("#btn-confirm-exit")!.click();
    expect(root.querySelector<HTMLInputElement>("#inp-nick")?.value).toBe("נועה");

    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
    const soloNickInput2 = root.querySelector<HTMLInputElement>("#inp-host-nick")!;
    soloNickInput2.value = "דנה";
    soloNickInput2.dispatchEvent(new Event("input", { bubbles: true }));
    vi.advanceTimersByTime(250);
    expect(loadPlayerProfile().nickname).toBe("דנה");

    // Exit Solo back to Home -> #inp-nick reflects "דנה"
    root.querySelector<HTMLButtonElement>("#btn-exit-room")!.click();
    const homeNickAfterExit = root.querySelector<HTMLInputElement>("#inp-nick")!;
    expect(homeNickAfterExit.value).toBe("דנה");

    // 3. Clearing #inp-nick (or whitespace-only) and clicking Solo Quick Play loads saved nickname without clearing it
    homeNickAfterExit.value = "   ";
    homeNickAfterExit.dispatchEvent(new Event("input", { bubbles: true }));
    expect(loadPlayerProfile().nickname).toBe("דנה");
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
    expect(root.querySelector<HTMLInputElement>("#inp-host-nick")?.value).toBe("דנה");

    dispose();

    // 4. Legacy SOLO_NICKNAME_STORAGE_KEY migration on first visit after upgrade
    localStorage.clear();
    localStorage.setItem(SOLO_NICKNAME_STORAGE_KEY, "יובל");
    expect(localStorage.getItem(PLAYER_PROFILE_STORAGE_KEY)).toBeNull();

    const disposeLegacy = mountNamesisApp(root);
    expect(root.querySelector<HTMLInputElement>("#inp-nick")?.value).toBe("יובל");
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
    expect(root.querySelector<HTMLInputElement>("#inp-host-nick")?.value).toBe("יובל");
    disposeLegacy();

    // 5. Active SavedPlayerSession overrides unified profile on Home, while Join persists nickname
    localStorage.clear();
    savePlayerProfile({ nickname: "רוני" });
    savePlayerSession({
      roomCode: "ABCDE",
      playerId: "p_active_1",
      nickname: "שחקן-פעיל",
      savedAt: Date.now(),
    });
    const disposeWithSession = mountNamesisApp(root);
    expect(root.querySelector<HTMLInputElement>("#inp-nick")?.value).toBe("שחקן-פעיל");
    disposeWithSession();

    // 6. Submitting Join form persists nickname into unified profile for subsequent Solo sessions
    localStorage.clear();
    const disposeJoin = mountNamesisApp(root);
    const joinRoomInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    const joinNick = root.querySelector<HTMLInputElement>("#inp-nick")!;
    joinRoomInput.value = "ROOM1";
    joinNick.value = "מיכל";
    root
      .querySelector<HTMLButtonElement>("#btn-join-room")!
      .closest("form")!
      .dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    expect(loadPlayerProfile().nickname).toBe("מיכל");
    disposeJoin();
  });

  it("emits 0 /api/room requests and 0 hostTransport/PeerJS connections over a 5-minute solo session", async () => {
    vi.useFakeTimers();
    const hostTransportMock = vi.mocked(createHostTransport);
    hostTransportMock.mockClear();
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();

    // Advance through a full 5-minute solo session (300,000 ms)
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);

    expect(hostTransportMock).not.toHaveBeenCalled();
    const roomApiCalls = fetchSpy.mock.calls.filter(([input]) =>
      String(input).includes("/api/room"),
    );
    expect(roomApiCalls).toHaveLength(0);

    dispose();
  });

  it("preserves multiplayer host lobby QR, peer badge, sticky Start bar, and hostPlays toggle without ghosts", () => {
    savePlayerProfile({ nickname: "סולו" });
    const hostTransportMock = vi.mocked(createHostTransport);
    hostTransportMock.mockClear();

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();

    expect(hostTransportMock).toHaveBeenCalledTimes(1);
    expect(root.querySelector("#peer-status-badge")?.textContent).toContain("חיבור חי");
    expect(root.querySelector("#lobby-room-code")).not.toBeNull();
    expect(root.querySelector("#btn-copy-invite")).not.toBeNull();
    expect(root.querySelector("#btn-share-invite")).not.toBeNull();
    expect(root.querySelector("#lobby-start-bar #btn-start-game")).not.toBeNull();

    // Add 3 bots, toggle hostPlays ON then OFF -> no ghost host player
    root.querySelector<HTMLButtonElement>("#btn-add-3-bots")!.click();
    expect(root.querySelectorAll("#player-list > li").length).toBe(3);

    const hostSwitch = root.querySelector<HTMLButtonElement>("#btn-toggle-host-plays");
    expect(hostSwitch?.getAttribute("aria-checked")).toBe("false");
    hostSwitch!.click();
    expect(hostSwitch?.getAttribute("aria-checked")).toBe("true");
    expect(root.querySelectorAll("#player-list > li").length).toBe(4);

    hostSwitch!.click();
    expect(hostSwitch?.getAttribute("aria-checked")).toBe("false");
    expect(root.querySelectorAll("#player-list > li").length).toBe(3);

    dispose();
  });

  it("renders CBS rarity tier badges strictly from res.rarityTier (independent of player rank)", () => {
    const room = createRoomState("TIER1", { hostPlays: false });
    room.players["p1"] = makePlayer({ id: "p1", nickname: "מנצח נפוץ", score: 100 });
    room.players["p2"] = makePlayer({ id: "p2", nickname: "נפסל באילוץ", score: 0 });
    room.roundResults[1] = [
      {
        playerId: "p1",
        nickname: "מנצח נפוץ",
        submittedName: "דוד",
        canonicalName: "דוד",
        count: 94200,
        status: "valid",
        rank: 1,
        basePoints: 100,
        rarityBonus: 0,
        points: 100,
        rarityTier: "mainstream",
        rarityPct: 8,
        source: "local_db",
      },
      {
        playerId: "p2",
        nickname: "נפסל באילוץ",
        submittedName: "אחיתופל",
        canonicalName: "אחיתופל",
        count: 9,
        status: "invalid_constraint",
        rank: null,
        basePoints: 0,
        rarityBonus: 0,
        points: 0,
        rarityTier: "legendary",
        rarityPct: 92,
        source: "local_db",
      },
    ];

    const resultsView = createResultsScreen(room, "host", null, new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(resultsView.element);

    // 1st-place winner with mainstream name MUST show "🥇 מקום 1" AND "נפוץ 😅" (NOT "נדיר")
    const p1Card = root.querySelector<HTMLElement>('[data-result-player-id="p1"]')!;
    expect(p1Card.querySelector('[data-rank-badge="true"]')?.textContent).toBe("🥇 מקום 1");
    const p1TierBadge = p1Card.querySelector<HTMLElement>('[data-rarity-tier="mainstream"]');
    expect(p1TierBadge).not.toBeNull();
    expect(p1TierBadge?.textContent).toBe("נפוץ 😅");
    expect(p1Card.textContent).not.toContain("נדיר");

    // Any CBS name (count > 0), even if invalid_constraint, still displays its CBS rarity tier badge
    const p2Card = root.querySelector<HTMLElement>('[data-result-player-id="p2"]')!;
    expect(p2Card.querySelector('[data-rank-badge="true"]')?.textContent).toBe("לא עמד באילוץ");
    const p2TierBadge = p2Card.querySelector<HTMLElement>('[data-rarity-tier="legendary"]');
    expect(p2TierBadge).not.toBeNull();
    expect(p2TierBadge?.textContent).toBe("אגדי 💎");

    resultsView.dispose();
  });

  it("keeps Round Results rarity badges single-line (whitespace-nowrap shrink-0) while allowing sibling population counts to wrap (min-w-0)", () => {
    const room = createRoomState("WRAP1", { hostPlays: false });
    room.players["p1"] = makePlayer({ id: "p1", nickname: "Player 1", score: 100 });
    room.players["p2"] = makePlayer({ id: "p2", nickname: "Player 2", score: 70 });
    room.players["p3"] = makePlayer({ id: "p3", nickname: "Player 3", score: 50 });
    room.players["p4"] = makePlayer({ id: "p4", nickname: "Player 4", score: 0 });
    room.roundResults[1] = [
      {
        playerId: "p1",
        nickname: "Player 1",
        submittedName: "אחיתופל",
        canonicalName: "אחיתופל",
        count: 12,
        status: "valid",
        rank: 1,
        basePoints: 100,
        rarityBonus: 20,
        points: 120,
        rarityTier: "legendary",
        rarityPct: 95,
        source: "local_db",
      },
      {
        playerId: "p2",
        nickname: "Player 2",
        submittedName: "דוד",
        canonicalName: "דוד",
        count: 1234567,
        status: "valid",
        rank: 2,
        basePoints: 70,
        rarityBonus: 0,
        points: 70,
        rarityTier: "very_rare",
        rarityPct: 80,
        source: "local_db",
      },
      {
        playerId: "p3",
        nickname: "Player 3",
        submittedName: "נועה",
        canonicalName: "נועה",
        count: 50000,
        status: "valid",
        rank: 3,
        basePoints: 50,
        rarityBonus: 0,
        points: 50,
        rarityTier: null,
        rarityPct: 10,
        source: "local_db",
      },
      {
        playerId: "p4",
        nickname: "Player 4",
        submittedName: "",
        canonicalName: "",
        count: 0,
        status: "no_submission",
        rank: null,
        basePoints: 0,
        rarityBonus: 0,
        points: 0,
        rarityTier: null,
        rarityPct: 0,
        source: "none",
      },
    ];

    const resultsView = createResultsScreen(room, "host", null, new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(resultsView.element);

    for (const [playerId, tier] of [
      ["p1", "legendary"],
      ["p2", "very_rare"],
    ] as const) {
      const card = root.querySelector<HTMLElement>(`[data-result-player-id="${playerId}"]`)!;
      const tierBadge = card.querySelector<HTMLElement>(`[data-rarity-tier="${tier}"]`);
      expect(tierBadge).not.toBeNull();
      expect(tierBadge?.classList.contains("whitespace-nowrap")).toBe(true);
      expect(tierBadge?.classList.contains("shrink-0")).toBe(true);

      const countSpan =
        tierBadge?.parentElement?.querySelector<HTMLSpanElement>("span:first-child");
      expect(countSpan).not.toBeNull();
      expect(countSpan).not.toBe(tierBadge);
      expect(countSpan?.classList.contains("min-w-0")).toBe(true);
    }

    // Cards with count > 0 and rarityTier === null omit the badge while keeping min-w-0 on the count span
    const p3Card = root.querySelector<HTMLElement>('[data-result-player-id="p3"]')!;
    const p3RarityRow = p3Card.querySelector<HTMLElement>('[data-cbs-rarity-row="true"]');
    expect(p3RarityRow).not.toBeNull();
    expect(p3RarityRow?.querySelector("[data-rarity-tier]")).toBeNull();
    expect(p3RarityRow?.querySelector("span")?.classList.contains("min-w-0")).toBe(true);

    // Cards with count === 0 still omit the rarity row entirely
    const p4Card = root.querySelector<HTMLElement>('[data-result-player-id="p4"]')!;
    expect(p4Card.querySelector('[data-cbs-rarity-row="true"]')).toBeNull();

    resultsView.dispose();
  });

  it("applies high-contrast emerald fill and border on #btn-share-summary-whatsapp, keeps #btn-share-summary accessible, and preserves .btn-primary-glow on #btn-play-again", () => {
    const room = createRoomState("CNTR1", { hostPlays: false });
    room.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", score: 100 });
    const podium = createPodiumScreen(room, "host", null, "https://namesis.app/?room=CNTR1", {
      onPlayAgain: vi.fn(),
      onReturnHome: vi.fn(),
      onNotify: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(podium.element);

    const whatsappBtn = root.querySelector<HTMLButtonElement>("#btn-share-summary-whatsapp");
    expect(whatsappBtn).not.toBeNull();
    expect(whatsappBtn?.className).toContain("bg-emerald-700");
    expect(whatsappBtn?.className).toContain("hover:bg-emerald-800");
    expect(whatsappBtn?.className).toContain("border-emerald-300/40");
    expect(whatsappBtn?.className).toContain("text-white");
    expect(whatsappBtn?.className).not.toContain("bg-emerald-600");
    expect(whatsappBtn?.className).not.toContain("hover:bg-emerald-500");

    const shareBtn = root.querySelector<HTMLButtonElement>("#btn-share-summary");
    expect(shareBtn).not.toBeNull();
    expect(shareBtn?.className).toContain("min-h-[48px]");

    const playAgainBtn = root.querySelector<HTMLButtonElement>("#btn-play-again");
    expect(playAgainBtn).not.toBeNull();
    expect(playAgainBtn?.className).toContain("btn-primary-glow");
    expect(playAgainBtn?.className).toContain("text-white");
  });

  it("shows waiting banner and demoted secondary exit button for guests on Podium without #btn-play-again", () => {
    const room = createRoomState("PODG1", { hostPlays: true });
    room.phase = "podium";
    room.players["p_host"] = makePlayer({
      id: "p_host",
      nickname: "מארח",
      isHost: true,
      score: 240,
    });
    room.players["p_guest"] = makePlayer({ id: "p_guest", nickname: "נועה", score: 185 });

    const onPlayAgain = vi.fn();
    const onReturnHome = vi.fn();
    const podium = createPodiumScreen(
      room,
      "player",
      "p_guest",
      "https://namesis.app/?room=PODG1",
      {
        onPlayAgain,
        onReturnHome,
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
      },
    );
    root.replaceChildren(podium.element);

    // Guest sees waiting banner with role="status" and rematch notice, no #btn-play-again
    const waitingBanner = root.querySelector<HTMLElement>("#podium-guest-waiting");
    expect(waitingBanner).not.toBeNull();
    expect(waitingBanner?.getAttribute("role")).toBe("status");
    expect(waitingBanner?.className).toContain("glass-card");
    expect(waitingBanner?.textContent).toContain("ממתינים למארח");
    expect(waitingBanner?.textContent).toContain("הישארו בחדר");
    expect(root.querySelector("#btn-play-again")).toBeNull();

    // Share button remains present
    expect(root.querySelector<HTMLButtonElement>("#btn-share-summary")).not.toBeNull();

    // Home/exit button is demoted (not flex-1, smaller secondary styling) and still triggers onReturnHome
    const homeBtn = root.querySelector<HTMLButtonElement>("#btn-podium-home");
    expect(homeBtn).not.toBeNull();
    expect(homeBtn?.className).not.toContain("flex-1");
    expect(homeBtn?.className).toContain("min-h-[44px]");
    homeBtn!.click();
    expect(onReturnHome).toHaveBeenCalledTimes(1);
    expect(onPlayAgain).not.toHaveBeenCalled();
  });

  it("shows #btn-play-again and full host home button on Podium without guest waiting banner for hosts", () => {
    const room = createRoomState("PODH1", { hostPlays: true });
    room.phase = "podium";
    room.players["p_host"] = makePlayer({
      id: "p_host",
      nickname: "מארח",
      isHost: true,
      score: 240,
    });
    room.players["p_guest"] = makePlayer({ id: "p_guest", nickname: "נועה", score: 185 });

    const onPlayAgain = vi.fn();
    const onReturnHome = vi.fn();
    const podium = createPodiumScreen(room, "host", "p_host", "https://namesis.app/?room=PODH1", {
      onPlayAgain,
      onReturnHome,
      onNotify: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(podium.element);

    // Host sees #btn-play-again and NO guest waiting banner
    expect(root.querySelector("#podium-guest-waiting")).toBeNull();
    const playAgainBtn = root.querySelector<HTMLButtonElement>("#btn-play-again");
    expect(playAgainBtn).not.toBeNull();
    expect(playAgainBtn?.textContent).toContain("משחק חדש באותו חדר");
    playAgainBtn!.click();
    expect(onPlayAgain).toHaveBeenCalledTimes(1);

    // Host retains standard side-by-side home button
    const homeBtn = root.querySelector<HTMLButtonElement>("#btn-podium-home");
    expect(homeBtn).not.toBeNull();
    expect(homeBtn?.className).toContain("flex-1");
    expect(homeBtn?.textContent).toContain("חזרה למסך הבית");
    homeBtn!.click();
    expect(onReturnHome).toHaveBeenCalledTimes(1);
  });
});
