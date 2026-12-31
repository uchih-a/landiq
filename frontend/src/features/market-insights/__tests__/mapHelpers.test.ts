import { describe, expect, it } from 'vitest';

import type { NaturalBreakClass, PriceSurfaceResponse } from '@/lib/api/types';
import {
  breakIndexForMedian,
  buildSurfaceRgba,
  colorForBreakIndex,
  colorForLogPrice,
  featureCentroid,
  logScaleT,
  MEDIAN_NO_LISTINGS_COLOR,
  radiusForParcelSize,
  sampleSurfaceAt,
  supportLevelKey,
} from '../mapHelpers';

describe('logScaleT & colorForLogPrice', () => {
  it('maps low/high bounds to 0 and 1 and clamps outside values', () => {
    expect(logScaleT(100, 100, 10_000)).toBeCloseTo(0);
    expect(logScaleT(10_000, 100, 10_000)).toBeCloseTo(1);
    expect(logScaleT(1_000, 100, 10_000)).toBeCloseTo(0.5);
    expect(logScaleT(10, 100, 10_000)).toBe(0);
    expect(logScaleT(100_000, 100, 10_000)).toBe(1);
  });

  it('returns neutral midpoint when bounds are invalid or equal', () => {
    expect(logScaleT(500, 500, 500)).toBe(0.5);
    expect(logScaleT(500, null, 1_000)).toBe(0.5);
    expect(logScaleT(-10, 100, 1_000)).toBe(0.5);
  });

  it('maps low prices to green and high prices to red', () => {
    expect(colorForLogPrice(100, 100, 10_000)).toBe('#1a9850');
    expect(colorForLogPrice(10_000, 100, 10_000)).toBe('#d73027');
  });
});

describe('breakIndexForMedian & colorForBreakIndex', () => {
  const breaks: NaturalBreakClass[] = [
    { index: 0, lower: 1_000_000, upper: 5_000_000 },
    { index: 1, lower: 5_000_000, upper: 12_000_000 },
    { index: 2, lower: 12_000_000, upper: 40_000_000 },
  ];

  it('assigns contiguous Fisher-Jenks classes with closed upper bound on last class', () => {
    expect(breakIndexForMedian(1_000_000, breaks)).toBe(0);
    expect(breakIndexForMedian(5_000_000, breaks)).toBe(1);
    expect(breakIndexForMedian(40_000_000, breaks)).toBe(2);
    expect(breakIndexForMedian(500_000, breaks)).toBe(0);
    expect(breakIndexForMedian(90_000_000, breaks)).toBe(2);
    expect(breakIndexForMedian(null, breaks)).toBeNull();
    expect(breakIndexForMedian(5_000_000, [])).toBeNull();
  });

  it('returns fallback colour for null index', () => {
    expect(colorForBreakIndex(null, 5)).toBe(MEDIAN_NO_LISTINGS_COLOR);
    expect(colorForBreakIndex(0, 5)).toBe('#ffffb2');
    expect(colorForBreakIndex(4, 5)).toBe('#bd0026');
  });
});

describe('radiusForParcelSize', () => {
  it('clamps parcel size to [0.1, 100] acres and scales with sqrt(area)', () => {
    expect(radiusForParcelSize(0.01)).toBe(radiusForParcelSize(0.1));
    expect(radiusForParcelSize(500)).toBe(radiusForParcelSize(100));
    expect(radiusForParcelSize(1)).toBeGreaterThan(radiusForParcelSize(0.1));
    expect(radiusForParcelSize(10)).toBeGreaterThan(radiusForParcelSize(1));
    expect(radiusForParcelSize(50)).toBeGreaterThan(radiusForParcelSize(10));
    expect(radiusForParcelSize(null)).toBe(radiusForParcelSize(1));
  });
});

describe('supportLevelKey', () => {
  it('classifies alpha into high, medium, and low support keys', () => {
    expect(supportLevelKey(0.85)).toBe('market.supportHigh');
    expect(supportLevelKey(0.7)).toBe('market.supportHigh');
    expect(supportLevelKey(0.45)).toBe('market.supportMedium');
    expect(supportLevelKey(0.29)).toBe('market.supportLow');
  });
});

describe('featureCentroid', () => {
  it('computes centroid for simple Polygon geometry', () => {
    const center = featureCentroid({
      type: 'Polygon',
      coordinates: [
        [
          [36, -1],
          [38, -1],
          [38, 1],
          [36, 1],
        ],
      ],
    });
    expect(center).toEqual([37, 0]);
  });

  it('returns null for missing coordinates', () => {
    expect(featureCentroid(undefined)).toBeNull();
    expect(featureCentroid({ type: 'Polygon', coordinates: [] })).toBeNull();
  });
});

describe('buildSurfaceRgba & sampleSurfaceAt', () => {
  const sampleSurface: PriceSurfaceResponse = {
    width: 2,
    height: 2,
    bounds: { west: 34, south: -4, east: 42, north: 4 },
    values: [1_000_000, null, 4_000_000, 16_000_000],
    alpha: [1.0, 0.0, 0.5, 0.8],
    vmin: 1_000_000,
    vmax: 16_000_000,
    h_km: 40,
    s_ref: 1.0,
    n_used: 10,
    n_excluded: 2,
  };

  it('encodes null/zero-alpha pixels as fully transparent and scales opacity by alpha', () => {
    const rgba = buildSurfaceRgba(sampleSurface);
    expect(rgba.length).toBe(16);
    // Pixel 0: alpha = 1.0 -> 255
    expect(rgba[3]).toBe(255);
    // Pixel 1: null value & alpha = 0 -> transparent
    expect(rgba[7]).toBe(0);
    // Pixel 2: alpha = 0.5 -> ~128
    expect(rgba[11]).toBe(128);
    // Pixel 3: alpha = 0.8 -> 204
    expect(rgba[15]).toBe(204);
  });

  it('samples nearest grid cell inside bounds and returns null outside', () => {
    expect(sampleSurfaceAt(sampleSurface, 33, 0)).toBeNull();
    expect(sampleSurfaceAt(sampleSurface, 34, 4)).toEqual({
      value: 1_000_000,
      alpha: 1.0,
    });
    expect(sampleSurfaceAt(sampleSurface, 42, -4)).toEqual({
      value: 16_000_000,
      alpha: 0.8,
    });
  });
});
