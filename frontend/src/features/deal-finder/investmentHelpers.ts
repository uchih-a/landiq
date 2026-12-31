/**
 * Pure helper functions for the Deal Finder investment-ranking chart
 * (Prompt 4).
 *
 * Key deliberate difference from the reference notebook PNG:
 *   each stacked bar segment has length `score * weight` so the full bar
 *   length equals the composite score (weighted sum across active
 *   dimensions), rather than stacking unweighted 0..1 scores.
 */
import type {
  InvestmentCountyRow,
  InvestmentDimension,
} from '@/lib/api/types';

export const INVESTMENT_DIMENSIONS: readonly InvestmentDimension[] = [
  'affordability',
  'amenities',
  'accessibility',
  'infrastructure',
  'proximity',
] as const;

export type DimensionWeights = Record<InvestmentDimension, number>;

export interface RankedCountyItem {
  county: string;
  n_listings: number;
  median_price_per_acre_ksh: number;
  rawScores: Record<InvestmentDimension, number>;
  contributions: Record<InvestmentDimension, number>;
  composite: number;
  rank: number;
}

export interface NormalizedWeightsResult {
  weights: DimensionWeights;
  allZero: boolean;
}

/**
 * Normalise raw slider/weight values across enabled dimensions so active
 * weights sum to 1.0. Disabled dimensions always get weight 0.
 * If all enabled weights are <= 0, returns all zeros with `allZero: true`.
 */
export function normalizeWeights(
  rawWeights: Partial<Record<InvestmentDimension, number>>,
  enabled: Partial<Record<InvestmentDimension, boolean>> = {},
): NormalizedWeightsResult {
  const cleaned: DimensionWeights = {
    affordability: 0,
    amenities: 0,
    accessibility: 0,
    infrastructure: 0,
    proximity: 0,
  };

  let total = 0;
  for (const dim of INVESTMENT_DIMENSIONS) {
    const isEnabled = enabled[dim] ?? true;
    if (!isEnabled) {
      cleaned[dim] = 0;
      continue;
    }
    const v = rawWeights[dim] ?? 0;
    const clamped = Number.isFinite(v) && v > 0 ? v : 0;
    cleaned[dim] = clamped;
    total += clamped;
  }

  if (total <= 0) {
    return { weights: cleaned, allZero: true };
  }

  const normalized: DimensionWeights = {
    affordability: cleaned.affordability / total,
    amenities: cleaned.amenities / total,
    accessibility: cleaned.accessibility / total,
    infrastructure: cleaned.infrastructure / total,
    proximity: cleaned.proximity / total,
  };

  return { weights: normalized, allZero: false };
}

/**
 * Compute weighted segment contributions (`score * weight`), composite score,
 * and deterministic descending rank (ties broken alphabetically by county).
 */
export function rerankCounties(
  counties: readonly InvestmentCountyRow[],
  normalizedWeights: DimensionWeights,
): RankedCountyItem[] {
  const items: RankedCountyItem[] = counties.map((row) => {
    const contributions: Record<InvestmentDimension, number> = {
      affordability: row.scores.affordability * normalizedWeights.affordability,
      amenities: row.scores.amenities * normalizedWeights.amenities,
      accessibility: row.scores.accessibility * normalizedWeights.accessibility,
      infrastructure: row.scores.infrastructure * normalizedWeights.infrastructure,
      proximity: row.scores.proximity * normalizedWeights.proximity,
    };

    const composite = INVESTMENT_DIMENSIONS.reduce(
      (sum, dim) => sum + contributions[dim],
      0,
    );

    return {
      county: row.county,
      n_listings: row.n_listings,
      median_price_per_acre_ksh: row.median_price_per_acre_ksh,
      rawScores: { ...row.scores },
      contributions,
      composite,
      rank: 0,
    };
  });

  items.sort((a, b) => {
    const diff = b.composite - a.composite;
    if (Math.abs(diff) > 1e-12) return diff;
    return a.county.localeCompare(b.county);
  });

  return items.map((item, idx) => ({
    ...item,
    rank: idx + 1,
  }));
}

/** Return the top N ranked counties (default 5). */
export function selectTopN(
  ranked: readonly RankedCountyItem[],
  n = 5,
): RankedCountyItem[] {
  if (n <= 0) return [];
  return ranked.slice(0, n);
}

/**
 * Toggle a county selection using the same handler convention as Deal Finder's
 * county filter: clicking the already-selected county clears back to `allValue`.
 */
export function nextCountySelection(
  currentCounty: string,
  clickedCounty: string,
  allValue = 'all',
): string {
  return currentCounty === clickedCounty ? allValue : clickedCounty;
}
