/**
 * Party, Solo, and Daily Challenge body renderers for branded PNG scorecards.
 */

import { getTeamColorTokens } from "../components/teamBadge";
import {
  DAILY_TILE_PALETTE,
  drawCrownIcon,
  drawRarestHighlightCard,
  drawRoundedRectPath,
  FONT_STACK,
  fitCanvasText,
} from "./scorecardCanvas";
import type { ScorecardModel, ScorecardPodiumItem } from "./scorecardModel";

export function drawPartyBody(
  ctx: CanvasRenderingContext2D,
  model: ScorecardModel,
  width: number,
  startY: number,
): void {
  const entries = model.podium;
  const cardX = 88;
  const cardW = width - cardX * 2;
  const hasRarest = Boolean(model.rarestHighlight);
  const hasMvp = Boolean(model.teamMvpLine);
  const podiumBottomY = hasMvp
    ? hasRarest
      ? startY + 448
      : startY + 516
    : hasRarest
      ? startY + 468
      : startY + 560;

  if (entries.length > 0) {
    // Visual order: [2nd, 1st, 3rd] when 3 entries have a sole rank-1 winner, else natural order
    const firstEntry = entries[0];
    const secondEntry = entries[1];
    const thirdEntry = entries[2];
    const ordered: ScorecardPodiumItem[] =
      entries.length === 3 &&
      firstEntry &&
      secondEntry &&
      thirdEntry &&
      firstEntry.rank === 1 &&
      secondEntry.rank !== 1
        ? [secondEntry, firstEntry, thirdEntry]
        : Array.from(entries);

    const gap = 24;
    const colCount = ordered.length;
    const colW = Math.min(284, (cardW - gap * (colCount - 1)) / colCount);
    const totalRowW = colW * colCount + gap * (colCount - 1);
    const rowStartX = (width - totalRowW) / 2;

    ordered.forEach((entry, index) => {
      const isFirst = entry.rank === 1;
      const isSecond = entry.rank === 2;
      const colH = hasMvp
        ? isFirst
          ? 396
          : isSecond
            ? 336
            : 308
        : isFirst
          ? 410
          : isSecond
            ? 344
            : 316;
      const x = rowStartX + index * (colW + gap);
      const y = podiumBottomY - colH;
      const cx = x + colW / 2;
      const teamCanvas = entry.teamColor ? getTeamColorTokens(entry.teamColor).canvas : null;

      drawRoundedRectPath(ctx, x, y, colW, colH, 30);
      if (teamCanvas) {
        const teamBg = ctx.createLinearGradient(x, y, x, y + colH);
        teamBg.addColorStop(0, teamCanvas.cardTop);
        teamBg.addColorStop(1, teamCanvas.cardBottom);
        ctx.fillStyle = teamBg;
        ctx.fill();
        ctx.strokeStyle = isFirst ? "rgba(251, 191, 36, 0.78)" : teamCanvas.cardBorder;
        ctx.lineWidth = isFirst ? 3 : 2.5;
        ctx.stroke();

        // Top squad color accent bar
        const accentW = Math.min(96, colW - 80);
        drawRoundedRectPath(ctx, cx - accentW / 2, y + (isFirst ? 44 : 18), accentW, 6, 3);
        ctx.fillStyle = teamCanvas.accent;
        ctx.fill();
      } else if (isFirst) {
        const firstBg = ctx.createLinearGradient(x, y, x, y + colH);
        firstBg.addColorStop(0, "rgba(67, 56, 202, 0.56)");
        firstBg.addColorStop(1, "rgba(24, 28, 52, 0.90)");
        ctx.fillStyle = firstBg;
        ctx.fill();
        ctx.strokeStyle = "rgba(251, 191, 36, 0.65)";
        ctx.lineWidth = 3;
        ctx.stroke();
      } else {
        ctx.fillStyle = "rgba(24, 28, 52, 0.80)";
        ctx.fill();
        ctx.strokeStyle = "rgba(148, 163, 184, 0.24)";
        ctx.lineWidth = 2;
        ctx.stroke();
      }

      if (isFirst) {
        ctx.save();
        ctx.beginPath();
        ctx.arc(cx, y, 32, 0, Math.PI * 2);
        ctx.fillStyle = "#161b2c";
        ctx.fill();
        ctx.strokeStyle = "rgba(251, 191, 36, 0.72)";
        ctx.lineWidth = 2.5;
        ctx.stroke();
        drawCrownIcon(ctx, cx, y, 30, "#fbbf24");
        ctx.restore();
      }

      // Avatar circle
      const avatarY = y + (isFirst ? (hasMvp ? 114 : 116) : hasMvp ? 92 : 96);
      const avatarR = isFirst ? (hasMvp ? 54 : 56) : hasMvp ? 44 : 46;
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, avatarY, avatarR, 0, Math.PI * 2);
      const avatarGrad = ctx.createLinearGradient(
        cx - avatarR,
        avatarY - avatarR,
        cx + avatarR,
        avatarY + avatarR,
      );
      if (teamCanvas) {
        avatarGrad.addColorStop(0, teamCanvas.avatarTop);
        avatarGrad.addColorStop(1, teamCanvas.avatarBottom);
      } else if (isFirst) {
        avatarGrad.addColorStop(0, "rgba(251, 191, 36, 0.35)");
        avatarGrad.addColorStop(1, "rgba(225, 78, 246, 0.35)");
      } else {
        avatarGrad.addColorStop(0, "rgba(51, 65, 85, 0.9)");
        avatarGrad.addColorStop(1, "rgba(30, 41, 59, 0.9)");
      }
      ctx.fillStyle = avatarGrad;
      ctx.fill();
      ctx.strokeStyle = teamCanvas
        ? isFirst
          ? "#fbbf24"
          : teamCanvas.accent
        : isFirst
          ? "#fbbf24"
          : isSecond
            ? "#cbd5e1"
            : "#d97706";
      ctx.lineWidth = isFirst ? 4 : 3;
      ctx.stroke();

      ctx.direction = model.dir;
      ctx.font = `800 ${isFirst ? 46 : 38}px ${FONT_STACK}`;
      ctx.fillStyle = "#ffffff";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(entry.initial, cx, avatarY + 2);
      ctx.restore();

      // Rank badge pill
      const rankPillR = 22;
      const rankPillX = cx + avatarR * 0.72;
      const rankPillY = avatarY + avatarR * 0.72;
      ctx.save();
      ctx.beginPath();
      ctx.arc(rankPillX, rankPillY, rankPillR, 0, Math.PI * 2);
      ctx.fillStyle = isFirst ? "#fbbf24" : isSecond ? "#94a3b8" : "#b45309";
      ctx.fill();
      ctx.direction = "ltr";
      ctx.font = `900 24px ${FONT_STACK}`;
      ctx.fillStyle = isFirst ? "#1e1b4b" : "#ffffff";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(String(entry.rank), rankPillX, rankPillY + 1);
      ctx.restore();

      // Nickname / Squad name
      ctx.save();
      ctx.direction = model.dir;
      const nameFontSize = teamCanvas ? (isFirst ? 30 : 28) : isFirst ? 34 : 30;
      ctx.font = `800 ${nameFontSize}px ${FONT_STACK}`;
      ctx.fillStyle = teamCanvas ? teamCanvas.headerText : "#ffffff";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(
        fitCanvasText(ctx, entry.nickname, colW - 28),
        cx,
        avatarY + avatarR + (isFirst ? 54 : 46),
      );

      // Score / Average score
      ctx.font = `700 ${isFirst ? 28 : 25}px ${FONT_STACK}`;
      ctx.fillStyle = isFirst ? "#fbbf24" : "#cbd5e1";
      ctx.fillText(
        fitCanvasText(ctx, entry.scoreLabel, colW - 28),
        cx,
        avatarY + avatarR + (isFirst ? 100 : 88),
      );
      ctx.restore();
    });
  }

  let nextY = podiumBottomY + (hasMvp ? 22 : 34);

  if (model.teamMvpLine) {
    const mvpH = hasRarest ? 56 : 64;
    drawRoundedRectPath(ctx, cardX, nextY, cardW, mvpH, mvpH / 2);
    const mvpGrad = ctx.createLinearGradient(cardX, nextY, cardX + cardW, nextY + mvpH);
    mvpGrad.addColorStop(0, "rgba(251, 191, 36, 0.16)");
    mvpGrad.addColorStop(1, "rgba(79, 70, 229, 0.22)");
    ctx.fillStyle = mvpGrad;
    ctx.fill();
    ctx.strokeStyle = "rgba(251, 191, 36, 0.45)";
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.save();
    ctx.direction = model.dir;
    ctx.font = `800 26px ${FONT_STACK}`;
    ctx.fillStyle = "#fde68a";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(
      fitCanvasText(ctx, model.teamMvpLine, cardW - 64),
      width / 2,
      nextY + mvpH / 2 + 1,
    );
    ctx.restore();

    nextY += mvpH + 22;
  }

  if (model.rarestHighlight) {
    drawRarestHighlightCard(ctx, model.rarestHighlight, model, cardX, nextY, cardW, 204);
  }
}

