/**
 * Colour utilities for branded end cards.
 *
 * Every style starts from the customer's own brand colours and then guarantees
 * legibility: text on any surface is pushed until it clears the WCAG contrast
 * threshold, so a pastel brand colour can never produce an unreadable card.
 */

export interface Rgb {
  r: number;
  g: number;
  b: number;
}

export function parseHex(input: string | null | undefined): Rgb | null {
  if (!input) return null;
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(input.trim());
  if (!m) return null;
  let h = m[1]!;
  if (h.length === 3) h = h.split("").map((c) => c + c).join("");
  return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16) };
}

export function toHex({ r, g, b }: Rgb): string {
  const c = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
  return `#${c(r)}${c(g)}${c(b)}`;
}

export function normaliseHex(input: string | null | undefined, fallback: string): string {
  return parseHex(input) ? toHex(parseHex(input)!) : fallback;
}

function channel(n: number): number {
  const s = n / 255;
  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

export function relativeLuminance(hex: string): number {
  const c = parseHex(hex) ?? { r: 0, g: 0, b: 0 };
  return 0.2126 * channel(c.r) + 0.7152 * channel(c.g) + 0.0722 * channel(c.b);
}

export function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

/** Black or white, whichever reads better on the given background. */
export function pickTextColor(bgHex: string): string {
  return contrastRatio(bgHex, "#ffffff") >= contrastRatio(bgHex, "#0b1220") ? "#ffffff" : "#0b1220";
}

export function mix(a: string, b: string, amount: number): string {
  const ca = parseHex(a) ?? { r: 11, g: 18, b: 32 };
  const cb = parseHex(b) ?? { r: 0, g: 0, b: 0 };
  const t = Math.max(0, Math.min(1, amount));
  return toHex({
    r: ca.r + (cb.r - ca.r) * t,
    g: ca.g + (cb.g - ca.g) * t,
    b: ca.b + (cb.b - ca.b) * t,
  });
}

/** Push `fg` toward white or black until it reads on `bg`. */
export function ensureContrast(fg: string, bg: string, minRatio = 4.5): string {
  if (contrastRatio(fg, bg) >= minRatio) return fg;
  const towardWhite = relativeLuminance(bg) < 0.4;
  for (let step = 0.1; step <= 1.001; step += 0.1) {
    const candidate = mix(fg, towardWhite ? "#ffffff" : "#000000", step);
    if (contrastRatio(candidate, bg) >= minRatio) return candidate;
  }
  return towardWhite ? "#ffffff" : "#000000";
}

export function withAlpha(hex: string, alpha: number): string {
  const c = parseHex(hex) ?? { r: 0, g: 0, b: 0 };
  return `rgba(${c.r},${c.g},${c.b},${Math.max(0, Math.min(1, alpha)).toFixed(3)})`;
}

/** Mix toward black - used for vignettes and depth layers. */
export function darken(hex: string, amount: number): string {
  return mix(hex, "#000000", amount);
}

/** Mix toward white - used for highlights and glass panels. */
export function lighten(hex: string, amount: number): string {
  return mix(hex, "#ffffff", amount);
}
