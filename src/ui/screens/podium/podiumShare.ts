/**
 * Podium screen share payload builders, scorecard image sharing, and non-daily
 * multi-channel share controls.
 */

import { CANONICAL_ORIGIN } from "@/config/site";
import type { CountryCalibration } from "@/engine/calibration";
import {
  isValidSoloChallengeConstraintMode,
  type SoloChallengeConstraintMode,
} from "@/engine/soloSeedFormat";
import { getLocale, t, tLocale } from "@/i18n";
import { buildSoloChallengeUrl } from "@/network/soloChallengeUrl";
import { buildCountryShareUrl, buildDailyChallengeUrl, sanitizeBaseUrl } from "@/network/url";
import type { SoloChallengeDeepLink, SoloRarestNameRecord } from "@/types";
import {
  type GameCountry,
  getOwnRecordValue,
  type RoomState,
  resolveRoundDurationSec,
  type UiLocale,
} from "@/types";
import { shareOrDownloadScorecard } from "@/ui/share/scorecardExport";
import { buildRoomScorecardModel } from "@/ui/share/scorecardModel";
import { formatShareSummary } from "@/ui/share/shareSummary";
import { createScorecardShareButton } from "../../components/scorecardShareButton";
import {
  createShareActionRow,
  type ShareActionRowHandle,
  type ShareIntentPayload,
} from "../../shareIntents";
import type { PodiumDailyChallengeInfo } from "./dailySummaryCard";

export interface PodiumSoloChallengeInfo {
  seed: string;
  roundsCount: 3 | 5 | 7;
  constraintMode: SoloChallengeConstraintMode;
  challenger?: SoloChallengeDeepLink | null;
}

interface PodiumShareOptions {
  room: RoomState;
  country: GameCountry;
  calibration: CountryCalibration;
  localPlayerId: string | null;
  shareUrl: string;
  soloMode: boolean;
  locale?: UiLocale;
  isNewBestScore?: boolean;
  soloMatchRarestName?: SoloRarestNameRecord | null;
  dailyChallenge: PodiumDailyChallengeInfo | null;
  soloChallenge?: PodiumSoloChallengeInfo | null;
  onNotify: (message: string) => void;
}

interface PodiumShareView {
  getSharePayload: () => ShareIntentPayload;
  shareScorecardImage: () => Promise<void>;
  shareImageBtnWrapper: HTMLElement | null;
  shareRow: ShareActionRowHandle | null;
  dispose: () => void;
}

