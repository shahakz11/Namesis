import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GAME_COUNTRIES } from "../../shared/countries.js";
import { collectKnownSensitiveStrings } from "./sensitiveValues";

describe("src/telemetry/sensitiveValues", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  afterEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it("collects hostNickname, nested room player nicknames, and challengerName from legacy unscoped checkpoints", () => {
    window.localStorage.setItem(
      "namesis_solo_checkpoint_v1",
      JSON.stringify({
        version: 1,
        kind: "solo",
        hostNickname: "LegacySoloHost",
        soloChallenge: {
          challenger: { challengerName: "LegacySoloRival" },
        },
        room: {
          players: {
            p1: { id: "p1", nickname: "LegacySoloPlayer" },
            b1: { id: "b1", nickname: "דנה מהשמירה" },
          },
        },
      }),
    );

    window.localStorage.setItem(
      "namesis_daily_checkpoint_v1",
      JSON.stringify({
        version: 1,
        kind: "daily",
        hostNickname: "LegacyDailyHost",
        dailyChallenge: {
          challenger: { challengerName: "LegacyDailyRival" },
        },
        room: {
          players: {
            p1: { id: "p1", nickname: "LegacyDailyPlayer" },
          },
        },
      }),
    );

    const collected = collectKnownSensitiveStrings();
    expect(collected).toEqual(
      expect.arrayContaining([
        "LegacySoloHost",
        "LegacySoloRival",
        "LegacySoloPlayer",
        "דנה מהשמירה",
        "LegacyDailyHost",
        "LegacyDailyRival",
        "LegacyDailyPlayer",
      ]),
    );
  });

  it("collects nicknames and challenger names across all country-scoped solo and daily checkpoints", () => {
    const expectedValues: string[] = [];

    for (const country of GAME_COUNTRIES) {
      const soloHost = `SoloHost_${country}`;
      const soloPlayer = `SoloPlayer_${country}`;
      const soloChallenger = `SoloChallenger_${country}`;
      const dailyHost = `DailyHost_${country}`;
      const dailyPlayer = `DailyPlayer_${country}`;
      const dailyChallenger = `DailyChallenger_${country}`;

      expectedValues.push(
        soloHost,
        soloPlayer,
        soloChallenger,
        dailyHost,
        dailyPlayer,
        dailyChallenger,
      );

      window.localStorage.setItem(
        `namesis_solo_checkpoint_v1:${country}`,
        JSON.stringify({
          version: 1,
          kind: "solo",
          country,
          hostNickname: soloHost,
          soloChallenge: {
            challenger: { challengerName: soloChallenger },
          },
          room: {
            players: {
              p1: { id: "p1", nickname: soloPlayer },
            },
          },
        }),
      );

      window.localStorage.setItem(
        `namesis_daily_checkpoint_v1:${country}`,
        JSON.stringify({
          version: 1,
          kind: "daily",
          country,
          hostNickname: dailyHost,
          dailyChallenge: {
            challenger: { challengerName: dailyChallenger },
          },
          room: {
            players: {
              p1: { id: "p1", nickname: dailyPlayer },
            },
          },
        }),
      );
    }

    const collected = collectKnownSensitiveStrings();
    for (const expected of expectedValues) {
      expect(collected).toContain(expected);
    }
    // Verify CA and IE specifically are part of GAME_COUNTRIES and covered
    expect(GAME_COUNTRIES).toContain("CA");
    expect(GAME_COUNTRIES).toContain("IE");
    expect(collected).toContain("SoloChallenger_CA");
    expect(collected).toContain("DailyChallenger_IE");
  });

  it("excludes checkpoint nicknames shorter than 3 characters", () => {
    window.localStorage.setItem(
      "namesis_solo_checkpoint_v1:CA",
      JSON.stringify({
        hostNickname: "Or",
        soloChallenge: {
          challenger: { challengerName: "Al" },
        },
        room: {
          players: {
            p1: { nickname: "Ed" },
            p2: { nickname: "  " },
            p3: { nickname: "Ari" },
          },
        },
      }),
    );

    const collected = collectKnownSensitiveStrings();
    expect(collected).not.toContain("Or");
    expect(collected).not.toContain("Al");
    expect(collected).not.toContain("Ed");
    expect(collected).toContain("Ari");
  });

  it("handles malformed JSON, non-object structures, and missing challenger fields without throwing", () => {
    window.localStorage.setItem("namesis_solo_checkpoint_v1", "{invalid-json");
    window.localStorage.setItem("namesis_solo_checkpoint_v1:IL", "null");
    window.localStorage.setItem("namesis_solo_checkpoint_v1:US", JSON.stringify(["not", "object"]));
    window.localStorage.setItem(
      "namesis_daily_checkpoint_v1:GB",
      JSON.stringify({
        hostNickname: 12345,
        dailyChallenge: { challenger: null },
        room: { players: ["not-a-map"] },
      }),
    );
    window.localStorage.setItem(
      "namesis_daily_checkpoint_v1:FR",
      JSON.stringify({
        hostNickname: "ValidFrenchHost",
        dailyChallenge: "not-an-object",
        room: {
          players: {
            p1: null,
            p2: "corrupted",
            p3: { nickname: "ValidFrenchPlayer" },
          },
        },
      }),
    );

    const collected = collectKnownSensitiveStrings();
    expect(collected).toContain("ValidFrenchHost");
    expect(collected).toContain("ValidFrenchPlayer");
  });

  it("preserves existing storage key collection and sorts longest values first", () => {
    window.localStorage.setItem("namesis_solo_nickname_v1", "Maya");
    window.localStorage.setItem(
      "namesis_player_profile_v1",
      JSON.stringify({ nickname: "MayaLongerName" }),
    );
    window.sessionStorage.setItem(
      "namesis_player_session_v1",
      JSON.stringify({
        nickname: "SessionNick",
        reconnectToken: "rtok_session_secret_999",
        roomCode: "ZXCVB",
      }),
    );
    window.localStorage.setItem(
      "namesis_daily_checkpoint_v1:IE",
      JSON.stringify({
        dailyChallenge: {
          challenger: { challengerName: "IrishChallengerName" },
        },
      }),
    );

    const collected = collectKnownSensitiveStrings();
    expect(collected).toEqual(
      expect.arrayContaining([
        "Maya",
        "MayaLongerName",
        "SessionNick",
        "rtok_session_secret_999",
        "ZXCVB",
        "IrishChallengerName",
      ]),
    );
    for (let i = 1; i < collected.length; i += 1) {
      expect(collected[i - 1]!.length).toBeGreaterThanOrEqual(collected[i]!.length);
    }
  });
});