export function drawSoloBody(
  ctx: CanvasRenderingContext2D,
  model: ScorecardModel,
  width: number,
  startY: number,
): void {
  const cardX = 88;
  const cardW = width - cardX * 2;
  const cx = width / 2;

  // Hero Solo Score Card
  const heroH = model.personalBestLabel ? 268 : 230;
  drawRoundedRectPath(ctx, cardX, startY + 16, cardW, heroH, 34);
  const heroGrad = ctx.createLinearGradient(cardX, startY + 16, cardX + cardW, startY + 16 + heroH);
  heroGrad.addColorStop(0, "rgba(67, 56, 202, 0.50)");
  heroGrad.addColorStop(1, "rgba(24, 28, 52, 0.90)");
  ctx.fillStyle = heroGrad;
  ctx.fill();
  ctx.strokeStyle = "rgba(251, 191, 36, 0.55)";
  ctx.lineWidth = 2.5;
  ctx.stroke();

  ctx.save();
  ctx.direction = model.dir;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  ctx.font = `700 34px ${FONT_STACK}`;
  ctx.fillStyle = "#e2e8f0";
  ctx.fillText(fitCanvasText(ctx, model.soloRankLine ?? "", cardW - 80), cx, startY + 84);

  ctx.font = `900 72px ${FONT_STACK}`;
  ctx.fillStyle = "#fbbf24";
  ctx.fillText(fitCanvasText(ctx, model.soloScoreLabel ?? "", cardW - 80), cx, startY + 168);

  if (model.personalBestLabel) {
    ctx.font = `800 24px ${FONT_STACK}`;
    const pbText = fitCanvasText(ctx, model.personalBestLabel, cardW - 140);
    const pbW = Math.max(220, ctx.measureText(pbText).width + 52);
    const pbY = startY + 216;
    drawRoundedRectPath(ctx, cx - pbW / 2, pbY, pbW, 44, 22);
    ctx.fillStyle = "rgba(251, 191, 36, 0.22)";
    ctx.fill();
    ctx.strokeStyle = "rgba(251, 191, 36, 0.65)";
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.fillStyle = "#fde68a";
    ctx.fillText(pbText, cx, pbY + 23);
  }
  ctx.restore();

  // Compact top-3 standings strip
  let nextY = startY + heroH + 44;
  if (model.podium.length > 0) {
    const gap = 20;
    const cols = model.podium.length;
    const colW = (cardW - gap * (cols - 1)) / cols;
    const rowH = 148;

    model.podium.forEach((entry, idx) => {
      const x = cardX + idx * (colW + gap);
      drawRoundedRectPath(ctx, x, nextY, colW, rowH, 24);
      ctx.fillStyle = entry.isMe ? "rgba(79, 70, 229, 0.36)" : "rgba(24, 28, 52, 0.78)";
      ctx.fill();
      ctx.strokeStyle = entry.isMe ? "rgba(251, 191, 36, 0.55)" : "rgba(148, 163, 184, 0.22)";
      ctx.lineWidth = 2;
      ctx.stroke();

      const colCx = x + colW / 2;
      ctx.save();
      ctx.direction = "ltr";
      ctx.font = `900 24px ${FONT_STACK}`;
      ctx.fillStyle = entry.rank === 1 ? "#fbbf24" : "#94a3b8";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(`#${entry.rank}`, colCx, nextY + 34);

      ctx.direction = model.dir;
      ctx.font = `800 28px ${FONT_STACK}`;
      ctx.fillStyle = "#ffffff";
      ctx.fillText(fitCanvasText(ctx, entry.nickname, colW - 28), colCx, nextY + 76);

      ctx.font = `700 24px ${FONT_STACK}`;
      ctx.fillStyle = entry.isMe ? "#fde68a" : "#cbd5e1";
      ctx.fillText(fitCanvasText(ctx, entry.scoreLabel, colW - 28), colCx, nextY + 116);
      ctx.restore();
    });
    nextY += rowH + 30;
  }

  if (model.rarestHighlight) {
    drawRarestHighlightCard(ctx, model.rarestHighlight, model, cardX, nextY, cardW, 204);
  }
}

