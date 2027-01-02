/**
 * Deep-link parser, lazy banner hydrator, and auto-launch / auto-rejoin
 * coordinator for the Namesis shell.
 *
 * Precedence order: `?room=` > `?daily=` > `?preset=` > `?solo=` > `?mode=`.
 * Keeps `importedPresetBannerLoader` and `dailyChallengeBannerLoader` lazy so
 * preset bitmask and solo-seed parsing stay out of the initial entry chunk.
 */

import { t } from "@/i18n";
import type { RulePresetDeepLink } from "@/network/rulePresets";
import { getDailyResultForDate, loadDailyChallengeState } from "@/network/storage/dailyHistory";
import { loadHostSettings } from "@/network/storage/hostSettings";
import { loadHomeCountry } from "@/network/storage/preferences";
import type { loadPlayerSession } from "@/network/storage/sessions";
import { classifyErrorKind, reportDiagnostic } from "@/telemetry/bootBridge";
import {
  type DailyChallengeDeepLink,
  DEFAULT_COUNTRY_CODE,
  type GameCountry,
  isValidReconnectToken,
  type SoloChallengeDeepLink,
} from "@/types";
import { sanitizeRoomCode } from "@/typesValidators";
import {
  dailyChallengeBannerLoader,
  importedPresetBannerLoader,
} from "../loaders/componentLoaders";
import { isSaveDataEnabled } from "./saveData";
import {
  clearUrlDailyParams,
  clearUrlModeParam,
  clearUrlPresetParams,
  clearUrlSoloChallengeParams,
  parseInitialUrlDeepLinks,
} from "./urlAndTitle";

type SavedPlayerSession = NonNullable<ReturnType<typeof loadPlayerSession>>;

interface DeepLinkHydrateDeps {
  st: {
    dead: boolean;
    cc: GameCountry;
  };
  conn: { isOnline: () => boolean };
  bridge: {
    get: () => { isInRoom: () => boolean } | null;
    prefetch: (mode: "solo" | "daily" | "host" | "join" | "deep", country?: GameCountry) => void;
    startDaily: (country: GameCountry, targetDateKey?: string, markSeen?: boolean) => void;
    withSession: (
      action: (ctrl: { createHostSession: (opts: { soloMode: boolean }) => void }) => void,
      opts?: { prefetch?: () => void },
    ) => void;
  };
  home: { rerender: () => void };
  modals: {
    openTodayDailySummaryModal: (
      country: GameCountry,
      options: { dateKey: string; challenger: DailyChallengeDeepLink },
    ) => void;
  };
  toast: { showToast: (message: string) => void };
  syncPrefetch: (country: GameCountry) => void;
}

interface DeepLinkLauncherOptions {
  rawInitialSearch?: string;
}

interface DeepLinkLauncherController {
  readonly roomCode: string;
  readonly country: GameCountry;
  readonly isDeepLinked: boolean;
  readonly hasAnyDeepLink: boolean;
  daily: DailyChallengeDeepLink | null;
  solo: SoloChallengeDeepLink | null;
  preset: RulePresetDeepLink | null;
  presetSaved: boolean;
  clearSolo: () => void;
  clearPreset: () => void;
  hydrate: (deps: DeepLinkHydrateDeps) => void;
  tryAutoRejoin: (
    savedSession: SavedPlayerSession | null,
    onAutoRejoin: (session: SavedPlayerSession) => void,
  ) => boolean;
}

