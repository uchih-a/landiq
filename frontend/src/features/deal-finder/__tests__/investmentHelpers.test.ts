import { describe, expect, it } from 'vitest';

import type { InvestmentCountyRow } from '@/lib/api/types';
import {
  nextCountySelection,
  normalizeWeights,
  rerankCounties,
  selectTopN,
} from '../investmentHelpers';

const SAMPLE_COUNTIES: InvestmentCountyRow[] = [
  {
    county: 'County A',
    n_listings: 20,
    median_price_per_acre_ksh: 1_000_000,
    scores: {
      affordability: 1.0,
      amenities: 0.2,
      accessibility: 0.2,
      infrastructure: 0.1,
      proximity: 0.1,
    },
    composite: 0.44,
    rank: 1,
  },
  {
    county: 'County B',
    n_listings: 35,
    median_price_per_acre_ksh: 12_000_000,
    scores: {
      affordability: 0.1,
      amenities: 1.0,
      accessibility: 0.9,
      infrastructure: 0.8,
      proximity: 1.0,
    },
    composite: 0.635,
    rank: 2,
  },
  {
    county: 'County C',
    n_listings: 14,
    median_price_per_acre_ksh: 4_000_000,
    scores: {
      affordability: 0.5,
      amenities: 0.5,
      accessibility: 0.5,
      infrastructure: 0.5,
      proximity: 0.5,
    },
    composite: 0.5,
    rank: 3,
  },
];

describe('normalizeWeights', () => {
  it('normalises positive weights to sum to 1', () => {
    const { weights, allZero } = normalizeWeights({
      affordability: 2,
      amenities: 2,
      accessibility: 0,
      infrastructure: 0,
      proximity: 0,
    });
    expect(allZero).toBe(false);
    expect(weights.affordability).toBeCloseTo(0.5);
    expect(weights.amenities).toBeCloseTo(0.5);
    expect(weights.accessibility).toBe(0);
  });

  it('rescales remaining dimensions when a legend dimension is toggled off', () => {
    const { weights, allZero } = normalizeWeights(
      {
        affordability: 0.35,
        amenities: 0.2,
        accessibility: 0.2,
        infrastructure: 0.15,
        proximity: 0.1,
      },
      { affordability: false },
    );
    expect(allZero).toBe(false);
    expect(weights.affordability).toBe(0);
    expect(weights.amenities).toBeCloseTo(0.2 / 0.65);
    const sum = Object.values(weights).reduce((a, b) => a + b, 0);
    expect(sum).toBeCloseTo(1);
  });

  it('handles all sliders at zero cleanly without NaN', () => {
    const { weights, allZero } = normalizeWeights({
      affordability: 0,
      amenities: 0,
      accessibility: 0,
      infrastructure: 0,
      proximity: 0,
    });
    expect(allZero).toBe(true);
    for (const v of Object.values(weights)) {
      expect(v).toBe(0);
      expect(Number.isFinite(v)).toBe(true);
    }
  });
});

describe('rerankCounties & selectTopN', () => {
  it('uses weighted segment contributions so sum equals composite score', () => {
    const { weights } = normalizeWeights({
      affordability: 0.35,
      amenities: 0.2,
      accessibility: 0.2,
      infrastructure: 0.15,
      proximity: 0.1,
    });
    const ranked = rerankCounties(SAMPLE_COUNTIES, weights);
    for (const row of ranked) {
      const segSum = Object.values(row.contributions).reduce((a, b) => a + b, 0);
      expect(segSum).toBeCloseTo(row.composite);
    }
    expect(ranked[0].county).toBe('County B');
    expect(ranked[0].rank).toBe(1);
  });

  it('re-ranks counties when slider weights shift', () => {
    const { weights } = normalizeWeights({
      affordability: 1.0,
      amenities: 0,
      accessibility: 0,
      infrastructure: 0,
      proximity: 0,
    });
    const ranked = rerankCounties(SAMPLE_COUNTIES, weights);
    expect(ranked[0].county).toBe('County A');
    expect(selectTopN(ranked, 2).map((r) => r.county)).toEqual(['County A', 'County C']);
  });

  it('breaks ties alphabetically when all weights are zero', () => {
    const { weights } = normalizeWeights({});
    const ranked = rerankCounties(SAMPLE_COUNTIES, weights);
    expect(ranked.map((r) => r.county)).toEqual(['County A', 'County B', 'County C']);
    expect(ranked.every((r) => r.composite === 0)).toBe(true);
  });
});

describe('nextCountySelection', () => {
  it('selects clicked county and clears when clicked again', () => {
    expect(nextCountySelection('all', 'County A', 'all')).toBe('County A');
    expect(nextCountySelection('County A', 'County A', 'all')).toBe('all');
    expect(nextCountySelection('County A', 'County B', 'all')).toBe('County B');
  });
});
