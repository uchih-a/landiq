/**
 * Pure helper functions for Market Insights' three interactive Kenya maps
 * (Prompt 3): colour scales, parcel-size radius scaling, Fisher-Jenks break
 * lookup, support labels, and offscreen canvas rendering for the smoothed
 * price surface.
 */
import type {
  GeoJSONFeatureCollection,
  NaturalBreakClass,
  PriceSurfaceResponse,
} from '@/lib/api/types';
import { DIVERGING_PRICE_RAMP, YLORRD_RAMP } from '@/lib/ui/chart-tokens';

export type MarketMapView = 'spatial' | 'median' | 'surface';

export const KENYA_BOUNDS: [[number, number], [number, number]] = [
  [33.9, -4.7],
  [41.9, 5.5],
];

export const MEDIAN_NO_LISTINGS_COLOR = '#e6e2dc';
export const MEDIAN_BELOW_MIN_N_COLOR = '#d1ccc4';

function parseHex(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ];
}

function rgbToHex(r: number, g: number, b: number): string {
  const toHex = (n: number) =>
    Math.max(0, Math.min(255, Math.round(n)))
      .toString(16)
      .padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

/** Linearly interpolate a colour ramp at normalized t in [0, 1]. */
export function interpolateRampRgb(
  t: number,
  ramp: readonly string[],
): [number, number, number] {
  if (ramp.length === 0) return [200, 200, 200];
  if (ramp.length === 1) return parseHex(ramp[0]);
  const clamped = Number.isFinite(t) ? Math.max(0, Math.min(1, t)) : 0;
  const scaled = clamped * (ramp.length - 1);
  const idx = Math.floor(scaled);
  const frac = scaled - idx;
  const c0 = parseHex(ramp[idx]);
  const c1 = parseHex(ramp[Math.min(idx + 1, ramp.length - 1)]);
  return [
    c0[0] + (c1[0] - c0[0]) * frac,
    c0[1] + (c1[1] - c0[1]) * frac,
    c0[2] + (c1[2] - c0[2]) * frac,
  ];
}

export function interpolateRampHex(t: number, ramp: readonly string[]): string {
  const [r, g, b] = interpolateRampRgb(t, ramp);
  return rgbToHex(r, g, b);
}

/** Map a price onto [0, 1] on a LOG scale between p05 and p95. */
export function logScaleT(
  value: number,
  low: number | null | undefined,
  high: number | null | undefined,
): number {
  if (
    !Number.isFinite(value) ||
    value <= 0 ||
    low == null ||
    high == null ||
    !Number.isFinite(low) ||
    !Number.isFinite(high) ||
    low <= 0 ||
    high <= low
  ) {
    return 0.5;
  }
  const lv = Math.log(value);
  const ll = Math.log(low);
  const lh = Math.log(high);
  return Math.max(0, Math.min(1, (lv - ll) / (lh - ll)));
}

/** Green → yellow → red colour for a listing on a log scale. */
export function colorForLogPrice(
  price: number,
  p05: number | null | undefined,
  p95: number | null | undefined,
): string {
  return interpolateRampHex(logScaleT(price, p05, p95), DIVERGING_PRICE_RAMP);
}

/** YlOrRd colour for a smoothed surface value on a log scale. */
export function colorForSurfacePriceRgb(
  value: number,
  vmin: number | null | undefined,
  vmax: number | null | undefined,
): [number, number, number] {
  return interpolateRampRgb(logScaleT(value, vmin, vmax), YLORRD_RAMP);
}

/** YlOrRd colour for a Fisher-Jenks class index. */
export function colorForBreakIndex(
  index: number | null | undefined,
  totalClasses: number,
): string {
  if (index == null || index < 0 || totalClasses <= 0) {
    return MEDIAN_NO_LISTINGS_COLOR;
  }
  if (totalClasses === 1) return YLORRD_RAMP[2];
  const t = Math.max(0, Math.min(1, index / (totalClasses - 1)));
  return interpolateRampHex(t, YLORRD_RAMP);
}

/** Resolve which Fisher-Jenks class a county median falls into. */
export function breakIndexForMedian(
  median: number | null | undefined,
  breaks: NaturalBreakClass[],
): number | null {
  if (median == null || !Number.isFinite(median) || breaks.length === 0) {
    return null;
  }
  for (let i = 0; i < breaks.length; i += 1) {
    const b = breaks[i];
    const isLast = i === breaks.length - 1;
    if (median >= b.lower && (isLast ? median <= b.upper : median < b.upper)) {
      return b.index;
    }
  }
  if (median < breaks[0].lower) return breaks[0].index;
  return breaks[breaks.length - 1].index;
}

/**
 * Parcel-size circle radius in pixels, clamped to [0.1, 100] acres and
 * scaled by area (sqrt) to roughly [3, 11] px.
 */
export function radiusForParcelSize(sizeAcres: number | null | undefined): number {
  const MIN_ACRES = 0.1;
  const MAX_ACRES = 100;
  const MIN_PX = 3;
  const MAX_PX = 11;
  const raw =
    sizeAcres != null && Number.isFinite(sizeAcres) && sizeAcres > 0
      ? sizeAcres
      : 1;
  const clamped = Math.max(MIN_ACRES, Math.min(MAX_ACRES, raw));
  const t =
    (Math.sqrt(clamped) - Math.sqrt(MIN_ACRES)) /
    (Math.sqrt(MAX_ACRES) - Math.sqrt(MIN_ACRES));
  return Number((MIN_PX + t * (MAX_PX - MIN_PX)).toFixed(2));
}

/** Classify alpha (0..1) into a human-readable data-support key. */
export function supportLevelKey(
  alpha: number,
): 'market.supportHigh' | 'market.supportMedium' | 'market.supportLow' {
  if (alpha >= 0.7) return 'market.supportHigh';
  if (alpha >= 0.3) return 'market.supportMedium';
  return 'market.supportLow';
}

/** Approximate polygon centroid for placing HTML `<Marker>` county labels. */
export function featureCentroid(
  geometry: { type?: string; coordinates?: unknown } | undefined,
): [number, number] | null {
  if (!geometry || !geometry.coordinates) return null;
  const coords = geometry.coordinates;
  let bestRing: number[][] | null = null;

  if (geometry.type === 'Polygon' && Array.isArray(coords) && Array.isArray(coords[0])) {
    bestRing = coords[0] as number[][];
  } else if (geometry.type === 'MultiPolygon' && Array.isArray(coords)) {
    for (const poly of coords) {
      if (Array.isArray(poly) && Array.isArray(poly[0])) {
        const ring = poly[0] as number[][];
        if (!bestRing || ring.length > bestRing.length) bestRing = ring;
      }
    }
  }
  if (!bestRing || bestRing.length === 0) return null;
  let sx = 0;
  let sy = 0;
  let n = 0;
  for (const pt of bestRing) {
    if (Array.isArray(pt) && pt.length >= 2 && Number.isFinite(pt[0]) && Number.isFinite(pt[1])) {
      sx += pt[0];
      sy += pt[1];
      n += 1;
    }
  }
  if (n === 0) return null;
  return [sx / n, sy / n];
}

/**
 * Pure helper that builds an RGBA Uint8ClampedArray for the price-surface grid.
 * Separated from `<canvas>` so it is directly unit-testable in vitest/jsdom.
 */
export function buildSurfaceRgba(surface: PriceSurfaceResponse): Uint8ClampedArray {
  const { width, height, values, alpha, vmin, vmax } = surface;
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    const val = values[i];
    const a = alpha[i] ?? 0;
    const base = i * 4;
    if (val == null || !Number.isFinite(val) || a <= 0) {
      rgba[base + 3] = 0;
      continue;
    }
    const [r, g, b] = colorForSurfacePriceRgb(val, vmin, vmax);
    rgba[base] = Math.round(r);
    rgba[base + 1] = Math.round(g);
    rgba[base + 2] = Math.round(b);
    rgba[base + 3] = Math.round(Math.max(0, Math.min(1, a)) * 255);
  }
  return rgba;
}