export function createDeepLinkLauncher(
  options: DeepLinkLauncherOptions = {},
): DeepLinkLauncherController {
  const rawSearch = options.rawInitialSearch ?? window.location.search;
  const parsed = parseInitialUrlDeepLinks(rawSearch);
  const { urlRoomCode, hasPresetQuery, hasSoloQuery } = parsed;

  const cachedSoloMod = hasSoloQuery ? dailyChallengeBannerLoader.get() : null;
  const initialSolo = cachedSoloMod?.extractSoloChallengeFromUrl(rawSearch) ?? null;
  const cachedPresetMod = hasPresetQuery ? importedPresetBannerLoader.get() : null;
  const initialPreset = cachedPresetMod
    ? cachedPresetMod.extractRulePresetFromUrl(rawSearch)
    : null;
  const invalidPresetSync = Boolean(hasPresetQuery && cachedPresetMod && !initialPreset);
  const launchMode = parsed.urlLaunchMode;

  const savedCountry = loadHomeCountry() ?? loadHostSettings()?.country ?? null;
  let country: GameCountry = DEFAULT_COUNTRY_CODE;
  if (parsed.initialDailyChallenge) {
    country = parsed.initialDailyChallenge.country;
  } else if (initialPreset) {
    country = initialPreset.country;
    clearUrlPresetParams();
  } else if (initialSolo) {
    country = initialSolo.country;
  } else {
    country = parsed.urlCountry ?? savedCountry ?? DEFAULT_COUNTRY_CODE;
  }

  const isDeepLinked = Boolean(urlRoomCode);

  const ctrl: DeepLinkLauncherController = {
    roomCode: urlRoomCode,
    country,
    isDeepLinked,
    hasAnyDeepLink: parsed.hasAnyDeepLink || Boolean(initialPreset) || Boolean(launchMode),
    daily: parsed.initialDailyChallenge,
    solo: initialSolo,
    preset: initialPreset,
    presetSaved: false,
    clearSolo() {
      ctrl.solo = null;
      clearUrlSoloChallengeParams();
    },
    clearPreset() {
      ctrl.preset = null;
      ctrl.presetSaved = false;
      clearUrlPresetParams();
    },
    hydrate(d) {
      const { st, bridge, toast } = d;
      const inRoom = () => bridge.get()?.isInRoom() ?? false;

      if (isDeepLinked && !st.dead && d.conn.isOnline() && !isSaveDataEnabled()) {
        bridge.prefetch("deep");
      }

      if (invalidPresetSync) {
        clearUrlPresetParams();
        toast.showToast(t("app.presetInvalidLink"));
      } else if (hasPresetQuery && !cachedPresetMod) {
        void importedPresetBannerLoader
          .load()
          .then((mod) => {
            if (st.dead || inRoom()) return;
            const p = mod.extractRulePresetFromUrl(rawSearch);
            if (!p) {
              clearUrlPresetParams();
              toast.showToast(t("app.presetInvalidLink"));
              return;
            }
            ctrl.preset = p;
            st.cc = p.country;
            d.syncPrefetch(p.country);
            clearUrlPresetParams();
            d.home.rerender();
          })
          .catch((err) => {
            reportDiagnostic("ui.preset_import", err, {
              failureStage: "chunk_load",
              errorKind: classifyErrorKind(err),
            });
            if (!st.dead && !inRoom()) toast.showToast(t("app.presetLoadErr"));
          });
      }

      if (parsed.rejectedInitialDailyDateStatus) {
        clearUrlDailyParams();
        toast.showToast(
          t(
            parsed.rejectedInitialDailyDateStatus === "future"
              ? "app.dailyDateFuture"
              : "app.dailyDatePreLaunch",
          ),
        );
      } else if (hasSoloQuery) {
        const applySolo = (p: SoloChallengeDeepLink | null): void => {
          if (!p) {
            ctrl.clearSolo();
            toast.showToast(t("soloBanner.invalidLink"));
            return;
          }
          ctrl.solo = p;
          st.cc = p.country;
          d.syncPrefetch(p.country);
          d.home.rerender();
        };
        if (cachedSoloMod) {
          if (!ctrl.solo) applySolo(null);
        } else {
          void dailyChallengeBannerLoader
            .load()
            .then((mod) => {
              if (!st.dead && !inRoom()) {
                applySolo(mod.extractSoloChallengeFromUrl(rawSearch));
              }
            })
            .catch(() => {
              // benign-catch: non-critical solo challenge banner chunk failure
            });
        }
      }

      if (!urlRoomCode && ctrl.daily) {
        const storage = loadDailyChallengeState(undefined, ctrl.daily.country);
        if (getDailyResultForDate(storage, ctrl.daily.dateKey)) {
          d.modals.openTodayDailySummaryModal(ctrl.daily.country, {
            dateKey: ctrl.daily.dateKey,
            challenger: ctrl.daily,
          });
        }
      } else if (!urlRoomCode && launchMode) {
        clearUrlModeParam();
        if (launchMode === "daily") {
          bridge.startDaily(st.cc, undefined, false);
        } else {
          const targetCountry = st.cc;
          bridge.withSession((c) => c.createHostSession({ soloMode: true }), {
            prefetch: () => bridge.prefetch("solo", targetCountry),
          });
        }
      }
    },
    tryAutoRejoin(savedSession, onAutoRejoin) {
      if (
        savedSession &&
        isValidReconnectToken(savedSession.reconnectToken) &&
        urlRoomCode &&
        sanitizeRoomCode(savedSession.roomCode) === urlRoomCode
      ) {
        onAutoRejoin(savedSession);
        return true;
      }
      return false;
    },
  };

  return ctrl;
}
