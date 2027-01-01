import {
  Bot,
  Crown,
  Eye,
  Infinity as InfinityIcon,
  Plus,
  Settings,
  ShieldCheck,
  Users,
  Zap,
} from "lucide";
import { getCountryMeta } from "@/data/countryMeta";
import { getAllActiveConstraintIds, normalizeCustomConstraintPool } from "@/engine/constraints";
import { resolveTeamCount } from "@/engine/teams";
import { getLocale, getLocaleDir, t, type UiLocale } from "@/i18n";
import {
  type BotDifficulty,
  type CountryCode,
  DEFAULT_COUNTRY_CODE,
  DEFAULT_PLAYER_AVATAR,
  GAME_COUNTRIES,
  type GameCountry,
  type GameSettings,
  type PlayerAvatar,
  type ResultsAutoAdvanceSec,
  type RoomState,
  type RoundDurationSec,
  type RoundsCount,
  resolveGameCountry,
  resolveResultsAutoAdvanceSec,
  resolveRoundDurationSec,
  type TeamCount,
} from "@/types";
import {
  createPlayerIdentityBar,
  type PlayerIdentityBarView,
} from "../../components/playerIdentityBar";
import { createRadioPillGroup, type RadioPillGroupView } from "../../components/radioPillGroup";
import {
  decorativeIcon,
  el,
  icon,
  renderCountryLabel,
  setDisabledPreservingFocus,
} from "../../dom";
import type { ToastOptions } from "../../shell/toastController";
import { createCustomRuleDrawer } from "./customRuleDrawer";
import {
  getDifficultyLabel,
  getLobbyModePresets,
  LOBBY_MODE_ORDER,
  type LobbyConstraintMode,
  resolveLobbyMode,
} from "./modePresets";
import { resolveEditableAvatar } from "./playerRoster";

const HOST_NICK_DEBOUNCE_MS = 250;

const SPECTATOR_SWITCH_BASE =
  "min-h-[44px] px-3.5 rounded-2xl border flex items-center justify-between gap-3 w-full transition";
const SPECTATOR_KNOB_BASE =
  "inline-block w-5 h-5 rounded-full bg-white shadow transition-transform duration-200";

interface HostSettingsPanelOptions {
  initialRoom: RoomState;
  soloMode: boolean;
  initialHostNickname: string;
  initialBaseUrl: string;
  uiLocale?: UiLocale;
  initialPresetName?: string;
  onUpdateSettings: (patch: Partial<GameSettings>) => void;
  onToggleHostPlays: (enabled: boolean, nickname: string) => void;
  onHostNicknameChange: (nickname: string) => void;
  onUpdateAvatar?: (avatar: PlayerAvatar) => void;
  onAddBot: (count: number) => void;
  onNotify: (message: string, options?: ToastOptions) => void;
}

interface HostSettingsPanelHandle {
  settingsCard: HTMLElement;
  hostPlayerTools: HTMLElement;
  soloIdentityRow: HTMLElement | null;
  soloAvatarPicker: HTMLElement | null;
  hostNickInput: HTMLInputElement | null;
  hostPlaysSwitch: HTMLButtonElement | null;
  addOneBotBtn: HTMLButtonElement | null;
  flushHostNickChange: () => void;
  sync: (room: RoomState, botCount: number) => void;
  dispose: () => void;
}