export function drawDailyBody(
  ctx: CanvasRenderingContext2D,
  model: ScorecardModel,
  width: number,
  startY: number,
): void {
  const cardX = 88;
  const cardW = width - cardX * 2;
  const cx = width / 2;
  const rounds = model.dailyRounds ?? [];

  // Frosted Daily Rarity Grid Card (strictly spoiler-free)
  const gridCardY = startY + 24;
  const gridCardH = 380;
  drawRoundedRectPath(ctx, cardX, gridCardY, cardW, gridCardH, 36);
  const cardGrad = ctx.createLinearGradient(cardX, gridCardY, cardX + cardW, gridCardY + gridCardH);
  cardGrad.addColorStop(0, "rgba(52, 33, 82, 0.78)");
  cardGrad.addColorStop(1, "rgba(24, 22, 54, 0.90)");
  ctx.fillStyle = cardGrad;
  ctx.fill();
  ctx.strokeStyle = "rgba(251, 191, 36, 0.45)";
  ctx.lineWidth = 2.5;
  ctx.stroke();

  // Spoiler-free subtitle
  ctx.save();
  ctx.direction = model.dir;
  ctx.font = `700 28px ${FONT_STACK}`;
  ctx.fillStyle = "#e2e8f0";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(
    fitCanvasText(ctx, model.dailySpoilerFreeNote ?? "", cardW - 80),
    cx,
    gridCardY + 62,
  );
  ctx.restore();

  // 5-tile rarity squares (drawn left-to-right in round order 1..N)
  const tileCount = Math.max(1, Math.min(7, rounds.length));
  const tileGap = 24;
  const tileSize = Math.min(138, Math.floor((cardW - 96 - tileGap * (tileCount - 1)) / tileCount));
  const totalTilesW = tileSize * tileCount + tileGap * (tileCount - 1);
  const tilesStartX = cx - totalTilesW / 2;
  const tilesY = gridCardY + 122;

  for (let i = 0; i < tileCount; i += 1) {
    const outcome = rounds[i] ?? "miss";
    const palette = DAILY_TILE_PALETTE[outcome] ?? DAILY_TILE_PALETTE.miss;
    const tx = tilesStartX + i * (tileSize + tileGap);

    drawRoundedRectPath(ctx, tx, tilesY, tileSize, tileSize, 26);
    const tileGrad = ctx.createLinearGradient(tx, tilesY, tx, tilesY + tileSize);
    tileGrad.addColorStop(0, palette.top);
    tileGrad.addColorStop(1, palette.bottom);
    ctx.fillStyle = tileGrad;
    ctx.fill();
    ctx.strokeStyle = palette.border;
    ctx.lineWidth = 3;
    ctx.stroke();

    // Subtle glossy top highlight or miss cross
    if (palette.miss) {
      ctx.save();
      ctx.strokeStyle = "rgba(148, 163, 184, 0.45)";
      ctx.lineWidth = 6;
      ctx.lineCap = "round";
      const inset = tileSize * 0.34;
      ctx.beginPath();
      ctx.moveTo(tx + inset, tilesY + inset);
      ctx.lineTo(tx + tileSize - inset, tilesY + tileSize - inset);
      ctx.moveTo(tx + tileSize - inset, tilesY + inset);
      ctx.lineTo(tx + inset, tilesY + tileSize - inset);
      ctx.stroke();
      ctx.restore();
    } else {
      drawRoundedRectPath(ctx, tx + 14, tilesY + 12, tileSize - 28, tileSize * 0.22, 10);
      ctx.fillStyle = "rgba(255, 255, 255, 0.22)";
      ctx.fill();
    }

    // Round index number below tile
    ctx.save();
    ctx.direction = "ltr";
    ctx.font = `700 22px ${FONT_STACK}`;
    ctx.fillStyle = "rgba(203, 213, 225, 0.72)";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(String(i + 1), tx + tileSize / 2, tilesY + tileSize + 34);
    ctx.restore();
  }

  // Stats Card (Total Score + Streak Badge + optional Rank)
  const statsY = gridCardY + gridCardH + 36;
  const statsH = 232;
  drawRoundedRectPath(ctx, cardX, statsY, cardW, statsH, 34);
  ctx.fillStyle = "rgba(15, 23, 42, 0.78)";
  ctx.fill();
  ctx.strokeStyle = "rgba(148, 163, 184, 0.24)";
  ctx.lineWidth = 2;
  ctx.stroke();

  ctx.save();
  ctx.direction = model.dir;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  ctx.font = `900 72px ${FONT_STACK}`;
  ctx.fillStyle = "#fbbf24";
  ctx.fillText(
    fitCanvasText(ctx, model.dailyScoreLabel ?? "", cardW - 80),
    cx,
    statsY + (model.streakLabel || model.dailyRankLabel ? 88 : 116),
  );

  const metaParts: string[] = [];
  if (model.streakLabel) metaParts.push(model.streakLabel);
  if (model.dailyRankLabel) metaParts.push(model.dailyRankLabel);

  if (metaParts.length > 0) {
    ctx.font = `700 30px ${FONT_STACK}`;
    const metaText = fitCanvasText(ctx, metaParts.join("  •  "), cardW - 100);
    const pillW = Math.min(cardW - 64, Math.max(280, ctx.measureText(metaText).width + 64));
    const pillH = 56;
    const pillY = statsY + 148;
    drawRoundedRectPath(ctx, cx - pillW / 2, pillY, pillW, pillH, 28);
    ctx.fillStyle = "rgba(245, 158, 11, 0.16)";
    ctx.fill();
    ctx.strokeStyle = "rgba(251, 191, 36, 0.45)";
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.fillStyle = "#fde68a";
    ctx.fillText(metaText, cx, pillY + pillH / 2 + 1);
  }
  ctx.restore();
}
