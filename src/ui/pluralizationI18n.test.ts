// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("canvas-confetti", () => ({
  default: Object.assign(vi.fn(), { reset: vi.fn() }),
}));

vi.mock("qrcode", () => ({
  default: {
    toCanvas: vi.fn(async () => undefined),
    toDataURL: vi.fn(async () => "data:image/png;base64,"),
  },
}));

import { createRoomState } from "@/engine/room";
import { resetI18nForTests, setLocale } from "@/i18n";
import { BROADCAST_CHANNEL_NAME } from "@/network/protocol";
import { getFallbackAvatar, type Player, type RoomState, type UiLocale } from "@/types";
import { mountNamesisApp } from "./app";
import { createInputScreen } from "./screens/input";

function makePlayer(overrides: Partial<Player> = {}): Player {
  const id = overrides.id ?? "p_1";
  const fallback = getFallbackAvatar(id);
  return {
    id,
    nickname: overrides.nickname ?? "Player",
    score: 0,
    isBot: false,
    isHost: false,
    avatarEmoji: fallback.emoji,
    avatarColor: fallback.color,
    connected: true,
    joinedMidRound: false,
    ready: true,
    streak: 0,
    validRounds: 0,
    firstPlaceCount: 0,
    bestRarityCount: null,
    ...overrides,
  };
}

function makeSoloInputRoom(botIds: readonly string[], remainingMs = 30_000): RoomState {
  const room = createRoomState("SOLO1", {
    country: "US",
    roundDurationSec: 30,
    hostPlays: true,
  });
  room.phase = "input";
  room.round = 1;
  room.roundTotalDurationMs = 30_000;
  room.roundRemainingMs = remainingMs;
  room.players = {
    host_SOLO1: makePlayer({ id: "host_SOLO1", nickname: "Host", isHost: true }),
  };
  for (let i = 0; i < botIds.length; i += 1) {
    const id = botIds[i]!;
    room.players[id] = makePlayer({ id, nickname: `Bot ${i + 1}`, isBot: true });
  }
  return room;
}

