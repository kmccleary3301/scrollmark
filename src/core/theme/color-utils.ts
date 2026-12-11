export type RgbTuple = readonly [number, number, number];

const HEX_6_RE = /^#([0-9a-f]{6})$/i;
const HEX_3_RE = /^#([0-9a-f]{3})$/i;
const RGB_RE = /^rgba?\(\s*([\d.]+)\s*[, ]\s*([\d.]+)\s*[, ]\s*([\d.]+)/i;
const OKLCH_RE = /^oklch\(\s*([\d.]+)(%?)\s+([\d.]+)\s+(-?[\d.]+)(?:\s*\/\s*([\d.]+)(%?))?\s*\)$/i;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function srgbToLinear(channel255: number): number {
  const c = clamp(channel255, 0, 255) / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function linearToSrgbByte(linear: number): number {
  const converted =
    linear <= 0.0031308 ? 12.92 * linear : 1.055 * Math.pow(Math.max(0, linear), 1 / 2.4) - 0.055;
  return Math.round(clamp(converted, 0, 1) * 255);
}

export function rgbToHex([r, g, b]: RgbTuple): string {
  const toHex = (n: number) =>
    Math.round(clamp(n, 0, 255))
      .toString(16)
      .padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

export function parseColorToRgb(value: string): RgbTuple | null {
  const trimmed = value.trim();
  const hex6 = HEX_6_RE.exec(trimmed);
  if (hex6) {
    const raw = hex6[1]!;
    return [
      Number.parseInt(raw.slice(0, 2), 16),
      Number.parseInt(raw.slice(2, 4), 16),
      Number.parseInt(raw.slice(4, 6), 16),
    ];
  }

  const hex3 = HEX_3_RE.exec(trimmed);
  if (hex3) {
    const raw = hex3[1]!;
    return [
      Number.parseInt(raw[0]! + raw[0]!, 16),
      Number.parseInt(raw[1]! + raw[1]!, 16),
      Number.parseInt(raw[2]! + raw[2]!, 16),
    ];
  }

  const rgbMatch = RGB_RE.exec(trimmed);
  if (rgbMatch) {
    const r = Number.parseFloat(rgbMatch[1]!);
    const g = Number.parseFloat(rgbMatch[2]!);
    const b = Number.parseFloat(rgbMatch[3]!);
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
      return [clamp(r, 0, 255), clamp(g, 0, 255), clamp(b, 0, 255)];
    }
  }

  const oklchMatch = OKLCH_RE.exec(trimmed);
  if (oklchMatch) {
    const rawL = Number.parseFloat(oklchMatch[1]!);
    const lightness = oklchMatch[2] === '%' ? rawL / 100 : rawL;
    const chroma = Number.parseFloat(oklchMatch[3]!);
    const hueRad = (Number.parseFloat(oklchMatch[4]!) * Math.PI) / 180;
    const a = chroma * Math.cos(hueRad);
    const b = chroma * Math.sin(hueRad);
    const lPrime = lightness + 0.3963377774 * a + 0.2158037573 * b;
    const mPrime = lightness - 0.1055613458 * a - 0.0638541728 * b;
    const sPrime = lightness - 0.0894841775 * a - 1.291485548 * b;
    const l = lPrime ** 3;
    const m = mPrime ** 3;
    const s = sPrime ** 3;
    return [
      linearToSrgbByte(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
      linearToSrgbByte(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
      linearToSrgbByte(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
    ];
  }

  return null;
}

export function normalizeHexColor(value: string): string | null {
  const rgb = parseColorToRgb(value);
  return rgb ? rgbToHex(rgb) : null;
}

export function relativeLuminance(rgb: RgbTuple): number {
  const r = srgbToLinear(rgb[0]);
  const g = srgbToLinear(rgb[1]);
  const b = srgbToLinear(rgb[2]);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(colorA: string, colorB: string): number {
  const rgbA = parseColorToRgb(colorA);
  const rgbB = parseColorToRgb(colorB);
  if (!rgbA || !rgbB) return 1;
  const lA = relativeLuminance(rgbA);
  const lB = relativeLuminance(rgbB);
  const lighter = Math.max(lA, lB);
  const darker = Math.min(lA, lB);
  return (lighter + 0.05) / (darker + 0.05);
}

export function pickContrastText(background: string, dark = '#0b0d0e', light = '#fbf7ef'): string {
  return contrastRatio(background, light) >= contrastRatio(background, dark) ? light : dark;
}

export function mixColors(from: string, to: string, ratio: number): string {
  const rgbA = parseColorToRgb(from);
  const rgbB = parseColorToRgb(to);
  if (!rgbA || !rgbB) return from;
  const t = clamp(ratio, 0, 1);
  return rgbToHex([
    rgbA[0] + (rgbB[0] - rgbA[0]) * t,
    rgbA[1] + (rgbB[1] - rgbA[1]) * t,
    rgbA[2] + (rgbB[2] - rgbA[2]) * t,
  ]);
}

export function colorWithAlpha(color: string, alpha: number): string {
  const rgb = parseColorToRgb(color);
  if (!rgb) return color;
  const a = Number(clamp(alpha, 0, 1).toFixed(3));
  return `rgba(${Math.round(rgb[0])}, ${Math.round(rgb[1])}, ${Math.round(rgb[2])}, ${a})`;
}