export function createPodiumShare(options: PodiumShareOptions): PodiumShareView {
  const {
    room,
    country,
    calibration,
    localPlayerId,
    shareUrl,
    soloMode,
    dailyChallenge,
    soloChallenge = null,
    onNotify,
  } = options;

  const hasSoloChallengeLink = Boolean(
    soloMode &&
      !dailyChallenge &&
      soloChallenge &&
      isValidSoloChallengeConstraintMode(soloChallenge.constraintMode),
  );

  const buildPodiumShareContext = () => {
    const cleanShareUrl = sanitizeBaseUrl(shareUrl) ?? CANONICAL_ORIGIN;
    const localPlayer = localPlayerId ? getOwnRecordValue(room.players, localPlayerId) : undefined;
    const localPlayerNickname = localPlayer?.nickname?.trim();
    const localPlayerScore = localPlayer?.score ?? 0;
    const defaultPlayerNick = t("app.defaultPlayerNick");
    const heDefaultPlayerNick = tLocale("he", "app.defaultPlayerNick");
    const challengerName =
      localPlayerNickname &&
      localPlayerNickname !== defaultPlayerNick &&
      localPlayerNickname !== heDefaultPlayerNick &&
      localPlayerNickname !== "Player"
        ? localPlayerNickname
        : undefined;
    const activeLocale = options.locale ?? getLocale();
    const dailyDeepLinkUrl = dailyChallenge
      ? buildDailyChallengeUrl(cleanShareUrl, {
          dateKey: dailyChallenge.dateKey,
          country,
          targetScore: dailyChallenge.score,
          challengerName,
          locale: activeLocale,
        })
      : null;
    const soloChallengeDeepLinkUrl =
      hasSoloChallengeLink && soloChallenge
        ? buildSoloChallengeUrl(cleanShareUrl, {
            seed: soloChallenge.seed,
            country,
            roundsCount: soloChallenge.roundsCount,
            constraintMode: soloChallenge.constraintMode,
            targetScore: localPlayerScore,
            roundDurationSec: resolveRoundDurationSec(room.settings.roundDurationSec, {
              soloMode: true,
              dailyChallenge: false,
            }),
            finalRoundMultiplier: room.settings.finalRoundMultiplier !== false,
            challengerName,
            locale: activeLocale,
          })
        : null;
    const countryShareUrl =
      buildCountryShareUrl(cleanShareUrl, country, activeLocale) ?? cleanShareUrl;
    const targetUrl = dailyChallenge
      ? (dailyDeepLinkUrl ?? countryShareUrl)
      : (soloChallengeDeepLinkUrl ?? countryShareUrl);
    const scorecardShareUrl = dailyChallenge
      ? (dailyDeepLinkUrl ?? cleanShareUrl)
      : (soloChallengeDeepLinkUrl ?? cleanShareUrl);
    const isArchiveDaily = Boolean(dailyChallenge?.isArchive);

    const baseDailyOptions = dailyChallenge
      ? {
          puzzleNumber: dailyChallenge.puzzleNumber,
          streak: isArchiveDaily ? 0 : dailyChallenge.streak,
          rounds: dailyChallenge.rounds,
          score: dailyChallenge.score,
          isArchive: isArchiveDaily,
        }
      : null;

    const soloOptions = soloMode
      ? {
          soloMode: true,
          soloPlayerId: localPlayerId,
          soloRarestName: options.soloMatchRarestName,
          isNewBestScore: options.isNewBestScore,
        }
      : undefined;

    const summaryOptions = baseDailyOptions
      ? {
          soloMode: true,
          soloPlayerId: localPlayerId,
          dailyChallenge: baseDailyOptions,
        }
      : soloOptions;

    const scorecardOptions = baseDailyOptions
      ? {
          soloMode: true,
          soloPlayerId: localPlayerId,
          dailyChallenge: baseDailyOptions,
        }
      : soloOptions;

    return {
      activeLocale,
      cleanShareUrl,
      targetUrl,
      scorecardShareUrl,
      soloChallengeDeepLinkUrl,
      summaryOptions,
      scorecardOptions,
    };
  };

  const getSharePayload = (): ShareIntentPayload => {
    const { activeLocale, cleanShareUrl, targetUrl, soloChallengeDeepLinkUrl, summaryOptions } =
      buildPodiumShareContext();
    const summaryUrl = dailyChallenge || soloChallengeDeepLinkUrl ? targetUrl : cleanShareUrl;
    const summary = formatShareSummary(room, summaryUrl, summaryOptions, calibration, activeLocale);

    const isTeamMode =
      !dailyChallenge &&
      !soloMode &&
      room.settings.teamMode === true &&
      Boolean(room.teams && Object.keys(room.teams).length > 0);

    return {
      title: dailyChallenge
        ? `Namesis #${dailyChallenge.puzzleNumber}`
        : soloMode
          ? t("podium.shareTitleSolo")
          : isTeamMode
            ? t("podium.shareTitleTeam")
            : t("podium.shareTitleGame"),
      text: summary,
      url: targetUrl,
      fallbackText: summary,
    };
  };

  const shareScorecardImage = async (): Promise<void> => {
    const { activeLocale, scorecardShareUrl, scorecardOptions } = buildPodiumShareContext();
    const model = buildRoomScorecardModel(
      room,
      scorecardShareUrl,
      scorecardOptions,
      calibration,
      activeLocale,
    );

    const outcome = await shareOrDownloadScorecard(model);
    if (outcome === "shared" || outcome === "aborted") {
      return;
    }
    onNotify(
      outcome === "downloaded" ? t("podium.scorecardDownloaded") : t("podium.scorecardFailed"),
    );
  };

  // Share Scorecard Image + Multi-Channel Direct Share Row (non-daily modes only; Daily mode renders inside #podium-daily-summary-card)
  const shareImageBtn = dailyChallenge
    ? null
    : createScorecardShareButton({
        id: "btn-share-scorecard-image",
        label: t("podium.shareScorecardImage"),
        variant: "podium",
        onClick: shareScorecardImage,
      });

  const shareRow = dailyChallenge
    ? null
    : createShareActionRow({
        getPayload: getSharePayload,
        onCopied: () => {
          onNotify(hasSoloChallengeLink ? t("podium.copiedSoloChallenge") : t("podium.copiedGame"));
        },
        onPopupBlockedCopied: (message) => {
          onNotify(message);
        },
        onFailed: () => {
          onNotify(t("podium.copyFailed"));
        },
        ids: {
          container: "podium-share-row",
          whatsapp: "btn-share-summary-whatsapp",
          telegram: "btn-share-summary-telegram",
          x: "btn-share-summary-x",
          primary: "btn-share-summary",
        },
      });

  return {
    getSharePayload,
    shareScorecardImage,
    shareImageBtnWrapper: shareImageBtn?.wrapper ?? null,
    shareRow,
    dispose: () => {
      shareRow?.dispose();
    },
  };
}
