import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetI18nForTests, setLocale } from "@/i18n";
import type { RoomState } from "@/types";
import {
  MOCK_INSIGHTS,
  MockBroadcastChannel,
  makeResultsRoom,
} from "../../tests/helpers/resultsAutoAdvanceTestHarness";
import { getActiveAnnouncerElement, mountAnnouncerScope } from "./announcer";
import { mountNamesisApp } from "./app";
import { nameInsightsDataLoader } from "./loaders/engineLoaders";
import { createResultsScreen } from "./screens/results";

describe("Results auto-advance settings, validation, UI controls, smart pause, and synced timer", () => {
  let root: HTMLDivElement;

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    MockBroadcastChannel.reset();
    vi.stubGlobal("BroadcastChannel", MockBroadcastChannel);
    root = document.createElement("div");
    document.body.replaceChildren(root);
    vi.spyOn(nameInsightsDataLoader, "load").mockResolvedValue({
      loadNameInsights: async (name: string) => MOCK_INSIGHTS[name] ?? null,
      preloadNameInsights: () => {},
      clearNameInsightsCache: () => {},
      isNameInsightsLoaded: () => true,
    } as never);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
    MockBroadcastChannel.reset();
    document.body.replaceChildren();
  });

  describe("End-to-end host <-> player synced Results auto-advance via mountNamesisApp", () => {
    it("starts 15s synced timer after reveal, syncs Pause/Resume/+10s to player phone, smart-pauses, and advances once at 0", async () => {
      const hostRoot = document.createElement("div");
      const playerRoot = document.createElement("div");
      document.body.replaceChildren(hostRoot, playerRoot);

      const disposeHost = mountNamesisApp(hostRoot);
      const disposePlayer = mountNamesisApp(playerRoot);

      try {
        // 1. Host creates multiplayer room (default hostPlays: false -> 15s auto-advance)
        const createBtn = hostRoot.querySelector<HTMLButtonElement>("#btn-create-room")!;
        createBtn.click();
        await vi.advanceTimersByTimeAsync(100);

        const roomCode = hostRoot.textContent?.match(/\b([A-HJ-NP-Z2-9]{5})\b/)?.[1] ?? "";
        expect(roomCode).toMatch(/^[A-HJ-NP-Z2-9]{5}$/);

        // Verify Lobby defaults to 15 שנ׳
        const checkedAuto = hostRoot.querySelector<HTMLInputElement>(
          'input[name="lobby-results-auto-advance"]:checked',
        );
        expect(checkedAuto?.value).toBe("15");

        // Add 1 bot + join 1 player phone via BroadcastChannel
        hostRoot.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();
        await vi.advanceTimersByTimeAsync(50);

        const joinCodeInput = playerRoot.querySelector<HTMLInputElement>("#inp-room")!;
        const joinNickInput = playerRoot.querySelector<HTMLInputElement>("#inp-nick")!;
        joinCodeInput.value = roomCode;
        joinCodeInput.dispatchEvent(new Event("input", { bubbles: true }));
        joinNickInput.value = "נועה";
        joinNickInput.dispatchEvent(new Event("input", { bubbles: true }));
        playerRoot.querySelector<HTMLButtonElement>("#btn-join-room")!.click();
        await vi.advanceTimersByTimeAsync(200);

        // Start game
        hostRoot.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
        // Wait through 3s countdown -> input phase
        await vi.advanceTimersByTimeAsync(3500);

        // Player submits a valid Israeli name
        const nameInput = playerRoot.querySelector<HTMLInputElement>("#inp-guess")!;
        expect(nameInput).not.toBeNull();
        nameInput.value = "אדר";
        nameInput.dispatchEvent(new Event("input", { bubbles: true }));
        playerRoot.querySelector<HTMLButtonElement>("#btn-submit-guess")!.click();

        // Wait for bot fast-forward & scoring -> Results screen on both
        for (let i = 0; i < 40; i += 1) {
          if (hostRoot.querySelector("h1")?.textContent?.includes("חשיפת הנדירות")) break;
          await vi.advanceTimersByTimeAsync(100);
        }
        expect(hostRoot.querySelector("h1")?.textContent).toContain("חשיפת הנדירות");
        expect(playerRoot.querySelector("h1")?.textContent).toContain("חשיפת הנדירות");

        // Complete reveal on host & player right away
        hostRoot.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
        playerRoot.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
        await vi.advanceTimersByTimeAsync(50);

        // Both Host and Player Phone should show synced 15s countdown
        expect(hostRoot.querySelector("#results-auto-advance-label")?.textContent).toContain(
          "הסיבוב הבא בעוד 15 שנ׳",
        );
        expect(playerRoot.querySelector("#results-auto-advance-label")?.textContent).toContain(
          "הסיבוב הבא בעוד 15 שנ׳",
        );

        // Advance 3 seconds -> ~12s remaining
        await vi.advanceTimersByTimeAsync(3000);
        expect(hostRoot.querySelector("#results-auto-advance-label")?.textContent).toContain(
          "12 שנ׳",
        );
        expect(playerRoot.querySelector("#results-auto-advance-label")?.textContent).toContain(
          "12 שנ׳",
        );

        // Click Pause on Host -> freezes both Host and Player Phone
        const pauseBtn = hostRoot.querySelector<HTMLButtonElement>(
          "#btn-results-pause-auto-advance",
        )!;
        pauseBtn.click();
        await vi.advanceTimersByTimeAsync(50);
        expect(hostRoot.querySelector("#results-auto-advance-label")?.textContent).toContain(
          "מושהה",
        );
        expect(pauseBtn.textContent).toContain("המשך");
        expect(playerRoot.querySelector("#results-auto-advance-label")?.textContent).toContain(
          "המארח השהה את המעבר",
        );

        // Advancing 5 seconds while paused must NOT advance or decrement timer
        await vi.advanceTimersByTimeAsync(5000);
        expect(hostRoot.querySelector("h1")?.textContent).toContain("חשיפת הנדירות");
        expect(hostRoot.querySelector("#results-auto-advance-label")?.textContent).toContain(
          "12 שנ׳",
        );

        // Click +10 שנ׳ while paused -> jumps from 12s to 22s
        hostRoot.querySelector<HTMLButtonElement>("#btn-results-extend-auto-advance")!.click();
        await vi.advanceTimersByTimeAsync(50);
        expect(hostRoot.querySelector("#results-auto-advance-label")?.textContent).toContain(
          "22 שנ׳",
        );
        expect(playerRoot.querySelector("#results-auto-advance-label")?.textContent).toContain(
          "22 שנ׳",
        );

        // Resume -> timer resumes running
        pauseBtn.click();
        await vi.advanceTimersByTimeAsync(1000);
        expect(pauseBtn.textContent).toContain("השהה");
        expect(hostRoot.querySelector("#results-auto-advance-label")?.textContent).toContain(
          "21 שנ׳",
        );

        // Smart pause via Name Insights inspect button
        const inspectBtn = hostRoot.querySelector<HTMLButtonElement>(
          'button[data-result-inspect-btn="true"]',
        );
        if (inspectBtn) {
          inspectBtn.click();
          await vi.advanceTimersByTimeAsync(50);
          expect(hostRoot.querySelector("#results-auto-advance-label")?.textContent).toContain(
            "מושהה",
          );
          expect(hostRoot.querySelector("#results-auto-advance-caption")?.textContent).toContain(
            "הושהה אוטומטית בצפייה בנתוני שם",
          );
          expect(pauseBtn.textContent).toContain("המשך");
          // Resume again
          pauseBtn.click();
          await vi.advanceTimersByTimeAsync(50);
        }

        // Let remaining ~21s elapse -> transitions ONCE to Round 2 countdown/input (NOT Round 3!)
        await vi.advanceTimersByTimeAsync(22_000);
        const hostText = hostRoot.textContent ?? "";
        expect(hostText).toContain("סיבוב 2");
        expect(hostText).not.toContain("סיבוב 3");
      } finally {
        disposeHost();
        disposePlayer();
      }
    });

    it("cancels the results timer on immediate #btn-next-round click and resets isPaused cleanly", async () => {
      const hostRoot = document.createElement("div");
      document.body.replaceChildren(hostRoot);
      const disposeHost = mountNamesisApp(hostRoot);

      try {
        hostRoot.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
        await vi.advanceTimersByTimeAsync(100);

        hostRoot.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();
        hostRoot.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();
        await vi.advanceTimersByTimeAsync(50);
        hostRoot.querySelector<HTMLButtonElement>("#btn-start-game")!.click();

        for (let i = 0; i < 400; i += 1) {
          if (hostRoot.querySelector("h1")?.textContent?.includes("חשיפת הנדירות")) break;
          await vi.advanceTimersByTimeAsync(100);
        }
        expect(hostRoot.querySelector("h1")?.textContent).toContain("חשיפת הנדירות");

        hostRoot.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
        await vi.advanceTimersByTimeAsync(50);

        // Pause first so we verify isPaused resets on transition out of Results
        hostRoot.querySelector<HTMLButtonElement>("#btn-results-pause-auto-advance")!.click();
        await vi.advanceTimersByTimeAsync(50);
        expect(hostRoot.querySelector("#results-auto-advance-label")?.textContent).toContain(
          "מושהה",
        );

        // Advance immediately via #btn-next-round
        hostRoot.querySelector<HTMLButtonElement>("#btn-next-round")!.click();
        await vi.advanceTimersByTimeAsync(3500);

        // Should now be in Round 2 Input (not paused!)
        expect(hostRoot.textContent).toContain("סיבוב 2");
        const inputPauseBtn = hostRoot.querySelector<HTMLButtonElement>("#btn-toggle-pause");
        expect(inputPauseBtn?.getAttribute("aria-pressed")).toBeNull();
        expect(inputPauseBtn?.textContent).toContain("השהה סיבוב");
      } finally {
        disposeHost();
      }
    });

    it("does not auto-advance when Lobby pacing is set to ידני (0)", async () => {
      const hostRoot = document.createElement("div");
      document.body.replaceChildren(hostRoot);
      const disposeHost = mountNamesisApp(hostRoot);

      try {
        hostRoot.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
        await vi.advanceTimersByTimeAsync(100);

        // Select manual (0) in Lobby
        const manualRadio = hostRoot.querySelector<HTMLInputElement>(
          'input[name="lobby-results-auto-advance"][value="0"]',
        )!;
        manualRadio.click();
        await vi.advanceTimersByTimeAsync(50);

        // Add 2 bots and start game
        hostRoot.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();
        hostRoot.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();
        await vi.advanceTimersByTimeAsync(50);
        hostRoot.querySelector<HTMLButtonElement>("#btn-start-game")!.click();

        // Wait through countdown + bot submissions -> Results
        await vi.advanceTimersByTimeAsync(35_000);
        expect(hostRoot.querySelector("h1")?.textContent).toContain("חשיפת הנדירות");

        hostRoot.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
        await vi.advanceTimersByTimeAsync(20_000);

        // Still on Round 1 Results because manual mode never auto-advances
        expect(hostRoot.querySelector("h1")?.textContent).toContain("חשיפת הנדירות");
        expect(
          hostRoot.querySelector<HTMLButtonElement>("#btn-results-pause-auto-advance")?.hidden,
        ).toBe(true);
      } finally {
        disposeHost();
      }
    });

    it("stops Results auto-advance and clears remote guest paused state when kicking down to 1 active player", async () => {
      const hostRoot = document.createElement("div");
      const guest1Root = document.createElement("div");
      const guest2Root = document.createElement("div");
      document.body.replaceChildren(hostRoot, guest1Root, guest2Root);

      const disposeHost = mountNamesisApp(hostRoot);
      const disposeGuest1 = mountNamesisApp(guest1Root);
      const disposeGuest2 = mountNamesisApp(guest2Root);

      try {
        hostRoot.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
        await vi.advanceTimersByTimeAsync(100);

        const roomCode = hostRoot.textContent?.match(/\b([A-HJ-NP-Z2-9]{5})\b/)?.[1] ?? "";
        expect(roomCode).toMatch(/^[A-HJ-NP-Z2-9]{5}$/);

        const joinGuest = (guestRoot: HTMLElement, nickname: string): void => {
          const codeInput = guestRoot.querySelector<HTMLInputElement>("#inp-room")!;
          const nickInput = guestRoot.querySelector<HTMLInputElement>("#inp-nick")!;
          codeInput.value = roomCode;
          codeInput.dispatchEvent(new Event("input", { bubbles: true }));
          nickInput.value = nickname;
          nickInput.dispatchEvent(new Event("input", { bubbles: true }));
          guestRoot.querySelector<HTMLButtonElement>("#btn-join-room")!.click();
        };

        joinGuest(guest1Root, "נועה");
        await vi.advanceTimersByTimeAsync(150);
        // Clear shared jsdom localStorage so guest2 receives a distinct player ID
        localStorage.clear();
        joinGuest(guest2Root, "איתי");
        await vi.advanceTimersByTimeAsync(150);

        // Start game and submit guesses for both guests
        hostRoot.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
        await vi.advanceTimersByTimeAsync(3500);

        for (const [guestRoot, guess] of [
          [guest1Root, "אדר"],
          [guest2Root, "איתמר"],
        ] as const) {
          const inp = guestRoot.querySelector<HTMLInputElement>("#inp-guess")!;
          inp.value = guess;
          inp.dispatchEvent(new Event("input", { bubbles: true }));
          guestRoot.querySelector<HTMLButtonElement>("#btn-submit-guess")!.click();
        }

        for (let i = 0; i < 40; i += 1) {
          if (hostRoot.querySelector("h1")?.textContent?.includes("חשיפת הנדירות")) break;
          await vi.advanceTimersByTimeAsync(100);
        }
        expect(hostRoot.querySelector("h1")?.textContent).toContain("חשיפת הנדירות");
        expect(guest1Root.querySelector("h1")?.textContent).toContain("חשיפת הנדירות");

        // Skip reveal so auto-advance starts
        hostRoot.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
        guest1Root.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
        await vi.advanceTimersByTimeAsync(50);

        expect(guest1Root.querySelector("#results-auto-advance-label")?.textContent).toContain(
          "הסיבוב הבא בעוד 15 שנ׳",
        );

        // Host arms kick on איתי -> smart-pauses auto-advance on both host and remaining guest
        const itaiRow = Array.from(
          hostRoot.querySelectorAll<HTMLLIElement>("[data-leaderboard-player-id]"),
        ).find((li) => li.textContent?.includes("איתי"))!;
        expect(itaiRow).toBeDefined();
        itaiRow.querySelector<HTMLButtonElement>('button[data-kick-btn="true"]')!.click();
        await vi.advanceTimersByTimeAsync(50);

        expect(hostRoot.querySelector("#results-auto-advance-caption")?.textContent).toBe(
          "הטיימר הושהה אוטומטית בזמן אישור הסרת שחקן",
        );
        expect(guest1Root.querySelector("#results-auto-advance-label")?.textContent).toContain(
          "המארח השהה את המעבר",
        );

        // Host confirms kick on איתי -> only 1 active player (נועה) remains on Round 1
        hostRoot.querySelector<HTMLButtonElement>("button[data-confirm-kick-player-id]")!.click();
        await vi.advanceTimersByTimeAsync(100);

        // Host hides dock controls and disables next round
        expect(
          hostRoot.querySelector<HTMLButtonElement>("#btn-results-pause-auto-advance")?.hidden,
        ).toBe(true);
        expect(
          hostRoot.querySelector<HTMLButtonElement>("#btn-results-extend-auto-advance")?.hidden,
        ).toBe(true);
        expect(hostRoot.querySelector<HTMLButtonElement>("#btn-next-round")?.disabled).toBe(true);

        // Remaining guest exits "Host paused (Xs)" and shows waiting-for-host state
        expect(guest1Root.querySelector("#results-auto-advance-label")?.textContent).toBe(
          "ממתינים למארח שיעבור לסיבוב הבא...",
        );
        expect(
          guest1Root.querySelector<HTMLElement>("#results-auto-advance-bar")?.parentElement?.hidden,
        ).toBe(true);
      } finally {
        disposeHost();
        disposeGuest1();
        disposeGuest2();
      }
    });

    it("clears results.pausedForKick on kick cancel and confirm when >=2 players remain, while preserving prior pause reasons", async () => {
      const hostRoot = document.createElement("div");
      const guestRoot = document.createElement("div");
      document.body.replaceChildren(hostRoot, guestRoot);

      const disposeHost = mountNamesisApp(hostRoot);
      const disposeGuest = mountNamesisApp(guestRoot);

      try {
        hostRoot.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
        await vi.advanceTimersByTimeAsync(100);

        const roomCode = hostRoot.textContent?.match(/\b([A-HJ-NP-Z2-9]{5})\b/)?.[1] ?? "";
        expect(roomCode).toMatch(/^[A-HJ-NP-Z2-9]{5}$/);

        // Add 2 bots + 1 human guest (3 active players total -> 2 remain after kicking guest)
        hostRoot.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();
        hostRoot.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();
        await vi.advanceTimersByTimeAsync(50);

        const joinCodeInput = guestRoot.querySelector<HTMLInputElement>("#inp-room")!;
        const joinNickInput = guestRoot.querySelector<HTMLInputElement>("#inp-nick")!;
        joinCodeInput.value = roomCode;
        joinCodeInput.dispatchEvent(new Event("input", { bubbles: true }));
        joinNickInput.value = "נועה";
        joinNickInput.dispatchEvent(new Event("input", { bubbles: true }));
        guestRoot.querySelector<HTMLButtonElement>("#btn-join-room")!.click();
        await vi.advanceTimersByTimeAsync(200);

        hostRoot.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
        await vi.advanceTimersByTimeAsync(3500);

        const guessInput = guestRoot.querySelector<HTMLInputElement>("#inp-guess")!;
        guessInput.value = "אדר";
        guessInput.dispatchEvent(new Event("input", { bubbles: true }));
        guestRoot.querySelector<HTMLButtonElement>("#btn-submit-guess")!.click();

        for (let i = 0; i < 40; i += 1) {
          if (hostRoot.querySelector("h1")?.textContent?.includes("חשיפת הנדירות")) break;
          await vi.advanceTimersByTimeAsync(100);
        }
        expect(hostRoot.querySelector("h1")?.textContent).toContain("חשיפת הנדירות");

        hostRoot.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
        await vi.advanceTimersByTimeAsync(50);

        const findNoaRow = (): HTMLLIElement =>
          Array.from(hostRoot.querySelectorAll<HTMLLIElement>("[data-leaderboard-player-id]")).find(
            (li) => li.textContent?.includes("נועה"),
          )!;

        // 1. Insights smart-pause before arming kick must be preserved when kick is canceled
        const inspectBtn = hostRoot.querySelector<HTMLButtonElement>(
          'button[data-result-inspect-btn="true"]',
        );
        if (inspectBtn) {
          inspectBtn.click();
          await vi.advanceTimersByTimeAsync(50);
          expect(hostRoot.querySelector("#results-auto-advance-caption")?.textContent).toBe(
            "הטיימר הושהה אוטומטית בצפייה בנתוני שם",
          );

          findNoaRow().querySelector<HTMLButtonElement>('button[data-kick-btn="true"]')!.click();
          await vi.advanceTimersByTimeAsync(50);
          expect(hostRoot.querySelector("#results-auto-advance-caption")?.textContent).toBe(
            "הטיימר הושהה אוטומטית בצפייה בנתוני שם",
          );

          hostRoot.querySelector<HTMLButtonElement>("button[data-cancel-kick-player-id]")!.click();
          await vi.advanceTimersByTimeAsync(50);
          expect(hostRoot.querySelector("#results-auto-advance-caption")?.textContent).toBe(
            "הטיימר הושהה אוטומטית בצפייה בנתוני שם",
          );

          // Resume so we can test kick smart-pause cleanly
          hostRoot.querySelector<HTMLButtonElement>("#btn-results-pause-auto-advance")!.click();
          await vi.advanceTimersByTimeAsync(50);
        }

        // 2. Arm kick while running -> sets pausedForKick; canceling clears it to pausedManual
        findNoaRow().querySelector<HTMLButtonElement>('button[data-kick-btn="true"]')!.click();
        await vi.advanceTimersByTimeAsync(50);
        expect(hostRoot.querySelector("#results-auto-advance-caption")?.textContent).toBe(
          "הטיימר הושהה אוטומטית בזמן אישור הסרת שחקן",
        );

        hostRoot.querySelector<HTMLButtonElement>("button[data-cancel-kick-player-id]")!.click();
        await vi.advanceTimersByTimeAsync(50);
        expect(hostRoot.querySelector("#results-auto-advance-caption")?.textContent).toBe(
          "המעבר האוטומטי מושהה — לחצו המשך או עברו עכשיו",
        );

        // Resume, re-arm kick, and confirm kick with 2 bots remaining -> clears pausedForKick
        hostRoot.querySelector<HTMLButtonElement>("#btn-results-pause-auto-advance")!.click();
        await vi.advanceTimersByTimeAsync(50);
        findNoaRow().querySelector<HTMLButtonElement>('button[data-kick-btn="true"]')!.click();
        await vi.advanceTimersByTimeAsync(50);
        expect(hostRoot.querySelector("#results-auto-advance-caption")?.textContent).toBe(
          "הטיימר הושהה אוטומטית בזמן אישור הסרת שחקן",
        );

        hostRoot.querySelector<HTMLButtonElement>("button[data-confirm-kick-player-id]")!.click();
        await vi.advanceTimersByTimeAsync(50);
        expect(
          hostRoot.querySelector<HTMLButtonElement>("#btn-results-pause-auto-advance")?.hidden,
        ).toBe(false);
        expect(hostRoot.querySelector("#results-auto-advance-caption")?.textContent).toBe(
          "המעבר האוטומטי מושהה — לחצו המשך או עברו עכשיו",
        );
      } finally {
        disposeHost();
        disposeGuest();
      }
    });

    it("keeps final-round podium auto-advance available when kicking down to 1 active player", async () => {
      const hostRoot = document.createElement("div");
      const guestRoot = document.createElement("div");
      document.body.replaceChildren(hostRoot, guestRoot);

      const disposeHost = mountNamesisApp(hostRoot);
      const disposeGuest = mountNamesisApp(guestRoot);

      try {
        hostRoot.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
        await vi.advanceTimersByTimeAsync(100);

        const roomCode = hostRoot.textContent?.match(/\b([A-HJ-NP-Z2-9]{5})\b/)?.[1] ?? "";
        expect(roomCode).toMatch(/^[A-HJ-NP-Z2-9]{5}$/);

        // Select 3 rounds in Lobby
        hostRoot.querySelector<HTMLInputElement>('input[name="lobby-rounds"][value="3"]')!.click();
        await vi.advanceTimersByTimeAsync(50);

        // 1 bot + 1 human guest (2 active players)
        hostRoot.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();
        await vi.advanceTimersByTimeAsync(50);

        const joinCodeInput = guestRoot.querySelector<HTMLInputElement>("#inp-room")!;
        const joinNickInput = guestRoot.querySelector<HTMLInputElement>("#inp-nick")!;
        joinCodeInput.value = roomCode;
        joinCodeInput.dispatchEvent(new Event("input", { bubbles: true }));
        joinNickInput.value = "נועה";
        joinNickInput.dispatchEvent(new Event("input", { bubbles: true }));
        guestRoot.querySelector<HTMLButtonElement>("#btn-join-room")!.click();
        await vi.advanceTimersByTimeAsync(200);

        hostRoot.querySelector<HTMLButtonElement>("#btn-start-game")!.click();

        // Advance through rounds 1, 2, and 3 to reach final-round Results
        for (let round = 1; round <= 3; round += 1) {
          for (let i = 0; i < 400; i += 1) {
            if (hostRoot.querySelector("h1")?.textContent?.includes("חשיפת הנדירות")) break;
            await vi.advanceTimersByTimeAsync(100);
          }
          expect(hostRoot.querySelector("h1")?.textContent).toContain("חשיפת הנדירות");
          hostRoot.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
          await vi.advanceTimersByTimeAsync(50);
          if (round < 3) {
            hostRoot.querySelector<HTMLButtonElement>("#btn-next-round")!.click();
            await vi.advanceTimersByTimeAsync(50);
          }
        }

        // Now on Round 3 of 3 Results with auto-advance active
        expect(hostRoot.textContent).toContain("תוצאות סיבוב 3 מתוך 3");
        expect(hostRoot.querySelector("#results-auto-advance-label")?.textContent).toContain(
          "לפודיום המנצחים בעוד 15 שנ׳",
        );

        // Arm and confirm kick on נועה -> 1 active player (bot) remains on final round
        const noaRow = Array.from(
          hostRoot.querySelectorAll<HTMLLIElement>("[data-leaderboard-player-id]"),
        ).find((li) => li.textContent?.includes("נועה"))!;
        noaRow.querySelector<HTMLButtonElement>('button[data-kick-btn="true"]')!.click();
        await vi.advanceTimersByTimeAsync(50);
        expect(hostRoot.querySelector("#results-auto-advance-caption")?.textContent).toBe(
          "הטיימר הושהה אוטומטית בזמן אישור הסרת שחקן",
        );

        hostRoot.querySelector<HTMLButtonElement>("button[data-confirm-kick-player-id]")!.click();
        await vi.advanceTimersByTimeAsync(50);

        // Final-round podium auto-advance remains eligible, dock stays visible, caption cleared
        expect(
          hostRoot.querySelector<HTMLButtonElement>("#btn-results-pause-auto-advance")?.hidden,
        ).toBe(false);
        expect(hostRoot.querySelector<HTMLButtonElement>("#btn-next-round")?.disabled).toBe(false);
        expect(hostRoot.querySelector("#results-auto-advance-caption")?.textContent).toBe(
          "המעבר האוטומטי מושהה — לחצו המשך או עברו עכשיו",
        );
      } finally {
        disposeHost();
        disposeGuest();
      }
    });

    it.each([
      {
        locale: "he" as const,
        expectedPauseText: "השהה",
        expectedResumeText: "המשך",
        expectedPausedSr: "המעבר האוטומטי הושהה",
        expectedResumedSr: "המעבר האוטומטי חודש",
      },
      {
        locale: "en" as const,
        expectedPauseText: "Pause",
        expectedResumeText: "Resume",
        expectedPausedSr: "Auto-advance paused",
        expectedResumedSr: "Auto-advance resumed",
      },
    ])(
      "omits aria-pressed on #btn-results-pause-auto-advance and announces pause/resume politely in $locale",
      async ({
        locale,
        expectedPauseText,
        expectedResumeText,
        expectedPausedSr,
        expectedResumedSr,
      }) => {
        await setLocale(locale, { includeDeferred: true });

        const hostRoot = document.createElement("div");
        document.body.replaceChildren(hostRoot);
        const disposeHost = mountNamesisApp(hostRoot);

        const getPoliteText = (): string => {
          const announcer = getActiveAnnouncerElement();
          if (!announcer) return "";
          return Array.from(
            announcer.querySelectorAll<HTMLElement>('[data-namesis-live-region="polite"]'),
          )
            .map((slot) => slot.textContent?.trim() ?? "")
            .filter(Boolean)
            .join(" ");
        };

        try {
          hostRoot.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
          await vi.advanceTimersByTimeAsync(100);
          hostRoot.querySelector<HTMLButtonElement>("#btn-toggle-host-plays")!.click();
          hostRoot.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();

          // Ensure 15s results auto-advance is enabled
          const radio15 = hostRoot.querySelector<HTMLInputElement>(
            'input[name="lobby-results-auto-advance"][value="15"]',
          );
          if (radio15 && !radio15.checked) {
            radio15.checked = true;
            radio15.dispatchEvent(new Event("change", { bubbles: true }));
          }

          hostRoot.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
          await vi.advanceTimersByTimeAsync(3200);

          // Finish round early to reach Results screen
          hostRoot.querySelector<HTMLButtonElement>("#btn-finish-round-early")!.click();
          hostRoot.querySelector<HTMLButtonElement>("#btn-confirm-finish-round-early")?.click();
          await vi.advanceTimersByTimeAsync(500);

          hostRoot.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
          await vi.advanceTimersByTimeAsync(100);

          const pauseBtn = hostRoot.querySelector<HTMLButtonElement>(
            "#btn-results-pause-auto-advance",
          )!;
          const pauseBtnLabel = (): string | undefined =>
            Array.from(pauseBtn.querySelectorAll("span")).at(-1)?.textContent?.trim();
          expect(pauseBtn).not.toBeNull();
          expect(pauseBtn.hidden).toBe(false);
          expect(pauseBtn.getAttribute("aria-pressed")).toBeNull();
          expect(pauseBtnLabel()).toBe(expectedPauseText);

          // Pause -> stays without aria-pressed, flips label to Resume, announces politely
          pauseBtn.click();
          await vi.advanceTimersByTimeAsync(50);
          expect(pauseBtn.getAttribute("aria-pressed")).toBeNull();
          expect(pauseBtnLabel()).toBe(expectedResumeText);
          expect(getPoliteText()).toContain(expectedPausedSr);

          // Resume -> stays without aria-pressed, flips label back to Pause, announces politely
          pauseBtn.click();
          await vi.advanceTimersByTimeAsync(50);
          expect(pauseBtn.getAttribute("aria-pressed")).toBeNull();
          expect(pauseBtnLabel()).toBe(expectedPauseText);
          expect(getPoliteText()).toContain(expectedResumedSr);
        } finally {
          disposeHost();
          resetI18nForTests();
        }
      },
    );

    it("announces host auto-advance pause (manual, insights, kick), resume, and repeated +10s extensions via polite announcer in Hebrew and English while keeping 1-second ticks silent", async () => {
      for (const locale of ["he", "en"] as const) {
        localStorage.clear();
        MockBroadcastChannel.reset();
        await setLocale(locale, { persist: false });

        const guestRoot = document.createElement("div");
        const hostRoot = document.createElement("div");
        document.body.replaceChildren(guestRoot, hostRoot);
        const disposeGuest = mountNamesisApp(guestRoot);
        const disposeHost = mountNamesisApp(hostRoot);

        const getPoliteSlots = (): [string, string] => {
          const announcer = hostRoot.querySelector<HTMLElement>(
            '[data-namesis-announcer-scope="root"]',
          )!;
          const slots = announcer.querySelectorAll<HTMLElement>(
            '[data-namesis-live-region="polite"]',
          );
          return [slots[0]?.textContent ?? "", slots[1]?.textContent ?? ""];
        };

        try {
          hostRoot.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
          await vi.advanceTimersByTimeAsync(100);

          const roomCode =
            hostRoot.querySelector('#btn-room-invite span[dir="ltr"]')?.textContent?.trim() ?? "";
          hostRoot.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();
          await vi.advanceTimersByTimeAsync(50);

          const joinCodeInput = guestRoot.querySelector<HTMLInputElement>("#inp-room")!;
          const joinNickInput = guestRoot.querySelector<HTMLInputElement>("#inp-nick")!;
          joinCodeInput.value = roomCode;
          joinCodeInput.dispatchEvent(new Event("input", { bubbles: true }));
          joinNickInput.value = "נועה";
          joinNickInput.dispatchEvent(new Event("input", { bubbles: true }));
          guestRoot.querySelector<HTMLButtonElement>("#btn-join-room")!.click();
          await vi.advanceTimersByTimeAsync(200);

          hostRoot.querySelector<HTMLButtonElement>("#btn-start-game")!.click();

          for (let i = 0; i < 400; i += 1) {
            if (hostRoot.querySelector("#btn-skip-reveal")) break;
            await vi.advanceTimersByTimeAsync(100);
          }
          hostRoot.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
          await vi.advanceTimersByTimeAsync(50);

          const pauseBtn = hostRoot.querySelector<HTMLButtonElement>(
            "#btn-results-pause-auto-advance",
          )!;
          const extendBtn = hostRoot.querySelector<HTMLButtonElement>(
            "#btn-results-extend-auto-advance",
          )!;
          expect(pauseBtn).not.toBeNull();
          expect(extendBtn).not.toBeNull();

          // Routine 1-second countdown ticks must NOT emit announcements
          const slotsBeforeTicks = getPoliteSlots();
          await vi.advanceTimersByTimeAsync(2000);
          expect(getPoliteSlots()).toEqual(slotsBeforeTicks);

          // Manual pause announces localized paused state
          pauseBtn.click();
          const pausedSlots = getPoliteSlots();
          expect(pausedSlots.join("")).toContain(
            locale === "he" ? "המעבר האוטומטי הושהה" : "Auto-advance paused",
          );

          // Resume announces localized resumed state
          pauseBtn.click();
          const resumedSlots = getPoliteSlots();
          expect(resumedSlots.join("")).toContain(
            locale === "he" ? "המעבר האוטומטי חודש" : "Auto-advance resumed",
          );

          // Repeated +10s clicks each announce and alternate slots
          extendBtn.click();
          const extend1Slots = getPoliteSlots();
          expect(extend1Slots.join("")).toContain(
            locale === "he" ? "נוספו 10 שניות למעבר האוטומטי" : "Added 10 seconds to auto-advance",
          );

          extendBtn.click();
          const extend2Slots = getPoliteSlots();
          expect(extend2Slots.join("")).toContain(
            locale === "he" ? "נוספו 10 שניות למעבר האוטומטי" : "Added 10 seconds to auto-advance",
          );
          expect(extend2Slots).not.toEqual(extend1Slots);

          // Smart-pause on human kick confirmation announces kick pause reason
          const noaRow = Array.from(
            hostRoot.querySelectorAll<HTMLLIElement>("[data-leaderboard-player-id]"),
          ).find((li) => li.textContent?.includes("נועה"))!;
          const kickBtn = noaRow.querySelector<HTMLButtonElement>('button[data-kick-btn="true"]')!;
          kickBtn.click();
          expect(getPoliteSlots().join("")).toBe(
            locale === "he"
              ? "הטיימר הושהה אוטומטית בזמן אישור הסרת שחקן"
              : "Auto-advance paused while confirming player removal",
          );

          // Resume, then smart-pause on name insights click
          pauseBtn.click();
          const insightBtn = hostRoot.querySelector<HTMLButtonElement>(
            'button[data-insight-name], button[data-winner-insight-trigger="true"]',
          );
          if (insightBtn) {
            insightBtn.click();
            expect(getPoliteSlots().join("")).toBe(
              locale === "he"
                ? "הטיימר הושהה אוטומטית בצפייה בנתוני שם"
                : "Auto-advance paused while viewing name stats",
            );
          }
        } finally {
          disposeHost();
          disposeGuest();
          resetI18nForTests();
        }
      }
    });

    it("announces synced non-host results auto-advance pause and resume transitions via polite announcer without announcing initial render or 1-second ticks", async () => {
      const unmountAnnouncer = mountAnnouncerScope(root, "root");
      const getPoliteSlots = (): [string, string] => {
        const announcer = getActiveAnnouncerElement()!;
        const slots = announcer.querySelectorAll<HTMLElement>(
          '[data-namesis-live-region="polite"]',
        );
        return [slots[0]?.textContent ?? "", slots[1]?.textContent ?? ""];
      };

      try {
        for (const locale of ["he", "en"] as const) {
          await setLocale(locale, { persist: false });

          const room = makeResultsRoom({
            roundRemainingMs: 15_000,
            roundTotalDurationMs: 15_000,
            roundEndsAt: Date.now() + 15_000,
            isPaused: false,
          });
          const view = createResultsScreen(
            room,
            "player",
            "p1",
            new Map(),
            { onNextRound: vi.fn(), onPlayCue: vi.fn() },
            { locale, skipReveal: true },
          );
          root.appendChild(view.element);

          // Initial synced render and routine 1-second ticks must stay silent
          const slotsAfterMount = getPoliteSlots();
          view.updateAutoAdvanceTimer(14_000, 15_000);
          view.updateAutoAdvanceTimer(13_000, 15_000);
          expect(getPoliteSlots()).toEqual(slotsAfterMount);

          // Host pauses -> non-host announces host pause once
          const pausedRoom: RoomState = {
            ...room,
            isPaused: true,
            roundRemainingMs: 13_000,
            roundEndsAt: null,
          };
          view.patch(pausedRoom);
          const pausedSlots = getPoliteSlots();
          expect(pausedSlots.join("")).toBe(
            locale === "he"
              ? "המארח השהה את המעבר האוטומטי (13 שנ׳ נותרו)"
              : "Host paused auto-advance (13s remaining)",
          );

          // Unchanged paused patch must not re-announce
          view.patch(pausedRoom);
          expect(getPoliteSlots()).toEqual(pausedSlots);

          // Host resumes -> non-host announces host resume once
          const resumedRoom: RoomState = {
            ...room,
            isPaused: false,
            roundRemainingMs: 13_000,
            roundEndsAt: Date.now() + 13_000,
          };
          view.patch(resumedRoom);
          const resumedSlots = getPoliteSlots();
          expect(resumedSlots.join("")).toBe(
            locale === "he"
              ? "המארח חידש את המעבר האוטומטי (13 שנ׳ נותרו)"
              : "Host resumed auto-advance (13s remaining)",
          );

          // Subsequent 1-second ticks remain silent
          view.updateAutoAdvanceTimer(12_000, 15_000);
          expect(getPoliteSlots()).toEqual(resumedSlots);

          view.dispose();
          view.element.remove();
        }
      } finally {
        unmountAnnouncer();
        resetI18nForTests();
      }
    });
  });
});
