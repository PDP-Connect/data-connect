// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * WCAG 2.x contrast ratio for two CSS colours written as `oklch(...)`, hex or
 * `transparent`. Used by the token contrast test; it reads colour text and
 * returns numbers, nothing else.
 *
 * Out-of-gamut oklch values are clamped per channel. Browsers gamut-map
 * instead (CSS Color 4), so a clamped ratio can differ from the painted one by
 * a few hundredths for very saturated colours; every token pair here sits well
 * inside sRGB.
 */

export interface Rgba {
  /** Linear-light sRGB, each 0..1. */
  readonly r: number;
  readonly g: number;
  readonly b: number;
  /** 0..1 */
  readonly a: number;
}

const clamp01 = (value: number): number => Math.max(0, Math.min(1, value));

function srgbToLinear(channel: number): number {
  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
}

function linearToSrgb(channel: number): number {
  return channel <= 0.0031308 ? channel * 12.92 : 1.055 * channel ** (1 / 2.4) - 0.055;
}

function parseNumber(token: string, percentOf = 1): number {
  const text = token.trim();
  if (text === "none") return 0;
  if (text.endsWith("%")) return (Number.parseFloat(text) / 100) * percentOf;
  const value = Number(text);
  if (Number.isNaN(value)) throw new Error(`Not a number in a colour: "${token}"`);
  return value;
}

function parseOklch(body: string): Rgba {
  const [colour = "", alphaText] = body.split("/");
  const parts = colour.trim().split(/\s+/);
  if (parts.length !== 3) throw new Error(`oklch() needs three channels: "${body}"`);
  const lightness = parseNumber(parts[0] as string);
  const chroma = parseNumber(parts[1] as string, 0.4);
  const hue = (parseNumber((parts[2] as string).replace(/deg$/, "")) * Math.PI) / 180;
  const a = chroma * Math.cos(hue);
  const b = chroma * Math.sin(hue);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return {
    a: alphaText === undefined ? 1 : clamp01(parseNumber(alphaText)),
    b: clamp01(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
    g: clamp01(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    r: clamp01(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
  };
}

function parseHex(hex: string): Rgba {
  const digits = hex.length === 3 || hex.length === 4 ? [...hex].map((digit) => digit + digit).join("") : hex;
  if (digits.length !== 6 && digits.length !== 8) throw new Error(`Not a hex colour: "#${hex}"`);
  const channel = (index: number) => srgbToLinear(Number.parseInt(digits.slice(index, index + 2), 16) / 255);
  return { a: digits.length === 8 ? Number.parseInt(digits.slice(6, 8), 16) / 255 : 1, b: channel(4), g: channel(2), r: channel(0) };
}

/** Parses `oklch(L C H [/ A])`, `#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa` and `transparent`. Throws on anything else. */
export function parseColor(css: string): Rgba {
  const text = css.trim().toLowerCase();
  if (text === "transparent") return { a: 0, b: 0, g: 0, r: 0 };
  const oklch = /^oklch\(([^)]*)\)$/.exec(text);
  if (oklch) return parseOklch(oklch[1] as string);
  const hex = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(text);
  if (hex) return parseHex(hex[1] as string);
  throw new Error(`Unsupported colour: "${css}"`);
}

/**
 * `top` painted over an opaque `bottom`. Browsers blend see-through colours on
 * the gamma-encoded sRGB values, not on linear light, so this does the same.
 */
export function compositeOver(top: Rgba, bottom: Rgba): Rgba {
  const mix = (t: number, u: number) => srgbToLinear(linearToSrgb(t) * top.a + linearToSrgb(u) * (1 - top.a));
  return { a: 1, b: mix(top.b, bottom.b), g: mix(top.g, bottom.g), r: mix(top.r, bottom.r) };
}

export function relativeLuminance(colour: Rgba): number {
  return 0.2126 * colour.r + 0.7152 * colour.g + 0.0722 * colour.b;
}

/** WCAG contrast ratio, 1..21. Both colours must be opaque (composite first). */
export function contrastRatio(a: Rgba, b: Rgba): number {
  if (a.a < 1 || b.a < 1) throw new Error("contrastRatio needs opaque colours; use compositeOver first");
  const [high, low] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x) as [number, number];
  return (high + 0.05) / (low + 0.05);
}