/**
 * Render the smoothed price surface onto an offscreen canvas clipped to the
 * union of the county GeoJSON polygons, returning a PNG data URL for MapLibre's
 * `image` source.
 */
export function renderSurfaceToDataUrl(
  surface: PriceSurfaceResponse,
  boundaries: GeoJSONFeatureCollection | undefined,
): string | null {
  if (
    typeof document === 'undefined' ||
    surface.width <= 0 ||
    surface.height <= 0 ||
    surface.values.length === 0
  ) {
    return null;
  }

  const { width, height, bounds } = surface;
  const rawCanvas = document.createElement('canvas');
  rawCanvas.width = width;
  rawCanvas.height = height;
  const rawCtx = rawCanvas.getContext('2d');
  if (!rawCtx) return null;

  const rgba = buildSurfaceRgba(surface);
  const imgData = rawCtx.createImageData(width, height);
  imgData.data.set(rgba);
  rawCtx.putImageData(imgData, 0, 0);

  if (!boundaries || boundaries.features.length === 0) {
    return rawCanvas.toDataURL('image/png');
  }

  // Clip to county polygons union via an offscreen mask canvas.
  const outCanvas = document.createElement('canvas');
  outCanvas.width = width;
  outCanvas.height = height;
  const ctx = outCanvas.getContext('2d');
  if (!ctx) return rawCanvas.toDataURL('image/png');

  const lonSpan = bounds.east - bounds.west;
  const latSpan = bounds.north - bounds.south;
  const toX = (lon: number) => ((lon - bounds.west) / lonSpan) * width;
  const toY = (lat: number) => ((bounds.north - lat) / latSpan) * height;

  ctx.save();
  ctx.beginPath();
  for (const feat of boundaries.features) {
    const geom = feat.geometry as { type?: string; coordinates?: unknown } | undefined;
    if (!geom || !geom.coordinates) continue;
    const polys =
      geom.type === 'Polygon'
        ? [geom.coordinates]
        : geom.type === 'MultiPolygon'
          ? (geom.coordinates as unknown[])
          : [];
    for (const poly of polys) {
      if (!Array.isArray(poly)) continue;
      for (const ring of poly) {
        if (!Array.isArray(ring) || ring.length < 3) continue;
        ring.forEach((pt, idx) => {
          if (!Array.isArray(pt) || pt.length < 2) return;
          const x = toX(Number(pt[0]));
          const y = toY(Number(pt[1]));
          if (idx === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        });
        ctx.closePath();
      }
    }
  }
  ctx.clip('evenodd');
  ctx.drawImage(rawCanvas, 0, 0);
  ctx.restore();
  return outCanvas.toDataURL('image/png');
}

/** Sample a surface value & alpha at (lon, lat) for hover tooltips. */
export function sampleSurfaceAt(
  surface: PriceSurfaceResponse | undefined,
  lon: number,
  lat: number,
): { value: number | null; alpha: number } | null {
  if (!surface || surface.width <= 0 || surface.height <= 0) return null;
  const { width, height, bounds, values, alpha } = surface;
  if (
    lon < bounds.west ||
    lon > bounds.east ||
    lat < bounds.south ||
    lat > bounds.north
  ) {
    return null;
  }
  const col = Math.min(
    width - 1,
    Math.max(0, Math.round(((lon - bounds.west) / (bounds.east - bounds.west)) * (width - 1))),
  );
  const row = Math.min(
    height - 1,
    Math.max(0, Math.round(((bounds.north - lat) / (bounds.north - bounds.south)) * (height - 1))),
  );
  const idx = row * width + col;
  return {
    value: values[idx] ?? null,
    alpha: alpha[idx] ?? 0,
  };
}