describe("Singular and zero i18n branches (spectator pill and Input screen)", () => {
  let root: HTMLDivElement;

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    resetI18nForTests();
    root = document.createElement("div");
    document.body.replaceChildren(root);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    window.history.replaceState({}, "", "/");
    window.localStorage.clear();
    window.sessionStorage.clear();
    resetI18nForTests();
    document.body.replaceChildren();
  });

  it("uses nav.specsOneAria for 1 spectator and nav.specsAria for 2 spectators on header spectator pill in EN and HE", async () => {
    class SharedBroadcastChannel {
      static channels = new Map<string, Set<SharedBroadcastChannel>>();
      name: string;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      constructor(name: string) {
        this.name = name;
        const group = SharedBroadcastChannel.channels.get(name) ?? new Set();
        group.add(this);
        SharedBroadcastChannel.channels.set(name, group);
      }
      postMessage(data: unknown) {
        const group = SharedBroadcastChannel.channels.get(this.name);
        if (!group) return;
        for (const ch of group) {
          if (ch !== this && ch.onmessage) {
            ch.onmessage({ data: structuredClone(data) } as MessageEvent);
          }
        }
      }
      close() {
        SharedBroadcastChannel.channels.get(this.name)?.delete(this);
      }
    }

    vi.stubGlobal("BroadcastChannel", SharedBroadcastChannel);

    const cases: ReadonlyArray<{
      locale: UiLocale;
      oneAria: string;
      twoAria: string;
    }> = [
      {
        locale: "en",
        oneAria: "1 spectator connected in room",
        twoAria: "2 spectators connected in room",
      },
      {
        locale: "he",
        oneAria: "צופה אחד מחובר בחדר",
        twoAria: "2 צופים מחוברים בחדר",
      },
    ];

    for (const c of cases) {
      window.localStorage.clear();
      window.sessionStorage.clear();
      SharedBroadcastChannel.channels.clear();
      await setLocale(c.locale, { persist: false });

      const appRoot = document.createElement("div");
      document.body.replaceChildren(appRoot);
      const unmount = mountNamesisApp(appRoot);
      const helperCh = new SharedBroadcastChannel(BROADCAST_CHANNEL_NAME);

      try {
        appRoot.querySelector<HTMLButtonElement>("#btn-create-room")?.click();
        await vi.waitFor(() => {
          expect(appRoot.querySelector("#btn-header-room-lock")).not.toBeNull();
        });

        const hostSession = JSON.parse(
          window.localStorage.getItem("namesis_host_session_v1") ?? "{}",
        ) as { room?: { code?: string } };
        const roomCode = hostSession.room?.code ?? "";
        expect(roomCode).not.toBe("");

        // 1st spectator joins
        helperCh.postMessage({
          channel: BROADCAST_CHANNEL_NAME,
          roomCode,
          direction: "c2h",
          senderId: "peer_spec_1",
          payload: {
            type: "JOIN",
            playerId: "spec_1",
            nickname: "Spec One",
            asSpectator: true,
          },
        });

        await vi.waitFor(() => {
          const pill = appRoot.querySelector<HTMLElement>("#header-spectator-pill");
          expect(pill?.hidden).toBe(false);
          expect(pill?.getAttribute("aria-label")).toBe(c.oneAria);
        });

        // 2nd spectator joins
        helperCh.postMessage({
          channel: BROADCAST_CHANNEL_NAME,
          roomCode,
          direction: "c2h",
          senderId: "peer_spec_2",
          payload: {
            type: "JOIN",
            playerId: "spec_2",
            nickname: "Spec Two",
            asSpectator: true,
          },
        });

        await vi.waitFor(() => {
          const pill = appRoot.querySelector<HTMLElement>("#header-spectator-pill");
          expect(pill?.hidden).toBe(false);
          expect(pill?.getAttribute("aria-label")).toBe(c.twoAria);
        });
      } finally {
        helperCh.close();
        unmount();
        SharedBroadcastChannel.channels.clear();
      }
    }
  });

  it("renders singular timer aria-valuetext at 1s and plural at 0s and >1s (initial render and ticks) in EN and HE", async () => {
    const cases: ReadonlyArray<{
      locale: UiLocale;
      oneSec: string;
      zeroSec: string;
      fiveSecs: string;
      twoSecs: string;
    }> = [
      {
        locale: "en",
        oneSec: "1 second",
        zeroSec: "0 seconds",
        fiveSecs: "5 seconds",
        twoSecs: "2 seconds",
      },
      {
        locale: "he",
        oneSec: "שנייה אחת",
        zeroSec: "0 שניות",
        fiveSecs: "5 שניות",
        twoSecs: "2 שניות",
      },
    ];

    for (const c of cases) {
      await setLocale(c.locale, { persist: false });

      // Initial render at 1 second remaining
      const roomAt1s = makeSoloInputRoom(["bot_1"], 1_000);
      const viewAt1s = createInputScreen(
        roomAt1s,
        "host",
        "host_SOLO1",
        { onSubmitGuess: vi.fn(), onFinishRoundEarly: vi.fn(), onKickPlayer: vi.fn() },
        { soloMode: true, locale: c.locale },
      );
      root.replaceChildren(viewAt1s.element);
      const barAt1s = viewAt1s.element.querySelector<HTMLElement>('[role="progressbar"]')!;
      expect(barAt1s.getAttribute("aria-valuetext")).toBe(c.oneSec);
      viewAt1s.dispose();

      // Initial render at 0 seconds remaining stays plural
      const roomAt0s = makeSoloInputRoom(["bot_1"], 0);
      const viewAt0s = createInputScreen(
        roomAt0s,
        "host",
        "host_SOLO1",
        { onSubmitGuess: vi.fn(), onFinishRoundEarly: vi.fn(), onKickPlayer: vi.fn() },
        { soloMode: true, locale: c.locale },
      );
      root.replaceChildren(viewAt0s.element);
      const barAt0s = viewAt0s.element.querySelector<HTMLElement>('[role="progressbar"]')!;
      expect(barAt0s.getAttribute("aria-valuetext")).toBe(c.zeroSec);
      viewAt0s.dispose();

      // Initial render at 5s -> tick to 2s -> tick to 1s -> tick to 0s
      const roomAt5s = makeSoloInputRoom(["bot_1"], 5_000);
      const viewTick = createInputScreen(
        roomAt5s,
        "host",
        "host_SOLO1",
        { onSubmitGuess: vi.fn(), onFinishRoundEarly: vi.fn(), onKickPlayer: vi.fn() },
        { soloMode: true, locale: c.locale },
      );
      root.replaceChildren(viewTick.element);
      const barTick = viewTick.element.querySelector<HTMLElement>('[role="progressbar"]')!;
      expect(barTick.getAttribute("aria-valuetext")).toBe(c.fiveSecs);

      viewTick.updateTimer(2_000, 30_000);
      expect(barTick.getAttribute("aria-valuetext")).toBe(c.twoSecs);

      viewTick.updateTimer(1_000, 30_000);
      expect(barTick.getAttribute("aria-valuetext")).toBe(c.oneSec);

      viewTick.updateTimer(0, 30_000);
      expect(barTick.getAttribute("aria-valuetext")).toBe(c.zeroSec);

      viewTick.dispose();
    }
  });

  it("renders singular 1-bot submitted counter and hint (0 of 1 and 1 of 1) and plural 2-bot strings in EN and HE", async () => {
    const cases: ReadonlyArray<{
      locale: UiLocale;
      counter0of1: string;
      hint0of1: string;
      counter1of1: string;
      hint1of1: string;
      counter1of2: string;
      hint1of2: string;
    }> = [
      {
        locale: "en",
        counter0of1: "0 of 1 bot submitted",
        hint0of1: "0 of 1 bot has submitted",
        counter1of1: "1 of 1 bot submitted",
        hint1of1: "1 of 1 bot has submitted",
        counter1of2: "1 of 2 bots submitted",
        hint1of2: "1 of 2 bots have submitted",
      },
      {
        locale: "he",
        counter0of1: "הוגש 0 מתוך בוט אחד",
        hint0of1: "0 מתוך בוט אחד כבר הגיש",
        counter1of1: "הוגש 1 מתוך בוט אחד",
        hint1of1: "1 מתוך בוט אחד כבר הגיש",
        counter1of2: "הוגשו 1 מתוך 2 בוטים",
        hint1of2: "1 מתוך 2 בוטים כבר הגישו",
      },
    ];

    for (const c of cases) {
      await setLocale(c.locale, { persist: false });

      // 1-bot solo room: 0 of 1 -> 1 of 1
      const oneBotRoom = makeSoloInputRoom(["bot_1"], 20_000);
      const oneBotView = createInputScreen(
        oneBotRoom,
        "host",
        "host_SOLO1",
        { onSubmitGuess: vi.fn(), onFinishRoundEarly: vi.fn(), onKickPlayer: vi.fn() },
        { soloMode: true, locale: c.locale },
      );
      root.replaceChildren(oneBotView.element);

      // Submit host guess so the waiting/submitted hint card is rendered
      const guessInput = oneBotView.element.querySelector<HTMLInputElement>("#inp-guess")!;
      const submitBtn = oneBotView.element.querySelector<HTMLButtonElement>("#btn-submit-guess")!;
      guessInput.value = "Alex";
      guessInput.dispatchEvent(new Event("input", { bubbles: true }));
      submitBtn.click();

      oneBotRoom.submittedPlayerIds = ["host_SOLO1"];
      oneBotRoom.submissions[1] = {
        host_SOLO1: {
          playerId: "host_SOLO1",
          rawName: "Alex",
          normalizedName: "Alex",
          submittedAt: Date.now(),
        },
      };
      oneBotView.patchRoom(oneBotRoom);

      expect(oneBotView.element.textContent).toContain(c.counter0of1);
      expect(oneBotView.element.textContent).toContain(c.hint0of1);

      // Now the 1 bot submits
      oneBotRoom.submittedPlayerIds = ["host_SOLO1", "bot_1"];
      oneBotView.patchRoom(oneBotRoom);
      expect(oneBotView.element.textContent).toContain(c.counter1of1);
      expect(oneBotView.element.textContent).toContain(c.hint1of1);

      oneBotView.dispose();

      // 2-bot solo room: 1 of 2 remains plural
      const twoBotRoom = makeSoloInputRoom(["bot_1", "bot_2"], 20_000);
      const twoBotView = createInputScreen(
        twoBotRoom,
        "host",
        "host_SOLO1",
        { onSubmitGuess: vi.fn(), onFinishRoundEarly: vi.fn(), onKickPlayer: vi.fn() },
        { soloMode: true, locale: c.locale },
      );
      root.replaceChildren(twoBotView.element);

      twoBotRoom.submittedPlayerIds = ["host_SOLO1", "bot_1"];
      twoBotRoom.submissions[1] = {
        host_SOLO1: {
          playerId: "host_SOLO1",
          rawName: "Alex",
          normalizedName: "Alex",
          submittedAt: Date.now(),
        },
      };
      twoBotView.patchRoom(twoBotRoom);
      expect(twoBotView.element.textContent).toContain(c.counter1of2);
      expect(twoBotView.element.textContent).toContain(c.hint1of2);

      twoBotView.dispose();
    }
  });
});
