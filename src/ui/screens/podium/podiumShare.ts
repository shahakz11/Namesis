/**
 * Podium screen share payload builders, scorecard image sharing, and non-daily
 * multi-channel share controls.
 */

import { CANONICAL_ORIGIN } from "@/config/site";
import type { CountryCalibration } from "@/engine/calibration";
import { buildRoomScorecardModel, shareOrDownloadScorecard } from "@/engine/scorecardImage";
import { formatShareSummary } from "@/engine/shareSummary";
import { getLocale, t, tLocale } from "@/i18n";
import type { SoloRarestNameRecord } from "@/network/storage";
import { buildCountryShareUrl, buildDailyChallengeUrl, sanitizeBaseUrl } from "@/network/url";
import { type GameCountry, getOwnRecordValue, type RoomState, type UiLocale } from "@/types";
import { createScorecardShareButton } from "../../components/scorecardShareButton";
import {
  createShareActionRow,
  type ShareActionRowHandle,
  type ShareIntentPayload,
} from "../../shareIntents";
import type { PodiumDailyChallengeInfo } from "./dailySummaryCard";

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
    onNotify,
  } = options;

  const buildPodiumShareContext = () => {
    const cleanShareUrl = sanitizeBaseUrl(shareUrl) ?? CANONICAL_ORIGIN;
    const localPlayerNickname = localPlayerId
      ? getOwnRecordValue(room.players, localPlayerId)?.nickname?.trim()
      : undefined;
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
    const countryShareUrl =
      buildCountryShareUrl(cleanShareUrl, country, activeLocale) ?? cleanShareUrl;
    const targetUrl = dailyChallenge ? (dailyDeepLinkUrl ?? countryShareUrl) : countryShareUrl;
    const scorecardShareUrl = dailyChallenge ? (dailyDeepLinkUrl ?? cleanShareUrl) : cleanShareUrl;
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
      summaryOptions,
      scorecardOptions,
    };
  };

  const getSharePayload = (): ShareIntentPayload => {
    const { activeLocale, cleanShareUrl, targetUrl, summaryOptions } = buildPodiumShareContext();
    const summaryUrl = dailyChallenge ? targetUrl : cleanShareUrl;
    const summary = formatShareSummary(room, summaryUrl, summaryOptions, calibration, activeLocale);

    return {
      title: dailyChallenge
        ? `Namesis #${dailyChallenge.puzzleNumber}`
        : soloMode
          ? t("podium.shareTitleSolo")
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
          onNotify(t("podium.copiedGame"));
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
