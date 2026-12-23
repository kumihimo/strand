// Colour maths for the theme tests: oklch() tokens to sRGB, WCAG contrast, and the token blocks of index.css.

export type Rgb = { r: number; g: number; b: number; a: number };

const clip = (x: number): number => Math.min(1, Math.max(0, x));

/** `oklch(L C H)` or `oklch(L C H / A%)` to sRGB, each channel 0..1 and clipped to the gamut. */
export function oklchToRgb(value: string): Rgb {
  const { r, g, b, a } = unclipped(value);
  return { r: clip(r), g: clip(g), b: clip(b), a };
}

/** The same with nothing clipped: a colour outside sRGB has channels under 0 or over 1. */
function unclipped(value: string): Rgb {
  const m = /^oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*(?:\/\s*([\d.]+)(%?))?\s*\)$/.exec(value.trim());
  if (!m) throw new Error(`not an oklch colour: ${value}`);
  const [L, C, H] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const a = m[4] === undefined ? 1 : Number(m[4]) / (m[5] ? 100 : 1);
  const hr = (H * Math.PI) / 180;
  const A = C * Math.cos(hr);
  const B = C * Math.sin(hr);
  const l = (L + 0.3963377774 * A + 0.2158037573 * B) ** 3;
  const mm = (L - 0.1055613458 * A - 0.0638541728 * B) ** 3;
  const s = (L - 0.0894841775 * A - 1.291485548 * B) ** 3;
  const lin = [
    4.0767416621 * l - 3.3077115913 * mm + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * mm - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * mm + 1.707614701 * s,
  ];
  const [r, g, b] = lin.map((x) => {
    const c = Math.abs(x);
    return Math.sign(x) * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
  });
  return { r, g, b, a };
}

export const toHex = (c: Rgb): string =>
  '#' + [c.r, c.g, c.b].map((x) => Math.round(x * 255).toString(16).padStart(2, '0')).join('');

/** `fg` laid over `bg` by its alpha. */
export const over = (fg: Rgb, bg: Rgb): Rgb => ({
  r: fg.r * fg.a + bg.r * (1 - fg.a),
  g: fg.g * fg.a + bg.g * (1 - fg.a),
  b: fg.b * fg.a + bg.b * (1 - fg.a),
  a: 1,
});

/**
 * What `bg-<token>/<amount>` paints on `bg`. The browser mixes first and clips to sRGB after, which `over` with a clipped
 * colour does not, and paints whole steps of 255.
 */
export function tint(value: string, amount: number, bg: Rgb): Rgb {
  const { r, g, b } = over({ ...unclipped(value), a: amount }, bg);
  const step = (x: number) => Math.round(clip(x) * 255) / 255;
  return { r: step(r), g: step(g), b: step(b), a: 1 };
}

const luminance = (c: Rgb): number => {
  const ch = (x: number) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4);
  return 0.2126 * ch(c.r) + 0.7152 * ch(c.g) + 0.0722 * ch(c.b);
};

/** WCAG 2 contrast ratio of two opaque colours. */
export function contrast(a: Rgb, b: Rgb): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

/** The custom properties declared directly in the first `selector { ... }` block of `css`. */
export function tokenBlock(css: string, selector: string): Record<string, string> {
  const start = css.indexOf(`\n${selector} {`);
  if (start < 0) throw new Error(`no ${selector} block`);
  const body = css.slice(css.indexOf('{', start) + 1, css.indexOf('}', start));
  const out: Record<string, string> = {};
  for (const m of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) out[m[1]] = m[2].trim();
  return out;
}

/** `#rrggbb` to sRGB, each channel 0..1. */
export function hexToRgb(hex: string): Rgb {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex.trim());
  if (!m) throw new Error(`not a #rrggbb colour: ${hex}`);
  return { r: parseInt(m[1], 16) / 255, g: parseInt(m[2], 16) / 255, b: parseInt(m[3], 16) / 255, a: 1 };
}
