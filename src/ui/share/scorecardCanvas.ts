/**
 * Shared HTML5 Canvas 2D drawing primitives, background, header, rarest
 * highlight card, and footer for branded PNG scorecards.
 */

import type { DailyRoundOutcome } from "@/engine/dailyRarity";
import type { ScorecardModel, ScorecardRarestHighlight } from "./scorecardModel";

export const FONT_STACK =
  '"Rubik", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';

export function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
): void {
  const r = Math.max(0, Math.min(radius, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function buildTruncatedCandidate(
  chars: readonly string[],
  count: number,
  ellipsis: string,
): string {
  const prefix = chars.slice(0, count).join("");
  let unclosedIsolates = 0;
  for (let i = 0; i < count; i += 1) {
    const ch = chars[i];
    if (ch === "\u2068") {
      unclosedIsolates += 1;
    } else if (ch === "\u2069" && unclosedIsolates > 0) {
      unclosedIsolates -= 1;
    }
  }
  const closingMarks = unclosedIsolates > 0 ? "\u2069".repeat(unclosedIsolates) : "";
  return `${prefix}${closingMarks}${ellipsis}`;
}

export function fitCanvasText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
): string {
  if (!text) return "";
  if (ctx.measureText(text).width <= maxWidth) return text;
  const ellipsis = "…";
  const chars = Array.from(text);
  let low = 0;
  let high = chars.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = buildTruncatedCandidate(chars, mid, ellipsis);
    if (ctx.measureText(candidate).width <= maxWidth) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return low > 0 ? buildTruncatedCandidate(chars, low, ellipsis) : ellipsis;
}

export function drawCrownIcon(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  size: number,
  color: string,
): void {
  const halfW = size * 0.52;
  const topY = cy - size * 0.34;
  const midY = cy + size * 0.04;
  const botY = cy + size * 0.34;
  ctx.save();
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(cx - halfW, botY);
  ctx.lineTo(cx - halfW, topY + size * 0.12);
  ctx.lineTo(cx - halfW * 0.42, midY);
  ctx.lineTo(cx, topY);
  ctx.lineTo(cx + halfW * 0.42, midY);
  ctx.lineTo(cx + halfW, topY + size * 0.12);
  ctx.lineTo(cx + halfW, botY);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function drawDiamondIcon(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  size: number,
  color: string,
): void {
  const half = size * 0.5;
  ctx.save();
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(cx, cy - half);
  ctx.lineTo(cx + half * 0.85, cy);
  ctx.lineTo(cx, cy + half);
  ctx.lineTo(cx - half * 0.85, cy);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

export const DAILY_TILE_PALETTE: Readonly<
  Record<DailyRoundOutcome, { top: string; bottom: string; border: string; miss?: boolean }>
> = {
  legendary: { top: "#c084fc", bottom: "#7e22ce", border: "rgba(216, 180, 254, 0.7)" },
  very_rare: { top: "#fcd34d", bottom: "#d97706", border: "rgba(253, 230, 138, 0.7)" },
  rare: { top: "#34d399", bottom: "#059669", border: "rgba(167, 243, 208, 0.65)" },
  familiar: { top: "#38bdf8", bottom: "#0284c7", border: "rgba(186, 230, 253, 0.65)" },
  mainstream: { top: "#cbd5e1", bottom: "#64748b", border: "rgba(226, 232, 240, 0.6)" },
  miss: { top: "#1e293b", bottom: "#0f172a", border: "rgba(100, 116, 139, 0.45)", miss: true },
};

export function drawBackground(ctx: CanvasRenderingContext2D, width: number, height: number): void {
  const bg = ctx.createLinearGradient(0, 0, 0, height);
  bg.addColorStop(0, "#121033");
  bg.addColorStop(0.5, "#0b1126");
  bg.addColorStop(1, "#050816");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, width, height);

  // Subtle ambient aurora orbs
  const orb1 = ctx.createRadialGradient(
    width * 0.2,
    height * 0.12,
    10,
    width * 0.2,
    height * 0.12,
    460,
  );
  orb1.addColorStop(0, "rgba(168, 85, 247, 0.30)");
  orb1.addColorStop(1, "rgba(168, 85, 247, 0)");
  ctx.fillStyle = orb1;
  ctx.fillRect(0, 0, width, height);

  const orb2 = ctx.createRadialGradient(
    width * 0.85,
    height * 0.28,
    10,
    width * 0.85,
    height * 0.28,
    420,
  );
  orb2.addColorStop(0, "rgba(244, 114, 182, 0.22)");
  orb2.addColorStop(1, "rgba(244, 114, 182, 0)");
  ctx.fillStyle = orb2;
  ctx.fillRect(0, 0, width, height);

  const orb3 = ctx.createRadialGradient(
    width * 0.5,
    height * 0.88,
    10,
    width * 0.5,
    height * 0.88,
    440,
  );
  orb3.addColorStop(0, "rgba(245, 158, 11, 0.16)");
  orb3.addColorStop(1, "rgba(245, 158, 11, 0)");
  ctx.fillStyle = orb3;
  ctx.fillRect(0, 0, width, height);

  // Outer frosted frame with amber-pink-violet border
  const pad = 42;
  const frameW = width - pad * 2;
  const frameH = height - pad * 2;
  drawRoundedRectPath(ctx, pad, pad, frameW, frameH, 44);
  ctx.fillStyle = "rgba(15, 23, 42, 0.58)";
  ctx.fill();

  const borderGrad = ctx.createLinearGradient(pad, pad, width - pad, height - pad);
  borderGrad.addColorStop(0, "rgba(251, 191, 36, 0.55)");
  borderGrad.addColorStop(0.5, "rgba(244, 114, 182, 0.45)");
  borderGrad.addColorStop(1, "rgba(168, 85, 247, 0.55)");
  ctx.strokeStyle = borderGrad;
  ctx.lineWidth = 3;
  ctx.stroke();
}

export function drawHeader(
  ctx: CanvasRenderingContext2D,
  model: ScorecardModel,
  width: number,
): number {
  const cx = width / 2;

  // Top pill badge
  ctx.save();
  ctx.direction = model.dir;
  ctx.font = `700 28px ${FONT_STACK}`;
  const badgeText = fitCanvasText(ctx, model.badge, width - 220);
  const badgeW = Math.min(width - 160, Math.max(260, ctx.measureText(badgeText).width + 64));
  const badgeH = 58;
  const badgeX = cx - badgeW / 2;
  const badgeY = 92;

  drawRoundedRectPath(ctx, badgeX, badgeY, badgeW, badgeH, 29);
  ctx.fillStyle = "rgba(251, 191, 36, 0.14)";
  ctx.fill();
  ctx.strokeStyle = "rgba(251, 191, 36, 0.42)";
  ctx.lineWidth = 2;
  ctx.stroke();

  ctx.fillStyle = "#fde68a";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(badgeText, cx, badgeY + badgeH / 2 + 1);
  ctx.restore();

  // Brand wordmark (always LTR so "Namesis" never reverses in RTL)
  ctx.save();
  ctx.direction = "ltr";
  ctx.font = `900 84px ${FONT_STACK}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const wordGrad = ctx.createLinearGradient(cx - 210, 0, cx + 210, 0);
  wordGrad.addColorStop(0, "#fbbf24");
  wordGrad.addColorStop(0.52, "#f472b6");
  wordGrad.addColorStop(1, "#a855f7");
  ctx.fillStyle = wordGrad;
  ctx.fillText("Namesis", cx, 214);
  ctx.restore();

  // Subtitle
  ctx.save();
  ctx.direction = model.dir;
  ctx.font = `800 44px ${FONT_STACK}`;
  ctx.fillStyle = "#f8fafc";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(fitCanvasText(ctx, model.title, width - 160), cx, 290);
  ctx.restore();

  return 348;
}

export function drawRarestHighlightCard(
  ctx: CanvasRenderingContext2D,
  highlight: ScorecardRarestHighlight,
  model: ScorecardModel,
  x: number,
  y: number,
  w: number,
  h: number,
): void {
  drawRoundedRectPath(ctx, x, y, w, h, 30);
  const fillGrad = ctx.createLinearGradient(x, y, x + w, y + h);
  fillGrad.addColorStop(0, "rgba(88, 28, 135, 0.42)");
  fillGrad.addColorStop(1, "rgba(30, 27, 75, 0.72)");
  ctx.fillStyle = fillGrad;
  ctx.fill();
  ctx.strokeStyle = "rgba(216, 180, 254, 0.35)";
  ctx.lineWidth = 2;
  ctx.stroke();

  const isRtl = model.dir === "rtl";
  const iconCx = isRtl ? x + 76 : x + w - 76;
  const iconCy = y + h / 2;

  ctx.save();
  ctx.beginPath();
  ctx.arc(iconCx, iconCy, 40, 0, Math.PI * 2);
  ctx.fillStyle = "rgba(192, 132, 252, 0.20)";
  ctx.fill();
  ctx.strokeStyle = "rgba(216, 180, 254, 0.45)";
  ctx.lineWidth = 2;
  ctx.stroke();
  drawDiamondIcon(ctx, iconCx, iconCy, 34, "#e879f9");
  ctx.restore();

  const textX = isRtl ? x + w - 44 : x + 44;
  const maxTextW = w - 180;

  ctx.save();
  ctx.direction = model.dir;
  ctx.textAlign = isRtl ? "right" : "left";
  ctx.textBaseline = "middle";

  ctx.font = `700 24px ${FONT_STACK}`;
  ctx.fillStyle = "#f0abfc";
  ctx.fillText(fitCanvasText(ctx, highlight.label, maxTextW), textX, y + 48);

  ctx.font = `900 48px ${FONT_STACK}`;
  ctx.fillStyle = "#ffffff";
  ctx.fillText(fitCanvasText(ctx, highlight.name, maxTextW), textX, y + 104);

  ctx.font = `500 26px ${FONT_STACK}`;
  ctx.fillStyle = "#cbd5e1";
  ctx.fillText(fitCanvasText(ctx, highlight.detail, maxTextW), textX, y + 158);
  ctx.restore();
}

export function drawFooter(
  ctx: CanvasRenderingContext2D,
  model: ScorecardModel,
  width: number,
  height: number,
): void {
  const cx = width / 2;
  const dividerY = height - 224;

  // Subtle horizontal divider
  const divGrad = ctx.createLinearGradient(120, dividerY, width - 120, dividerY);
  divGrad.addColorStop(0, "rgba(148, 163, 184, 0)");
  divGrad.addColorStop(0.5, "rgba(148, 163, 184, 0.32)");
  divGrad.addColorStop(1, "rgba(148, 163, 184, 0)");
  ctx.strokeStyle = divGrad;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(120, dividerY);
  ctx.lineTo(width - 120, dividerY);
  ctx.stroke();

  // CTA copy
  ctx.save();
  ctx.direction = model.dir;
  ctx.font = `600 30px ${FONT_STACK}`;
  ctx.fillStyle = "#cbd5e1";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(fitCanvasText(ctx, model.ctaText, width - 180), cx, dividerY + 52);
  ctx.restore();

  // Clean URL pill (always LTR)
  ctx.save();
  ctx.direction = "ltr";
  ctx.font = `800 30px ${FONT_STACK}`;
  const urlText = fitCanvasText(ctx, model.displayUrl, width - 220);
  const pillW = Math.min(width - 160, Math.max(300, ctx.measureText(urlText).width + 72));
  const pillH = 60;
  const pillY = dividerY + 92;
  drawRoundedRectPath(ctx, cx - pillW / 2, pillY, pillW, pillH, 30);
  ctx.fillStyle = "rgba(15, 23, 42, 0.86)";
  ctx.fill();
  ctx.strokeStyle = "rgba(167, 139, 250, 0.45)";
  ctx.lineWidth = 2;
  ctx.stroke();

  ctx.fillStyle = "#f8fafc";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(urlText, cx, pillY + pillH / 2 + 1);
  ctx.restore();
}