export function createHostSettingsPanel(
  options: HostSettingsPanelOptions,
): HostSettingsPanelHandle {
  const {
    initialRoom,
    soloMode,
    initialHostNickname,
    initialBaseUrl,
    uiLocale,
    initialPresetName,
    onUpdateSettings,
    onToggleHostPlays,
    onHostNicknameChange,
    onUpdateAvatar,
    onAddBot,
    onNotify,
  } = options;

  let currentRoom = initialRoom;

  // Host Nickname Debounce
  let hostNickDebounceTimer: number | null = null;
  let pendingHostNick: string | null = null;

  const flushHostNickChange = (): void => {
    if (hostNickDebounceTimer !== null) {
      window.clearTimeout(hostNickDebounceTimer);
      hostNickDebounceTimer = null;
    }
    if (pendingHostNick !== null) {
      const nextNick = pendingHostNick;
      pendingHostNick = null;
      onHostNicknameChange(nextNick);
    }
  };

  const scheduleHostNickChange = (value: string): void => {
    pendingHostNick = value;
    if (hostNickDebounceTimer !== null) {
      window.clearTimeout(hostNickDebounceTimer);
    }
    hostNickDebounceTimer = window.setTimeout(() => {
      hostNickDebounceTimer = null;
      flushHostNickChange();
    }, HOST_NICK_DEBOUNCE_MS);
  };

  const commitHostNickImmediately = (value: string): void => {
    if (hostNickDebounceTimer !== null) {
      window.clearTimeout(hostNickDebounceTimer);
      hostNickDebounceTimer = null;
    }
    pendingHostNick = null;
    onHostNicknameChange(value);
  };

  let hostPlaysSwitch: HTMLButtonElement | null = null;
  let hostNickRow: HTMLElement | null = null;
  let hostNickInput: HTMLInputElement | null = null;
  let addOneBotBtn: HTMLButtonElement | null = null;
  let addThreeBotsBtn: HTMLButtonElement | null = null;
  let soloIdentityRow: HTMLElement | null = null;
  let soloAvatarPicker: HTMLElement | null = null;

  const initialHostPlayer = Object.values(initialRoom.players).find((p) => p.isHost) ?? null;
  const initialHostAvatar: PlayerAvatar = initialHostPlayer
    ? resolveEditableAvatar(initialHostPlayer)
    : { ...DEFAULT_PLAYER_AVATAR };

  const identityBar: PlayerIdentityBarView = createPlayerIdentityBar({
    inputId: "inp-host-nick",
    inputName: soloMode ? "soloNickname" : undefined,
    placeholder: soloMode ? t("lobby.defaultPlayerNick") : t("lobby.hostNickPlaceholder"),
    initialNickname: initialHostNickname,
    enterKeyHint: "done",
    blurOnEnter: true,
    inputClassName:
      "namesis-input w-full min-h-[48px] rounded-2xl bg-slate-950/75 focus:border-amber-400 ps-4 pe-12 text-base sm:text-sm font-bold text-white placeholder:text-slate-400 transition-colors",
    randomNickId: soloMode ? "btn-solo-nick-random" : "btn-host-nick-random",
    avatar: {
      previewId: soloMode ? "solo-avatar-preview" : "host-avatar-preview",
      toggleId: soloMode ? "btn-solo-avatar-toggle" : "btn-host-avatar-toggle",
      pickerId: soloMode ? "solo-avatar-picker" : "host-avatar-picker",
      initialValue: initialHostAvatar,
      compact: !soloMode,
      toggleBorderClass: soloMode ? "border-slate-700/75" : "border-slate-600/70",
      onChange: (next) => {
        onUpdateAvatar?.(next);
      },
      onError: (message) => {
        onNotify(message);
      },
    },
    onNicknameInput: scheduleHostNickChange,
    onNicknameBlur: flushHostNickChange,
    onNicknameRolled: commitHostNickImmediately,
  });
  hostNickInput = identityBar.input;

  const hostPlayerTools = el("div", { className: "space-y-3 pt-1" });

  if (!soloMode) {
    hostNickRow = el(
      "div",
      { className: initialRoom.settings.hostPlays ? "space-y-1.5" : "hidden space-y-1.5" },
      el("label", {
        className: "block text-xs font-bold text-slate-300",
        text: t("lobby.hostNickLabel"),
        attrs: { for: "inp-host-nick" },
      }),
      identityBar.row,
      identityBar.picker,
    );

    const switchKnob = el("span", {
      className:
        "inline-block w-5 h-5 rounded-full bg-white shadow transition-transform duration-200 translate-x-0",
    });

    hostPlaysSwitch = el(
      "button",
      {
        id: "btn-toggle-host-plays",
        className:
          "min-h-[44px] px-3 rounded-2xl border flex items-center justify-between gap-3 w-full transition",
        attrs: {
          type: "button",
          role: "switch",
          "aria-checked": String(initialRoom.settings.hostPlays),
        },
        on: {
          click: () => {
            const next = !currentRoom.settings.hostPlays;
            onToggleHostPlays(next, hostNickInput?.value.trim() || t("lobby.defaultHostNick"));
          },
        },
      },
      el(
        "span",
        { className: "flex items-center gap-2 text-sm font-bold text-white" },
        icon(Crown, "w-4 h-4 text-amber-300"),
        el("span", { text: t("lobby.hostAlsoPlays") }),
      ),
      el(
        "span",
        {
          className:
            "namesis-switch-track w-11 h-6 rounded-full inline-flex items-center justify-start transition-colors",
          dataset: {
            switchTrack: "true",
            checked: String(initialRoom.settings.hostPlays),
          },
        },
        switchKnob,
      ),
    );

    addOneBotBtn = el(
      "button",
      {
        id: "btn-add-bot",
        className:
          "flex-1 min-h-[44px] rounded-xl bg-violet-500/20 hover:bg-violet-500/30 border border-violet-400/40 text-violet-100 font-bold text-sm px-3 inline-flex items-center justify-center gap-1.5 disabled:opacity-45 transition",
        attrs: { type: "button" },
        on: { click: () => onAddBot(1) },
      },
      icon(Plus, "w-4 h-4"),
      icon(Bot, "w-4 h-4"),
      el("span", { text: t("lobby.addBot") }),
    );

    addThreeBotsBtn = el(
      "button",
      {
        id: "btn-add-3-bots",
        className:
          "flex-1 min-h-[44px] rounded-xl bg-slate-800/85 hover:bg-slate-700/85 border border-slate-600/70 text-slate-100 font-bold text-sm px-3 inline-flex items-center justify-center gap-1.5 disabled:opacity-45 transition",
        attrs: { type: "button" },
        on: { click: () => onAddBot(3) },
      },
      icon(Plus, "w-4 h-4"),
      icon(Bot, "w-4 h-4 text-violet-300"),
      el("span", { text: t("lobby.addThreeBots") }),
    );

    hostPlayerTools.append(
      hostPlaysSwitch,
      hostNickRow,
      el("div", { className: "flex items-center gap-2" }, addOneBotBtn, addThreeBotsBtn),
    );
  } else {
    soloIdentityRow = identityBar.row;
    soloAvatarPicker = identityBar.picker;

    addOneBotBtn = el(
      "button",
      {
        id: "btn-add-bot",
        className:
          "min-h-[44px] rounded-full bg-white/[0.04] hover:bg-white/[0.09] disabled:opacity-45 border border-dashed border-slate-500/70 px-3.5 inline-flex items-center justify-center gap-1 text-xs font-bold text-slate-200 transition",
        attrs: { type: "button" },
        on: { click: () => onAddBot(1) },
      },
      icon(Plus, "w-3.5 h-3.5"),
      el("span", { text: t("lobby.addBot") }),
    );
  }

  const pillClass = (active: boolean): string =>
    soloMode
      ? active
        ? "min-h-[44px] px-2 rounded-xl font-bold text-xs sm:text-sm bg-amber-400 text-slate-950 shadow-sm transition"
        : "min-h-[44px] px-2 rounded-xl font-semibold text-xs sm:text-sm text-slate-300 hover:text-white hover:bg-white/5 transition"
      : active
        ? "min-h-[44px] px-2.5 rounded-xl font-bold text-sm bg-amber-400 text-slate-950 border border-amber-300 shadow transition"
        : "min-h-[44px] px-2.5 rounded-xl font-bold text-sm bg-slate-900/75 hover:bg-slate-800 text-slate-200 border border-slate-700/80 transition";

  const getRoomCountry = (room: RoomState = currentRoom): CountryCode =>
    room.settings.country ?? DEFAULT_COUNTRY_CODE;

  const customRuleDrawer = createCustomRuleDrawer({
    initialRoom,
    soloMode,
    initialBaseUrl,
    uiLocale,
    initialPresetName,
    onUpdateSettings,
    onNotify,
  });

  const modeBtns = new Map<LobbyConstraintMode, HTMLButtonElement>();
  const countryBtns = new Map<GameCountry, HTMLButtonElement>();

  const initialCountry = getRoomCountry(initialRoom);
  const initialPresets = getLobbyModePresets(initialCountry);
  const initialMode = resolveLobbyMode(initialRoom.settings.constraintMode);

  const groupClass = soloMode
    ? "grid grid-cols-2 sm:grid-cols-4 gap-1 bg-slate-950/75 p-1 rounded-2xl border border-white/10"
    : "grid grid-cols-2 sm:grid-cols-4 gap-2";

  const modeGroup = el("div", {
    id: "mode-selector-group",
    className: groupClass,
    attrs: { role: "group", "aria-label": t("lobby.gameModeLabel") },
  });

  for (const mode of LOBBY_MODE_ORDER) {
    const active = initialMode === mode;
    const modePreset = initialPresets[mode];
    const btn = el(
      "button",
      {
        id: `btn-mode-${mode}`,
        className: pillClass(active),
        attrs: {
          type: "button",
          "aria-pressed": String(active),
          ...(mode === "custom"
            ? {
                "aria-controls": "custom-rule-pool-drawer",
                "aria-expanded": String(active),
              }
            : {}),
        },
        dataset: { constraintMode: mode },
        on: {
          click: () => {
            if (mode === "custom") {
              const roomCountry = getRoomCountry();
              const existingPool = normalizeCustomConstraintPool(
                currentRoom.settings.customConstraintPool,
                roomCountry,
              );
              const nextPool =
                existingPool.length > 0
                  ? existingPool
                  : [...getAllActiveConstraintIds(roomCountry)];
              customRuleDrawer.applyPool(nextPool);
              return;
            }
            customRuleDrawer.clearGuardrail();
            onUpdateSettings({ constraintMode: mode });
          },
        },
      },
      modePreset.label,
      ...(modePreset.glyph ? [" ", decorativeIcon(modePreset.glyph)] : []),
    );
    modeBtns.set(mode, btn);
    modeGroup.appendChild(btn);
  }

  const modePreviewTier = el("span", {
    id: "mode-preview-tier",
  });
  const modePreviewText = el("p", {
    id: "mode-preview-text",
    className: "text-xs leading-relaxed text-slate-300 break-words",
  });

  const modePreviewBox = el(
    "div",
    {
      id: "mode-preview-box",
      className:
        "rounded-2xl border border-slate-700/75 bg-slate-900/65 px-3.5 py-2.5 space-y-1.5 text-start",
      attrs: { dir: getLocaleDir(), lang: getLocale() },
    },
    el("div", { className: "flex items-center justify-between gap-2 flex-wrap" }, modePreviewTier),
    modePreviewText,
  );

  const updateModePreview = (mode: LobbyConstraintMode): void => {
    const country = getRoomCountry();
    const preset = getLobbyModePresets(country)[mode];
    modePreviewBox.hidden = mode === "custom";
    modePreviewBox.setAttribute("dir", getLocaleDir());
    modePreviewBox.setAttribute("lang", getLocale());
    modePreviewTier.replaceChildren(
      preset.tierLabel,
      ...(preset.glyph ? [" ", decorativeIcon(preset.glyph)] : []),
    );
    modePreviewTier.className = `inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full border text-[11px] font-bold shrink-0 ${preset.tierClass}`;
    modePreviewTier.dataset["modeTier"] = mode;
    modePreviewText.textContent = preset.preview;
  };
  updateModePreview(initialMode);

  const countryGroup = el("div", {
    id: "lobby-country-selector",
    className: soloMode
      ? "grid grid-cols-2 gap-1 bg-slate-950/75 p-1 rounded-2xl border border-white/10"
      : "grid grid-cols-2 gap-2",
    attrs: { role: "group", "aria-label": t("lobby.countryLabel") },
  });
  for (const code of GAME_COUNTRIES) {
    const active = initialCountry === code;
    const meta = getCountryMeta(code);
    const btn = el(
      "button",
      {
        id: `btn-lobby-country-${code}`,
        className: pillClass(active),
        attrs: {
          type: "button",
          "aria-pressed": String(active),
        },
        dataset: { lobbyCountry: code },
        on: {
          click: () => {
            if (resolveGameCountry(currentRoom.settings.country) === code) return;
            onUpdateSettings({ country: code });
          },
        },
      },
      renderCountryLabel({
        flag: meta.flag,
        shortLabel: code === "US" ? t("country.us.short") : t("country.il.short"),
      }),
    );
    countryBtns.set(code, btn);
    countryGroup.appendChild(btn);
  }

  const roundsGroup: RadioPillGroupView<RoundsCount> = createRadioPillGroup<RoundsCount>({
    legend: t("lobby.rounds.legend"),
    name: "lobby-rounds",
    value: initialRoom.settings.roundsCount,
    compact: soloMode,
    options: [
      { value: 3, label: t("lobby.rounds.3") },
      { value: 5, label: t("lobby.rounds.5") },
      { value: 7, label: t("lobby.rounds.7") },
    ],
    onChange: (roundsCount) => onUpdateSettings({ roundsCount }),
  });

  const timerGroup: RadioPillGroupView<RoundDurationSec> = createRadioPillGroup<RoundDurationSec>({
    legend: t("lobby.timer.legend"),
    name: "lobby-timer",
    value: resolveRoundDurationSec(initialRoom.settings.roundDurationSec, { soloMode }),
    compact: soloMode,
    columns: soloMode ? 4 : 3,
    options: [
      ...(soloMode
        ? [{ value: 0 as const, label: t("lobby.timer.untimed"), iconNode: InfinityIcon }]
        : []),
      { value: 20, label: t("lobby.timer.sec", { sec: 20 }) },
      { value: 30, label: t("lobby.timer.sec", { sec: 30 }) },
      { value: 45, label: t("lobby.timer.sec", { sec: 45 }) },
    ],
    onChange: (roundDurationSec) => onUpdateSettings({ roundDurationSec }),
  });

  let resultsAutoAdvanceGroup: RadioPillGroupView<ResultsAutoAdvanceSec> | null = null;
  if (!soloMode) {
    resultsAutoAdvanceGroup = createRadioPillGroup<ResultsAutoAdvanceSec>({
      legend: t("lobby.autoAdvance.legend"),
      name: "lobby-results-auto-advance",
      value: resolveResultsAutoAdvanceSec(initialRoom.settings, { soloMode }),
      columns: 4,
      options: [
        { value: 0, label: t("lobby.autoAdvance.manual") },
        { value: 10, label: t("lobby.timer.sec", { sec: 10 }) },
        { value: 15, label: t("lobby.timer.sec", { sec: 15 }) },
        { value: 20, label: t("lobby.timer.sec", { sec: 20 }) },
      ],
      onChange: (resultsAutoAdvanceSec) => onUpdateSettings({ resultsAutoAdvanceSec }),
    });
  }

  const diffGroup: RadioPillGroupView<BotDifficulty> = createRadioPillGroup<BotDifficulty>({
    legend: t("lobby.botDiff.legend"),
    name: "lobby-bot-difficulty",
    value: initialRoom.settings.botDifficulty,
    compact: soloMode,
    options: [
      { value: "easy", label: getDifficultyLabel("easy") },
      { value: "medium", label: getDifficultyLabel("medium") },
      { value: "hard", label: getDifficultyLabel("hard") },
    ],
    onChange: (botDifficulty) => onUpdateSettings({ botDifficulty }),
  });

  const initialFinalRoundMultiplier = initialRoom.settings.finalRoundMultiplier !== false;
  const finalMultKnob = el("span", {
    className: `${SPECTATOR_KNOB_BASE} translate-x-0`,
  });
  const finalRoundMultiplierSwitch = el(
    "button",
    {
      id: "btn-toggle-final-round-multiplier",
      className: SPECTATOR_SWITCH_BASE,
      attrs: {
        type: "button",
        role: "switch",
        "aria-checked": String(initialFinalRoundMultiplier),
      },
      on: {
        click: () => {
          const next = currentRoom.settings.finalRoundMultiplier === false;
          onUpdateSettings({ finalRoundMultiplier: next });
        },
      },
    },
    el(
      "span",
      { className: "flex items-center gap-2 text-sm font-bold text-white" },
      icon(Zap, "w-4 h-4 text-amber-300"),
      el(
        "span",
        {},
        t("lobby.finalRoundMultiplierPrefix"),
        el("bdi", { attrs: { dir: "ltr" }, text: "2×" }),
      ),
    ),
    el(
      "span",
      {
        className:
          "namesis-switch-track w-11 h-6 rounded-full inline-flex items-center justify-start transition-colors",
        dataset: {
          switchTrack: "true",
          checked: String(initialFinalRoundMultiplier),
        },
      },
      finalMultKnob,
    ),
  );

  let allowSpectatorsSwitch: HTMLButtonElement | null = null;
  let friendlyNicknamesSwitch: HTMLButtonElement | null = null;
  let playFormatSection: HTMLElement | null = null;
  let squadCountSection: HTMLElement | null = null;
  let ffaFormatBtn: HTMLButtonElement | null = null;
  let teamFormatBtn: HTMLButtonElement | null = null;
  const teamCountBtns = new Map<TeamCount, HTMLButtonElement>();

  if (!soloMode) {
    const initialTeamMode = initialRoom.settings.teamMode === true;
    const initialTeamCount = resolveTeamCount(initialRoom.settings.teamCount);

    ffaFormatBtn = el("button", {
      id: "btn-play-format-ffa",
      className: pillClass(!initialTeamMode),
      text: t("lobby.formatFfa"),
      attrs: { type: "button", "aria-pressed": String(!initialTeamMode) },
      on: {
        click: () => {
          onUpdateSettings({ teamMode: false });
        },
      },
    });

    teamFormatBtn = el(
      "button",
      {
        id: "btn-play-format-team",
        className: `${pillClass(initialTeamMode)} inline-flex items-center justify-center gap-1.5`,
        attrs: { type: "button", "aria-pressed": String(initialTeamMode) },
        on: {
          click: () => {
            onUpdateSettings({
              teamMode: true,
              teamCount: resolveTeamCount(currentRoom.settings.teamCount),
            });
          },
        },
      },
      icon(Users, "w-4 h-4 shrink-0"),
      el("span", { text: t("lobby.formatTeam") }),
    );

    playFormatSection = el(
      "div",
      { className: "space-y-2" },
      el("div", {
        className: "text-xs font-bold text-slate-300",
        text: t("lobby.playFormatLabel"),
      }),
      el(
        "div",
        {
          id: "play-format-group",
          className: "grid grid-cols-2 gap-2",
          attrs: { role: "group", "aria-label": t("lobby.playFormatLabel") },
        },
        ffaFormatBtn,
        teamFormatBtn,
      ),
    );

    const teamCountGroup = el("div", {
      id: "team-count-group",
      className: "grid grid-cols-3 gap-2",
      attrs: { role: "group", "aria-label": t("lobby.squadsCountLabel") },
    });
    for (const count of [2, 3, 4] as const) {
      const active = initialTeamCount === count;
      const btn = el("button", {
        id: `btn-team-count-${count}`,
        className: pillClass(active),
        text: t("lobby.teamsCountOption", { count }),
        attrs: { type: "button", "aria-pressed": String(active) },
        on: {
          click: () => {
            onUpdateSettings({ teamMode: true, teamCount: count });
          },
        },
      });
      teamCountBtns.set(count, btn);
      teamCountGroup.appendChild(btn);
    }

    squadCountSection = el(
      "div",
      {
        id: "squad-count-section",
        className: "space-y-2",
        attrs: { hidden: !initialTeamMode },
      },
      el("div", {
        className: "text-xs font-bold text-slate-300",
        text: t("lobby.squadsCountLabel"),
      }),
      teamCountGroup,
    );

    const initialAllowSpectators = initialRoom.settings.allowSpectators !== false;
    const specKnob = el("span", {
      className: `${SPECTATOR_KNOB_BASE} translate-x-0`,
    });
    allowSpectatorsSwitch = el(
      "button",
      {
        id: "btn-toggle-allow-spectators",
        className: SPECTATOR_SWITCH_BASE,
        attrs: {
          type: "button",
          role: "switch",
          "aria-checked": String(initialAllowSpectators),
        },
        on: {
          click: () => {
            const next = currentRoom.settings.allowSpectators === false;
            onUpdateSettings({ allowSpectators: next });
          },
        },
      },
      el(
        "span",
        { className: "flex items-center gap-2 text-sm font-bold text-white" },
        icon(Eye, "w-4 h-4 text-cyan-300"),
        el("span", { text: t("lobby.allowSpectators") }),
      ),
      el(
        "span",
        {
          className:
            "namesis-switch-track w-11 h-6 rounded-full inline-flex items-center justify-start transition-colors",
          dataset: {
            switchTrack: "true",
            checked: String(initialAllowSpectators),
          },
        },
        specKnob,
      ),
    );

    const initialFriendlyNicknames = initialRoom.settings.friendlyNicknames === true;
    const friendlyNickKnob = el("span", {
      className: `${SPECTATOR_KNOB_BASE} translate-x-0`,
    });
    friendlyNicknamesSwitch = el(
      "button",
      {
        id: "btn-toggle-friendly-nicknames",
        className: SPECTATOR_SWITCH_BASE,
        attrs: {
          type: "button",
          role: "switch",
          "aria-checked": String(initialFriendlyNicknames),
          "aria-label": t("lobby.friendlyNicknames"),
        },
        on: {
          click: () => {
            const next = currentRoom.settings.friendlyNicknames !== true;
            onUpdateSettings({ friendlyNicknames: next });
          },
        },
      },
      el(
        "span",
        { className: "flex items-center gap-2 text-sm font-bold text-white" },
        icon(ShieldCheck, "w-4 h-4 text-emerald-300"),
        el("span", { text: t("lobby.friendlyNicknames") }),
      ),
      el(
        "span",
        {
          className:
            "namesis-switch-track w-11 h-6 rounded-full inline-flex items-center justify-start transition-colors",
          dataset: {
            switchTrack: "true",
            checked: String(initialFriendlyNicknames),
          },
        },
        friendlyNickKnob,
      ),
    );
  }

  const settingsCard = el(
    "section",
    {
      className: soloMode
        ? "glass-card rounded-3xl p-4 space-y-2.5"
        : "glass-card rounded-3xl p-5 space-y-4",
    },
    el(
      "div",
      { className: "flex items-center gap-2" },
      icon(Settings, "w-5 h-5 text-amber-300"),
      el("h2", {
        className: soloMode
          ? "text-base sm:text-lg font-black text-white"
          : "text-lg font-black text-white",
        text: t("lobby.settingsHeading"),
      }),
    ),
    ...(playFormatSection ? [playFormatSection] : []),
    ...(squadCountSection ? [squadCountSection] : []),
    el(
      "div",
      { className: "space-y-2" },
      el("div", {
        className: "text-xs font-bold text-slate-300",
        text: t("lobby.countryLabel"),
      }),
      countryGroup,
    ),
    el(
      "div",
      { className: "space-y-2" },
      el("div", {
        className: "text-xs font-bold text-slate-300",
        text: t("lobby.gameModeLabel"),
      }),
      modeGroup,
      modePreviewBox,
      customRuleDrawer.element,
    ),
    roundsGroup.element,
    timerGroup.element,
    ...(resultsAutoAdvanceGroup ? [resultsAutoAdvanceGroup.element] : []),
    diffGroup.element,
    finalRoundMultiplierSwitch,
    ...(allowSpectatorsSwitch ? [allowSpectatorsSwitch] : []),
    ...(friendlyNicknamesSwitch ? [friendlyNicknamesSwitch] : []),
  );

  const sync = (room: RoomState, botCount: number): void => {
    currentRoom = room;
    const activeMode = resolveLobbyMode(room.settings.constraintMode);

    if (hostPlaysSwitch) {
      const active = room.settings.hostPlays;
      hostPlaysSwitch.setAttribute("aria-checked", String(active));
      hostPlaysSwitch.className = active
        ? "min-h-[44px] px-3.5 rounded-2xl border border-amber-400/50 bg-amber-400/15 flex items-center justify-between gap-3 w-full transition"
        : "min-h-[44px] px-3.5 rounded-2xl border border-slate-400/80 bg-slate-900/65 flex items-center justify-between gap-3 w-full transition";

      const track = hostPlaysSwitch.querySelector<HTMLElement>("[data-switch-track]");
      const knob = track?.firstElementChild as HTMLElement | null;
      if (track && knob) {
        track.dataset["checked"] = String(active);
        track.className =
          "namesis-switch-track w-11 h-6 rounded-full inline-flex items-center justify-start transition-colors";
        knob.className = `inline-block w-5 h-5 rounded-full bg-white shadow transition-transform duration-200 ${active ? "rtl:-translate-x-5 ltr:translate-x-5" : "translate-x-0"}`;
      }
    }

    if (hostNickRow) {
      hostNickRow.classList.toggle("hidden", !room.settings.hostPlays);
    }

    const hostPlayer = Object.values(room.players).find((p) => p.isHost);
    if (hostPlayer) {
      identityBar.setAvatar(resolveEditableAvatar(hostPlayer));
    }

    const getBotDisabledFocusFallbacks = (): ReadonlyArray<HTMLElement | null | undefined> => [
      hostPlaysSwitch,
      hostNickInput,
      modeBtns.values().next().value ?? null,
      typeof document !== "undefined" ? document.getElementById("main-content") : null,
    ];
    const botsFull = botCount >= 6;
    if (addOneBotBtn) {
      setDisabledPreservingFocus(addOneBotBtn, botsFull, ...getBotDisabledFocusFallbacks());
    }
    if (addThreeBotsBtn) {
      setDisabledPreservingFocus(addThreeBotsBtn, botsFull, ...getBotDisabledFocusFallbacks());
    }

    for (const [mode, btn] of modeBtns) {
      const isActive = activeMode === mode;
      btn.className = pillClass(isActive);
      btn.setAttribute("aria-pressed", String(isActive));
      if (mode === "custom") {
        btn.setAttribute("aria-expanded", String(isActive));
      }
    }
    updateModePreview(activeMode);
    customRuleDrawer.sync(room, activeMode);

    const activeCountry = resolveGameCountry(room.settings.country);
    for (const [code, btn] of countryBtns) {
      const isActive = activeCountry === code;
      btn.className = pillClass(isActive);
      btn.setAttribute("aria-pressed", String(isActive));
    }
    if (ffaFormatBtn && teamFormatBtn && squadCountSection) {
      const isTeamMode = room.settings.teamMode === true;
      const activeTeamCount = resolveTeamCount(room.settings.teamCount);
      ffaFormatBtn.className = pillClass(!isTeamMode);
      ffaFormatBtn.setAttribute("aria-pressed", String(!isTeamMode));
      teamFormatBtn.className = `${pillClass(isTeamMode)} inline-flex items-center justify-center gap-1.5`;
      teamFormatBtn.setAttribute("aria-pressed", String(isTeamMode));
      squadCountSection.hidden = !isTeamMode;
      for (const [count, btn] of teamCountBtns) {
        const isActive = activeTeamCount === count;
        btn.className = pillClass(isActive);
        btn.setAttribute("aria-pressed", String(isActive));
      }
    }
    roundsGroup.setValue(room.settings.roundsCount);
    timerGroup.setValue(resolveRoundDurationSec(room.settings.roundDurationSec, { soloMode }));
    resultsAutoAdvanceGroup?.setValue(resolveResultsAutoAdvanceSec(room.settings, { soloMode }));
    diffGroup.setValue(room.settings.botDifficulty);

    const finalRoundDouble = room.settings.finalRoundMultiplier !== false;
    finalRoundMultiplierSwitch.setAttribute("aria-checked", String(finalRoundDouble));
    finalRoundMultiplierSwitch.className = `${SPECTATOR_SWITCH_BASE} ${
      finalRoundDouble
        ? "border-amber-400/50 bg-amber-400/15"
        : "border-slate-500/70 bg-slate-900/65"
    }`;
    const finalTrack = finalRoundMultiplierSwitch.querySelector<HTMLElement>("[data-switch-track]");
    const finalKnob = finalTrack?.firstElementChild as HTMLElement | null;
    if (finalTrack && finalKnob) {
      finalTrack.dataset["checked"] = String(finalRoundDouble);
      finalKnob.className = `${SPECTATOR_KNOB_BASE} ${finalRoundDouble ? "rtl:-translate-x-5 ltr:translate-x-5" : "translate-x-0"}`;
    }

    if (allowSpectatorsSwitch) {
      const allowSpectators = room.settings.allowSpectators !== false;
      allowSpectatorsSwitch.setAttribute("aria-checked", String(allowSpectators));
      allowSpectatorsSwitch.className = `${SPECTATOR_SWITCH_BASE} ${
        allowSpectators
          ? "border-cyan-400/50 bg-cyan-500/15"
          : "border-slate-500/70 bg-slate-900/65"
      }`;
      const track = allowSpectatorsSwitch.querySelector<HTMLElement>("[data-switch-track]");
      const knob = track?.firstElementChild as HTMLElement | null;
      if (track && knob) {
        track.dataset["checked"] = String(allowSpectators);
        knob.className = `${SPECTATOR_KNOB_BASE} ${allowSpectators ? "rtl:-translate-x-5 ltr:translate-x-5" : "translate-x-0"}`;
      }
    }

    if (friendlyNicknamesSwitch) {
      const friendlyNicknames = room.settings.friendlyNicknames === true;
      friendlyNicknamesSwitch.setAttribute("aria-checked", String(friendlyNicknames));
      friendlyNicknamesSwitch.className = `${SPECTATOR_SWITCH_BASE} ${
        friendlyNicknames
          ? "border-emerald-400/50 bg-emerald-500/15"
          : "border-slate-500/70 bg-slate-900/65"
      }`;
      const track = friendlyNicknamesSwitch.querySelector<HTMLElement>("[data-switch-track]");
      const knob = track?.firstElementChild as HTMLElement | null;
      if (track && knob) {
        track.dataset["checked"] = String(friendlyNicknames);
        knob.className = `${SPECTATOR_KNOB_BASE} ${friendlyNicknames ? "rtl:-translate-x-5 ltr:translate-x-5" : "translate-x-0"}`;
      }
    }
  };

  return {
    settingsCard,
    hostPlayerTools,
    soloIdentityRow,
    soloAvatarPicker,
    hostNickInput,
    hostPlaysSwitch,
    addOneBotBtn,
    flushHostNickChange,
    sync,
    dispose: () => {
      flushHostNickChange();
      identityBar.dispose();
      customRuleDrawer.dispose();
    },
  };
}
