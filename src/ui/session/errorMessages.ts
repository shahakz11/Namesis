/**
 * Wire/join/kick error localization helpers for in-room and home join flows.
 */

import { hasTranslationKey, type TranslationKey, t } from "@/i18n";
import { INVALID_REJOIN_REASON } from "@/network/storageKeys";
import {
  type HostToClientMessage,
  type JoinRejectReasonCode,
  type KickReasonCode,
  MAX_PLAYERS_PER_ROOM,
  MAX_SPECTATORS_PER_ROOM,
} from "@/types";
import type { HomeErrorDescriptor } from "./types";

export function isInvalidReconnectTokenReason(
  ack: Pick<Extract<HostToClientMessage, { type: "JOIN_ACK" }>, "reasonCode" | "reason">,
): boolean {
  if (ack.reasonCode !== undefined) {
    return ack.reasonCode === "INVALID_REJOIN";
  }
  const reason = ack.reason;
  if (!reason) return false;
  return (
    reason === INVALID_REJOIN_REASON ||
    reason === t("wj.INVALID_REJOIN") ||
    reason.includes("\u05D0\u05E1\u05D9\u05DE\u05D5\u05DF") ||
    reason.toLowerCase().includes("reconnect token") ||
    reason.includes(
      "\u05DC\u05E9\u05D7\u05D6\u05E8 \u05D0\u05EA \u05D4\u05D7\u05D9\u05D1\u05D5\u05E8 \u05D4\u05E7\u05D5\u05D3\u05DD",
    )
  );
}

export function localizeJoinRejectCode(code: JoinRejectReasonCode, canSpectate: boolean): string {
  if (code === "CLAIM_SEAT_REJECTED") return t("we.CLAIM_SEAT_REJECTED");
  if (code === "ROOM_LOCKED") return t(canSpectate ? "wj.ROOM_LOCKED_SPEC" : "wj.ROOM_LOCKED");
  if (code === "ROOM_FULL") {
    return t(canSpectate ? "wj.ROOM_FULL_SPEC" : "wj.ROOM_FULL", { max: MAX_PLAYERS_PER_ROOM });
  }
  if (code === "SPECTATORS_FULL") {
    return t("wj.SPECTATORS_FULL", { max: MAX_SPECTATORS_PER_ROOM });
  }
  return t(`wj.${code}` as TranslationKey);
}

function localizeJoinRejectReason(
  ack: Pick<
    Extract<HostToClientMessage, { type: "JOIN_ACK" }>,
    "reasonCode" | "reason" | "canSpectate"
  >,
): string {
  if (ack.reasonCode && hasTranslationKey(`wj.${ack.reasonCode}`)) {
    return localizeJoinRejectCode(ack.reasonCode, Boolean(ack.canSpectate));
  }
  if (isInvalidReconnectTokenReason(ack)) {
    return t("wj.INVALID_REJOIN");
  }
  return ack.reason || t("we.JOIN_REJECTED");
}

export function localizeKickReason(reason?: string, reasonCode?: KickReasonCode): string {
  if (reasonCode === "HOST_KICKED") return t("wk.host");
  return reason || t("wk.default");
}

export function localizeWireError(
  code: string,
  fallbackMessage: string,
  context: "home" | "room",
): string {
  if (code === "UNSUPPORTED") return t("we.CLAIM_SEAT_REJECTED");
  const errKey = `we.${code}`;
  if (hasTranslationKey(errKey)) return t(errKey);
  if (hasTranslationKey(`wj.${code}`)) {
    return localizeJoinRejectCode(code as JoinRejectReasonCode, false);
  }
  return fallbackMessage || t(context === "home" ? "we.homeDef" : "we.roomDef");
}

export function resolveHomeErrorMessage(error: HomeErrorDescriptor | null): string {
  if (!error) return "";
  switch (error.kind) {
    case "i18n":
      return t(error.key);
    case "joinReject":
      return localizeJoinRejectReason(error.ack);
    case "wireError":
      return localizeWireError(error.code, error.message, "home");
  }
}
